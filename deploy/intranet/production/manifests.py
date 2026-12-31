"""Namespaced application resources and the production Helm post-renderer."""
import json
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "k8s"))
from cube_webui import webui_aliases

GW = "ac-gateway"
RESTIC = "restic-proxy"
CONTROL_LBS = {"ac-cube-master": 8089, "ac-cube-ops": 3010}
REPLICATED = {f"ac-cube-{n}": 2 for n in ("api", "master", "ops", "templatecenter", "webui", "proxy")}
REPLICATED.update({GW: 3, RESTIC: 2})


def need(ok, message):
    if not ok:
        raise ValueError(message)


def resource(site, kind, name, spec, api="v1"):
    return {"kind": kind, "apiVersion": api,
            "metadata": {"name": name, "namespace": site["namespace"]}, "spec": spec}


def private_lb(site, svc, cidrs):
    # Chart 0.9.1-rc1 only exposes type and port for Master/Ops.
    svc["metadata"].setdefault("annotations", {}).update(site["lbAnnotations"])
    svc["spec"].update(type="LoadBalancer", loadBalancerClass=site["lbClass"],
                       loadBalancerSourceRanges=cidrs, allocateLoadBalancerNodePorts=False,
                       externalTrafficPolicy="Local")


def harden(site, deployment):
    deployment["metadata"].setdefault("labels", {})["aresclaw/production"] = "true"
    spec = deployment["spec"]
    template = spec["template"]
    template["metadata"].setdefault("annotations", {})["aresclaw/config-revision"] = site["configRevision"]
    pod = template["spec"]
    pod["automountServiceAccountToken"] = False
    if site["pullSecret"]:
        pod["imagePullSecrets"] = [{"name": site["pullSecret"]}]
    for c in pod.get("initContainers", []) + pod["containers"]:
        need(c["image"].startswith(site["registry"] + "/"), "未映射到内网的镜像")
        security = c.setdefault("securityContext", {})
        if c["name"] == "cube-templatecenter":
            # Only layer-stream builds are supported here.
            security["privileged"] = False
        need(not security.get("privileged"), "发现特权容器")
        security["allowPrivilegeEscalation"] = False
        if site["caConfigMap"] and c["name"] in ("cube-master", "cube-ops"):
            # Chart trustedCACerts is scoped to TemplateCenter.
            pod.setdefault("volumes", []).append({"name": "ac-ca", "configMap": {"name": site["caConfigMap"]}})
            c.setdefault("volumeMounts", []).append({"name": "ac-ca", "mountPath": "/etc/ac-ca", "readOnly": True})
            c.setdefault("env", []).append({"name": "SSL_CERT_FILE", "value": "/etc/ac-ca/ca.crt"})
    if deployment["metadata"]["name"] in REPLICATED:
        spec["strategy"] = {"type": "RollingUpdate", "rollingUpdate": {"maxUnavailable": 0, "maxSurge": 1}}
        pod["topologySpreadConstraints"] = [{
            "maxSkew": 1, "minDomains": 2, "topologyKey": "kubernetes.io/hostname",
            "nodeTaintsPolicy": "Honor",
            "whenUnsatisfiable": "DoNotSchedule", "labelSelector": spec["selector"]}]


def postrender(site, docs):
    for obj in webui_aliases(docs):
        kind, meta = obj["kind"], obj["metadata"]
        need(kind in {"Secret", "ConfigMap", "Service", "Deployment", "ServiceAccount",
                      "Job", "Role", "RoleBinding"}, "意外的 Chart 资源 " + kind)
        need(meta.setdefault("namespace", site["namespace"]) == site["namespace"], "Chart 跨命名空间")
        if kind == "Deployment":
            harden(site, obj)
        if kind == "Service":
            if meta["name"] in CONTROL_LBS:
                private_lb(site, obj, site["computeCidrs"] + site["podCidrs"])
            else:
                need(obj["spec"].get("type", "ClusterIP") == "ClusterIP", "意外的外部 Service")
        yield obj


def ref(name, key):
    return {"secretKeyRef": {"name": name, "key": key}}


def s3_flag(site, key):
    return site.get(key) or ("1" if site.get("s3Compat", "standard") == "standard" else "0")


def app(site, name):
    gateway = name == GW
    port, health = (4318, "/_ac/health") if gateway else (8443, "/healthz")
    tls_secret = "ac-web-tls" if gateway else "ac-restic-tls"
    store = "ac-archives" if gateway else "ac-restic-store"
    labels = {"app": name}
    s3_compat = site.get("s3Compat", "standard")
    s3_presign = site.get("s3Presign", True)
    env = {
        "ARES_DATABASE_URL": ref("ac-gateway-db" if gateway else "ac-restic-db", "url"),
        "ARES_TLS_CERT": "/srv/tls/tls.crt", "ARES_TLS_KEY": "/srv/tls/tls.key",
        "ARES_RESTIC_SIGNING_KEY": ref("ac-restic-signing", "key"),
        "S3_ACCESS_KEY": ref(store, "access-key"), "S3_SECRET_KEY": ref(store, "secret-key"),
        "S3_BUCKET": site["buckets"]["archives" if gateway else "restic"],
        "S3_ENDPOINT": site["s3Endpoint"], "S3_REGION": site["s3Region"],
        "S3_PREFIX": "aresclaw/v1/" if gateway else "restic/v1/", "S3_FORCE_PATH_STYLE": "true",
        "ARES_S3_COMPAT": s3_compat,
        "ARES_S3_CONDITIONAL_PUT": s3_flag(site, "s3ConditionalPut")}
    if gateway:
        s3 = urlsplit(site.get("s3PresignEndpoint") or site["s3Endpoint"])
        allow = [*site["allowOut"], site["resticHost"] + ":443:tcp"]
        if s3_presign:
            allow.append(f"{s3.hostname}:{s3.port or 443}:tcp")
        accounts_ref = ref("ac-web-users", "accounts")
        if site["oauth"] and site.get("oauthUserClaim"):
            accounts_ref["secretKeyRef"]["optional"] = True
        admin_ref = ref("ac-admin-token", "token")
        if not site.get("adminToken"):
            admin_ref["secretKeyRef"]["optional"] = True
        env.update(
            ARES_MODE="cubesandbox", ARES_HOST="0.0.0.0", ARES_PORT=str(port),
            ARES_PUBLIC_ORIGIN="https://" + site["publicHost"], ARES_STORAGE_MODE="s3",
            ARES_S3_PRESIGN="1" if s3_presign else "0",
            ARES_S3_CHECKSUMS=s3_flag(site, "s3Checksums"),
            ARES_DATA_DIR="/srv/data", ARES_DSH_PLUGIN_MODE="1", ARES_DISABLE_DEV_ACCOUNTS="1",
            ARES_MULTI_REPLICA="1",
            ARES_LOG_LEVEL=site.get("logLevel", "info"),
            ARES_ADMIN_TOKEN=admin_ref,
            ARES_REDIS_MASTER_NAME=site["redisMaster"],
            ARES_REDIS_SENTINEL_NODES=",".join(site["sentinels"]),
            ARES_REDIS_PASSWORD=ref("ac-gateway-redis", "password"),
            ARES_REDIS_SENTINEL_PASSWORD=ref("ac-gateway-redis", "sentinel-password"),
            ARES_STATE_KEY=ref("ac-gateway-state", "key"), ARES_ACCOUNTS=accounts_ref,
            ARES_RESTIC_PROXY_URL="https://" + site["resticHost"], ARES_RESTIC_TOKEN_TTL_SECONDS="900",
            RESTIC_PASSWORD=ref("ac-restic-repository", "password"),
            ARES_RESTORE_CONCURRENCY="12", ARES_RENEW_INTERVAL_MS="60000",
            ARES_SYNC_INTERVAL_MS="45000", ARES_SANDBOX_TTL_MS="360000",
            ARES_BUSINESS_TEMPLATE_CODE=site["businessTemplateCode"],
            ARES_ACCOUNT_TEMPLATES=json.dumps(site["accountTemplates"], separators=(",", ":")),
            CUBE_API_URL="http://ac-cube-api:3000", CUBE_PROXY_URL="http://ac-cube-proxy",
            CUBE_OPS_URL="http://ac-cube-ops:3010",
            CUBE_SANDBOX_DOMAIN=site["sandboxDomain"],
            CUBE_API_KEY=ref("cube-api-key", "key"), CUBE_TEMPLATE=site["interactiveTemplate"],
            CUBE_ALLOW_OUT=",".join(dict.fromkeys(allow)))
        if s3_presign:
            env["ARES_S3_PRESIGN_ENDPOINT"] = site.get("s3PresignEndpoint") or site["s3Endpoint"]
        if site["redisMode"] == "external":
            for key in ("ARES_REDIS_PASSWORD", "ARES_REDIS_SENTINEL_PASSWORD"):
                env[key]["secretKeyRef"]["optional"] = True
        if site["oauth"]:
            dynamic_claim = bool(site.get("oauthUserClaim"))
            if dynamic_claim:
                env["ARES_WEB_OAUTH_USER_CLAIM"] = site["oauthUserClaim"]
            for key in ("issuer", "client-id", "client-secret", "users", "scope"):
                src = ref("ac-web-oauth", key)
                if key == "scope" or (key == "users" and dynamic_claim):
                    src["secretKeyRef"]["optional"] = True
                env["ARES_WEB_OAUTH_" + key.upper().replace("-", "_")] = src
    else:
        env.update(ARES_RESTIC_PROXY_PORT=str(port))

    volumes = [{"name": "tls", "secret": {"secretName": tls_secret, "defaultMode": 0o440}},
               {"name": "tmp", "emptyDir": {}}, {"name": "data", "emptyDir": {}}]
    mounts = [{"name": "tls", "mountPath": "/srv/tls", "readOnly": True},
              {"name": "tmp", "mountPath": "/tmp"}, {"name": "data", "mountPath": "/srv/data"}]
    if site["caConfigMap"]:
        volumes.append({"name": "ca", "configMap": {"name": site["caConfigMap"]}})
        mounts.append({"name": "ca", "mountPath": "/srv/ca", "readOnly": True})
        env["NODE_EXTRA_CA_CERTS"] = "/srv/ca/ca.crt"

    def probe(path):
        return {"httpGet": {"scheme": "HTTPS", "port": "https", "path": path},
                "periodSeconds": 5, "timeoutSeconds": 3, "failureThreshold": 3}

    container = {
        "name": "gateway" if gateway else "restic-proxy",
        "image": site["registry"] + "/aresclaw-gateway:" + site["gatewayTag"],
        "command": ["node", "dist/index.js" if gateway else "dist/backup-proxy/index.js"],
        "ports": [{"name": "https", "containerPort": port}],
        "env": [{"name": k, "valueFrom" if isinstance(v, dict) else "value": v} for k, v in env.items()],
        "volumeMounts": mounts, "securityContext": {"capabilities": {"drop": ["ALL"]},
                                                  "readOnlyRootFilesystem": True},
        "resources": {"requests": {"cpu": "250m", "memory": "512Mi"}},
        # Serve stragglers while the Ingress and private LB remove the terminating endpoint.
        "lifecycle": {"preStop": {"exec": {"command": ["sleep", "10"]}}},
        "startupProbe": {**probe(health), "failureThreshold": 36},
        "readinessProbe": probe("/_ac/ready" if gateway else health),
        "livenessProbe": {**probe(health), "failureThreshold": 6}}
    pod = {"nodeSelector": {"kubernetes.io/arch": "amd64"}, "terminationGracePeriodSeconds": 130,
           "securityContext": {"runAsNonRoot": True, "runAsUser": 1000, "runAsGroup": 1000,
                               "fsGroup": 1000, "seccompProfile": {"type": "RuntimeDefault"}},
           "volumes": volumes, "containers": [container]}
    deployment = resource(site, "Deployment", name, {
        "replicas": REPLICATED[name], "minReadySeconds": 5, "selector": {"matchLabels": labels},
        "template": {"metadata": {"labels": labels}, "spec": pod}}, "apps/v1")
    harden(site, deployment)
    svc = resource(site, "Service", name, {"selector": labels, "ports": [
        {"name": "https", "port": port if gateway else 443, "targetPort": "https"}]})
    if gateway:
        container["ports"].append({"name": "cube-webui", "containerPort": 4319})
        svc["spec"]["ports"].append({"name": "cube-webui", "port": 4319, "targetPort": "cube-webui"})
    else:
        private_lb(site, svc, site["computeCidrs"])
    return [svc, deployment]


def web(site):
    host = site["publicHost"]
    hosts = [host]
    rules = [{"host": h, "http": {"paths": [{"path": "/", "pathType": "Prefix",
        "backend": {"service": {"name": GW, "port": {"number": 4318}}}}]}} for h in hosts]
    ingress = resource(site, "Ingress", GW, {
        "ingressClassName": site["ingressClass"],
        "tls": [{"hosts": hosts, "secretName": "ac-web-tls"}],
        "rules": rules}, "networking.k8s.io/v1")
    options = {"backend-protocol": "HTTPS", "ssl-redirect": "true", "proxy-read-timeout": "3600",
               "proxy-send-timeout": "3600", "proxy-buffering": "off", "proxy-request-buffering": "off",
               "proxy-body-size": "100m", "proxy-ssl-server-name": "on", "proxy-ssl-name": host,
               "proxy-ssl-secret": site["namespace"] + "/ac-web-upstream-ca", "proxy-ssl-verify": "on"}
    ingress["metadata"]["annotations"] = {"nginx.ingress.kubernetes.io/" + k: v for k, v in options.items()}
    return [*app(site, GW), ingress]


def protections(site, objects):
    selectors = {}
    for obj in objects:
        name = obj["metadata"]["name"]
        if obj["kind"] == "Deployment" and name in REPLICATED:
            selector = obj["spec"]["selector"]
            selectors[name] = selector
            yield resource(site, "PodDisruptionBudget", name, {
                "minAvailable": REPLICATED[name] - 1, "selector": selector}, "policy/v1")
    need(selectors.keys() == REPLICATED.keys(), "缺少预期多副本组件")

    def pods(name):
        return {"podSelector": selectors[name]}

    def rule(sources, port):
        return {"from": sources, "ports": [{"protocol": "TCP", "port": port}]}

    nodes = [{"ipBlock": {"cidr": c}} for c in site["computeCidrs"]]
    ingress = {"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": site["ingressNamespace"]}},
               "podSelector": {"matchLabels": site["ingressLabels"]}}
    cube = {"podSelector": {"matchLabels": {
        "app.kubernetes.io/instance": "ac", "app.kubernetes.io/name": "cube"}}}
    rules = {
        GW: [rule([ingress], 4318), rule([pods("ac-cube-webui")], 4319)],
        RESTIC: [rule(nodes, 8443)],
        "ac-cube-api": [rule([pods(GW)], 3000)],
        "ac-cube-proxy": [rule([pods(GW)], 80), rule([pods("ac-cube-master")], 8082)],
        "ac-cube-templatecenter": [rule([pods("ac-cube-master")], "templatecenter")],
        "ac-cube-webui": [],  # kubectl port-forward only
    }
    for lb, port in CONTROL_LBS.items():
        rules[lb] = [rule([*nodes, cube], port)]
    rules["ac-cube-ops"].append(rule([pods(GW)], 3010))
    for name, allow in rules.items():
        yield resource(site, "NetworkPolicy", name, {
            **pods(name), "policyTypes": ["Ingress"], "ingress": allow}, "networking.k8s.io/v1")


if __name__ == "__main__":
    try:
        yaml.safe_dump_all(postrender(json.loads(os.environ["AC_PRODUCTION_SITE"]), yaml.safe_load_all(sys.stdin)),
                           sys.stdout, sort_keys=False)
    except (ValueError, KeyError, yaml.YAMLError):
        sys.exit("无法安全处理 Chart，已停止")
