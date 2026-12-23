# 在 10.10.10.3 复跑 CubeSandbox 单节点验证

2026-12-23，`docker-desktop` 上的验证 Pod 通过 E2B 2.68.0 唤醒了集群外的 WSL KVM MicroVM。原版 DSH 0.3.0-rc.3 完成工具调用和追问。新实例从 MinIO 恢复后，可以继续原会话。验证只使用随机测试数据和[回环测试模型](test-model.mjs)。真实模型、公共门户、浏览器交互和跨计算节点接管仍待验收。

## 复跑

下列命令用于已准备好的开发机。在仓库根目录的 PowerShell 执行。脚本只选 `docker-desktop`、`aresclaw-cube-poc` 和测试模板 `ac-dsh-web`。无需修改 `ARES_MODE`。

```powershell
$env:PATH = (Join-Path $PWD '.runtime\node_modules\node-win-x64\bin') + ';' + $env:PATH
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'build failed' }
kubectl.exe --context docker-desktop -n aresclaw-cube-poc get pods -o wide
wsl.exe -d Ubuntu-24.04 -u root -- bash /mnt/d/code/aresclaw-cloud/deploy/cubesandbox/wsl-verify.sh
```

[复跑脚本](wsl-verify.sh)创建一个无 Service 的[临时 Pod](verify-pod.yaml)，以 UID 1000 运行[验证程序](verify.mjs)。Pod 复用项目编译出的 `AccountSandboxPool`、`EnvdControl`、DSH RPC 客户端和 `S3Storage`。测试专用适配代码以内网 HTTP 和请求头访问 CubeProxy。每次使用新的 `ac-poc-archives/runs/` 子目录，保留归档。测试完成后销毁实例、轮询确认 404 并删除本轮 Pod。异常中断后检查实例列表，测试沙盒有 6 分钟 TTL。

脚本依赖本机 WSL 里的 `/opt/ares-cube-poc/deps.tgz`。它由项目锁文件在 Linux Node 24.22.3 下执行 `npm ci --omit=dev --no-audit --no-fund --ignore-scripts` 后打包 `node_modules` 生成。依赖变更时需同步更新该包。WSL 测试目录仅限 root 读取，含测试密钥，禁止整体提交或分享。

## 实测证据

最后一次仓库脚本输出 `CUBE_WSL_E2E_OK`。以下为一次实测，标识按 SHA-256 截短。耗时取自沙盒池的 `dsh-ready` 事件。

| 环节 | 首次唤醒 | 归档后重建 |
| --- | --- | --- |
| 沙盒标识摘要 | `44f30a4129` | `a60a0dca63` |
| 创建沙盒 | 243 ms | 124 ms |
| 导入存档 | 无 | 1,068 ms |
| 等待 DSH | 17,833 ms | 18,915 ms |
| 网关工作区就绪 | 18,761 ms | 20,813 ms |
| Web / WebSocket | 200 / 101 | 200 / 101 |
| 销毁后查询 | 404 | 404 |

- 验证程序在首轮调用真实 Bash 写入 `report.txt`，用 envd 读回并校验。追问前后核对了 DSH 命令、UID 1000、PID 199 及进程启动时间。恢复后会话摘要仍为 `7d980af443`，文件中随机标记摘要仍为 `7badfb8db9`，恢复后追问返回独立的测试回复。
- MinIO 中核对了第 1、2 版工作区包、DSH 状态包和清单。最终活动实例为 0，CubeVS 端口映射为空。创建时间不含 DSH 启动，尚未达到约 5 秒的工作区就绪目标。
- CubeAPI 未提供管理密钥时返回 401。CubeProxy 无流量令牌返回 403，携带正确令牌访问 envd 健康检查返回 204。此版本和模板使用 `secure: true` 仍未返回独立 envd 令牌。实测能指定 root，且丢失 Basic 用户名会默认以 root 执行。验证程序固定 envd 用户为 `user` 并检查真实进程。**不得向员工浏览器或工具发放流量令牌或直接开放 envd。** 此检查不能代替服务端权限隔离。
- 离线沙盒的外部 DNS 不通时，`session/state` 在 30 秒和 80 秒均超时。测试仅在 DSH 进程使用 `RES_OPTIONS=attempts:0`，模型仅监听虚机回环地址。接内网模型前需配置可达的 DNS、受信 TLS 和安全的出网鉴权。

## 当前拓扑与重启注意事项

按[官方混合部署指南](https://cubesandbox.com/zh/guide/hybrid-deploy)选取[同版 Chart](https://github.com/TencentCloud/CubeSandbox/tree/v0.9.1-rc1/deploy/kubernetes/chart)和 [amd64 计算节点包](https://github.com/TencentCloud/CubeSandbox/releases/tag/v0.9.1-rc1)。Helm 3.19.0 发布名 `ac`。叠加 Chart 的 `values-cn.yaml`、[试验配置](wsl-values.yaml)、WSL 私有随机密码文件和[渲染后检查](wsl-postrender.py)。使用[独立 PostgreSQL 15](wsl-postgres.yaml)、Redis 和 MinIO。所有 Service 为 ClusterIP 或无头服务。未改动 CoreDNS、节点标签、原 `aresclaw` 命名空间或 19443/19444。

- 用 `desktop-worker3` 承载控制面。非特权 TemplateCenter 在该基础镜像上构建成功。先在专用 MinIO 建好 `cube-volumes`，否则制品上传失败。早期重做的 `ac-wsl-envd` 虽显示 READY，创建时却出现旧制品摘要不符。保留校验并新建模板后通过。请使用 `ac-dsh-web`。
- 基础模板 `ac-wsl-web` 来自 `ghcr.io/tencentcloud/cubesandbox-base:2026.16`，XFS 后端、4 GiB 可写层、49983 和 3081 端口。通过 envd 分块传入校验过的 Linux Node、项目模板锁定的 DSH 和 Web 补丁。在空工作区、未启动 DSH 时提交为 `ac-dsh-web`。模板固定在当前 XFS 节点上。
- WSL Ubuntu-24.04 中的 `/opt/ares-cube-poc/guest-os` 是独立 Ubuntu 根目录。临时 `ares-cube-node` 服务通过 systemd-nspawn 使用 WSL 的 KVM，限制 8 核、12 GiB。原版 `install-compute.sh` 和专用 Docker 运行于此。WSL 自身的 Docker CLI 仍连接 Docker Desktop。单独挂载 32 GiB 稀疏镜像 `cubelet.xfs` 到 `/data/cubelet`，未对原有分区格式化。
- `ares-cube` 网络命名空间隔离端口和路由。计算环境使用 `CUBELET_DEPLOYED_IN_BIG_POD=true`，仅在其私有网络设置临时端口范围 10000–19999。计算节点中的两个 loop 设备用于挂载模板写层。重启后必须重新确认空闲设备，切勿复用宿主已占用的 loop 号。
- 节点通过 `10.81.0.1` 的临时端口转发访问 Master、Ops 和 MinIO。反向由 `wsl-link` Pod 只接受指定控制面 Pod 地址，经本地转发链路到计算主网卡 `10.81.0.2`。WSL 的 27000、24080、28081 只绑定回环。测试中继依赖 Pod IP 和转发进程，生产应使用可直达的专用内网。
- **没有配置宿主开机自启。** WSL 或 Docker Desktop 重启后，先核对挂载、网络命名空间、Pod 地址及 `ares-cube-*` 服务。若中继 Pod IP 或许可来源变化，要更新中继和节点注册信息。不要直接重装或覆盖 XFS 镜像。现场启动和诊断文件在 WSL 测试目录的 `boot-node`、`inside`、`forwards`、`pf.sh`、`relay.py`。这些文件依赖本机环境，仓库脚本只负责复验已运行的环境。

```powershell
wsl.exe -d Ubuntu-24.04 -u root -- findmnt /data/cubelet
wsl.exe -d Ubuntu-24.04 -u root -- systemctl list-units 'ares-cube-*' --no-pager
wsl.exe -d Ubuntu-24.04 -u root -- /opt/ares-cube-poc/inside systemctl is-active cube-sandbox-cubelet cube-sandbox-ops-agent cube-sandbox-cube-egress-net cube-sandbox-cube-egress
```
