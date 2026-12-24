#!/usr/bin/env python3
"""Register the internal DSH image through CubeAPI v0.9.1-rc1. No admin listener is exposed."""
import argparse
import base64
from contextlib import contextmanager
from getpass import getpass
from http.client import HTTPConnection, HTTPException
import json
import re
import select
import subprocess
import sys
import time

ALIAS = "ac-dsh-warm"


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


def request(port, key, path, payload=None):
    connection = HTTPConnection("127.0.0.1", port, timeout=45)
    try:
        body = None if payload is None else json.dumps(payload).encode()
        headers = {"X-API-Key": key, "Content-Type": "application/json"}
        connection.request("GET" if body is None else "POST", path, body=body, headers=headers)
        reply = connection.getresponse()
        if reply.status == 404 and path.startswith("/templates/aliases/"):
            return None
        if reply.status not in (200, 201, 202):
            raise SystemExit(f"CubeAPI {path} HTTP {reply.status}，请核对版本、权限和模板任务。")
        return json.load(reply)
    finally:
        connection.close()


def register(call, image, private, name=ALIAS):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", name) or name.startswith(("tpl-", "snap-")):
        raise SystemExit("新模板别名须为 1 到 64 位小写字母、数字或连字符，以字母或数字开头，不能用 tpl- 或 snap- 前缀。已有模板 ID 可跳过注册。")
    alias_path = "/templates/aliases/" + name
    existing = call(alias_path)
    if existing is not None:
        template_id = existing["templateID"]
        print(f"{name} 已存在，保留现有模板并检查状态。更新镜像请使用新模板别名。")
    else:
        spec = dict(image=image, name=name, backend="xfs", cpu=2000, memory=4096,
                    exposedPorts=[49983, 3081], probePort=49983, probePath="/health",
                    writableLayerSize="4G", allowInternetAccess=False)
        if private:
            if not sys.stdin.isatty():
                raise SystemExit("--private 请在交互终端运行。")
            spec["registryUsername"] = input("模板镜像仓库只读用户名 > ").strip()
            spec["registryPassword"] = getpass("模板镜像仓库只读密码 > ")
            if not spec["registryUsername"] or not spec["registryPassword"]:
                raise SystemExit("仓库凭据不完整。")
        job = call("/templates", spec)
        template_id = job["templateID"]
        print("模板构建任务", job["jobID"], flush=True)
    if not re.fullmatch(r"tpl-[a-zA-Z0-9-]+", template_id):
        raise SystemExit("CubeAPI 返回的模板标识不正确。")
    print("模板", template_id, flush=True)
    until = time.monotonic() + 1800
    previous = None
    while time.monotonic() < until:
        detail = call("/templates/" + template_id)
        state = detail["status"].upper()
        if state != previous:
            print("模板状态", state, flush=True)
            previous = state
        if state == "READY":
            alias = call(alias_path)
            if not alias or alias["templateID"] != template_id:
                raise SystemExit("模板已构建，但别名指向不匹配，请检查 CubeOps。")
            print("模板已就绪", name, template_id)
            return
        if state in ("FAILED", "ERROR", "DELETED", "DELETING", "CANCELED", "CANCELLED"):
            raise SystemExit("模板未就绪，请在 CubeOps 核对制品桶、镜像拉取和计算节点。")
        time.sleep(5)
    raise SystemExit("等待超时，任务仍保留。请在 CubeOps 查看进度或稍后重新运行。")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("context")
    parser.add_argument("namespace")
    parser.add_argument("registry")
    parser.add_argument("--alias",default=ALIAS)
    parser.add_argument("--tag",default="0.3.0-rc.3-node24-plugin1")
    parser.add_argument("--private", action="store_true", help="交互输入镜像仓库只读凭据")
    args = parser.parse_args()
    registry = args.registry.rstrip("/")
    if "://" in registry or "@" in registry or not registry:
        raise SystemExit("REGISTRY 请填写不含协议和凭据的仓库地址与项目名。")
    image = registry + "/ac-dsh-warm:" + args.tag
    k = ["kubectl", "--context", args.context, "-n", args.namespace]
    encoded = subprocess.check_output(k + ["get", "secret", "cube-api-key", "-o", "jsonpath={.data.key}"])
    key = base64.b64decode(encoded, validate=True).decode("ascii").strip()
    if not key or not key.isprintable():
        raise SystemExit("请核对 Secret cube-api-key 的 key 字段。")
    with forward(k) as port:
        register(lambda path, body=None: request(port, key, path, body), image, args.private, args.alias)


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError, HTTPException, ValueError, KeyError) as error:
        raise SystemExit(f"模板注册未完成（{type(error).__name__}），请检查 kubectl 和 CubeAPI 状态。") from None
