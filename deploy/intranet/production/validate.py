"""Fail closed on unexpected upstream output, unsafe exposure, or live drift."""
import json
from pathlib import Path

import yaml

import redis_ha
from manifests import CONTROL_LBS, GW, REPLICATED, RESTIC, need


def index(objects, kind):
    return {obj["metadata"]["name"]: obj for obj in objects if obj["kind"] == kind}


def env_values(container):
    return {e["name"]: e.get("valueFrom", e.get("value", "")) for e in container.get("env", [])}


def port_bindings(spec):
    # Kubernetes defaults protocol and targetPort and may reorder port lists.
    return {(p.get("name", ""), p.get("protocol", "TCP"), p.get("port", p.get("containerPort")),
             p.get("targetPort", p.get("port"))) for p in spec.get("ports", [])}


def validate(s, objects, dummy):
    deployments = index(objects, "Deployment")
    services = index(objects, "Service")
    policies = index(objects, "NetworkPolicy")
    secrets = index(objects, "Secret")
    pdbs = index(objects, "PodDisruptionBudget")
    visible = json.dumps([o for o in objects if o["kind"] != "Secret"])
    need(not any(v in visible for v in dummy.values()), "凭据出现在非 Secret 资源")
    need(not any(old in visible for old in ("cube_mvp", "ac-pg-0", "ac-cube-minio:")),
         "残留开发环境配置")
    stateful = index(objects, "StatefulSet")
    managed = {redis_ha.NAME} if s["redisMode"] == "managed" else set()
    need(set(stateful) == managed and not index(objects, "PersistentVolumeClaim"),
         "仅允许自建模式使用 Redis 高可用 StatefulSet")
    if managed:
        name = redis_ha.NAME
        spec = stateful[name]["spec"]
        need(spec["replicas"] == 3 and spec["serviceName"] == name and
             spec["selector"] == policies[name]["spec"]["podSelector"] == pdbs[name]["spec"]["selector"]
             and pdbs[name]["spec"]["minAvailable"] == 2 and services[name]["spec"]["clusterIP"] == "None"
             and services[name]["spec"]["publishNotReadyAddresses"]
             and s["sentinels"] == redis_ha.sentinel_nodes(s), "自建 Redis Sentinel 拓扑不匹配")
    need(set(deployments) == set(REPLICATED) | {"ac-cube-cubemastercli"}, "控制面组件不匹配")
    inventory = Path(__file__).resolve().parents[1] / "images/inventory.json"
    images = {s["registry"] + "/" + tag for tag in json.loads(inventory.read_text())}
    images.add(s["registry"] + "/aresclaw-gateway:" + s["gatewayTag"])
    for obj in objects:
        need(obj["metadata"].get("namespace", s["namespace"]) == s["namespace"], "跨命名空间资源")
        if obj["kind"] in ("Deployment", "Job", "StatefulSet"):
            pod = obj["spec"]["template"]["spec"]
            need(not pod.get("nodeName") and "kubernetes.io/hostname" not in pod.get("nodeSelector", {}),
                 "工作负载不能绑定到固定节点")
            for c in pod.get("initContainers", []) + pod["containers"]:
                need(c["image"] in images, "未锁定的镜像 " + c["image"])
    for name, replicas in REPLICATED.items():
        spec = deployments[name]["spec"]
        need(spec["replicas"] == replicas and spec["strategy"]["rollingUpdate"]["maxUnavailable"] == 0,
             "副本或滚动策略有误 " + name)
        need(pdbs[name]["spec"]["minAvailable"] == replicas - 1
             and pdbs[name]["spec"]["selector"] == spec["selector"], "PDB 错误 " + name)
        need(policies[name]["spec"]["podSelector"] == spec["selector"], "策略未匹配负载 " + name)
        need(not spec["template"]["spec"]["automountServiceAccountToken"], "Pod 自动挂载 Token " + name)
    for name, svc in services.items():
        spec = svc["spec"]
        pod = (stateful if name in managed else deployments)[name]["spec"]["template"]
        need(spec["selector"] and spec["selector"].items() <= pod["metadata"]["labels"].items(),
             "Service 选择器有误 " + name)
        ports = {p["name"] for c in pod["spec"]["containers"] for p in c.get("ports", [])}
        for port in spec["ports"]:
            dest = port["targetPort"]
            need((isinstance(dest, int) or dest in ports) and "nodePort" not in port, "Service 端口有误 " + name)
        if name in CONTROL_LBS or name == RESTIC:
            cidrs = s["computeCidrs"] + (s["podCidrs"] if name != RESTIC else [])
            need(spec["type"] == "LoadBalancer" and spec["loadBalancerClass"] == s["lbClass"]
                 and spec["loadBalancerSourceRanges"] == cidrs and not spec["allocateLoadBalancerNodePorts"]
                 and spec["externalTrafficPolicy"] == "Local", "LB 限源有误 " + name)
        else:
            need(spec.get("type", "ClusterIP") == "ClusterIP", "意外暴露 Service " + name)
    need(set(services) == set(REPLICATED) | managed, "缺少核心 Service 或存在多余服务")
    ingress = index(objects, "Ingress")
    need(set(ingress) == {GW} and ingress[GW]["spec"]["tls"][0]["hosts"] == [s["publicHost"]],
         "仅允许网关 HTTPS 入口")

    def env(name):
        c = deployments[name]["spec"]["template"]["spec"]["containers"][0]
        return env_values(c)

    master_names = ("ac-cube-master", "ac-cube-templatecenter")
    for name in master_names:
        conf = yaml.safe_load(secrets[name + "-config"]["stringData"]["conf.yaml"])
        db = conf["instance_db_config"]
        need(db["driver"] == "postgres" and db["db_name"] == "aresclaw_cube"
             and db["addr"] == f'{s["postgresHost"]}:{s["postgresPort"]}', "控制库不匹配 " + name)
        for key in (("redis", "redis_read", "redis_write") if name == "ac-cube-templatecenter" else ("redis",)):
            redis = conf[key]
            need(redis["master_name"] == s["redisMaster"] and redis["sentinel_nodes"] == ",".join(s["sentinels"])
                 and not redis["nodes"] and redis["db_no"] == 0 and redis["password"] == dummy["redis-password"]
                 and redis["sentinel_password"] == dummy["sentinel-password"], "Sentinel 配置错误 " + name + "/" + key)
        need(env(name)["CUBE_S3_ENDPOINT"] == s["s3Endpoint"]
             and env(name)["CUBE_S3_BUCKET"] == s["buckets"]["artifacts"], "未启用共享 S3 " + name)
    for name, prefix in (("ac-cube-ops", "REDIS_"), ("ac-cube-proxy", "REDIS_"),
                         ("ac-cube-proxy", "CUBE_PROXY_REGISTRY_REDIS_")):
        need(env(name)[prefix + "MASTER_NAME"] == s["redisMaster"] and
             env(name)[prefix + "SENTINEL_NODES"] == ",".join(s["sentinels"]), "Sentinel 未生效 " + name)
    need(env("ac-cube-ops")["CUBE_OPS_S3_BUCKET"] == s["buckets"]["ops"], "Ops 未使用独立桶")
    gateway, proxy = env(GW), env(RESTIC)
    s3_presign = s.get("s3Presign", True)
    if s3_presign:
        need(gateway["ARES_S3_PRESIGN_ENDPOINT"] == (s.get("s3PresignEndpoint") or s["s3Endpoint"])
             and gateway["ARES_S3_PRESIGN"] == "1", "浏览器预签名地址配置错误")
    else:
        need(gateway["ARES_S3_PRESIGN"] == "0" and "ARES_S3_PRESIGN_ENDPOINT" not in gateway,
             "禁用预签名时不应注入 ARES_S3_PRESIGN_ENDPOINT")
    need(gateway["S3_ENDPOINT"] == proxy["S3_ENDPOINT"] == s["s3Endpoint"]
         and gateway["ARES_S3_COMPAT"] == proxy["ARES_S3_COMPAT"] == s.get("s3Compat", "standard")
         and "ARES_S3_PRESIGN_ENDPOINT" not in proxy, "内部 S3 地址或兼容模式配置错误")
    need(gateway["CUBE_API_KEY"] == env("ac-cube-api")["CUBE_API_KEY"] ==
         {"secretKeyRef": {"name": "cube-api-key", "key": "key"}}, "API key 不匹配")
    need(gateway["ARES_DSH_PLUGIN_MODE"] == "1" and not any(
         key.startswith(("MINIMAX_", "DEEPSEEK_", "ARES_AUTO_LOGIN")) for key in gateway), "网关插件配置有误")
    need(gateway["ARES_RESTIC_SIGNING_KEY"] == proxy["ARES_RESTIC_SIGNING_KEY"] and
         "RESTIC_PASSWORD" not in proxy and "CUBE_API_KEY" not in proxy, "备份代理收到多余权限")
    need(gateway["ARES_MULTI_REPLICA"] == "1"
         and gateway["ARES_REDIS_MASTER_NAME"] == s["redisMaster"]
         and gateway["ARES_REDIS_SENTINEL_NODES"] == ",".join(s["sentinels"])
         and "ARES_GATEWAY_HEADLESS" not in gateway and "ARES_GATEWAY_POD_IP" not in gateway,
         "无状态多副本网关 Redis Sentinel 配置有误")


def runtime(s, expected, current):
    for kind in ("Deployment", "StatefulSet", "NetworkPolicy", "PodDisruptionBudget", "Service", "Ingress"):
        live = index(current, kind)
        for name, obj in index(expected, kind).items():
            need(name in live, "缺少 " + kind + "/" + name)
            actual = live[name]["spec"]
            wanted = obj["spec"]
            if kind in ("Deployment", "StatefulSet"):
                count = "readyReplicas" if kind == "StatefulSet" else "availableReplicas"
                need(live[name].get("status", {}).get(count, 0) >= wanted["replicas"]
                     and actual["replicas"] == wanted["replicas"], "可用副本数不足 " + name)
                template = actual["template"]
                if name in (GW, RESTIC):
                    revision = template["metadata"].get("annotations", {}).get("aresclaw/config-revision")
                    need(revision == s["configRevision"], "配置版本漂移 " + name)
                    need(template["spec"].get("terminationGracePeriodSeconds") ==
                         wanted["template"]["spec"]["terminationGracePeriodSeconds"], "退出宽限时间漂移 " + name)
                containers = {c["name"]: c for c in template["spec"]["containers"]}
                for c in wanted["template"]["spec"]["containers"]:
                    running = containers.get(c["name"], {})
                    need(running.get("image") == c["image"], "镜像漂移 " + name)
                    if name in (GW, RESTIC):
                        need(running.get("lifecycle", {}).get("preStop") == c["lifecycle"]["preStop"],
                             "摘流配置漂移 " + name)
                    if name in (GW, RESTIC, redis_ha.NAME):
                        need(running.get("command") == c["command"] and
                             port_bindings(running) == port_bindings(c) and
                             env_values(c).items() <= env_values(running).items(), "应用配置漂移 " + name)
            elif kind == "Service":
                if name == redis_ha.NAME:
                    need(actual.get("clusterIP") == "None" and actual.get("publishNotReadyAddresses"),
                         "Redis 无头服务配置漂移")
                need(actual.get("selector") == wanted["selector"] and
                     actual.get("type", "ClusterIP") == wanted.get("type", "ClusterIP") and
                     port_bindings(actual) == port_bindings(wanted) and
                     not any("nodePort" in port for port in actual["ports"]), "服务暴露漂移 " + name)
                if actual.get("type") == "LoadBalancer":
                    need(actual.get("loadBalancerClass") == s["lbClass"]
                         and actual.get("externalTrafficPolicy") == wanted["externalTrafficPolicy"]
                         and set(actual.get("loadBalancerSourceRanges", [])) == set(wanted["loadBalancerSourceRanges"])
                         and actual.get("allocateLoadBalancerNodePorts") is False
                         and live[name].get("status", {}).get("loadBalancer", {}).get("ingress"),
                         "LB 未分配或限源漂移 " + name)
            elif kind == "Ingress":
                need(all(actual.get(k) == wanted.get(k) for k in ("ingressClassName", "rules", "tls", "defaultBackend")) and
                     obj["metadata"]["annotations"].items() <= live[name]["metadata"].get("annotations", {}).items(),
                     "Ingress 配置漂移")
            else:
                # Kubernetes may omit an empty ingress array during round-trip.
                if kind == "NetworkPolicy":
                    actual.setdefault("ingress", [])
                need(wanted.items() <= actual.items(), "隔离或可用性策略漂移 " + name)
