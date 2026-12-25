# 工作区备份代理与离线清理

[生产清单](../production/README.md) 使用网关镜像中的 `node dist/backup-proxy/index.js` 作为独立进程。服务端口 443 映射到容器 HTTPS 8443。`GET /healthz` 仅检查进程存活。独立构建入口见下方。

## 接入

| 使用方 | 配置 |
|---|---|
| 网关和代理 | `ARES_RESTIC_SIGNING_KEY` 使用同一串 64 位十六进制随机值，单独保管 |
| 网关 | `ARES_RESTIC_PROXY_URL=https://restic.example.internal`，不带子路径。`ARES_RESTIC_TOKEN_TTL_SECONDS` 默认 900 秒，最大 3600 秒。`RESTIC_PASSWORD` 由网关注入受控的备份进程 |
| 代理 | `ARES_DATABASE_URL` 指向 aresclaw，`ARES_TLS_CERT` 和 `ARES_TLS_KEY` 为证书和私钥路径。`ARES_RESTIC_PROXY_PORT` 默认 8443。仅在可信的前置服务终止 TLS 时配置 `ARES_RESTIC_TLS_TERMINATED=1` |
| 代理和清理任务 | `S3_ENDPOINT`、`S3_REGION`、`S3_BUCKET`、`S3_PREFIX`、`S3_FORCE_PATH_STYLE` 必须指向同一座独立备份桶。默认区域 `us-east-1`，默认前缀 `restic/v1/`，默认按路径访问 |
| 仅代理 | `S3_ACCESS_KEY`、`S3_SECRET_KEY` 允许列举对应前缀，读取对象，条件写入新对象，只能删除 `locks/*`。代理无需 `RESTIC_PASSWORD` |
| 仅清理任务 | `GC_DATABASE_URL`、`GC_S3_ACCESS_KEY`、`GC_S3_SECRET_KEY` 使用独立角色，允许维护和删除备份仓库对象。`RESTIC_PASSWORD` 与网关使用同一个 Secret |
| 仅文件导出任务 | `DUMP_DATABASE_URL`、`DUMP_S3_ACCESS_KEY`、`DUMP_S3_SECRET_KEY` 使用独立只读角色。`DUMP_WORKSPACE` 由运维任务绑定到获授权的账号，仅允许读取该账号仓库的对象。其余 S3 连接参数和 `RESTIC_PASSWORD` 与清理任务一致 |

代理的 PG 角色需要 `workspaces` 表 `workspace_id, owner_sub, lease_epoch, backup_enabled, repo_initialized` 列的 SELECT 权限以及 `repo_initialized, last_snapshot_id, updated_at` 列的 UPDATE 权限。清理角色需要读取 `workspaces` 的状态和快照信息，并在 `ac_environments` 上读写 `account, holder, expires_ms` 以复用网关租约。无需建表权限。

## 请求与故障处理

- 网关调用 `issueResticRepository(account, epoch, scope)`，通过 `RESTIC_REPOSITORY` 传递结果。URL 含短期凭据，日志不得记录完整 URL、Authorization 或密码。每个请求绑定同名账号、工作区、已开启备份的状态和 PG 当前租约。过期或错误凭据返回 401，越权返回 403，旧租约返回 409。
- `init` 只允许创建新仓库。只有 `config` 和有效命名的 `keys/<id>` 同时存在，才会提交 `repo_initialized`。`backup` 可写入新数据、索引和快照，`restore` 只读。三者可以创建与删除本仓库的锁。协议兼容 [restic REST 客户端](https://github.com/restic/restic/blob/master/internal/backend/rest/rest.go) 的 v1、v2 列表和区间读取。
- 每个账号仓库位于 `S3_PREFIX/users/<account>/workspaces/<account>/`。S3 必须支持 `If-None-Match: *`，上线前应对同名对象二次写入做冲突验证。上传按块转发，尾块写入前复核内容摘要和租约。快照上传成功后带原租约条件提交 `last_snapshot_id`。恢复只用该完整 ID。
- S3 与 PG 没有跨系统事务。若上传后租约已切换，代理返回 409，PG 保留原恢复点。若初始化期间中断且桶中已有配置或密钥，应先用运维凭据人工检查 `restic check` 及仓库归属。禁止以重建或清空仓库的方式重试恢复。

## 构建与清理

从仓库根目录构建。`GATEWAY_IMAGE` 指向已编译本次源码的内网网关镜像，`RESTIC_BIN_DIR` 仅放已校验的 Linux amd64 可执行文件 `restic`。

```sh
docker build -f deploy/intranet/backup-proxy/Dockerfile --target proxy \
  --build-arg GATEWAY_IMAGE="$GATEWAY_IMAGE" -t "$PROXY_IMAGE" deploy/intranet/backup-proxy
docker build -f deploy/intranet/backup-proxy/Dockerfile --target gc \
  --build-arg GATEWAY_IMAGE="$GATEWAY_IMAGE" -t "$GC_IMAGE" "$RESTIC_BIN_DIR"
```

[定时任务示例](gc-cronjob.yaml) 在上海时间 03:00 串行处理已销毁、有恢复点的仓库。按现场修改镜像、S3 和 Secret 引用。使用私有 CA 时挂载信任链，并设置 `NODE_EXTRA_CA_CERTS` 和 `SSL_CERT_FILE`。终端直接执行 `node dist/backup-proxy/gc.js` 也可预览。

默认执行 `restic forget --keep-last 20 --keep-hourly 24 --keep-daily 7 --dry-run --json`，输出工作区数、计划删除数、实际删除数、跳过数、失败数。预览期间会短暂使用网关租约和 restic 锁。已被网关占用的账号自动跳过。显式添加 `--apply` 后，程序确认当前恢复点在保留集合内，再次复核租约、状态和恢复点，按预览中的完整快照 ID 执行 `restic forget --prune`。失去租约会中止子进程。有失败项时任务返回非零退出码。

## 免启动沙盒读取一个文件

在含 restic 的运维镜像中使用独立导出凭据执行以下命令。PG 只授予读取授权工作区归属、备份状态和恢复点的权限，S3 只授予对应仓库的 List/Get 权限。文件路径和账号均为命令参数，任务凭据和授权范围由运维平台提供。

```sh
umask 077
node dist/backup-proxy/dump.js "$DUMP_WORKSPACE" /home/user/workspace/report.csv > report.csv.part &&
  mv -n report.csv.part report.csv
```

使用容器运行时，覆盖默认入口为 `node`，传入 `dist/backup-proxy/dump.js`、账号和路径。程序只使用 PG 中的完整 `last_snapshot_id`。逻辑路径 `/home/user/workspace/` 和 `/home/user/.dsh/` 分别映射为当前沙盒的 `/workspace/project/` 和 `/home/user/.dsh-cloud/`。先用 `restic ls` 确认精确路径指向普通文件，再复核恢复点并通过 `restic dump` 流式输出。拒绝目录、符号链接、路径穿越及其他根目录。执行失败时丢弃临时文件。

## 离线验证

```sh
node --import tsx --test test/backup-proxy*.test.ts
ARES_TEST_RESTIC_BIN=/usr/local/bin/restic node --import tsx --test test/backup-proxy*.test.ts
```

第一条命令使用本机 HTTP 回环、真实 S3 SDK 和内存 SQLite。第二条增加真实 restic 的初始化、备份、完整性检查、指定快照恢复、S3 保留策略预览和单文件导出。测试数据留在临时目录和内存中，不连接部署环境。
