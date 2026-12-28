# 网关镜像发布与维护

部署脚本使用同一份网关镜像。生产的 `restic-proxy` 切换启动命令运行 `dist/backup-proxy/index.js`。内网模板中的 DSH 和 `ac-backupd` 需要单独构建。

## 构建应用镜像

从 Linux amd64 管理机的部署目录根运行。先按 [源码构建](../FROM-GIT.md) 或 [离线重建](../source/README.md) 准备依赖。为每次发布填写新的 `GATEWAY_TAG`，确认内网仓库中已有 `node:24.22.3-bookworm-slim`。

```bash
source ./site.env
docker login "${REGISTRY%%/*}"
bash source/rebuild.sh source/aresclaw-cloud gateway
bash gateway/build.sh
```

如果交付物已按当前提交生成，可以跳过重建。使用单独的开发克隆时改用对应的源码路径。`gateway/build.sh` 会用 `gateway/Dockerfile`、`gateway/app.tgz` 和 `assets/gateway-deps.tgz` 构建并推送 `$REGISTRY/aresclaw-gateway:$GATEWAY_TAG`。两套内网清单都使用 DSH 插件模式，网关不需要模型服务密钥。静态资源由模板中的 DSH 提供。

## 更新与回退

发布前保留旧版镜像、站点配置、模板及凭据，核实数据库迁移与旧版本的兼容性。未完成的任务和正在传输的数据需要单独检查。

**单节点开发**　`ac-gateway` 使用单副本 `Recreate`，更新期间网站会短暂中断。应用脚本会执行业务库迁移。

```bash
python3 k8s/deploy.py check
python3 k8s/deploy.py gateway
python3 k8s/deploy.py status
```

仅修改通过环境变量注入的 Secret 时，使用 `kubectl --context "$CONTEXT" -n "$NS" rollout restart deployment/ac-gateway` 使其生效。回退时恢复旧标签和匹配配置，再执行 `gateway`。

**生产**　同步更新站点 YAML 的 `registry` 和 `gatewayTag`。Secret 有变动时递增 `configRevision`。先检查迁移，按 [生产升级步骤](../production/README.md) 发布代理与三副本网关。生产脚本没有自动迁移现有沙盒或其数据。

## 重启后检查什么

| 情况 | 处理方式 |
| --- | --- |
| 网关重启或请求落到其他副本 | 保留 `ac-gateway-state`，核查业务库中的绑定与 Cube 原生状态。可复用运行中实例时直接访问原沙盒。已有 WebSocket 断线需客户端重连 |
| 原沙盒已暂停 | 核对暂停记录和归档版本，通过 Cube 的 `connect` 恢复原实例。暂停本身不重建虚机 |
| 实例失联 | 先排查 CubeAPI、CubeProxy 和计算节点。超时或列表缺项不能视为实例已删除。确认实例消失后，能恢复的内容取决于最近成功的备份和沙盒策略 |
| 登录异常 | 密码登录依赖 PG 中有效的会话记录和账号配置。共享 OAuth 依赖 HTTPS、相同的状态密钥和匹配的 OIDC 配置。切换至 OAuth 会清除原密码会话 |
| 归档失败 | 检查 S3 权限、磁盘、证书和容量。生产还需检查代理、来宾助手和备份锁删除权限。同步未完成时保留原实例排查 |

单节点开发没有启用 `ARES_WORKSPACE_POLICIES`，按工作目录和 DSH 状态分别生成 S3 归档。生产清单启用多沙盒策略，持久化按 [业务模板](../sql/README.md) 和单个沙盒的设置执行。`ARES_MAX_ARCHIVE_BYTES` 默认 100 MiB，约束网关传输的压缩归档。工作目录的单文件 100 MiB 过滤另行生效。调大前者不会取消后者。详见 [备份与恢复](../backup-proxy/README.md)。

备份两库、S3 数据、计算节点快照、Helm 配置和相应 Secret。开发环境另保留 `ac-bootstrap` 和网关数据卷。生产还需保留 `ac-restic-repository` 的仓库密码。恢复时隔离旧实例，检查存档和加密密钥是否匹配。
