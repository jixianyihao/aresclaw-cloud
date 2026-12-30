# Linux 计算节点

在独立的 Linux x86_64 主机运行 Cubelet、CubeShim、CubeEgress 和 ops-agent。控制面由 Kubernetes 承载。先按[正式部署入口](../FROM-GIT.md)同步基础镜像，在计算节点检出相同 Git 版本，进入 `deploy/intranet/`。

开发环境按第 1 至 3 节执行。生产双池先看第 4 节，使用每节点独立的 `prod.env`，只有生产命令带 `--pool`。

两种环境共用官方计算节点安装器。从批准的内网镜像源或下列上游地址获取，安装前校验摘要。登录内网镜像仓库时使用计算节点的拉取凭据。

```bash
set -euo pipefail
release=cube-sandbox-one-click-v0.9.1-rc1-amd64
work=$(mktemp -d)
curl -fL --retry 3 "https://github.com/TencentCloud/CubeSandbox/releases/download/v0.9.1-rc1/$release.tar.gz" -o "$work/compute.tar.gz"
echo "0cc1202777929b7130ec8fb0bf282d6e0e34774b26c34fdfd2ebb2c055b5b0f5  $work/compute.tar.gz" | sha256sum -c -
tar -xzf "$work/compute.tar.gz" -C "$work"
```

## 1. 核对环境

在部署目录的 `site.env` 中填写下表六项，每行一个 `KEY=value`。每台计算节点的 `COMPUTE_IP` 分别填写，控制面三项端口与 K8s 实际分配值对齐。

| 变量 | 含义 |
| --- | --- |
| `COMPUTE_IP` | 本机网卡上可从控制面 Pod 直连的 IPv4 地址 |
| `SANDBOX_CIDR` | 独立的 IPv4 子网，掩码 /16 至 /24，避开主机、VPC、Pod 和 Service 网段 |
| `CONTROL_IP` | 可从本机访问的 K8s 内网节点 IPv4 地址 |
| `MASTER_PORT` | CubeMaster 入口，默认 30889 → 8089，下载模板、同步 CA |
| `OPS_PORT` | CubeOps 入口，默认 31010 → 3010，节点注册、心跳和配置 |
| `S3_PORT` | MinIO 入口，默认 30900 → 9000，组件下载 |

- 主机准备至少 4 核、8 GB 内存、50 GB 系统盘，Linux 内核 ≥ 5.4、glibc ≥ 2.31、systemd、KVM、可用的 cgroup CPU 控制器和挂载在 `/sys/fs/bpf` 的 bpffs。确保时钟与控制面同步。
- 提前准备 XFS 文件系统上的 `/data/cubelet`。请先核对挂载与数据盘。`node.py` 的预检和配置生成都不格式化或挂载磁盘。
- 通过内网软件源预装 Python 3.9+、Docker Engine（非 Snap）和 Compose、iproute2、iptables、curl、openssl、procps、e2fsprogs、util-linux 等工具。计算节点需要使用本机 Docker。确认内核支持 TPROXY 和 socket match，若以模块提供，需备齐 kmod 和对应内核版本的 xt_TPROXY、xt_socket、nf_tproxy_ipv4 等模块。
- 仅在受信内网放通上述三个 TCP 入口，特别是 CubeMaster 会分发 CubeEgress CA 材料。反向需允许 K8s 的 CubeMaster 访问计算节点 TCP 9999、CubeProxy 访问 TCP 20000–29999、CubeOps 访问 TCP 8890。按实际 Pod 或节点源网段配置。

从部署目录执行只读检查。此时无需启动 K8s 服务。

```bash
sudo python3 compute/node.py preflight --host-only
```

## 2. 准备镜像与配置

K8s 控制面和 MinIO 就绪后，从 `site.env` 指定的内网仓库拉取 CubeEgress。预检和安装使用同一个镜像地址。

```bash
source ./site.env
egress="$REGISTRY/cube-egress:v0.9.1-rc1"
sudo docker pull --platform=linux/amd64 "$egress"
sudo python3 compute/node.py preflight --image "$egress"
```

完整预检会检查本地镜像、CubeMaster 的 `/notify/health`、CubeOps 的 `/health` 和 MinIO 的 `/minio/health/live`，不会拉取镜像或读取服务凭据。还需在节点上线后确认反向连接。

```bash
sudo python3 compute/node.py configure "$work/$release" --image "$egress"
```

`configure` 核对官方版本和 `env.example`，仅在解压目录新建 `.env`。已有文件会保留，需重新生成时请使用新的解压目录。配置选择 KVM、显式 Master 和 Ops 地址、独立计算角色，关闭 Cubestor 和 JuiceFS。网关在 K8s 内通过 S3 管理归档，计算节点不需要其密钥。安装器提示缺少 `CUBE_S3_*` 时，受影响的是可选的沙盒 S3 卷挂载。

## 3. 安装与核对

仅在新计算节点执行下列安装命令。官方脚本会向主机写入服务、启动容器、配置 CubeVS 和主机网络规则。若机器已有 CubeSandbox 服务，请先按官方升级流程处理。

```bash
(cd "$work/$release" && sudo ./install-compute.sh)
sudo systemctl is-active cube-sandbox-cubelet cube-sandbox-cube-egress-net cube-sandbox-cube-egress cube-sandbox-ops-agent
curl --noproxy '*' -fsS http://127.0.0.1:8890/health
curl --noproxy '*' -fsS http://127.0.0.1:9091/admin/v1/health
```

在 CubeSandbox 运维界面的节点管理中核对 `COMPUTE_IP` 和在线状态。节点在线但创建超时，先查 Master 到 9999 的路由。创建成功但访问出现 502 或 504，先查 Proxy 到动态端口段的连通性。

本配置不在节点之间共享运行态快照。原生暂停和唤醒使用同一计算节点，跨节点恢复需要新建实例并从[持久化备份](../backup-proxy/README.md)恢复数据。

## 4. 生产双池

复制 [prod.env.example](prod.env.example) 到部署目录根部 `prod.env`。每台计算节点分别填 `COMPUTE_IP`。对齐 K8s 配置中的 Pod、计算机、Service 网段和 S3 地址。Master 与 Ops 分别用各自的内网 LB 地址。使用受信任的证书链，提前在计算节点安装内网 CA。按第 1 节准备主机，数据盘建议 1 至 2 TB，所有节点与控制面同步到同一时间源。

```bash
cp compute/prod.env.example prod.env
# 填好 prod.env 后执行。SDK 节点改为 pool=sdk-batch。
pool=interactive
sudo python3 compute/node.py preflight --site prod.env --pool "$pool" --host-only
python3 compute/node.py firewall --site prod.env > compute-inbound.nft
sudo nft -c -f compute-inbound.nft
```

`firewall` 只生成规则草案。`nft -c` 只校验。请由网络管理员结合现有规则审阅。各 `*_SOURCES` 按目标节点实际看到的源 IP 填写，多个 IPv4 或 CIDR 用逗号分隔。仅 Master 可访问 TCP 9999，仅 Ops 可访问 TCP 8890，仅 Proxy 可访问映射端口 20000–29999。规则在目标地址转换前限制本机入口，放行的来源仍须满足原有防火墙策略。若集群启用 SNAT 或不同角色共用出口，须先通过独立源网段或网关侧策略区分它们。Pod 地址变化后同步更新。上线前在各组件和一个非授权来源分别验证允许与拒绝，核对防火墙计数器，尤其检查是否存在绕开主机过滤的数据路径。

生产预检通过 [chronyc waitsync](https://chrony-project.org/doc/4.6/chronyc.html) 只读检查一次，要求已同步且偏差小于 15 秒。XFS 使用率须低于 80%。完整预检还会验证 S3 的 TLS 连接，匿名访问返回 403 只能说明入口可达，读写权限由控制面另验。生产完整预检依赖 `chronyc`，检查防火墙草案需 `nft`。准备好上面的官方安装器后执行带 `--pool` 的命令，然后按第 3 节安装。

```bash
source ./prod.env
egress="$REGISTRY/cube-egress:v0.9.1-rc1"
sudo docker pull --platform=linux/amd64 "$egress"
sudo python3 compute/node.py preflight --site prod.env --pool "$pool" --image "$egress"
sudo python3 compute/node.py configure "$work/$release" --site prod.env --pool "$pool" --image "$egress"
```

## 5. 上线前核对配额与池归属

在 CubeOps 节点管理里按实际硬件和负载校准。下表为 `node.py quota` 的固定检查基线，脚本按表中数值精确比对。小规格主机应以实际容量为准，使用自定义配额时需另行核查。v0.9.1-rc1 接受二进制内存后缀，需按 [CubeOps 配额手册](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/CubeOps/quota-config-manual.md) 用 `Gi`。磁盘阈值在 CubeMaster 全局 `scheduler.disk_usage_max_percent` 核对为 80。

| 池 | mcpu_limit | mem_limit | mvm_limit | creation_concurrent_num | paused_resource_release_ratio |
| --- | ---: | ---: | ---: | ---: | ---: |
| interactive | 192000 | 500Gi | 400，纯销毁时 200 | 15 | 1.0 |
| sdk-batch | 240000 | 520Gi | 250 | 20 | 脚本不校验 |

在管理机用本地端口转发读取实际心跳数据。第一个终端运行 `kubectl --context "$CONTEXT" -n "$NS" port-forward --address 127.0.0.1 svc/ac-cube-ops 13010:3010`，另一个终端执行以下命令。完成后关闭端口转发。脚本校验节点 ID、漂移状态和实际配额，不修改 CubeOps。

```bash
node_id=replace-with-cubeops-node-id
curl --noproxy '*' -fsS "http://127.0.0.1:13010/internal/v1/nodes/$node_id/config/quota" > quota.json
python3 compute/node.py quota quota.json --node "$node_id" --pool interactive
# 纯销毁的交互节点追加 --kill-only。SDK 节点改用 --pool sdk-batch。
```

池归属由[模板注册时指定的节点](../template/README.md)决定。`standard` 和 `interactive` 模板都选交互节点，`sdk-batch` 模板选独立批处理节点。安装器的 `--pool` 选择生产检查，不给宿主机打调度标签。节点上线后要执行对应池模板的 `--redo`，并检查模板副本。
