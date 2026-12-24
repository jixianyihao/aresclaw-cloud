#!/usr/bin/env python3
"""AresClaw intranet development installation on existing Kubernetes."""
import argparse
import base64
import getpass
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import subprocess as sp
import sys
import tarfile
import tempfile
from urllib.parse import urlsplit
import yaml
from migrate import script as migration_sql

ROOT = Path(__file__).resolve().parents[1]
HERE = ROOT / "k8s"
SRC = ROOT / "source/aresclaw-cloud/deploy/cubesandbox"
CHART = ROOT / "cube/chart"
MC_IMAGE = "minio:RELEASE.2025-09-07T16-13-09Z"
NODE = {"kubernetes.io/arch": "amd64"}
PORTS = (("master","MASTER_PORT",8089),("ops","OPS_PORT",3010),("minio","S3_PORT",9000))

def require(ok, msg):
    if not ok:
        raise SystemExit(msg)

def read_site(file):
    site = {}
    for line in file.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        require(re.fullmatch(r"[A-Z][A-Z_0-9]*=[\w.\/:@,+-]*",line), "site.env 请用单行 KEY=value，不要引号或 shell 表达式")
        key, val = line.split("=",1)
        require(key not in site, "重复配置 " + key)
        site[key] = val
    for key in ("NS","REGISTRY","CONTEXT","CLUSTER_DOMAIN","CONTROL_IP","COMPUTE_IP","SANDBOX_CIDR","GATEWAY_TAG","PUBLIC_ORIGIN"):
        require(site.get(key), "缺少 " + key)
    require(re.fullmatch(r"[a-z0-9][a-z0-9.-]*(:[0-9]+)?(/[a-z0-9][a-z0-9._-]*)+",site["REGISTRY"]), "REGISTRY 应为 仓库主机[:端口]/项目")
    require(re.search(r"[.:]", site["REGISTRY"].split("/")[0]), "仓库请使用完整域名、IP 或显式端口，避免 Docker 将短名称解析到公网")
    template = site.get("CUBE_TEMPLATE","ac-dsh-warm")
    require(re.fullmatch(r"tpl-[a-zA-Z0-9-]+", template) or (
        re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", template) and not template.startswith(("snap-", "tpl-"))
    ), "CUBE_TEMPLATE 应为已有 tpl- 模板 ID 或合法别名，详见 template/README.md")
    require(0 < int(site.get("ARES_MAX_ARCHIVE_BYTES","104857600")) <= 2147483647, "归档上限必须是有效的正整数字节数")
    require(re.fullmatch(r"[a-z0-9]([-a-z0-9]*[a-z0-9])?",site["NS"]), "命名空间无效")
    net = ipaddress.IPv4Network(site["SANDBOX_CIDR"])
    require(16 <= net.prefixlen <= 24, "SANDBOX_CIDR 需为 /16 到 /24")
    for name in ("CONTROL_IP","COMPUTE_IP"):
        addr = ipaddress.IPv4Address(site[name])
        require(addr not in net and not addr.is_loopback and not addr.is_unspecified, "地址错误或网段冲突 " + name)
    ports = [int(site[key]) for _,key,_ in PORTS]
    require(len(set(ports)) == 3 and all(0 < v < 65536 for v in ports), "检查三个 NodePort")
    v = urlsplit(site["PUBLIC_ORIGIN"])
    require(v.scheme in ("http","https") and v.hostname and not v.username and not v.password, "PUBLIC_ORIGIN URL 无效")
    require(not v.path, "PUBLIC_ORIGIN 不含路径或末尾斜线")
    return site

def call(cmd, data=None, capture=False, **kw):
    return sp.run([str(x) for x in cmd], input=data, text=True, check=True,
                  stdout=sp.PIPE if capture else None, **kw).stdout

def kubectl(*args, **kw):
    return call(["kubectl","--context",S["CONTEXT"],"-n",NS,*args], **kw)

def obj(kind, name, spec, version="v1"):
    return {"apiVersion":version,"kind":kind,"metadata":{"name":name,"namespace":NS},"spec":spec}

def apply(resources):
    for item in resources:
        kubectl("apply","--server-side","--field-manager=aresclaw-intranet","-f","-",data=json.dumps(item))

def secret(name, data):
    return {"apiVersion":"v1","kind":"Secret","metadata":{"name":name,"namespace":NS},
            "data":{k:base64.b64encode(v.encode()).decode() for k,v in data.items()}}

def existing(kind, name):
    return kubectl("get",kind,name,"--ignore-not-found","-o","name",capture=True).strip()

def bootstrap():
    # Only re-use the credentials for this installation. Never replace missing DB credentials under a live PVC.
    if existing("secret","ac-bootstrap"):
        got = json.loads(kubectl("get","secret","ac-bootstrap","-o","json",capture=True))["data"]
        return {k:base64.b64decode(v).decode() for k,v in got.items()}
    for kind,name in (("pvc","db-ac-pg-0"),("statefulset","ac-pg"),("secret","ac-cube-secret"),
                      ("secret","cube-api-key"),("secret","ac-gateway-db"),("secret","ac-archives")):
        require(not existing(kind,name), "已有资源 "+name+"，请检查命名空间或还原原有 ac-bootstrap")
    data = {k:secrets.token_hex(24) for k in ("admin","cube","app","redis","minio","api","archive")}
    kubectl("create","-f","-",data=json.dumps(secret("ac-bootstrap",data)))
    return data

def storage(spec):
    if S.get("STORAGE_CLASS"):
        spec["storageClassName"] = S["STORAGE_CLASS"]

def placement(pod):
    pod["nodeSelector"] = NODE
    pod["automountServiceAccountToken"] = False
    if S.get("PULL_SECRET"):
        pod["imagePullSecrets"] = [{"name":S["PULL_SECRET"]}]

def postgres(d):
    sql = ("CREATE ROLE cube LOGIN PASSWORD '"+d["cube"]+"';\n"
           "CREATE ROLE aresclaw LOGIN PASSWORD '"+d["app"]+"';\n"
           "CREATE DATABASE aresclaw_cube OWNER cube;\n"
           "CREATE DATABASE aresclaw OWNER aresclaw;\n")
    url = "postgresql://aresclaw:"+d["app"]+"@ac-pg:5432/aresclaw"
    service, db = yaml.safe_load_all((SRC/"wsl-postgres.yaml").read_text())
    for item in (service,db):
        item["metadata"].update(name="ac-pg",namespace=NS)
    service["spec"]["selector"]["app"]="ac-pg"
    service["spec"]["clusterIP"]="None"
    db["spec"]["serviceName"]="ac-pg"
    db["spec"]["selector"]["matchLabels"]["app"]="ac-pg"
    template=db["spec"]["template"]
    template["metadata"]["labels"]["app"]="ac-pg"
    pod=template["spec"]
    placement(pod)
    pod["volumes"]=[{"name":"init","secret":{"secretName":"ac-pg-init","items":[{"key":"init.sql","path":"01-databases.sql"}]}}]
    pg=pod["containers"][0]
    pg["image"]=REG+"/postgres:15-alpine"
    pg["env"]=[{"name":"POSTGRES_PASSWORD","valueFrom":{"secretKeyRef":{"name":"ac-pg-init","key":"password"}}},
               {"name":"PGDATA","value":"/var/lib/postgresql/data/pgdata"}]
    pg["readinessProbe"]["exec"]["command"]=["pg_isready","-h","127.0.0.1","-U","postgres","-d","postgres"]
    pg["volumeMounts"].append({"name":"init","mountPath":"/docker-entrypoint-initdb.d","readOnly":True})
    claim=db["spec"]["volumeClaimTemplates"][0]["spec"]
    claim["resources"]["requests"]["storage"]="10Gi"
    storage(claim)
    return [secret("ac-pg-init",{"password":d["admin"],"init.sql":sql}),secret("ac-gateway-db",{"url":url}),
            secret("cube-api-key",{"key":d["api"]}),secret("ac-archives",{"password":d["archive"]}),service,db]

def helm(d, preview):
    import shutil
    with tempfile.TemporaryDirectory() as tmp:
        executable=Path(tmp)/"helm"
        with tarfile.open(ROOT/"assets/helm-linux-amd64.tar.gz") as f:
            with f.extractfile("linux-amd64/helm") as src,executable.open("wb") as dest:
                shutil.copyfileobj(src,dest)
        executable.chmod(0o700)
        vals={"global":{"imageRegistry":"","clusterDomain":S["CLUSTER_DOMAIN"]},
              "persistence":{"storageClassName":S.get("STORAGE_CLASS","")},
              "postgres":{"password":d["cube"]},
              "redis":{"password":d["redis"],"image":{"repository":REG+"/redis"}},
              "minio":{"rootPassword":d["minio"],"image":{"repository":REG+"/minio"}},
              "cubeOps":{"s3":{"nodeEndpoint":"http://"+S["CONTROL_IP"]+":"+S["S3_PORT"]}},
              "images":{}}
        for k,short in (("master","cube-master"),("api","cube-api"),("ops","cube-ops"),
                        ("proxy","cube-proxy"),("templateCenter","cube-templatecenter"),("webui","cube-webui"),
                        ("cubemastercli","cubemastercli"),("kubectl","alpine-k8s")):
            vals["images"][k]={"repository":REG+"/"+short}
        if S.get("PULL_SECRET"):
            vals["imagePullSecrets"]=[{"name":S["PULL_SECRET"]}]
        if (ROOT/"registry-ca.crt").is_file():
            vals["trustedCACerts"]={"enabled":True,"certs":[(ROOT/"registry-ca.crt").read_text()]}
        pr=HERE/"postrender.py"
        env=dict(os.environ, AC_REGISTRY=REG,AC_NAMESPACE=NS,AC_PULL_SECRET=S.get("PULL_SECRET",""))
        cmd=["template"] if preview else ["upgrade","--install","--kube-context",S["CONTEXT"],"--timeout","10m"]
        return call([executable,*cmd,"ac",CHART,"--namespace",NS,"-f",CHART/"values-cn.yaml",
                     "-f",HERE/"values.yaml","-f","-","--post-renderer",pr],
                    data=json.dumps(vals),env=env,capture=preview)

def access():
    return [obj("Service","ac-node-"+component,{"type":"NodePort",
             "selector":{"app.kubernetes.io/name":"cube","app.kubernetes.io/instance":"ac","app.kubernetes.io/component":component},
             "ports":[{"port":port,"targetPort":port,"nodePort":int(S[key])}]}) for component,key,port in PORTS]

def archive_job():
    def var(name, owner, key):
        return {"name":name,"valueFrom":{"secretKeyRef":{"name":owner,"key":key}}}
    pod={"restartPolicy":"Never","containers":[{"name":"init","image":REG+"/"+MC_IMAGE,
          "command":["/bin/sh","-ec",(HERE/"archive-init.sh").read_text()],
          "env":[var("MINIO_USER","ac-cube-secret","minio-root-user"),
                 var("MINIO_PASS","ac-cube-secret","minio-root-password"),
                 var("ARCHIVE_PASS","ac-archives","password")]}]}
    placement(pod)
    return obj("Job","ac-archive-init",{"backoffLimit":4,"template":{"spec":pod}},"batch/v1")

def gateway():
    deploy, service = yaml.safe_load_all((SRC/"gateway.yaml").read_text())
    for item in (deploy,service):
        item["metadata"]["namespace"]=NS
    template=deploy["spec"]["template"]
    template["metadata"]["annotations"]["aresclaw/build"]=S["GATEWAY_TAG"]
    pod=template["spec"]
    placement(pod)
    app=pod["containers"][0]
    app["image"]=REG+"/aresclaw-gateway:"+S["GATEWAY_TAG"]
    app["readinessProbe"]["httpGet"]["path"]="/_ac/health"
    app["volumeMounts"]=[{"name":"store","mountPath":"/srv/data"}]
    env={e["name"]:e for e in app["env"] if e["name"] not in ("MINIMAX_CN_API_KEY","MINIMAX_CN_BASE_URL","DEEPSEEK_API_KEY","DEEPSEEK_BASE_URL")}
    # The lab asset manifest may not match a site-provided DSH plugin bundle.
    env["ARES_WEB_ASSETS"]={"name":"ARES_WEB_ASSETS","value":""}
    for key,value in {"S3_BUCKET":"aresclaw-archives","S3_PREFIX":"aresclaw/v1/","S3_ACCESS_KEY":"ac-archives",
                      "CUBE_TEMPLATE":S.get("CUBE_TEMPLATE","ac-dsh-warm"),
                      "ARES_DSH_PLUGIN_MODE":"1","CUBE_ALLOW_OUT":S.get("DSH_ALLOW_OUT",""),
                      "ARES_BUSINESS_TEMPLATE_CODE":S.get("BUSINESS_TEMPLATE_CODE",""),
                      "ARES_MAX_ARCHIVE_BYTES":S.get("ARES_MAX_ARCHIVE_BYTES","104857600"),
                      "ARES_PUBLIC_ORIGIN":S["PUBLIC_ORIGIN"]}.items():
        env[key]={"name":key,"value":value}
    env["S3_SECRET_KEY"]["valueFrom"]["secretKeyRef"]["name"]="ac-archives"
    env["ARES_STATE_KEY"]={"name":"ARES_STATE_KEY","valueFrom":{"secretKeyRef":{"name":"ac-gateway-state","key":"key"}}}
    bindings=ROOT/"account-templates.json"
    if bindings.is_file():
        pairs=json.loads(bindings.read_text(encoding="utf-8"))
        require(isinstance(pairs,dict) and all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,31}",a)
                and isinstance(c,str) and c.strip() for a,c in pairs.items()), "请检查 account-templates.json")
        env["ARES_ACCOUNT_TEMPLATES"]={"name":"ARES_ACCOUNT_TEMPLATES","value":json.dumps(pairs,separators=(",",":"))}
    ca = ROOT/"gateway-ca.crt"
    if ca.is_file():
        pem=ca.read_text(encoding="ascii")
        require("BEGIN CERTIFICATE" in pem and "PRIVATE KEY" not in pem, "gateway-ca.crt 只允许公有 CA 证书")
        pod["volumes"].append({"name":"gateway-ca","configMap":{"name":"ac-gateway-ca"}})
        app["volumeMounts"].append({"name":"gateway-ca","mountPath":"/srv/ca","readOnly":True})
        env["NODE_EXTRA_CA_CERTS"]={"name":"NODE_EXTRA_CA_CERTS","value":"/srv/ca/ca.crt"}
        template["metadata"]["annotations"]["aresclaw/ca"]=hashlib.sha256(pem.encode()).hexdigest()
    app["env"]=list(env.values())
    spec={"accessModes":["ReadWriteOnce"],"resources":{"requests":{"storage":"2Gi"}}}
    storage(spec)
    resources=[obj("PersistentVolumeClaim","ac-gateway",spec),service,deploy]
    if ca.is_file():
        resources.insert(0,{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"ac-gateway-ca","namespace":NS},"data":{"ca.crt":pem}})
    return resources

def check():
    migration_sql()
    d={k:secrets.token_hex(24) for k in ("admin","cube","app","redis","minio","api","archive")}
    rendered = list(filter(None,yaml.safe_load_all(helm(d,True))))
    objects = rendered + postgres(d) + access() + [archive_job()] + gateway()
    services = {item["metadata"]["name"]:item["spec"] for item in objects if item["kind"]=="Service"}
    pods = [o["spec"]["template"] for o in objects if o["kind"] in {"Deployment","StatefulSet","Job"}]
    for n,spec in services.items():
        sel=spec.get("selector",{})
        require(sel and any(sel.items() <= p["metadata"]["labels"].items() for p in pods if "metadata" in p and "labels" in p["metadata"]), n+" 无匹配 Pod")
    tags={REG+"/"+x.split()[1] for x in (ROOT/"images/tags.txt").read_text().splitlines() if x.strip()}
    tags.add(REG+"/aresclaw-gateway:"+S["GATEWAY_TAG"])
    for p in pods:
        spec=p["spec"]
        for c in spec.get("initContainers",[])+spec["containers"]:
            require(c["image"] in tags, "缺少镜像 "+c["image"])
    for stale in ("desktop-worker3","10.81.0.1:9000","aresclaw-cube-poc","poc-pg","ac-poc-archives","cube_mvp"):
        require(stale not in json.dumps(objects), "遗留部署值 "+stale)
    app=next(o for o in objects if o["kind"]=="Deployment" and o["metadata"]["name"]=="ac-gateway")
    env=app["spec"]["template"]["spec"]["containers"][0]["env"]
    require(not any(e["name"].startswith(("MINIMAX_", "DEEPSEEK_")) for e in env), "DSH 插件模式不可注入模型配置")
    require("ac-cube-webui" in services and "ac-cube-api" in services, "缺少 WebUI 或 CubeAPI")
    print("离线渲染通过，资源 %d 项，Service %d 个。未访问集群。" % (len(objects),len(services)))

def rollout(name):
    kubectl("rollout","status",name,"--timeout=600s")

def migrate():
    kubectl("exec","-i","ac-pg-0","-c","postgres","--","psql","-X","-q",
            "-U","aresclaw","-d","aresclaw","-v","ON_ERROR_STOP=1",data=migration_sql())
    print("业务库迁移和字段核对完成，控制面表结构由 CubeSandbox 自己管理。")

def control():
    credentials=bootstrap()
    apply(postgres(credentials))
    rollout("statefulset/ac-pg")
    migrate()
    helm(credentials,False)
    rollout("statefulset/ac-cube-minio")
    if not existing("job","ac-archive-init"):
        kubectl("create","-f","-",data=json.dumps(archive_job()))
    elif kubectl("get","job","ac-archive-init","-o","jsonpath={.status.conditions[?(@.type=='Failed')].status}",capture=True).strip()=="True":
        raise SystemExit("ac-archive-init 上一次执行失败，请查看 Job 日志并按操作手册处理。")
    kubectl("wait","--for=condition=complete","job/ac-archive-init","--timeout=240s")
    rollout("statefulset/ac-cube-redis")
    for name in ("master","templatecenter","ops","api","proxy","webui"):
        rollout("deployment/ac-cube-"+name)
    kubectl("get","pod,svc","-o","wide")
    print("控制面就绪。首次部署请通过运维页面修改初始密码，确认内网防火墙规则后执行 ports。")

def login():
    # Never invent an account or replace operator-managed credentials.
    if not existing("secret","ac-gateway-state"):
        query="SELECT EXISTS(SELECT FROM ac_paused_sandboxes) OR EXISTS(SELECT FROM ac_sandbox_keys WHERE envd_token LIKE 'v1:%') OR EXISTS(SELECT FROM ac_web_sessions)"
        used=kubectl("exec","ac-pg-0","-c","postgres","--","psql","-XAt","-U","aresclaw","-d","aresclaw","-c",query,capture=True)
        require(used.strip()=="f","请从内网备份还原原有 ac-gateway-state，已有加密状态不能直接更换密钥。")
        kubectl("create","-f","-",data=json.dumps(secret("ac-gateway-state",{"key":secrets.token_hex(32)})))
    if not existing("secret","ac-web-users"):
        require(sys.stdin.isatty(),"请交互执行或预建 ac-web-users")
        user=input("内网网站账号 > ").strip()
        require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}",user),"账号格式错误")
        password=getpass.getpass("该账号的站点密码 > ")
        require(password and password==getpass.getpass("再次输入 > "),"密码为空或不一致")
        salt=secrets.token_bytes(16)
        key=hashlib.scrypt(password.encode(),salt=salt,n=16384,r=8,p=1,dklen=32)
        verifier=user+"=scrypt:"+salt.hex()+":"+key.hex()
        kubectl("create","-f","-",data=json.dumps(secret("ac-web-users",{"accounts":verifier})))

def main():
    global S,NS,REG
    os.umask(0o077)
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("step",choices=["check","control","migrate","ports","gateway","status"])
    p.add_argument("--site",type=Path,default=ROOT/"site.env")
    args=p.parse_args()
    S=read_site(args.site)
    NS,REG=S["NS"],S["REGISTRY"]
    if args.step=="check":
        return check()
    require(".invalid" not in REG and S["CONTEXT"]!="replace-with-kube-context","请配置实际内网仓库和上下文")
    require(not any(S[k].startswith("192.0.2.") for k in ("CONTROL_IP","COMPUTE_IP")), "请配置实际 K8s 和计算节点地址")
    print("Kubernetes",S["CONTEXT"],NS,flush=True)
    if args.step=="status":
        return kubectl("get","deploy,statefulset,pod,pvc,svc,job","-o","wide")
    if args.step=="migrate":
        return migrate()
    if S.get("PULL_SECRET"):
        kubectl("get","secret",S["PULL_SECRET"],"-o","name")
    if args.step=="control":
        check()
        return control()
    if args.step=="ports":
        kubectl("get","svc","ac-cube-master","ac-cube-ops","ac-cube-minio","-o","name")
        apply(access())
        return kubectl("get","svc","ac-node-master","ac-node-ops","ac-node-minio")
    kubectl("get","secret","cube-api-key","ac-gateway-db","ac-archives","-o","name")
    migrate()
    login()
    apply(gateway())
    rollout("deployment/ac-gateway")
    print("网关就绪，可通过 ac-gateway:4318 或内网入口访问。")

if __name__=="__main__":
    try:
        main()
    except sp.CalledProcessError as err:
        sys.exit("命令未完成，退出码 "+str(err.returncode)+"，请检查上一条输出。")
    except (OSError,ValueError,KeyError) as err:
        sys.exit(str(err))
