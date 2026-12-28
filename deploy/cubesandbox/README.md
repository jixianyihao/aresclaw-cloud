# Docker Desktop 与 WSL 混合环境

本目录服务于已有的本机开发环境。Docker Desktop 的 K8s 运行 CubeSandbox 控制面和网关。Ubuntu-24.04 中的独立 Linux 环境运行 Cubelet、CubeEgress、ops-agent 和 KVM 虚机。内网新环境请从 [部署入口](../intranet/START-HERE.md) 开始，使用独立 Linux 主机。

| 文件 | 用途 |
| --- | --- |
| [wsl-values.yaml](wsl-values.yaml)、[wsl-postrender.py](wsl-postrender.py) | CubeSandbox v0.9.1-rc1 的本机 Helm 覆盖项与渲染检查 |
| [wsl-postgres.yaml](wsl-postgres.yaml)、[gateway.yaml](gateway.yaml) | 本地 PostgreSQL 和单副本网关基础清单。内网开发脚本会读取并改写这两个资源模板 |
| [wsl-gateway.sh](wsl-gateway.sh) | 使用本机已有依赖、静态资源与 PVC 部署单副本网关。会修改 `ac-gateway`，不要用来更新已有三副本或 Restic 部署 |
| [ops-webui.sh](ops-webui.sh) | 检查或创建本机运维界面，提供回环端口转发 |
| [wsl-verify.sh](wsl-verify.sh) | 在临时 Pod 内验证基础镜像、DSH 和 S3 归档，使用 [回环模型](test-model.mjs) |

## 查看现有环境

在开发机 PowerShell 中运行。先看实际部署，尤其是网关副本数、备份代理与已登记的模板。基础清单不包含本机后续添加的全部配置。

```powershell
kubectl.exe --context docker-desktop -n aresclaw-cube-poc get deployments,pods,services
wsl.exe -d Ubuntu-24.04 -u root -- systemctl list-units 'ares-cube-*' --no-pager
wsl.exe -d Ubuntu-24.04 -u root -- /opt/ares-cube-poc/inside findmnt -T /data/cubelet
wsl.exe -d Ubuntu-24.04 -u root -- /opt/ares-cube-poc/inside systemctl is-active cube-sandbox-cubelet cube-sandbox-ops-agent cube-sandbox-cube-egress-net cube-sandbox-cube-egress
```

- WSL 的 `/opt/ares-cube-poc` 保存宿主机脚本、专用根目录、XFS 镜像和本机凭据。该目录没有纳入 Git。仅排查需要的文件，避免复制凭据。重启后先确认 KVM、挂载、空闲 loop 设备、网络命名空间和时钟，保留现有磁盘。
- 计算节点经转发访问 Master、Ops 和 MinIO。启用本机 Restic 时同时检查 `ares-cube-pf-restic` 和 `10.81.0.1:18443`。控制面的反向连接依赖 `wsl-link` 和允许的 Pod 来源。Pod IP 变化后核对转发配置与节点注册信息。
- 本机站点和运维界面的回环端口通常为 14318 和 14319。先检查实际转发状态。CubeAPI 密钥、流量令牌及 envd 凭据只供受信服务使用。
