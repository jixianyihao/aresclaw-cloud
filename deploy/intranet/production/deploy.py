#!/usr/bin/env python3
"""Render/check offline; install or upgrade a dedicated intranet production namespace."""
import argparse
import base64
from contextlib import contextmanager
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import parse_qs, urlsplit

import yaml

import redis_ha
from manifests import GW, RESTIC, REPLICATED, app, need, protections, resource, s3_flag, web

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT / "k8s"))
from migrate import script as migration_sql  # noqa: E402

HELM_SHA256 = "a7f81ce08007091b86d8bd696eb4d86b8d0f2e1b9f6c714be62f82f96a594496"
CUBE_INPUT = ("postgres-password", "redis-password", "sentinel-password", "s3-access-key", "s3-secret-key")
DNS = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
HOST = rf"{DNS}(?:\.{DNS})*"


def read_site(path, online):
    s = yaml.safe_load(path.read_text(encoding="utf-8"))
    example = yaml.safe_load((HERE / "site.example.yaml").read_text(encoding="utf-8"))
    if isinstance(s, dict):
        s.setdefault("redisMode", "external")
        s.setdefault("redisStorageClass", "")
        s.setdefault("redisStorageSize", "2Gi")
        s.setdefault("s3PresignEndpoint", "")
        s.setdefault("s3Compat", "standard")
        s.setdefault("s3Checksums", "")
        s.setdefault("s3ConditionalPut", "")
        s.setdefault("s3Presign", True)
        s.setdefault("oauthUserClaim", "")
        s.setdefault("adminToken", False)
        s.setdefault("logLevel", "info")
    need(isinstance(s, dict) and s.keys() == example.keys(), "请按 site.example.yaml 核对配置项")
    for k, v in s.items():
        allow_empty = k in ("pullSecret", "businessTemplateCode", "sentinels") or not example[k]
        need(type(v) is type(example[k]) and (isinstance(v, bool) or allow_empty or v), "缺失或类型错误 " + k)
    need(s["s3Compat"] in ("standard", "basic"), "s3Compat 仅支持 standard 或 basic")
    need(s["s3Checksums"] in ("", "0", "1"), "s3Checksums 仅支持空值、0 或 1")
    need(s["s3ConditionalPut"] in ("", "0", "1"), "s3ConditionalPut 仅支持空值、0 或 1")
    need(s["logLevel"] in ("debug", "info", "warn", "error"), "logLevel 仅支持 debug/info/warn/error")
    if s["oauthUserClaim"]:
        need(s["oauth"], "oauthUserClaim 仅在 oauth: true 时生效")
        need(re.fullmatch(r"[a-zA-Z0-9_.:-]{1,64}", s["oauthUserClaim"]), "oauthUserClaim 格式错误")
    for k in ("namespace", "ingressNamespace", "ingressClass", "interactiveTemplate"):
        need(re.fullmatch(DNS, s[k]), "名称格式错误 " + k)
    for k in ("clusterDomain", "sandboxDomain", "publicHost", "resticHost", "postgresHost"):
        need(re.fullmatch(HOST, s[k]), "主机名格式错误 " + k)
    need(s["publicHost"] != s["resticHost"], "请将网站和备份代理分开")
    need(re.fullmatch(rf"{HOST}(?::[0-9]+)?(?:/[a-z0-9._-]+)+", s["registry"])
         and "." in s["registry"].split("/")[0], "内网仓库请填 FQDN[:端口]/项目")
    need(re.fullmatch(r"[\w.-]{1,128}", s["gatewayTag"]) and s["gatewayTag"] != "latest", "需要固定镜像版本")
    need(re.fullmatch(rf"{HOST}/{DNS}", s["lbClass"]), "请填写内网负载均衡类 域名/名称")
    for k in ("lbAnnotations", "ingressLabels", "accountTemplates"):
        need(all(isinstance(a, str) and isinstance(b, str) and b for a, b in s[k].items()), "映射格式错误 " + k)
    networks = []
    for k in ("computeCidrs", "podCidrs"):
        for cidr in s[k]:
            net = ipaddress.IPv4Network(cidr)
            need(net.is_private and not net.is_loopback and not net.is_link_local and net.prefixlen >= 8,
                 "请限制为内网地址 " + k)
            need(not any(net.overlaps(other) for other in networks), "来源网段重叠")
            networks.append(net)
    need(0 < s["postgresPort"] < 65536, "PG 端口无效")
    need(s["redisMode"] in ("managed", "external"), "redisMode 仅支持 managed 或 external")
    need(re.fullmatch(r"[a-zA-Z0-9_.-]{1,64}", s["redisMaster"]), "Redis 主节点组名称无效")
    if s["redisMode"] == "managed":
        need(not s["sentinels"], "自建 Redis 请设置 sentinels: []")
        need(not s["redisStorageClass"] or re.fullmatch(HOST, s["redisStorageClass"]), "Redis 存储类无效")
        need(re.fullmatch(r"[1-9][0-9]*(Mi|Gi|Ti)", s["redisStorageSize"]), "Redis 数据卷大小无效")
        s["sentinels"] = redis_ha.sentinel_nodes(s)
    sentinels = s["sentinels"]
    need(len(sentinels) >= 3 and len(set(sentinels)) == len(sentinels)
         and all(re.fullmatch(rf"{HOST}:\d+", a) and 0 < int(a.split(":")[1]) < 65536 for a in sentinels),
         "请填写至少三个不同的 Sentinel host:port")
    for key in ("s3Endpoint", "s3PresignEndpoint"):
        if key == "s3PresignEndpoint" and not s[key]:
            continue
        s3 = urlsplit(s[key])
        need(s3.scheme == "https" and s3.hostname and re.fullmatch(HOST, s3.hostname)
             and s3.username is None and not (s3.path or s3.query or s3.fragment) and s3.port != 0,
             key + " 必须为 HTTPS 源地址")
    need(s["buckets"].keys() == example["buckets"].keys() and len(set(s["buckets"].values())) == 4
         and all(re.fullmatch(HOST, b) for b in s["buckets"].values()), "四个桶必须独立")
    need(all(re.fullmatch(rf"{HOST}:\d+:(tcp|udp)", a) and 0 < int(a.split(":")[1]) < 65536
             for a in s["allowOut"]), "allowOut 仅接受 host:port:tcp 或 host:port:udp")
    if online:
        need(".invalid" not in json.dumps(s) and s["context"] != "replace-me"
             and all(any(n.subnet_of(ipaddress.IPv4Network(c)) for c in
                         ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")) for n in networks),
             "检测到示例值或非内网网段，请使用独立内网站点配置")
    return s


def archive_cors(s):
    headers = ["Content-Type", "If-Match"]
    if s3_flag(s, "s3ConditionalPut") == "1":
        headers.append("If-None-Match")
    if s3_flag(s, "s3Checksums") == "1":
        headers.append("x-amz-checksum-sha256")
    headers.extend(["x-amz-meta-filename", "x-amz-meta-sha256"])
    return {"CORSRules": [{
        "AllowedOrigins": ["https://" + s["publicHost"]],
        "AllowedMethods": ["GET", "PUT"],
        "AllowedHeaders": headers,
        "MaxAgeSeconds": 300,
    }]}


def run(command, data=None, env=None, private=False):
    p = subprocess.run(command, input=data, text=True, stdout=subprocess.PIPE,
                       stderr=subprocess.PIPE if private else None, env=env)
    need(not p.returncode, f"{Path(command[0]).name} {command[1]} 失败，退出码 {p.returncode}"
         + ("（已隐藏含凭据的命令输出）" if private else ""))
    return p.stdout


def kubectl(s, *args, **kwargs):
    return run(["kubectl", "--context", s["context"], "-n", s["namespace"], *args], **kwargs)


@contextmanager
def helm_bin():
    archive = ROOT / "assets/helm-linux-amd64.tar.gz"
    need(hashlib.sha256(archive.read_bytes()).hexdigest() == HELM_SHA256, "Helm 3.19.0 归档摘要不符")
    with tempfile.TemporaryDirectory() as tmp:
        binary = Path(tmp) / "helm"
        with tarfile.open(archive) as source, binary.open("wb") as out:
            shutil.copyfileobj(source.extractfile("linux-amd64/helm"), out)
        binary.chmod(0o700)
        yield binary


def chart_values(s, d):
    images = {name: {"repository": s["registry"] + "/" + image} for name, image in {
        "master": "cube-master", "api": "cube-api", "ops": "cube-ops", "proxy": "cube-proxy",
        "templateCenter": "cube-templatecenter", "webui": "cube-webui", "cubemastercli": "cubemastercli",
        "kubectl": "alpine-k8s"}.items()}
    values = {
        "images": images, "global": {"imageRegistry": "", "clusterDomain": s["clusterDomain"]},
        "postgres": {"host": s["postgresHost"], "port": s["postgresPort"], "password": d["postgres-password"]},
        "redis": {"masterName": s["redisMaster"], "sentinelNodes": ",".join(s["sentinels"]),
                  "sentinelPassword": d["sentinel-password"], "password": d["redis-password"]},
        "controlPlane": {"api": {"sandboxDomain": s["sandboxDomain"]}},
        "cubeProxy": {"domain": s["sandboxDomain"]},
        "volumeS3": {"endpoint": s["s3Endpoint"], "region": s["s3Region"], "bucket": s["buckets"]["artifacts"],
                     "accessKeyId": d["s3-access-key"], "secretAccessKey": d["s3-secret-key"],
                     "extraOpts": "-ouse_path_request_style"},
        "cubeOps": {"s3": {"bucket": s["buckets"]["ops"], "region": s["s3Region"],
                           "endpoint": s["s3Endpoint"], "nodeEndpoint": s["s3Endpoint"]}}}
    if s["pullSecret"]:
        values["imagePullSecrets"] = [{"name": s["pullSecret"]}]
    if s["caConfigMap"]:
        values["trustedCACerts"] = {"enabled": True, "existingConfigMap": s["caConfigMap"]}
    return values


def helm(s, binary, credentials, online=False):
    chart = ROOT / "cube/chart"
    need(yaml.safe_load((chart / "Chart.yaml").read_text())["version"] == "0.9.1-rc1", "Cube Chart 版本不匹配")
    verb = ["upgrade", "--install", "--kube-context", s["context"], "--atomic", "--timeout", "15m",
            "--history-max", "5"] if online else ["template"]
    args = [binary, *verb, "ac", chart, "--namespace", s["namespace"], "-f", chart / "values-cn.yaml",
            "-f", HERE / "values.yaml", "-f", "-", "--post-renderer", sys.executable,
            "--post-renderer-args", str(HERE / "manifests.py")]
    env = dict(os.environ, AC_PRODUCTION_SITE=json.dumps(s), HELM_DRIVER="secret")
    output = run(args, data=json.dumps(chart_values(s, credentials)), env=env, private=online)
    if not online:
        return list(filter(None, yaml.safe_load_all(output)))


def migrate_job(s):
    # Run from inside the namespace as the owner of the existing business schema.
    sql = r"""\set ON_ERROR_STOP on
DO $$ BEGIN
  IF current_database() <> 'aresclaw' OR current_setting('server_version_num')::int / 10000 <> 15 THEN
    RAISE EXCEPTION 'Expected PostgreSQL 15 database aresclaw';
  END IF;
END $$;
""" + migration_sql()
    cm_name = "ac-sql-" + hashlib.sha256(sql.encode()).hexdigest()[:12]
    cm = {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": cm_name, "namespace": s["namespace"]},
          "data": {"migrate.sql": sql}}
    container = {
        "name": "migrate", "image": s["registry"] + "/postgres:15-alpine",
        "command": ["psql", "-X", "-q", "-U", "aresclaw", "-h", s["postgresHost"],
                    "-p", str(s["postgresPort"]), "-d", "aresclaw", "-f", "/sql/migrate.sql"],
        "env": [{"name": "PGPASSWORD", "valueFrom": {"secretKeyRef": {"name": "ac-pg-migrator", "key": "password"}}},
                {"name": "PGSSLMODE", "value": "verify-full"},
                {"name": "PGSSLROOTCERT", "value": "/ca/ca.crt"}, {"name": "PGCONNECT_TIMEOUT", "value": "10"}],
        "securityContext": {"allowPrivilegeEscalation": False, "readOnlyRootFilesystem": True,
                            "capabilities": {"drop": ["ALL"]}},
        "volumeMounts": [{"name": "sql", "mountPath": "/sql"}, {"name": "ca", "mountPath": "/ca"}]}
    pod = {"restartPolicy": "Never", "automountServiceAccountToken": False, "containers": [container],
           "nodeSelector": {"kubernetes.io/arch": "amd64"},
           "securityContext": {"runAsNonRoot": True, "runAsUser": 70, "seccompProfile": {"type": "RuntimeDefault"}},
           "volumes": [{"name": "sql", "configMap": {"name": cm_name}},
                       {"name": "ca", "configMap": {"name": s["caConfigMap"] or "ac-pg-ca"}}]}
    if s["pullSecret"]:
        pod["imagePullSecrets"] = [{"name": s["pullSecret"]}]
    job = resource(s, "Job", "ac-migrate-" + secrets.token_hex(5), {
        "ttlSecondsAfterFinished": 3600, "activeDeadlineSeconds": 240, "backoffLimit": 0, "template": {"spec": pod}},
        "batch/v1")
    return [cm, job]


def offline(s, binary):
    from validate import validate
    dummy = {key: secrets.token_hex(24) for key in CUBE_INPUT}
    chart = helm(s, binary, dummy)
    proxy, gateway = app(s, RESTIC), web(s)
    controls = list(protections(s, chart + proxy + gateway))
    redis = redis_ha.manifests(s) if s["redisMode"] == "managed" else []
    resources = [*controls, *redis, *chart, *migrate_job(s), *proxy, *gateway]
    validate(s, resources, dummy)
    return resources


def apply(s, resources):
    for obj in resources:
        kubectl(s, "apply", "--server-side", "--field-manager=aresclaw-production", "-f", "-", data=json.dumps(obj))


def check_secret(s, name, keys):
    # Prevent diagnostics from echoing any key material.
    obj = json.loads(kubectl(s, "get", "secret", name, "-o", "json", private=True))
    result = {}
    for key in keys:
        raw = base64.b64decode(obj.get("data", {}).get(key, ""))
        need(raw.strip(), "缺少 Secret " + name + "/" + key)
        result[key] = raw.decode()
    return result


def control_inputs(s):
    if s["redisMode"] == "external":
        return check_secret(s, "ac-cube-input", CUBE_INPUT)
    values = check_secret(s, "ac-cube-input", ("postgres-password", "s3-access-key", "s3-secret-key"))
    auth = check_secret(s, redis_ha.SECRET, ("password", "sentinel-password"))
    return {**values, "redis-password": auth["password"], "sentinel-password": auth["sentinel-password"]}


def check_redis(s):
    kubectl(s, "rollout", "status", "statefulset/" + redis_ha.NAME, "--timeout=600s")
    # Read only topology. A healthy gateway may still be serving requests from PostgreSQL.
    check = r'''
export REDISCLI_AUTH="$SENTINEL_PASSWORD"
redis-cli -p 26379 SENTINEL CKQUORUM "$MASTER" | grep -q '^OK '
redis-cli -p 26379 --raw SENTINEL get-master-addr-by-name "$MASTER"
export REDISCLI_AUTH="$REDIS_PASSWORD"
redis-cli --raw INFO replication | tr -d '\r' | grep -E '^(role|connected_slaves|master_link_status):'
'''
    for address in s["sentinels"]:
        pod = address.split(".")[0]
        report = kubectl(s, "exec", pod, "-c", "redis", "--", "sh", "-ec", check).splitlines()
        if address == s["sentinels"][0]:
            primary = report[0] if report else ""
            need(primary + ":26379" in s["sentinels"], "未知 Redis 主节点")
        need(report[:2] == [primary, "6379"], "Sentinel 主节点不一致 " + pod)
        expected = ("role:master", "connected_slaves:2") if address == primary + ":26379" else (
            "role:slave", "master_link_status:up")
        need(all(item in report for item in expected), "Redis 复制状态异常 " + pod)
    print("Redis 主节点", primary, "两个从节点在线，三个哨兵一致")


def app_inputs(s, apps):
    for obj in apps:
        if obj["kind"] != "Deployment":
            continue
        pod = obj["spec"]["template"]["spec"]
        for volume in pod["volumes"]:
            if "secret" in volume:
                check_secret(s, volume["secret"]["secretName"], ["tls.crt", "tls.key"])
        for e in pod["containers"][0]["env"]:
            ref = e.get("valueFrom", {}).get("secretKeyRef")
            if not ref or ref.get("optional"):
                continue
            v = check_secret(s, ref["name"], [ref["key"]])[ref["key"]]
            if e["name"] in ("ARES_STATE_KEY", "ARES_RESTIC_SIGNING_KEY"):
                need(re.fullmatch(r"[0-9a-fA-F]{64}", v), "密钥须为 64 位十六进制 " + ref["name"])
            if e["name"] == "ARES_DATABASE_URL":
                u = urlsplit(v)
                need(u.scheme in ("postgres", "postgresql") and u.hostname == s["postgresHost"]
                     and parse_qs(u.query).get("sslmode") == ["verify-full"]
                     and (u.port or 5432) == s["postgresPort"] and u.path == "/aresclaw",
                     "业务数据库地址不匹配 " + ref["name"])
    check_secret(s, "ac-web-upstream-ca", ["ca.crt"])


def online_step(step, s, binary, resources):
    def selected(kind):
        return [r for r in resources if r["kind"] == kind]

    def wait(name):
        print("等待就绪", name, flush=True)
        kubectl(s, "rollout", "status", "deployment/" + name, "--timeout=600s")

    print("Kubernetes", s["context"], s["namespace"], step, flush=True)
    managed = s["redisMode"] == "managed"
    if step == "status":
        from validate import runtime
        if managed:
            check_redis(s)
        for name in REPLICATED:
            wait(name)
        current = json.loads(kubectl(s, "get", "deployment,statefulset,service,networkpolicy,pdb,ingress", "-o", "json"))
        runtime(s, resources, current["items"])
        print(kubectl(s, "get", "pod,svc,ingress,pdb,networkpolicy", "-o", "wide"))
        return
    # Do not import a development namespace or an unrelated Helm release into this profile.
    old = json.loads(kubectl(s, "get", "deployment,statefulset", "-o", "json"))["items"]
    for obj in old:
        meta = obj["metadata"]
        if meta["name"] in (GW, RESTIC, "ac-pg", redis_ha.NAME) or meta["name"].startswith("ac-cube-"):
            need(meta.get("labels", {}).get("aresclaw/production") == "true",
                 "已有其他部署 " + meta["name"] + "，请使用独立生产命名空间")
    if s["pullSecret"]:
        kubectl(s, "get", "secret", s["pullSecret"], "-o", "name")
    if s["caConfigMap"]:
        kubectl(s, "get", "configmap", s["caConfigMap"], "-o", "name")
    if step == "migrate":
        kubectl(s, "get", "configmap", s["caConfigMap"] or "ac-pg-ca", "-o", "name")
        check_secret(s, "ac-pg-migrator", ["password"])
        apply(s, [o for o in selected("ConfigMap") if o["metadata"]["name"].startswith("ac-sql-")])
        job = next(j for j in selected("Job") if j["metadata"]["name"].startswith("ac-migrate-"))
        name = "job/" + job["metadata"]["name"]
        print(name, flush=True)
        kubectl(s, "create", "-f", "-", data=json.dumps(job))
        kubectl(s, "wait", "--for=condition=complete", name, "--timeout=260s")
    elif step == "control":
        d = control_inputs(s)
        check_secret(s, "cube-api-key", ["key"])
        apply(s, selected("NetworkPolicy") + selected("PodDisruptionBudget"))
        # The WebUI upstream needs a DNS record even before the first apps rollout.
        apply(s, [o for o in selected("Service") if o["metadata"]["name"] == GW])
        if managed:
            apply(s, [o for o in resources if o["metadata"]["name"] == redis_ha.NAME
                      and o["kind"] in ("Service", "StatefulSet")])
            check_redis(s)
        helm(s, binary, d, online=True)
    elif step == "apps":
        proxy, gateway = app(s, RESTIC), web(s)
        app_inputs(s, proxy + gateway)
        apply(s, selected("NetworkPolicy") + selected("PodDisruptionBudget"))
        apply(s, proxy)
        wait(RESTIC)
        apply(s, gateway[:-1])
        wait(GW)
        apply(s, gateway[-1:])
    print("完成", step)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("step", choices=["check", "render", "cors", "control", "migrate", "apps", "status"])
    parser.add_argument("--site", type=Path, default=HERE / "site.example.yaml")
    args = parser.parse_args()
    online = args.step not in ("check", "render", "cors")
    s = read_site(args.site, online)
    if args.step == "cors":
        print(json.dumps(archive_cors(s), indent=2))
        return
    with helm_bin() as binary:
        resources = offline(s, binary)
        if args.step == "check":
            print("离线检查通过，共", len(resources), "项，含 Helm hooks 和 Secret，未连接集群。")
        elif args.step == "render":
            print("# 仅供检查。省略 Secret 与 Helm hooks，不能用于部署。")
            yaml.safe_dump_all((o for o in resources if o["kind"] != "Secret"
                                and "helm.sh/hook" not in o["metadata"].get("annotations", {})),
                               sys.stdout, sort_keys=False)
        else:
            online_step(args.step, s, binary, resources)


if __name__ == "__main__":
    try:
        main()
    except (KeyError, TypeError, OSError, ValueError, yaml.YAMLError) as exc:
        sys.exit(str(exc))
