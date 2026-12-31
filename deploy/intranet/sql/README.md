# PostgreSQL 安装、迁移与模板绑定

部署需要两个逻辑库，可以共用一个 PostgreSQL 15 实例。开发脚本在 K8s 的 `ac-pg` 首次初始化空卷时建库。生产环境由 DBA 预建两个库与角色。

| 库 | 所有者 | 建表依据 |
| --- | --- | --- |
| `aresclaw` | `aresclaw` | 网关业务库，按 [migrations](migrations/) 顺序执行（单文件 [001_init.sql](migrations/001_init.sql) 初始化全部 11 张核心表） |
| `aresclaw_cube` | `cube` | CubeSandbox 控制面自管。可用 [aresclaw_cube.sql](aresclaw_cube.sql) 对照上游版本的结构 |

## 首次初始化与后续升级

**首次上线**使用空业务库。部署命令通过 [001_init.sql](migrations/001_init.sql) 一次创建 11 张核心表、索引、约束和默认策略档位，并在版本表 `ac_schema_migrations` 中登记 `001_init`。沙盒表建表时就包含 `pending_action`，无需另行补列。

从部署目录根执行以下命令。使用部署入口可同时完成结构初始化和版本登记。单独运行 `python3 k8s/migrate.py` 仅向标准输出写入 UTF-8 编码的 psql 脚本，不连接数据库。

- **开发**　`python3 k8s/deploy.py control` 和 `gateway` 会自动初始化或升级业务库。只操作业务库时用 `python3 k8s/deploy.py migrate`。
- **生产**　在首次启动应用前执行一次 `python3 production/deploy.py migrate --site "$site"`。Job 使用 `ac-pg-migrator` 和 CA 直连业务库。`apps` 不执行业务库初始化或升级。

**上线后升级**保留已发布的 SQL 文件，在[迁移目录](migrations/) 按顺序追加 `002_*.sql`、`003_*.sql` 等文件，名称使用小写字母、数字和下划线。发布含数据库变更的版本前再次执行 `migrate`。迁移器在同一事务内申请 PostgreSQL 咨询锁，校验已登记版本的 SHA-256，只执行未登记的版本并核对字段。重复执行同一版本会跳过已执行的 SQL。校验或执行失败时整体回滚。

迁移器会先按顺序比对已登记的完整文件名（不含扩展名）。已执行的版本必须与本次检出版本的迁移文件从首版起逐项一致。改名、断号、重复编号、缺少已执行的版本都会停止部署。回退兼容的网关时保留新版数据库，不要重跑旧版迁移器。

如果测试库已登记试运行期间的旧版 `001_init`，摘要校验会拒绝本版初始化。请用新的空库验证首版，保留旧库数据和版本记录。

迁移 SQL 由迁移器统一管理事务，文件中不要自行执行 `BEGIN`、`COMMIT` 或 `ROLLBACK`。需要跨版本滚动时，先发布与旧网关兼容的增量变更，在旧网关退出后再考虑移除旧结构。

**网关启动检查**　在 PostgreSQL 15 模式下，网关、备份代理和维护工具使用 `public, pg_catalog` 查找业务表。网关监听端口前核对随包发布的版本、摘要、[业务字段和关键唯一索引](verify.sql)。迁移和网关角色需要 PL/pgSQL 的 `USAGE` 权限。过期时间 `expires_ms` 使用 `bigint`，活动运行记录的实例 ID 唯一索引必须允许并行预留时多个 ID 为空。缺少版本、摘要不符或必需结构缺失都会阻止启动。网关不会自动建表或补列。旧网关允许数据库已追加兼容版本。SQLite 本机开发仍自动初始化。

## 业务库表速查（11 张核心表，全部定义于 [001_init.sql](migrations/001_init.sql)）

| 用途 | 表与关键字段 |
| --- | --- |
| 沙盒主表与实例凭据 | `sandboxes` 每个沙盒一行，统一保存归属、`profile_code`、`cluster_id`、`cube_sandbox_id`、状态、`dsh_pid`、`launch_path`、`vm_created_at`、AES-256-GCM 加密凭据（`envd_token_enc` / `traffic_token_enc` / `dsh_cookie_enc`）、Restic 快照（`repo_initialized` / `last_snapshot_id`）及用量统计 |
| 业务模板 | `business_templates` 保存模板绑定（`code` → `cube_template_id`）和备份/持久化/资源默认策略 |
| 并发租约与活跃引用 | `ac_environments` 管理跨副本状态变更分布式锁与治理主节点租约；`ac_sandbox_pins` 记录跨副本活跃操作引用（TTL 自动过期），防止误暂停或 LRU 驱逐 |
| 服务端登录会话 | `ac_web_sessions` 存储 64-hex 会话哈希（`sid_hash`）、`user_sub`、加密 OAuth 凭据（`oauth_enc`）与过期时间，配合 Redis 缓存实现无 Cookie 轮换的跨副本共享登录与 OAuth 刷新 |
| 运行配额 | `sandbox_runs` 记录创建前预占与运行实例资源占用；`tenant_quotas` 限制账号的并发与 CPU/内存上限 |
| 用户治理与审计 | `policy_tiers`、`user_policies`、`policy_audit_logs` 保存策略档位、用户覆盖项与变更审计 |
| 已删归档审计 | `ac_retained_archives` 记录删除沙盒后仍保留于对象存储的快照与用量，供后续容量核对与回收 |

`sandboxes.pending_action` 默认为空。网关在关闭 DSH 前记录 `restart`，在最终保存检查通过后改为 `destroy`。网关重试时保留运行配额，确认 DSH 可用后重新开放原实例，或确认实例已删除后释放配额。

在业务库核对结果。首版初始化后，第一条查询应仅返回 `001_init`，第二条应返回可空的 `text` 列。开发环境可通过 `kubectl --context "$CONTEXT" -n "$NS" exec -it ac-pg-0 -c postgres -- psql -X -U aresclaw -d aresclaw` 进入 psql。

```sql
SELECT version, applied_at FROM ac_schema_migrations ORDER BY version;
SELECT data_type, is_nullable FROM information_schema.columns
WHERE table_schema='public' AND table_name='sandboxes' AND column_name='pending_action';
SELECT sandbox_state, count(*) AS sandboxes, count(DISTINCT cube_sandbox_id) AS instances
FROM sandboxes GROUP BY sandbox_state;
SELECT code, cube_template_id, enabled, visible, workspace_backup,
       session_persist, profile_persist, allow_skill_install
FROM business_templates ORDER BY code;
```

## 绑定业务模板

`business_templates.code` 是业务方选择的稳定编码，`cube_template_id` 引用 Cube 中已注册的 ID 或别名。迁移会初始化默认 `policy_tiers`，业务模板需按实际镜像单独登记：

```sql
INSERT INTO business_templates
  (code, name, cube_template_id, allow_skill_install, profile_persist,
   workspace_backup, session_persist,
   default_cpu_mcpu, default_mem_mb, idle_pause_sec)
VALUES
  ('standard', '标准受管沙盒', 'dsh-standard', false, false, true, true, 1000, 2048, 1800),
  ('developer', '研发自定义沙盒', 'dsh-interactive', true, true, true, true, 2000, 4096, 900)
ON CONFLICT (code) DO NOTHING;
```

示例保留已有绑定，执行后重新查询核对。`workspace_backup=true` 的模板需要来宾 `ac-backupd`、Restic 备份代理及其网络和凭据。生产站点可将 `businessTemplateCode` 指向已登记的 `standard`，这样未绑定的默认沙盒也会使用受管镜像。

- 门户 `GET /_ac/api/profiles` 按 `enabled` 和 `visible` 展示（仅在表为空且未配置站点默认编码时隐式回退内置 `standard`）。`POST /_ac/api/sandboxes` 的 `profileCode` 缺省为 `standard`，隐藏的非标准模板不能自选。
- 已有沙盒依照 `sandboxes.profile_code` 解析。首次创建默认沙盒按用户治理策略、账号映射、站点默认编码、`standard` 依次选取编码。预热实例按站点默认编码或 `standard` 选取。显式选中的编码必须已登记且启用。仅当表为空且没有配置默认编码或账号绑定时，`standard` 才使用 `CUBE_TEMPLATE` 和内置策略。
- 门户列表跳过配置不合法的可见模板，网关记录 `INVALID_BUSINESS_TEMPLATE` 和编码。修正后下次查询即可恢复显示。创建和启动仍严格校验所选模板。只想停止展示时可关闭 `visible`。升级时保留已有沙盒引用的编码及有效绑定，避免跨副本恢复失败。内网模型接入由 DSH 插件负责。
- 若账号指定的模板缺失、无效或已停用，账号汇总与尚未创建的默认沙盒条目会标记 `profileUnavailable=true`，保留原绑定编码。已有命名沙盒仍可查看。网关不会改用其他镜像启动默认沙盒。
- 更换模板绑定不会主动重建运行中或暂停的虚机，也不会批量改写已有沙盒的策略。切换前请验证旧快照与新模板兼容。

## 核对历史沙盒的恢复点

模板策略变更只影响新建沙盒。下列查询列出策略不一致、缺少恢复点或最近一次备份跳过大文件的沙盒。未启动的沙盒也可能没有快照。只有工作区备份开启、仓库已初始化且有已提交的快照 ID 才具备自动恢复的前提。还需核对会话策略、快照时间和实际恢复结果。

```sql
SELECT s.owner_sub, s.sandbox_id, s.cube_sandbox_id, s.sandbox_state, s.profile_code,
       t.workspace_backup AS template_backup, s.backup_enabled, s.session_persist,
       s.repo_initialized, s.last_snapshot_id, s.last_synced_at, s.oversized_skipped_count
FROM sandboxes s LEFT JOIN business_templates t ON t.code = s.profile_code
WHERE s.backup_enabled IS DISTINCT FROM t.workspace_backup
   OR s.session_persist IS DISTINCT FROM t.session_persist
   OR NOT s.backup_enabled OR NOT s.repo_initialized OR s.last_snapshot_id IS NULL
   OR s.oversized_skipped_count > 0;
```

若旧沙盒明确需要启用备份，先确认原 VM 可用、来宾支持当前备份协议且数据允许进入对象存储。通过网关暂停，核对业务 ID、归属和 Cube ID 后，在仓库根目录对业务库逐条执行。保留有意禁用备份的策略。

```bash
psql -X -d aresclaw -v owner="$OWNER" -v sandbox_id="$SANDBOX_ID" -v cube_id="$CUBE_ID" \
  -f deploy/intranet/sql/enable-sandbox-backup.sql
```

仅匹配已暂停、无有效租约和运行记录、未初始化过仓库、模板允许备份且会话策略相符的实例。返回 `UPDATE 0` 时重新核对条件。返回 `UPDATE 1` 后通过新版网关唤醒原 VM，确认首份快照和会话内容，再执行一次手动备份并复核快照 ID。启用策略本身不会生成快照。原 VM 已丢失且没有备份时，改配置无法找回数据。

## 沙盒与配额

一个 `owner_sub` 可拥有多个 `sandbox_id`（默认沙盒 ID 等于账号名，其他沙盒使用 `sb-*` 随机 ID）。原生暂停和唤醒保留 `cube_sandbox_id`；销毁计算实例会清空该字段与实例凭据，重建后绑定新的 Cube 原生 ID。`lease_epoch` 用于隔离不同代的状态写入，跨副本访问运行中实例直接读 `sandboxes` 路由并直连 CubeProxy，无需切换租约。

`sandbox_runs` 记录创建前预占与绑定后资源占用，暂停或回收后释放。`tenant_quotas` 按 `owner_sub` 限制每个账号同时运行的实例数与 CPU/内存总额（首次预占默认上限 2 个运行实例、4000 mCPU、4096 MiB），与用户可创建的逻辑沙盒总数（`max_sandboxes`）分开计算。超限时可按 LRU 暂停同一用户的其他空闲实例，仍超限则拒绝预占。

```sql
SELECT owner_sub, count(*) AS occupied,
       sum(cpu_mcpu) AS cpu_mcpu, sum(mem_mb) AS mem_mb
FROM sandbox_runs
WHERE ended_at IS NULL
  AND (expires_ms IS NULL OR expires_ms > (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint)
GROUP BY owner_sub;
```

同一业务库的网关共用恢复并发额度。所有副本使用相同的 `ARES_RESTORE_CONCURRENCY`（默认 12，范围 1 到 15）。恢复占用在 300 秒后过期，过期恢复无法再提交为运行状态。
