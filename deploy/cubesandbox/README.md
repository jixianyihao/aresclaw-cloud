# Docker Desktop 与 WSL 混合环境

Docker Desktop 的 K8s 运行 CubeSandbox 控制面和网关。WSL Ubuntu 24.04 运行 Cubelet、CubeEgress、ops-agent 和 KVM 虚机。使用独立 Linux 计算节点时见[内网部署](../intranet/START-HERE.md)。

| 文件 | 用途 |
| --- | --- |
| [wsl-values.yaml](wsl-values.yaml)、[wsl-postrender.py](wsl-postrender.py) | CubeSandbox v0.9.1-rc1 的本机 Helm 覆盖项与渲染检查 |
| [wsl-postgres.yaml](wsl-postgres.yaml)、[gateway.yaml](gateway.yaml) | 本地 PostgreSQL 和单副本网关基础清单。内网开发脚本会读取并改写这两个资源模板 |
| [wsl-gateway.sh](wsl-gateway.sh) | 使用本机已有依赖、静态资源与 PVC 部署单副本网关。会修改 `ac-gateway`，不要用来更新已有三副本或 Restic 部署 |
| [ops-webui.sh](ops-webui.sh) | 检查或创建本机运维界面，提供回环端口转发 |

## 服务与网络

使用 `wsl-gateway.sh` 前，在 `ac-gateway-db` 指向的业务库上完成[数据库初始化](../intranet/sql/README.md)。可在仓库根目录运行 `python3 deploy/intranet/k8s/migrate.py | psql -X -v ON_ERROR_STOP=1 "$ARES_DATABASE_URL"`。确认连接的是专用业务库，勿使用 Cube 控制库。

以下 PowerShell 命令显示 K8s 工作负载、WSL 服务和计算节点的数据盘挂载。

```powershell
kubectl.exe --context docker-desktop -n aresclaw-cube-poc get deployments,pods,services
wsl.exe -d Ubuntu-24.04 -u root -- systemctl list-units 'ares-cube-*' --no-pager
wsl.exe -d Ubuntu-24.04 -u root -- /opt/ares-cube-poc/inside findmnt -T /data/cubelet
wsl.exe -d Ubuntu-24.04 -u root -- /opt/ares-cube-poc/inside systemctl is-active cube-sandbox-cubelet cube-sandbox-ops-agent cube-sandbox-cube-egress-net cube-sandbox-cube-egress
```

- WSL 的 `/opt/ares-cube-poc` 存放宿主机脚本、专用根目录、XFS 镜像和本机凭据。该目录由宿主机维护，仓库不包含这些文件。
- 计算节点经端口转发访问 Master、Ops 和 MinIO。控制面通过 `wsl-link` 连接计算节点。Pod IP 变化时需核对允许的来源和节点注册地址。
- 网关和运维界面分别使用回环端口 `14318` 和 `14319`。CubeAPI 密钥、流量令牌及 envd 凭据仅供受信服务使用。
