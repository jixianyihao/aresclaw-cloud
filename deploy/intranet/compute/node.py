#!/usr/bin/env python3
"""Check an x86_64 host or generate a fresh official CubeSandbox compute .env."""
import argparse
from ipaddress import IPv4Address, IPv4Network, IPv4Interface
import json
import os
from pathlib import Path
import platform
import re
import shlex
import shutil
import subprocess
import sys
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
VERSION = "v0.9.1-rc1-amd64"
EGRESS = "cube-sandbox-cn.tencentcloudcr.com/cube-sandbox/cube-egress:v0.9.1-rc1"
POOLS = ("interactive", "sdk-batch")
SOURCES = {"MASTER_SOURCES": "9999", "OPS_SOURCES": "8890", "PROXY_SOURCES": "20000-29999"}


def site(path, production=False):
    # Read only public settings. Never evaluate shell expressions.
    keys = {"COMPUTE_IP", "SANDBOX_CIDR", "MASTER_PORT", "OPS_PORT"}
    if production:
        keys.update({"MASTER_HOST", "OPS_HOST", "S3_ENDPOINT", "POD_CIDR",
                     "COMPUTE_CIDR", "SERVICE_CIDR"}, SOURCES)
    else:
        keys.update({"CONTROL_IP", "S3_PORT"})
    c = {}
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        key, _, value = line.strip().partition("=")
        if key in keys:
            words = shlex.split(value, comments=True)
            if key in c or len(words) != 1:
                raise ValueError("请检查空值或重复项 " + key)
            c[key] = words[0]
    if keys - c.keys():
        raise ValueError("site.env 缺少 " + ", ".join(sorted(keys - c.keys())))
    net = IPv4Network(c["SANDBOX_CIDR"])
    if not 16 <= net.prefixlen <= 24:
        raise ValueError("SANDBOX_CIDR 掩码必须在 /16 到 /24 之间")
    for key in keys.intersection({"COMPUTE_IP", "CONTROL_IP"}):
        ip = IPv4Address(c[key])
        if ip.is_loopback or ip.is_unspecified or ip.is_multicast or ip in net:
            raise ValueError(key + " 请填可路由且位于沙盒网段以外的内网 IP")
    for key in (k for k in keys if k.endswith("_PORT")):
        if not re.fullmatch(r"[1-9][0-9]{0,4}", c[key]) or int(c[key]) > 65535:
            raise ValueError(key + " 端口无效")
    if not production:
        return c
    for key in ("MASTER_HOST", "OPS_HOST"):
        host = c[key]
        if len(host) > 253 or any(not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label)
                                 for label in host.split(".")):
            raise ValueError(key + " 请填内网 DNS 名或 IPv4 地址，不含端口")
        if re.fullmatch(r"[0-9.]+", host) and IPv4Address(host) in net:
            raise ValueError(key + " 与沙盒网段重叠")
    s3 = urlsplit(c["S3_ENDPOINT"])
    if (s3.scheme != "https" or not s3.hostname or s3.port == 0 or s3.username is not None or
            s3.path not in ("", "/") or s3.query or s3.fragment):
        raise ValueError("S3_ENDPOINT 须为不含凭据和路径的 HTTPS 地址")
    for key in ("POD_CIDR", "COMPUTE_CIDR", "SERVICE_CIDR"):
        if any(net.overlaps(IPv4Network(cidr)) for cidr in c[key].split(",")):
            raise ValueError(key + " 与沙盒网段重叠")
    if not any(IPv4Address(c["COMPUTE_IP"]) in IPv4Network(cidr) for cidr in c["COMPUTE_CIDR"].split(",")):
        raise ValueError("COMPUTE_IP 不属于 COMPUTE_CIDR")
    for key in SOURCES:
        values = [IPv4Network(item) for item in c[key].split(",")]
        if any(not src.prefixlen or src.overlaps(net) or src.is_multicast or src.is_loopback for src in values):
            raise ValueError(key + " 请限定为组件到达节点时的来源地址或网段")
        c[key] = ", ".join(map(str, values))
    return c


def firewall(c):
    """Return an nftables proposal. Neither execute it nor replace existing rules."""
    lines = ["table inet aresclaw_compute {", "  chain inbound {",
             "    type filter hook prerouting priority -110; policy accept;",
             '    iifname "lo" return', "    fib daddr type != local return"]
    for key, ports in SOURCES.items():
        lines.append(f"    tcp dport {ports} ip saddr {{ {c[key]} }} return")
        lines.append(f"    tcp dport {ports} counter drop")
    return "\n".join(lines + ["  }", "}"])


def check_quota(view, node_id, pool, kill_only=False):
    if view.get("node_id") != node_id:
        raise ValueError("CubeOps 导出节点与 --node 不匹配")
    if view.get("drift") not in ("none", "no_spec", "ratio_only"):
        raise ValueError("配额上报状态未知或存在配置漂移")
    if pool == "interactive":
        expected = dict(milli_cpu=192000, mem_mb=500 * 1024, max_mvm_num=200 if kill_only else 400,
                        create_concurrent_num=15, paused_release_ratio=1.0)
    else:
        expected = dict(milli_cpu=240000, mem_mb=520 * 1024, max_mvm_num=250, create_concurrent_num=20)
    actual = view.get("actual")
    if not isinstance(actual, dict):
        raise ValueError("CubeOps 尚未收到 Cubelet 配额上报")
    mismatch = [f"{k} 应为 {v}" for k, v in expected.items() if actual.get(k) != v]
    if mismatch:
        raise ValueError("Cubelet 实际配额不符，" + "、".join(mismatch))
    if view["drift"] != "none":
        print("[提醒] 部分配额使用节点本地值，未由 CubeOps 全量管理。")
    print("[通过]", node_id, pool, "Cubelet 上报配额")


def configure(folder, c, image):
    manifest = json.loads((folder / "release-manifest.json").read_text())
    if manifest["release_version"] != VERSION or not (folder / "install-compute.sh").is_file():
        raise ValueError("请选择已解压的 cube-sandbox-one-click-" + VERSION + " 目录")
    example = (folder / "env.example").read_text()
    # Materialize only compute settings, omitting control-plane example credentials.
    entries = {
        "ONE_CLICK_DEPLOY_ROLE": "compute",
        "ONE_CLICK_CONTROL_PLANE_IP": "",
        "ONE_CLICK_CONTROL_PLANE_CUBEMASTER_ADDR": (c.get("MASTER_HOST") or c["CONTROL_IP"]) + ":" + c["MASTER_PORT"],
        "ONE_CLICK_CONTROL_PLANE_CUBEOPS_ADDR": (c.get("OPS_HOST") or c["CONTROL_IP"]) + ":" + c["OPS_PORT"],
        "CUBE_SANDBOX_NODE_IP": c["COMPUTE_IP"],
        "CUBE_SANDBOX_NETWORK_CIDR": c["SANDBOX_CIDR"],
        "CUBE_PVM_ENABLE": "0",
        "CUBE_SANDBOX_MINIO_ENABLED": "0",
        "ONE_CLICK_ENABLE_JFS": "0",
        "ONE_CLICK_ENABLE_CUBESTOR": "0",
        "ONE_CLICK_ENABLE_OBSERVABILITY": "0",
        "ONE_CLICK_ENABLE_TENCENT_DOCKER_MIRROR": "0",
        "ONE_CLICK_RUN_QUICKCHECK": "1",
    }
    for key in entries:
        if not re.search(r"^(?:#\s*)?" + key + "=", example, re.M):
            raise ValueError("官方 env.example 缺少 " + key)
    entries["CUBE_SANDBOX_CUBE_EGRESS_IMAGE"] = image
    out = folder / ".env"
    with open(out, "x", encoding="utf-8", newline="\n", opener=lambda path, flags: os.open(path, flags, 0o600)) as f:
        f.writelines(f"{k}={v}\n" for k, v in entries.items())
    print("已生成", out, "，未执行安装。")


def run(*args):
    try:
        result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                text=True, timeout=10)
        return result.stdout.strip() if result.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def preflight(c, image, host_only, pool=None):
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise ValueError("请在 x86_64 Linux 计算节点执行")
    if os.geteuid() != 0:
        raise ValueError("请以 root 执行，确保检查的是安装时使用的 Docker 和 KVM 权限")
    errors = []

    def check(ok, label):
        print("[通过]" if ok else "[失败]", label)
        if not ok:
            errors.append(label)

    tools = ("bash tar ss ip iptables systemctl flock curl sed grep pgrep date openssl awk "
             "docker mkfs.ext4 mount umount losetup findmnt").split()
    missing = [tool for tool in tools if not shutil.which(tool)]
    check(not missing, "基础命令" if not missing else "缺少 " + ", ".join(missing))
    check(Path("/run/systemd/system").is_dir(), "systemd")
    check(tuple(map(int, platform.release().split(".")[:2])) >= (5, 4), "内核 ≥ 5.4")
    check(tuple(map(int, platform.libc_ver()[1].split(".")[:2])) >= (2, 31)
          and platform.libc_ver()[0] == "glibc", "glibc ≥ 2.31")
    ram = int(re.search(r"MemTotal:\s+(\d+)", Path("/proc/meminfo").read_text())[1])
    check((os.cpu_count() or 0) >= 4 and ram >= 7500000, "至少 4 核、8 GB 内存")
    import fcntl
    try:
        with open("/dev/kvm", "rb", buffering=0) as dev:
            kvm = os.access("/dev/kvm", os.W_OK) and fcntl.ioctl(dev, 0xAE00) == 12
    except OSError:
        kvm = False
    check(kvm, "KVM API 可用，仅查询版本")
    controllers = Path("/sys/fs/cgroup/cgroup.controllers")
    check(not controllers.exists() or "cpu" in controllers.read_text().split(), "cgroup CPU 控制器")
    check(run("findmnt", "-n", "-o", "FSTYPE", "-T", "/sys/fs/bpf") == "bpf", "bpffs /sys/fs/bpf")
    data = Path("/data/cubelet")
    while not data.exists():
        data = data.parent
    check(run("findmnt", "-n", "-o", "FSTYPE", "-T", str(data)) == "xfs",
          "/data/cubelet 所在文件系统为 XFS，现有目录 " + str(data))
    disk = shutil.disk_usage(data)
    print("数据盘可用 %.1f GiB" % (disk.free / 2**30))
    if pool:
        check(disk.used < disk.total * 0.80, "数据盘使用率 < 80%")
        if disk.total < 10**12:
            print("[提醒] 数据盘小于 1 TB，需按实际可用容量降低单节点配额。")
    check(not (shutil.which("docker") or "").startswith("/snap/")
          and run("docker", "version", "--format", "{{.Server.Os}}/{{.Server.Arch}}") == "linux/amd64",
          "Docker Engine linux/amd64，非 Snap")
    check(run("docker", "compose", "version") is not None or run("docker-compose", "--version") is not None,
          "Docker Compose")
    ips = run("ip", "-o", "-4", "addr", "show") or ""
    addrs = [IPv4Interface(v) for v in re.findall(r"\binet ([0-9./]+)", ips)]
    check(any(str(i.ip) == c["COMPUTE_IP"] for i in addrs), "COMPUTE_IP 属于本机")
    check(not any(i.network.overlaps(IPv4Network(c["SANDBOX_CIDR"])) for i in addrs),
          "沙盒网段与本机接口不重叠，另需核对 Pod、Service 和 VPC 网段")
    if pool:
        check(run("chronyc", "waitsync", "1", "14.999999") is not None,
              "chrony 已同步，系统时钟偏差 < 15 秒")
        print("以下是按来源限制入站端口的建议规则，未检查或更改实际防火墙。")
        print(firewall(c))
    elif run("timedatectl", "show", "-p", "NTPSynchronized", "--value") != "yes":
        print("[提醒] 请核对 chrony/NTP 同步状态，节点与控制面时差应小于 15 秒。")
    if not host_only:
        check(run("docker", "image", "inspect", "--format", "{{.Architecture}}", image) == "amd64",
              "本地 CubeEgress 镜像 " + image)
        checks = [
            (f'http://{c.get("MASTER_HOST") or c["CONTROL_IP"]}:{c["MASTER_PORT"]}/notify/health', ("200",)),
            (f'http://{c.get("OPS_HOST") or c["CONTROL_IP"]}:{c["OPS_PORT"]}/health', ("200",)),
        ]
        if pool:
            # Anonymous ListBuckets normally returns AccessDenied. Do not pass S3 credentials.
            checks.append((c["S3_ENDPOINT"], ("200", "403")))
        else:
            checks.append((f'http://{c["CONTROL_IP"]}:{c["S3_PORT"]}/minio/health/live', ("200",)))
        for url, accepted in checks:
            status = run("curl", "-q", "--noproxy", "*", "-s", "-o", "/dev/null",
                         "-w", "%{http_code}", "--max-time", "5", url)
            check(status in accepted, url + " " + (status or "连接失败"))
    if errors:
        sys.exit(f"{len(errors)} 项未通过，请先排查。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="action", required=True)
    probe = subs.add_parser("preflight")
    probe.add_argument("--host-only", action="store_true", help="跳过 K8s 连通性和镜像检查")
    config = subs.add_parser("configure")
    config.add_argument("folder", type=Path, help="官方包解压目录")
    rules = subs.add_parser("firewall", help="只输出按来源限制的 nftables 草案")
    rules.add_argument("--site", type=Path, required=True)
    quota = subs.add_parser("quota", help="检查 CubeOps 导出的节点配额 JSON")
    quota.add_argument("file", type=Path)
    quota.add_argument("--node", required=True)
    quota.add_argument("--pool", choices=POOLS, required=True)
    quota.add_argument("--kill-only", action="store_true", help="交互池仅销毁不暂停")
    for sub in (probe, config):
        sub.add_argument("--pool", choices=POOLS, help="使用生产节点和独立控制面配置")
        sub.add_argument("--site", type=Path, default=ROOT / "site.env")
        sub.add_argument("--image", default=EGRESS, help="已在本机加载的 CubeEgress 镜像完整名")
    args = parser.parse_args()
    if args.action == "quota":
        if args.kill_only and args.pool != "interactive":
            parser.error("--kill-only 仅可用于 interactive 池")
        return check_quota(json.loads(args.file.read_text(encoding="utf-8-sig")), args.node, args.pool, args.kill_only)
    if args.action == "firewall":
        print(firewall(site(args.site, production=True)))
        return
    if not re.fullmatch(r"[a-z0-9][a-z0-9._:/-]*:[A-Za-z0-9_.-]+", args.image):
        parser.error("--image 必须是带标签的镜像名")
    c = site(args.site, production=bool(args.pool))
    if args.action == "preflight":
        preflight(c, args.image, args.host_only, args.pool)
    else:
        configure(args.folder, c, args.image)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError) as exc:
        sys.exit(str(exc))
