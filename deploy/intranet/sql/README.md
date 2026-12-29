# PostgreSQL 安装、迁移与模板绑定

部署需要两个逻辑库，可以共用一个 PostgreSQL 15 实例。开发脚本在 K8s 的 `ac-pg` 首次初始化空卷时建库。生产环境由 DBA 预建两个库与角色。

| 库 | 所有者 | 建表依据 |
| --- | --- | --- |
| `aresclaw` | `aresclaw` | 网关业务库，按 [migrations](migrations/) 顺序执行（单文件 [001_init.sql](migrations/001_init.sql) 初始化全部 11 张核心表） |
| `aresclaw_cube` | `cube` | CubeSandbox 控制面自管。可用 [aresclaw_cube.sql](aresclaw_cube.sql) 对照上游版本的结构 |

## 应用迁移

新建 PG 库在首次启动网关前执行迁移。以下命令从部署目录根执行，`python3 k8s/migrate.py` 只打印生成的 psql 脚本。按环境选择一条执行路径：

- **开发**　`python3 k8s/deploy.py control` 和 `gateway` 会自动执行迁移。仅升级业务库用 `python3 k8s/deploy.py migrate`。
- **生产**　在更新应用之前单独执行 `python3 production/deploy.py migrate --site "$site"`。迁移 Job 使用 `ac-pg-migrator` 和 CA 直连业务库。`apps` 不执行迁移。

迁移器在同一事务里申请 PG 咨询锁、校验已有版本的 SHA-256、执行缺少的版本并登记 `ac_schema_migrations`。失败时整体回滚。后续新增变更在 [迁移目录](migrations/) 末尾追加连续的三位编号（如 `002_*.sql`）和小写文件名，已发布文件保留原样。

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

在业务库核对迁移结果（开发环境可通过 `kubectl --context "$CONTEXT" -n "$NS" exec -it ac-pg-0 -c postgres -- psql -X -U aresclaw -d aresclaw` 进入 psql）：

```sql
SELECT version, applied_at FROM ac_schema_migrations ORDER BY version;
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
- 已有沙盒依照 `sandboxes.profile_code` 解析。未绑定的默认沙盒先读账号映射，再读站点默认编码，均缺省时使用 `CUBE_TEMPLATE` 和内置标准策略。用户治理策略还可指定默认编码。
- `enabled=false` 会阻止该编码后续解析；只想停止展示时可先关 `visible`。内网模型接入由 DSH 插件负责。
- 更换模板绑定不会主动重建运行中或暂停的虚机，也不会批量改写已有沙盒的策略。切换前请验证旧快照与新模板兼容。

## 沙盒与配额

一个 `owner_sub` 可拥有多个 `sandbox_id`（默认沙盒 ID 等于账号名，其他沙盒使用 `sb-*` 随机 ID）。原生暂停和唤醒保留 `cube_sandbox_id`；销毁计算实例会清空该字段与实例凭据，重建后绑定新的 Cube 原生 ID。`lease_epoch` 用于隔离不同代的状态写入，跨副本访问运行中实例直接读 `sandboxes` 路由并直连 CubeProxy，无需切换租约。

`sandbox_runs` 记录创建前预占与绑定后资源占用，暂停或回收后释放。`tenant_quotas` 限制每个用户账号（`principal_type='human'`）同时运行的实例数与 CPU/内存总额（首次预占默认上限 2 个运行实例、4000 mCPU、4096 MiB），与用户可创建的逻辑沙盒总数（`max_sandboxes`）分开计算。超限时可按 LRU 暂停同一用户的其他空闲实例，仍超限则拒绝预占。

```sql
SELECT principal_type, principal_id, count(*) AS occupied,
       sum(cpu_mcpu) AS cpu_mcpu, sum(mem_mb) AS mem_mb
FROM sandbox_runs
WHERE ended_at IS NULL
  AND (expires_ms IS NULL OR expires_ms > (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint)
GROUP BY principal_type, principal_id;
```

同一业务库的网关共用恢复并发额度。所有副本使用相同的 `ARES_RESTORE_CONCURRENCY`（默认 12，范围 1 到 15）。恢复占用在 300 秒后过期，过期恢复无法再提交为运行状态。
