# 沙盒备份、恢复与离线运维

[生产清单](../production/README.md) 通过网关镜像另起 `node dist/backup-proxy/index.js`，Service 的 443 端口映射到 HTTPS 8443。沙盒中的 `ac-backupd` 使用 Restic 经代理写入 S3。网关另外维护 DSH 归档。`GET /healthz` 只证明代理进程可响应，完整可用性需要验证写入、删锁和按快照恢复。

## 怎样定位一个沙盒的数据

在 `aresclaw` 库按 `owner_sub` 和 `sandbox_id` 查询 `sandboxes`。同一用户可有多个沙盒。重建更换 `cube_sandbox_id`，文件与会话仍按原 `sandbox_id` 恢复。对象键中的固定目录名 `workspaces/` 保持不变，旧仓库和归档无需搬迁。

| 存储 | 生产清单的路径或字段 | 用途 |
| --- | --- | --- |
| Restic 仓库 | `restic/v1/users/<owner_sub>/workspaces/<sandbox_id>/` | 项目文件和允许保存的 DSH 数据，默认沙盒的 `sandbox_id` 等于账号名 |
| 网关归档 | `aresclaw/v1/users/<owner_sub>/workspaces/<sandbox_id>/` | `manifest.json` 指向版本索引、个人状态和会话分片。默认沙盒沿用 `aresclaw/v1/users/<owner_sub>/` |
| PG 状态 | `backup_enabled`、`repo_initialized`、`last_snapshot_id`、`lease_epoch` | 是否开启备份、仓库是否初始化、当前恢复点和写入代次 |

表中两个前缀分别来自代理和网关的 `S3_PREFIX`，现场若修改，按各服务实际配置查找。网关兼容旧清单已有的用户级 `profile/` 引用。使用 Restic 时，网关不会再打包整份项目目录，`/_ac/api/sync` 返回的 `fileCount` 可以为 0。判断是否可恢复要检查 PG 快照并实际读回文件。

## 备份与恢复时机

- **运行中**。启用沙盒备份后，网关通过 envd 初始化仓库并启动来宾守护进程。第一次自动检查在 45 秒加 0 至 29 秒错峰后执行，后续每轮结束后再等约 45 秒。数据未变时允许跳过。网关周期同步可复用 PG 已有快照，归档清单和最近快照的时间不一定相同。
- **手动同步**。使用已登录的门户会话，在主站向 `POST /_ac/api/sync?sandbox_id=<sandbox_id>` 提交同步。运行中的备份沙盒会强制请求新快照并核对 PG。省略 `sandbox_id` 会指向主站默认沙盒。不要在未确认恢复成功的空目录上同步。
- **原生暂停和连接**。网关在暂停前同步，随后用 Cube 的 `pause` 和 `connect` 保留并唤醒原实例。成功连回原机时跳过 S3 重建。未开启文件备份的暂停实例可能是唯一副本，不要手工销毁。
- **销毁重建**。网关正常销毁运行实例前停止 DSH，再做最终同步。备份失败会中止本次回收。新实例启动 DSH 之前按 PG 的完整快照 ID 恢复两个目录。只有同一快照关联的 `periodic` 或 `manual` 清单才会补导入 DSH 归档，防止旧归档覆盖更新的快照。按池注册的 `preStop` 另有短时 `flush` 兜底，宕机时只能依赖已成功提交的数据。

### 哪些文件能恢复

| 范围 | 保存规则 |
| --- | --- |
| `/workspace/project/` | 受 `backup_enabled` 控制。常规项目忽略 `node_modules`、`.venv`、`__pycache__`、`target` 和 `dist` 等生成目录。`.agents/skills/` 与 `.dsh/skills/` 中随 Skill 发布的依赖保留 |
| `/home/user/.dsh-cloud/` | `session_persist` 控制 `sessions/` 和 `attachments/`。排除 `.credentials.yaml` 与 `storages/session_projcache`。DSH 登录凭据需要重新建立 |
| 个人配置与 Skill | `profile_persist` 控制 `profiles/`，`allow_skill_install` 控制 `skills/`、`agent-skills/`。允许安装时，`~/.agents/skills` 指向 DSH 数据目录内的 `agent-skills/`。受管模板恢复时保留镜像自带配置 |

项目单文件超过 **100 MiB** 会被跳过。检查 `CUBE_BACKUP_SKIPPED_LARGE_FILES`，发现不完整文件备份时网关会拒绝暂停或销毁运行实例并报 `sandbox-backup-incomplete-large-files`。运行中同步成功不代表超限文件已保存。`ARES_MAX_ARCHIVE_BYTES` 另行限制网关归档大小，调整它不会提高项目单文件上限。将大文件另行保存并核对后再回收。

模板使用 `ac-backupd` 和配套的 [restic.exclude](../template/restic.exclude)。助手发现两个备份根目录内存在嵌套挂载时停止备份。Cube OverlayFS 上普通文件和父目录的设备号可能不同，使用 `--one-file-system` 会漏掉文件。

## 连接与权限

| 使用方 | 配置 |
| --- | --- |
| 网关和代理 | 共用 `ARES_RESTIC_SIGNING_KEY`，32 个随机字节编码为 64 位十六进制。网关开启 `ARES_WORKSPACE_POLICIES=1` |
| 网关 | `ARES_RESTIC_PROXY_URL=https://restic.example.internal`，不带子路径。`ARES_RESTIC_TOKEN_TTL_SECONDS` 默认 900 秒，最大 3600 秒。`RESTIC_PASSWORD` 通过受控进程传给来宾，需长期安全保管 |
| 代理 | `ARES_DATABASE_URL` 指向 `aresclaw`。`ARES_TLS_CERT`、`ARES_TLS_KEY` 为证书、私钥路径。`ARES_RESTIC_PROXY_PORT` 默认 8443。仅可信前置服务终止 TLS 时设 `ARES_RESTIC_TLS_TERMINATED=1`。若对象存储不支持 2024+ `PutObject If-None-Match: *`（如 OceanStor Pacific 8.2），设置 `ARES_S3_COMPAT=basic` 或 `ARES_S3_CONDITIONAL_PUT=0`（改用 `HeadObject` 判重） |
| 代理、GC 和导出 | `S3_ENDPOINT`、`S3_REGION`、`S3_BUCKET`、`S3_PREFIX`、`S3_FORCE_PATH_STYLE` 指向同一备份桶和前缀，默认区域 `us-east-1`，默认按路径访问。GC 和导出直接走 S3，须配置 `RESTIC_PASSWORD`，代理无需仓库密码 |
| 代理身份 | `S3_ACCESS_KEY`、`S3_SECRET_KEY`。授予仓库前缀的 List/Get/Put，允许条件写 `If-None-Match: *`。仅允许删除 `<前缀>users/*/workspaces/*/locks/*` |
| GC 身份 | `GC_DATABASE_URL`、`GC_S3_ACCESS_KEY`、`GC_S3_SECRET_KEY`。允许维护仓库和删除旧对象 |
| 单文件导出身份 | `DUMP_DATABASE_URL`、`DUMP_S3_ACCESS_KEY`、`DUMP_S3_SECRET_KEY`。只读授权沙盒的 PG 归属、状态和快照，S3 限定该仓库的 List/Get。由运维平台绑定 `DUMP_SANDBOX_ID`，未设置时沿用旧变量 `DUMP_WORKSPACE` |

代理 PG 角色需读取 `sandboxes` 的 `sandbox_id, owner_sub, lease_epoch, backup_enabled, repo_initialized, last_snapshot_id`，并更新 `repo_initialized, last_snapshot_id, updated_at`。GC 角色需读取沙盒状态和快照，在 `ac_environments` 上读取、插入和更新 `account, holder, expires_ms`。无需建表权限。

### 快照确认协议切换

1. 暂停新分配、定时唤醒和热备补充。用当前版本为所有启用备份的实例完成最终备份，核对快照并验证恢复。暂停实例也要逐一核对，必要时先用当前版本恢复运行。未备份或恢复未验证的实例必须保留，不能为切换协议直接销毁。
2. 排空已验证的旧实例和旧热备。切换模板别名不会更新已存在的实例。升级前补授代理对 `last_snapshot_id` 的读取权限。
3. 在维护窗口内同步切换全部代理和所有使用 `ac-backupd` 的模板。旧助手不会确认快照，新助手无法使用旧代理。用新实例验证备份、确认和恢复后再开放分配。回退时同样先验证当前恢复点，再同步回退两端。

启用备份时，助手先读取 `GET /{sandbox_id}/commit` 验证代理，再向网关返回 `commitVersion=1`。保留的旧实例须停止旧版备份进程并更新助手后才能启用备份。启动确认只表示协议可用，仍需验证首次快照和恢复。

助手在备份前读取 `GET /{sandbox_id}/commit`，Restic 成功退出并返回完整快照 ID 后才提交 `POST /{sandbox_id}/commit/{id}`。代理核对当前租约、对象和原恢复点。失败时保留已确认的恢复点，下一轮强制备份。

## 故障定位

网关签发的 `RESTIC_REPOSITORY` 含短期凭据。不要在日志中打印 URL、Authorization 或密码。代理按账号、沙盒、备份开关和当前 `lease_epoch` 校验请求。`init` 创建仓库，`backup` 写入数据、索引和快照，`restore` 读取。三者均需操作本仓库的锁。

| 现象 | 核对项 |
| --- | --- |
| 401 或 403 | 401 核对签名和有效期。403 核对票据路径、归属、操作范围与备份开关 |
| 409 | 核对旧代次、仓库初始化状态或 S3 同名对象条件写冲突。上传后若代次已切换，PG 保留原恢复点 |
| `DELETE locks/...` 反复返回 502 | 检查 S3 审计中的 `DeleteObject`。代理把 S3 的 `AccessDenied` 映射为 502，Restic 会重试。检查上述锁前缀权限，成功时代理返回 200，随后 HEAD 为 404 |
| 初始化中断 | 代理在 `config` 和有效 `keys/<id>` 都已存在时提交 `repo_initialized`。若 PG 和桶状态不符，先用运维身份核对归属和 `restic check`，不要清空重建 |
| 恢复点不明 | `RESTIC_RESTORE_SNAPSHOT` 后为完整快照 ID 文本不含换行的 SHA-256 前 12 位。用它匹配读取记录，再检查沙盒内数据 |

## 构建和维护

在部署目录执行。`GATEWAY_IMAGE` 指向同版本已编译的网关镜像，`RESTIC_BIN_DIR` 只放已校验的 Linux amd64 可执行文件 `restic`。生产清单直接使用网关镜像启动代理，独立代理镜像按需构建。

```bash
docker build -f backup-proxy/Dockerfile --target proxy \
  --build-arg GATEWAY_IMAGE="$GATEWAY_IMAGE" -t "$PROXY_IMAGE" backup-proxy
docker build -f backup-proxy/Dockerfile --target gc \
  --build-arg GATEWAY_IMAGE="$GATEWAY_IMAGE" -t "$GC_IMAGE" "$RESTIC_BIN_DIR"
```

[GC 定时任务](gc-cronjob.yaml) 默认上海时间 03:00 预览。替换镜像、S3 和 Secret 引用，私有 CA 挂载后按需设置 `NODE_EXTRA_CA_CERTS` 和 `SSL_CERT_FILE`。任务只检查 `terminated`、启用备份、已初始化的沙盒。缺少已确认恢复点时报告失败且不清理。其余沙盒逐个申请网关过渡操作使用的 PG 租约。已被占用的沙盒会跳过。

`node dist/backup-proxy/gc.js` 按 `--keep-last 20 --keep-hourly 24 --keep-daily 7` 预览，输出沙盒数、计划删除数、实际删除数、跳过数和失败数。有失败项时退出码非零。预览中必须能找到当前恢复点，即使它超出保留窗口也会从删除列表中排除。启用 `--apply` 后，再次复核租约、状态和快照，按预览的完整 ID 执行 `forget --prune`。运行中、暂停中和已删除 PG 记录的仓库均不在本次清理范围内。

### 不启动沙盒导出单个文件

`dump.js` 接收账号和文件路径，仅支持与账号同名的默认沙盒。`DUMP_SANDBOX_ID` 必须等于账号名，程序在 PG 核对归属。在含 Restic 的 GC 镜像中使用时，将入口覆盖为 `node`。

```bash
umask 077
tmp=$(mktemp ./report.csv.part.XXXXXXXX)
node dist/backup-proxy/dump.js "$ACCOUNT" /home/user/workspace/report.csv > "$tmp" &&
  mv -n "$tmp" report.csv
```

逻辑路径 `/home/user/workspace/` 和 `/home/user/.dsh/` 分别映射为 `/workspace/project/` 和 `/home/user/.dsh-cloud/`。程序在 PG 指定的快照内核对普通文件和完整路径，复核恢复点再流式导出。失败时丢弃临时文件。目录、符号链接、路径穿越和其他根目录不支持导出。
