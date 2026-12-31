# 沙盒备份、恢复与离线运维

[生产清单](../production/README.md) 通过网关镜像另起 `node dist/backup-proxy/index.js`，Service 的 443 端口映射到 HTTPS 8443。沙盒中的 `ac-backupd` 使用 Restic 经代理直接写入 S3（网关不再维护独立的 tar/zstd 归档包）。`GET /healthz` 只证明代理进程可响应，完整可用性需要验证写入、删锁和按快照恢复。

## 怎样定位一个沙盒的数据

在 `aresclaw` 库按 `owner_sub` 和 `sandbox_id` 查询 `sandboxes`。同一用户可有多个沙盒。重建更换 `cube_sandbox_id`，文件与会话仍按原 `sandbox_id` 恢复。全部对象存储路径统一采用 `users/<owner_sub>/sandboxes/<sandbox_id>/` 前缀：

| 存储 | 生产清单的路径或字段 | 用途 |
| --- | --- | --- |
| Restic 仓库 | `restic/v1/users/<owner_sub>/sandboxes/<sandbox_id>/` | 项目文件和允许保存的 DSH 数据，默认沙盒的 `sandbox_id` 等于账号名 |
| Web 会话文件（直传） | `aresclaw/v1/users/<owner_sub>/sandboxes/<sandbox_id>/artifacts/...` | 门户经 `POST /_ac/api/artifacts/presign` 直传/直下的会话附件 |
| PG 状态（`sandboxes`） | `backup_enabled`、`repo_initialized`、`last_snapshot_id`、`lease_epoch` | 是否开启备份、仓库是否初始化、当前已确认恢复点和写入代次 |

表中两个前缀分别来自代理和网关的 `S3_PREFIX`，现场若修改，按各服务实际配置查找。判断是否可恢复要检查 PG 的 `last_snapshot_id` 并实际读回文件。

## 备份与恢复时机

- **首次启动与运行中备份**。启用备份后，网关通过 envd 初始化仓库，在发布运行状态前确认 PG 已提交首份快照。没有快照时这一步增加一次 Restic 扫描和上传，失败会阻止启动。已有恢复点的实例不会重复执行首次备份。来宾守护进程 `ac-backupd` 第一次定期检查在 45 秒加 0 至 29 秒错峰后执行，后续每轮结束后再等约 45 秒，数据未变时允许跳过。存量沙盒请先[核对恢复点](../sql/README.md#核对历史沙盒的恢复点)。
- **手动同步**。使用已登录的门户会话，向 `POST /_ac/api/sync?sandbox_id=<sandbox_id>` 提交同步。运行中的备份沙盒会强制请求来宾 Restic 生成新快照并核对 PG 提交（返回 `snapshotId`、`updatedAt`、`skippedLargeFiles`）。省略 `sandbox_id` 指向默认沙盒。不要在未确认恢复成功的空目录上同步。
- **原生暂停和连接**。网关在暂停前触发同步，随后用 Cube 的 `pause` 和 `connect` 保留并唤醒原实例。成功连回原机时跳过 S3 重建。未开启文件备份的暂停实例可能是唯一副本，不要手工销毁。
- **销毁重建**。网关正常销毁运行实例前停止 DSH，再做最终同步。备份失败会中止本次回收。新实例启动 DSH 之前按 PG 的完整 `last_snapshot_id` 恢复工作区与 DSH 数据目录。按池注册的 `preStop` 另有短时 `flush` 兜底，宕机时依赖最近一次已成功提交的 Restic 快照。

### 滚动更新期间的启动与恢复

先发布代理和网关，再切换含新版 `guest/ac-backupd` 的模板。现有虚机继续使用原程序。回退时先切回旧模板，等在途初始化完成后再回退代理。新版来宾首次初始化时用 `restic cat config` 检查仓库，只有退出码 10 才尝试创建。若仓库能打开，来宾使用初始化票据向同一仓库的 `POST commit` 补确认。代理检查归属、代次、备份开关和仓库对象。网关最终核对同一代次的 PG 初始化标记，避免把丢失响应当成未提交。

来宾只对明确的短暂连接故障和 502、503、504 等错误重试。初始化、快照下载、启动前的只读探测各最多尝试 3 次，重试前分别等待 1 秒和 3 秒。初始化和恢复各沿用原有 280 秒总预算，探测共用 10 秒。认证失败、代次冲突和未知错误直接返回失败。重试不延长沙盒的启动期限。

恢复固定使用同一快照，每次下载前清理上次的临时目录。成功后只安装一次文件。启动备份守护进程前，同一代次重复请求相同快照与恢复策略会复用结果。正式目录安装失败时停止启动，保留原恢复点，不重放文件替换。大快照在故障时可能重复传输。手动备份及用户操作没有增加自动重放。

### 哪些文件能恢复

| 范围 | 保存规则 |
| --- | --- |
| `/root/workspace/` | 受 `backup_enabled` 控制。常规项目忽略 `node_modules`、`.venv`、`__pycache__`、`target` 和 `dist` 等生成目录。`.agents/skills/` 与 `.dsh/skills/` 中随 Skill 发布的依赖保留 |
| `/root/.dsh/` | `session_persist` 控制 `sessions/` 和 `attachments/`。排除 `.credentials.yaml` 与 `storages/session_projcache`。DSH 登录凭据需要重新建立 |
| 个人配置与 Skill | `profile_persist` 控制 `profiles/`，`allow_skill_install` 控制 `skills/`、`agent-skills/`。允许安装时，`~/.agents/skills` 指向 DSH 数据目录内的 `agent-skills/`。受管模板恢复时保留镜像自带配置 |

沙盒里的 DSH、终端和备份程序共用 `root` 身份。用户可以修改或停止备份程序，也能读取该沙盒的仓库密码和当前短期票据。只备份表中列出的数据，系统包、`/etc` 和 `/root` 下的其他文件不会随重建恢复。

项目单文件超过 **100 MiB** 会被跳过。检查 `CUBE_BACKUP_SKIPPED_LARGE_FILES`，发现不完整文件备份时网关会拒绝暂停或销毁运行实例并报 `sandbox-backup-incomplete-large-files`。运行中同步成功不代表超限文件已保存，请将大文件另行保存并核对后再回收。

网关刷新来宾备份配置时，若当前租约下最近一次自动备份失败，会记录 `CUBE_AUTO_BACKUP_FAILED`。下一次自动备份成功后解除，文件无变化也算成功。刷新请求失败会记录 `CUBE_AUTO_BACKUP_STATUS_UNKNOWN`。按沙盒 ID 排查连续告警，核对代理访问和最近一次确认的快照。该检查只采样最近结果，不能证明恢复点时效。启用失败上报需用新版 `guest/ac-backupd` 重建并发布模板，旧模板仍可刷新。

模板使用 `ac-backupd` 和配套的 [restic.exclude](../template/restic.exclude)。助手发现两个备份根目录内存在嵌套挂载时停止备份。Cube OverlayFS 上普通文件和父目录的设备号可能不同，使用 `--one-file-system` 会漏掉文件。

## 连接与权限

| 使用方 | 配置 |
| --- | --- |
| 网关和代理 | 共用 `ARES_RESTIC_SIGNING_KEY`，32 个随机字节编码为 64 位十六进制 |
| 网关 | `ARES_RESTIC_PROXY_URL=https://restic.example.internal`，不带子路径。`ARES_RESTIC_TOKEN_TTL_SECONDS` 默认 900 秒，最大 3600 秒。`RESTIC_PASSWORD` 作为主密钥长期保管。网关按账号和逻辑沙盒 ID 派生仓库密码，只把该仓库的密码交给来宾。重建时沿用逻辑沙盒 ID |
| 代理 | `ARES_DATABASE_URL` 指向 `aresclaw`。`ARES_TLS_CERT`、`ARES_TLS_KEY` 为证书、私钥路径。`ARES_RESTIC_PROXY_PORT` 默认 8443。仅可信前置服务终止 TLS 时设 `ARES_RESTIC_TLS_TERMINATED=1`。若对象存储不支持 2024+ `PutObject If-None-Match: *`（如 OceanStor Pacific 8.2），设置 `ARES_S3_COMPAT=basic` 或 `ARES_S3_CONDITIONAL_PUT=0`（改用 `HeadObject` 判重） |
| 代理、GC 和导出 | `S3_ENDPOINT`、`S3_REGION`、`S3_BUCKET`、`S3_PREFIX`、`S3_FORCE_PATH_STYLE` 指向同一备份桶和前缀，默认区域 `us-east-1`，默认按路径访问。GC 和导出直接走 S3，须配置与网关一致的主密钥 `RESTIC_PASSWORD`，代理无需仓库密码 |
| 代理身份 | `S3_ACCESS_KEY`、`S3_SECRET_KEY`。授予仓库前缀的 List/Get/Put，允许条件写 `If-None-Match: *`（若支持）。仅允许删除 `<前缀>users/*/sandboxes/*/locks/*` |
| GC 身份 | `GC_DATABASE_URL`、`GC_S3_ACCESS_KEY`、`GC_S3_SECRET_KEY`。允许维护仓库和删除旧对象 |
| 单文件导出身份 | `DUMP_DATABASE_URL`、`DUMP_S3_ACCESS_KEY`、`DUMP_S3_SECRET_KEY`。只读授权沙盒的 PG 归属、状态和快照，S3 限定该仓库的 List/Get。由运维平台绑定 `DUMP_SANDBOX_ID` |

代理 PG 角色需读取 `sandboxes` 的 `sandbox_id, owner_sub, lease_epoch, backup_enabled, repo_initialized, last_snapshot_id, last_sync_revision`，并更新 `repo_initialized, last_snapshot_id, last_synced_at, oversized_skipped_count, last_sync_revision, updated_at`。GC 角色需读取沙盒状态和快照，在 `ac_environments` 上读取、插入和更新 `account, holder, expires_ms`。无需建表权限。

### 快照确认协议

启用备份时，助手先读取 `GET /{sandbox_id}/commit` 验证代理，再向网关返回 `commitVersion=1`。助手在备份前读取 `GET /{sandbox_id}/commit`，Restic 成功退出并返回完整快照 ID 后才提交 `POST /{sandbox_id}/commit/{id}`。代理核对当前租约、对象和原恢复点；失败时保留已确认的恢复点，下一轮强制备份。

## 故障定位

网关签发的 `RESTIC_REPOSITORY` 含短期凭据，请勿打印 URL、Authorization 或密码。代理按账号、沙盒、备份开关和当前 `lease_epoch` 校验请求。`init` 创建仓库，`backup` 写入数据、索引和快照，`restore` 读取。三者均需操作本仓库的锁。

| 现象 | 核对项 |
| --- | --- |
| 401 或 403 | 401 核对签名和有效期。403 核对票据路径、归属、操作范围与备份开关 |
| 409 | 核对旧代次、仓库初始化状态或 S3 同名对象条件写冲突。上传后若代次已切换，PG 保留原恢复点 |
| `DELETE locks/...` 反复返回 502 | 检查 S3 审计中的 `DeleteObject`。代理把 S3 的 `AccessDenied` 映射为 502，Restic 会重试。检查上述锁前缀权限，成功时代理返回 200，随后 HEAD 为 404 |
| 初始化中断 | 只有 `config` 或只有 `keys/<id>` 时拒绝重新建库。若 PG 和桶状态仍不符，核对归属和 `restic check`，不要清空重建 |
| 恢复点不明 | `RESTIC_RESTORE_SNAPSHOT` 后为完整快照 ID 文本不含换行的 SHA-256 前 12 位。用它匹配读取记录，再检查沙盒内数据 |

## 构建和维护

在部署目录执行。`GATEWAY_IMAGE` 指向同版本已编译的网关镜像，`RESTIC_BIN_DIR` 只放已校验的 Linux amd64 可执行文件 `restic`。生产清单直接使用网关镜像启动代理，独立代理镜像按需构建。

```bash
docker build -f backup-proxy/Dockerfile --target proxy \
  --build-arg GATEWAY_IMAGE="$GATEWAY_IMAGE" -t "$PROXY_IMAGE" backup-proxy
docker build -f backup-proxy/Dockerfile --target gc \
  --build-arg GATEWAY_IMAGE="$GATEWAY_IMAGE" -t "$GC_IMAGE" "$RESTIC_BIN_DIR"
```

[GC 定时任务](gc-cronjob.yaml) 默认上海时间 03:00 预览。替换镜像、S3 和 Secret 引用，私有 CA 挂载后按需设置 `NODE_EXTRA_CA_CERTS` 和 `SSL_CERT_FILE`。任务只检查 `terminated`、启用备份、已初始化的沙盒。缺少已确认恢复点时报告失败且不清理。其余沙盒逐个申请网关过渡操作使用的 PG 租约，已被占用的沙盒会跳过。

`node dist/backup-proxy/gc.js` 按 `--keep-last 20 --keep-hourly 24 --keep-daily 7` 预览，输出沙盒数、计划删除数、实际删除数、跳过数和失败数。有失败项时退出码非零。预览中必须能找到当前恢复点，即使它超出保留窗口也会从删除列表中排除。启用 `--apply` 后，再次复核租约、状态和快照，按预览的完整 ID 执行 `forget --prune`。运行中、暂停中和已删除 PG 记录的仓库均不在本次清理范围内。

### 不启动沙盒导出单个文件

`dump.js` 接收账号和文件路径，仅支持与账号同名的默认沙盒。`DUMP_SANDBOX_ID` 必须等于账号名，程序在 PG 核对归属。在含 Restic 的 GC 镜像中使用时，将入口覆盖为 `node`。

```bash
umask 077
tmp=$(mktemp ./report.csv.part.XXXXXXXX)
node dist/backup-proxy/dump.js "$ACCOUNT" /root/workspace/report.csv > "$tmp" &&
  mv -n "$tmp" report.csv
```

项目文件使用 `/root/workspace/`，DSH 文件使用 `/root/.dsh/`。导出路径与快照内的实际路径一致。程序在 PG 指定的快照内核对普通文件和完整路径，复核恢复点再流式导出。失败时丢弃临时文件。目录、符号链接、路径穿越和其他根目录不支持导出。
