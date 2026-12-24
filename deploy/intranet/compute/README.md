# Linux 计算节点

在独立的 x86_64 Linux 主机上运行 Cubelet、CubeShim、CubeEgress 和 ops-agent。控制面由 K8s 承载。这里使用已随包提供的官方 v0.9.1-rc1 计算节点安装器，新环境无需 WSL。

## 1. 核对环境

在包根目录的 `site.env` 中填写下表六项，每行一个 `KEY=value`。每台计算节点的 `COMPUTE_IP` 分别填写，控制面三项端口与 K8s 实际分配值对齐。

| 变量 | 含义 |
| --- | --- |
| `COMPUTE_IP` | 本机网卡上可从控制面 Pod 直连的 IPv4 地址 |
| `SANDBOX_CIDR` | 独立的 IPv4 子网，掩码 /16 至 /24，避开主机、VPC、Pod 和 Service 网段 |
| `CONTROL_IP` | 可从本机访问的 K8s 内网节点 IPv4 地址 |
| `MASTER_PORT` | CubeMaster 入口，默认 30889 → 8089，下载模板、同步 CA |
| `OPS_PORT` | CubeOps 入口，默认 31010 → 3010，节点注册、心跳和配置 |
| `S3_PORT` | MinIO 入口，默认 30900 → 9000，组件下载 |

- 主机准备至少 4 核、8 GB 内存、50 GB 系统盘，Linux 内核 ≥ 5.4、glibc ≥ 2.31、systemd、KVM、可用的 cgroup CPU 控制器和挂载在 `/sys/fs/bpf` 的 bpffs。确保时钟与控制面同步。
- 提前准备 XFS 文件系统上的 `/data/cubelet`。请先核对挂载与数据盘。这里的两个命令均不会格式化或挂载磁盘。
- 通过内网软件源预装 Python 3.8+、Docker Engine（非 Snap）和 Compose、iproute2、iptables、curl、openssl、procps、e2fsprogs、util-linux 等工具。计算节点需要使用本机 Docker。确认内核支持 TPROXY 和 socket match，若以模块提供，需备齐 kmod 和对应内核版本的 xt_TPROXY、xt_socket、nf_tproxy_ipv4 等模块。
- 仅在受信内网放通上述三个 TCP 入口，特别是 CubeMaster 会分发 CubeEgress CA 材料。反向需允许 K8s 的 CubeMaster 访问计算节点 TCP 9999、CubeProxy 访问 TCP 20000–29999、CubeOps 访问 TCP 8890。按实际 Pod 或节点源网段配置。

从包根目录执行只读检查。此时无需启动 K8s 服务。

```bash
sudo python3 compute/node.py preflight --host-only
```

## 2. 准备镜像与配置

K8s 控制面和 MinIO 已就绪后，仍从包根目录执行。每步成功后再继续。若计算机只接收部分材料，带上 `compute/`、已填好的 `site.env` 以及下面两个 `assets/` 文件，保持相对位置。

```bash
sudo docker load -i assets/cube-egress.tar
sudo python3 compute/node.py preflight
```

完整预检会检查本地镜像、CubeMaster 的 `/notify/health`、CubeOps 的 `/health` 和 MinIO 的 `/minio/health/live`，不会拉取镜像或读取服务凭据。还需在节点上线后确认反向连接。

```bash
work=$(mktemp -d)
release=cube-sandbox-one-click-v0.9.1-rc1-amd64
tar -xzf "assets/$release.tar.gz" -C "$work"
sudo python3 compute/node.py configure "$work/$release"
```

`configure` 核对官方版本和 `env.example`，仅在解压目录新建 `.env`。已有文件会保留，需重新生成时请使用新的解压目录。配置选择 KVM、显式 Master 和 Ops 地址、独立计算角色，关闭 Cubestor 和 JuiceFS。网关在 K8s 内通过 S3 管理归档，计算节点不需要其密钥。安装器提示缺少 `CUBE_S3_*` 时，受影响的是可选的沙盒 S3 卷挂载。

默认检查 `cube-sandbox-cn.tencentcloudcr.com/cube-sandbox/cube-egress:v0.9.1-rc1`，名称与包内镜像一致。启动脚本优先用同名本地镜像。如改走私仓，先用本机 Docker 拉取同版本镜像，再给完整预检和配置命令都追加 `--image harbor.example.internal/cube/cube-egress:v0.9.1-rc1`，填入实际仓库地址。

## 3. 安装与核对

仅在新计算节点执行下列安装命令。官方脚本会向主机写入服务、启动容器、配置 CubeVS 和主机网络规则。若机器已有 CubeSandbox 服务，请先按官方升级流程处理。

```bash
(cd "$work/$release" && sudo ./install-compute.sh)
sudo systemctl is-active cube-sandbox-cubelet cube-sandbox-cube-egress-net cube-sandbox-cube-egress cube-sandbox-ops-agent
curl --noproxy '*' -fsS http://127.0.0.1:8890/health
curl --noproxy '*' -fsS http://127.0.0.1:9091/admin/v1/health
```

在 CubeSandbox 运维界面的节点管理中核对 `COMPUTE_IP` 和在线状态。节点在线但创建超时，先查 Master 到 9999 的路由。创建成功但访问出现 502 或 504，先查 Proxy 到动态端口段的连通性。当前未开启跨机共享快照，首次验收请在同一节点验证暂停和唤醒。
