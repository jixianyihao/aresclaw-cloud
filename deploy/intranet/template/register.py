#!/usr/bin/env python3
"""Register the internal DSH image through CubeAPI v0.9.1-rc1. No admin listener is exposed."""
import argparse
import base64
from contextlib import contextmanager
from getpass import getpass
from http.client import HTTPConnection, HTTPException
import json
import os
import re
import select
import subprocess
import sys
import time

ALIAS = "ac-dsh-warm"
POOLS = {"interactive": "dsh-interactive", "standard": "dsh-standard", "sdk-batch": "dsh-sdk"}
POOL_GROUPS = {"interactive": "interactive", "standard": "interactive", "sdk-batch": "sdk-batch"}
POOL_IMAGES = {"interactive": "ac-dsh-warm", "standard": "ac-dsh-standard", "sdk-batch": "ac-dsh-warm"}


def image_for_pool(registry, tag, pool=None, image_name=None):
    repo = image_name or POOL_IMAGES.get(pool, "ac-dsh-warm")
    return registry.rstrip("/") + "/" + repo + ":" + tag


@contextmanager
def forward(k):
    command = k + ["port-forward", "--address=127.0.0.1", "service/ac-cube-api", ":3000"]
    with subprocess.Popen(command, stdout=subprocess.PIPE) as process:
        try:
            # kubectl requests a free local port and reports the address on stdout.
            readable, _, _ = select.select([process.stdout], [], [], 45)
            line = process.stdout.readline() if readable else b""
            match = re.search(rb"Forwarding from 127\.0\.0\.1:(\d+) ->", line)
            if not match:
                raise SystemExit("无法建立到 ac-cube-api 的端口转发，请检查 kubectl、RBAC 和 Pod 状态。")
            yield int(match[1])
        finally:
            if process.poll() is None:
                process.terminate()


def request(port, key, path, payload=None, method=None):
    connection = HTTPConnection("127.0.0.1", port, timeout=45)
    try:
        body = None if payload is None else json.dumps(payload).encode()
        headers = {"X-API-Key": key, "Content-Type": "application/json"}
        connection.request(method or ("GET" if body is None else "POST"), path, body=body, headers=headers)
        reply = connection.getresponse()
        if reply.status == 404 and path.startswith("/templates/aliases/"):
            return None
        if reply.status not in (200, 201, 202):
            raise SystemExit(f"CubeAPI {path} HTTP {reply.status}，请核对版本、权限和模板任务。")
        return json.load(reply)
    finally:
        connection.close()


def template_path(template_id):
    if not re.fullmatch(r"tpl-[a-zA-Z0-9-]+", template_id):
        raise SystemExit("CubeAPI 模板 ID 不正确。")
    return "/templates/" + template_id


def addresses(replicas):
    return {r[k] for r in replicas for k in ("node_id", "node_ip") if r.get(k)}


def ready_nodes(detail):
    replicas = detail.get("replicas", [])
    if (detail["status"].upper() != "READY" or not replicas or
            any(r["status"].upper() != "READY" or not r.get("node_id") for r in replicas)):
        raise SystemExit("目标模板或其节点副本尚未全部 READY。")
    return {r["node_id"] for r in replicas}


def check_pool(call, pool, nodes):
    group = POOL_GROUPS[pool]
    for key, alias in POOLS.items():
        if POOL_GROUPS[key] == group:
            continue
        peer = call("/templates/aliases/" + alias)
        if peer:
            peer_detail = call(template_path(peer["templateID"]))
            if not peer_detail.get("replicas") or addresses(peer_detail["replicas"]).intersection(nodes):
                raise SystemExit(f"无法确认与 {alias} 节点隔离，请核对另一池副本。")


def move_alias(call, pool, source, target):
    """CubeMaster transfers an alias atomically. The PUT has no compare-and-set."""
    old_path, new_path = template_path(source), template_path(target)
    alias = POOLS[pool]
    alias_path = "/templates/aliases/" + alias
    if source == target:
        raise SystemExit("新旧模板 ID 相同。")
    current, candidate = call(old_path), call(new_path)
    if ready_nodes(current) != ready_nodes(candidate):
        raise SystemExit("新旧模板覆盖的节点不同，请先补齐同一池副本。")
    if any(not name.startswith(alias + "-") for name in candidate.get("aliases", [])):
        raise SystemExit("目标模板已有其他用途的别名。")
    check_pool(call, pool, addresses(candidate["replicas"]))
    if (call(alias_path) or {}).get("templateID") != source:
        raise SystemExit("现有别名与 --move-from 不符，未执行切换。")
    call(new_path + "/alias", {"alias": alias}, "PUT")
    if (call(alias_path) or {}).get("templateID") != target:
        raise SystemExit("切换后别名校验失败，请立即核对 CubeOps。")
    print(f"{alias} 已由 {source} 移至 {target}，回退参数 --move-from {target} --target {source}")


def register(call, image, private, name=ALIAS, *, pool=None, nodes=(), redo=False):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", name) or name.startswith(("tpl-", "snap-")):
        raise SystemExit("新模板别名须为 1 到 64 位小写字母、数字或连字符，以字母或数字开头，不能用 tpl- 或 snap- 前缀。已有模板 ID 可跳过注册。")
    if pool and name != POOLS[pool] and not name.startswith(POOLS[pool] + "-"):
        raise SystemExit("灰度别名须以对应池的正式别名加连字符开头。")
    reserved = any(name == alias or name.startswith(alias + "-") for alias in POOLS.values())
    if not pool and (nodes or redo or reserved):
        raise SystemExit("按池操作请指定 --pool 和 --node。")
    if pool:
        if not nodes or len(set(nodes)) != len(nodes) or any(
                not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", node) for node in nodes):
            raise SystemExit("请使用 --node 指定当前池的节点 ID 或 IPv4 地址，不可重复。")
        check_pool(call, pool, nodes)
    alias_path = "/templates/aliases/" + name
    existing = call(alias_path)
    previous_nodes = set()
    job_id = None
    if redo:
        if existing is None:
            raise SystemExit("别名未注册，不能向新节点分发。")
        template_id = existing["templateID"]
        path = template_path(template_id)
        current = call(path)
        previous_nodes = ready_nodes(current)
        check_pool(call, pool, addresses(current["replicas"]))
        new_nodes = sorted(set(nodes) - addresses(current["replicas"]))
        if new_nodes:
            # CubeAPI forwards redo fields verbatim to CubeMaster (snake_case).
            job_id = call(path, {"distribution_scope": new_nodes})["jobID"]
            print("模板分发任务", job_id, flush=True)
    elif existing is not None:
        template_id = existing["templateID"]
        print(f"{name} 已存在，保留现有模板并检查状态。更新镜像请使用新模板别名。")
    else:
        spec = dict(image=image, name=name, backend="xfs", cpu=2000, memory=4096,
                    exposedPorts=[49983, 3081], probePort=49983, probePath="/health",
                    writableLayerSize="4G", allowInternetAccess=False)
        if pool:
            spec.update(nodes=list(nodes), cpu=1000, memory=2048, maxCpu=8000, maxMemory=8192,
                        lifecycle={"preStop": {"exec": {"command": ["/usr/local/bin/ac-backupd", "flush"]}}})
        if private:
            if not sys.stdin.isatty():
                raise SystemExit("--private 请在交互终端运行。")
            spec["registryUsername"] = input("模板镜像仓库只读用户名 > ").strip()
            spec["registryPassword"] = getpass("模板镜像仓库只读密码 > ")
            if not spec["registryUsername"] or not spec["registryPassword"]:
                raise SystemExit("仓库凭据不完整。")
        job = call("/templates", spec)
        template_id = job["templateID"]
        job_id = job["jobID"]
        print("模板构建任务", job_id, flush=True)
    path = template_path(template_id)
    print("模板", template_id, flush=True)
    until = time.monotonic() + 1800
    previous = None
    while time.monotonic() < until:
        detail = call(path)
        state = detail["status"].upper()
        if state != previous:
            print("模板状态", state, flush=True)
            previous = state
        if state == "READY":
            if pool:
                replicas = detail.get("replicas", [])
                if redo and job_id and detail.get("jobID") != job_id:
                    time.sleep(5)
                    continue
                ready = ready_nodes(detail)
                if not set(nodes) <= addresses(replicas) or not previous_nodes <= ready:
                    raise SystemExit("模板节点与指定范围不一致，请核对副本。扩容用 --redo。")
                outside = [r for r in replicas if r["node_id"] not in previous_nodes
                           and r["node_id"] not in nodes and r.get("node_ip") not in nodes]
                if outside or (not redo and len(ready) != len(nodes)):
                    raise SystemExit("出现目标范围外的副本，请核对全部节点，扩容用 --redo。")
                check_pool(call, pool, addresses(replicas))
            alias = call(alias_path)
            if not alias or alias["templateID"] != template_id:
                raise SystemExit("模板已构建，但别名指向不匹配，请检查 CubeOps。")
            print("模板已就绪", name, template_id)
            return
        if state in ("FAILED", "PARTIALLY_READY", "ERROR", "DELETED", "DELETING", "CANCELED", "CANCELLED"):
            raise SystemExit("模板未就绪，请在 CubeOps 核对制品桶、镜像拉取和计算节点。")
        time.sleep(5)
    raise SystemExit("等待超时，任务仍保留。请在 CubeOps 查看进度或稍后重新运行。")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("context")
    parser.add_argument("namespace")
    parser.add_argument("registry")
    parser.add_argument("--alias", help="单节点别名或带池名前缀的灰度别名")
    parser.add_argument("--pool", choices=POOLS)
    parser.add_argument("--node", action="append", default=[], help="节点 ID 或 IPv4，可重复指定多台")
    parser.add_argument("--redo", action="store_true", help="仅分发至新增节点")
    parser.add_argument("--move-from", help="当前正式模板 ID")
    parser.add_argument("--target", help="切换或回退到的模板 ID")
    parser.add_argument("--tag", default="0.3.0-rc.3-node24-plugin1")
    parser.add_argument("--image-name", help="覆盖镜像名（standard 池默认 ac-dsh-standard，其余默认 ac-dsh-warm）")
    parser.add_argument("--private", action="store_true", help="交互输入镜像仓库只读凭据")
    args = parser.parse_args()
    if os.environ.get("DSH_TOOLS_IMAGE") and not args.pool:
        parser.error("生产模板请显式指定 --pool，避免分发到所有节点")
    if args.move_from is not None or args.target is not None:
        if not (args.pool and args.move_from and args.target) or args.node or args.alias or args.redo or args.private:
            parser.error("切换时仅使用 --pool、--move-from 和 --target")
    if args.redo and args.private:
        parser.error("redo 不接收新的镜像仓库凭据")
    registry = args.registry.rstrip("/")
    if "://" in registry or "@" in registry or not registry:
        raise SystemExit("REGISTRY 请填写不含协议和凭据的仓库地址与项目名。")
    image = image_for_pool(registry, args.tag, args.pool, args.image_name)
    k = ["kubectl", "--context", args.context, "-n", args.namespace]
    encoded = subprocess.check_output(k + ["get", "secret", "cube-api-key", "-o", "jsonpath={.data.key}"])
    key = base64.b64decode(encoded, validate=True).decode("ascii").strip()
    if not key or not key.isprintable():
        raise SystemExit("请核对 Secret cube-api-key 的 key 字段。")
    with forward(k) as port:
        def call(path, body=None, method=None):
            return request(port, key, path, body, method)

        if args.move_from:
            move_alias(call, args.pool, args.move_from, args.target)
        else:
            name = args.alias or POOLS.get(args.pool) or os.environ.get("CUBE_TEMPLATE", ALIAS)
            register(call, image, args.private, name, pool=args.pool, nodes=args.node, redo=args.redo)


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError, HTTPException, ValueError, KeyError) as error:
        raise SystemExit(f"模板注册未完成（{type(error).__name__}），请检查 kubectl 和 CubeAPI 状态。") from None
