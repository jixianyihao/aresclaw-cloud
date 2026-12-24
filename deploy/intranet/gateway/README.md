# 网关构建与维护

在 Linux amd64 管理机上，从交付包根目录执行。先按 [安装说明](../START-HERE.md) 导入镜像，确认 `REGISTRY` 和 `GATEWAY_TAG` 已填写并已登录内网 Docker 仓库。

```bash
bash gateway/build.sh
```

构建使用内网 `node:24.22.3-bookworm-slim`、Dockerfile、`gateway/app.tgz` 和 `assets/gateway-deps.tgz`，推送到 `$REGISTRY/aresclaw-gateway:$GATEWAY_TAG`。网关以 UID 1000 运行，挂载 `/srv/data`。DSH 页面资源由当前模板提供，避免网关保留旧版插件静态资源。

## 修改后发布

按 [离线开发说明](../source/README.md) 获取 `source/dev`。选择新 `GATEWAY_TAG`，保留旧标签和对应配置以便回退。确认用户没有正在执行的任务，工作区已成功同步。

```bash
bash source/rebuild.sh source/dev gateway
bash gateway/build.sh
python3 k8s/deploy.py check
python3 k8s/deploy.py gateway
python3 k8s/deploy.py status
```

网关以单副本 Recreate 更新，短时中断连接。修改 Secret 后可用 `kubectl --context "$CONTEXT" -n "$NS" rollout restart deployment/ac-gateway` 让新环境变量生效。密码登录可从 PG 恢复，OAuth 需要重新授权。启用 OAuth 时原密码会话失效。

## 归档与重启

- 依据 [Final v1.2 第 5.2 节](../source/aresclaw-cloud/docs/final-architecture-plan.md)，网关每 30 秒按 `GET /v2/sandboxes` 分页核对已登记的 Cube 实例。列表漏项或状态未知会再查单台。只在确认 404 后清理本地绑定及凭据。不会根据列表接管其他业务的实例，或从列表重建 DSH 登录。
- 成功暂停后，网关在业务库记录加密的恢复信息。重启后核对归档版本，连接原实例并重新建立 DSH 登录态。控制面短时不可达时重试，确认实例已消失才走归档恢复。模板升级后仍按原实例恢复，不套用新模板。
- 运行态异常断电时无法保证找回进程及未同步改动。先从 CubeOps 确认实例状态和最近归档，再处理遗留实例。多副本接管和跨计算节点迁移未实现。
- 工作区与 DSH 状态分别生成归档。指纹未变时检查对象元数据并复用已有归档，变化的一侧重新打包。没有使用 rclone 或文件级增量。恢复会校验内容。保留旧版本中仍被当前清单引用的对象，不能仅按对象年龄清理。
- `ARES_MAX_ARCHIVE_BYTES` 默认 104857600 字节（100 MiB）。大文件需预留网关内存、临时磁盘及传输时间。调高上限后仍为整包处理。同步失败先处理存储或容量问题，再重试，避免强制回收未保存的实例。
- 备份并匹配恢复 PG、MinIO、网关卷、计算节点快照、Helm 配置和命名空间 Secret。特别保留 `ac-gateway-state` 原密钥、`ac-bootstrap`、`ac-web-users` 及可选的 `ac-web-oauth`。恢复时先隔离旧实例，防止两套网关同时接管。若丢失状态密钥，无法解密已有 envd 令牌及暂停记录。
