# PostgreSQL 安装、迁移与模板绑定

部署需要两个逻辑库，可以共用一个 PostgreSQL 15 实例。开发脚本在 K8s 的 `ac-pg` 首次初始化空卷时建库。生产环境由 DBA 预建两个库与角色。

| 库 | 所有者 | 建表依据 |
| --- | --- | --- |
| `aresclaw` | `aresclaw` | 网关业务库，按 [migrations](migrations/) 顺序升级。使用 [aresclaw.sql](aresclaw.sql) 只能还原初始结构，仍需执行迁移 |
| `aresclaw_cube` | `cube` | CubeSandbox 控制面自管。可用 [aresclaw_cube.sql](aresclaw_cube.sql) 对照上游版本的结构 |

这两份 SQL 是 `pg_dump --schema-only` 快照，不含行数据、密码和所有权。新装无需手工导入。若要复现基础结构，使用匹配的 PostgreSQL 15.20 客户端，以两个库各自的所有者向对应空库导入。已有环境先备份，避免重复导入快照。

## 应用迁移

**已有站点先停写。** 从 006 及更早版本升级时，先排空请求和任务，保存业务库恢复点、原状态密钥和 S3 版本信息。停用所有旧网关、旧备份代理和 GC 任务，再执行迁移。旧程序与新表结构不兼容。无需销毁 Cube 实例或搬迁 S3 对象。

新建 PG 库在首次启动网关前执行完整编号迁移。只执行网关启动时的自动建表会缺少迁移登记。以下命令从部署目录根执行，`python3 k8s/migrate.py` 只打印生成的 psql 脚本。按环境选择一条执行路径。

- **开发**　`python3 k8s/deploy.py control` 和 `gateway` 会自动执行迁移。仅升级业务库用 `python3 k8s/deploy.py migrate`。
- **生产**　在更新应用之前单独执行 `python3 production/deploy.py migrate --site "$site"`。迁移 Job 使用 `ac-pg-migrator` 和 CA 直连业务库。`apps` 不执行迁移。

迁移器在同一事务里申请 PG 咨询锁、校验已有版本的 SHA-256、执行缺少的版本并登记 `ac_schema_migrations`。失败时整体回滚。新变更在 [迁移目录](migrations/) 末尾追加连续的三位编号和小写文件名，已发布文件保留原样。启动时网关会检查部分表和索引，不能替代迁移。

若 `business_templates` 已有业务数据但缺少 `code` 列，迁移前由管理员执行 `ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS code text;`，并为每条记录分配非空且唯一的业务编码。

### 保留已有沙盒和会话

- [沙盒迁移](migrations/007_sandboxes.sql) 将 `workspaces.workspace_id` 的原值直接用作 `sandboxes.sandbox_id`。已有账号默认 ID 和 `ws-` 开头的 ID 继续有效。S3 对象键、Restic 仓库路径和 DSH 的 `session_id` 均保持原值。
- `user_projects` 中归属和 ID 均匹配的统计随沙盒合并。`user_sandboxes` 只有账号粒度，不能据此恢复每台实例的运行状态。原始统计和无法归属的历史信息保存在 `ac_migration_archive` 供核对，不参与实例路由。
- [实例绑定迁移](migrations/008_instance_bindings.sql) 升级实例凭据和恢复记录。活动实例的原生 ID 缺失或归属冲突时应核对原绑定，修复后重跑迁移。保留原 `ARES_STATE_KEY` 和 Restic 密码。
- [009](migrations/009_session_creates.sql) 保存会话创建的幂等记录。仅准备阶段的占位可超时接管。创建请求发出后，结果未知时不得重复创建。
- [010](migrations/010_retained_archives.sql) 记录后续删除沙盒时仍保留的归档。用 `owner_sub` 和 `sandbox_id` 查询 `ac_retained_archives`，核对最后确认的快照和用量。历史删除记录无法自动补齐。现有 GC 不处理已删除沙盒的归档。
- [011](migrations/011_sandbox_pins.sql) 记录跨网关副本的沙盒活跃操作引用（`ac_sandbox_pins`），在 `pool.use()` 执行后台命令或 SDK 操作期间阻止其他副本暂停或 LRU 驱逐该沙盒，Pod 异常退出后自动按 TTL 过期并由治理主节点清理。
- 确认迁移和授权后，先发布新版备份代理，再发布网关。调用方同步更新 SDK，将原来用于续聊的长期 ID 原值传给 `sandbox_id`。核对同一账号下的多个沙盒、原会话及其文件，再恢复业务流量和 GC。旧版应用回退需要同步恢复匹配版本的业务库。

## 业务库表速查

| 用途 | 表与关键字段 | 定义 |
| --- | --- | --- |
| 沙盒与模板 | `sandboxes` 每个沙盒一行，保存归属、`profile_code`、`cluster_id`、当前 `cube_sandbox_id`、状态、快照和用量。`business_templates` 保存模板绑定和策略 | [沙盒](migrations/007_sandboxes.sql) · [模板](migrations/001_gateway.sql) · [策略字段](migrations/005_sandbox_profiles.sql) |
| 实例接管与并发 | `ac_paused_sandboxes` 保存运行和暂停实例的加密绑定。`ac_environments` 管理状态变更租约，`ac_sandbox_pins` 记录跨副本活跃引用，`ac_sandbox_keys` 保存沙盒凭据 | [实例绑定](migrations/008_instance_bindings.sql) · [活跃引用](migrations/011_sandbox_pins.sql) · [租约](migrations/001_gateway.sql) |
| 运行配额 | `sandbox_runs` 记录资源占用，`tenant_quotas` 限制账号或应用的并发和资源总量 | [配额](migrations/003_workspaces.sql) · [运行记录](migrations/007_sandboxes.sql) |
| 登录 | `ac_web_sessions` 保存密码登录状态，`ac_oauth_state` 管理 OAuth 刷新和撤销 | [密码登录](migrations/002_gateway_state.sql) · [OAuth](migrations/004_stateless_gateway.sql) |
| SDK 任务 | `ac_runs` 保存执行结果，`ac_schedules` 保存计划，`ac_sandbox_jobs` 保存沙盒异步操作状态 | [任务与计划](migrations/001_gateway.sql) · [沙盒操作](migrations/004_stateless_gateway.sql) |
| 用户治理 | `policy_tiers`、`user_policies` 和 `policy_audit_logs` 保存策略等级、用户覆盖项和审计。按账号聚合 `sandboxes` 的统计，`max_sandboxes` 限制沙盒数 | [治理](migrations/006_user_governance_and_metrics.sql) · [按沙盒统计](migrations/007_sandboxes.sql) |

在业务库核对迁移结果。开发环境可使用 `kubectl --context "$CONTEXT" -n "$NS" exec -it ac-pg-0 -c postgres -- psql -X -U aresclaw -d aresclaw` 进入 psql。

```sql
SELECT version, applied_at FROM ac_schema_migrations ORDER BY version;
SELECT sandbox_state, count(*) AS sandboxes, count(DISTINCT cube_sandbox_id) AS instances
FROM sandboxes GROUP BY sandbox_state;
SELECT code, cube_template_id, enabled, visible, workspace_backup,
       session_persist, profile_persist, allow_skill_install
FROM business_templates ORDER BY code;
```

## 绑定业务模板

`business_templates.code` 是业务方选择的稳定编码，`cube_template_id` 引用 Cube 中已注册的 ID 或别名。迁移只初始化策略等级，业务模板需单独登记。以下示例适用于已按[模板说明](../template/README.md)注册受管和开发者镜像的环境。只登记已有可用节点的模板。

```sql
INSERT INTO business_templates
  (code, name, cube_template_id, allow_skill_install, profile_persist,
   workspace_backup, session_persist, user_policy_mutable,
   default_cpu_mcpu, default_mem_mb, idle_pause_sec)
VALUES
  ('standard', '标准受管沙盒', 'dsh-standard', false, false, true, true, false, 1000, 2048, 1800),
  ('developer', '研发自定义沙盒', 'dsh-interactive', true, true, true, true, true, 2000, 4096, 900)
ON CONFLICT (code) DO NOTHING;
```

示例保留已有绑定，执行后重新查询核对。`workspace_backup=true` 的模板需要来宾备份助手、Restic 代理及其网络和凭据。SQL 策略无法给旧镜像安装助手，也无法把可写目录改为受管只读。生产站点可将 `businessTemplateCode` 指向已登记的 `standard`，这样未绑定的默认沙盒也会使用受管镜像。

- 门户 `GET /_ac/api/profiles` 按 `enabled` 和 `visible` 展示（仅在表尚未创建时回退内置选项）。表为空且未设默认编码时，隐式默认 `standard` 沙盒仍可跨副本恢复；一旦表中存在记录，显式编码必须命中启用的业务行。`POST /_ac/api/sandboxes` 的 `profileCode` 缺省为 `standard`。隐藏的非标准模板不能通过这个入口自选。
- 已有沙盒依照 `sandboxes.profile_code` 解析。未绑定的默认沙盒先读账号映射，再读站点默认编码，均缺省时使用 `CUBE_TEMPLATE` 和内置标准策略。用户治理策略还可指定默认编码。开发部署的映射来自 `account-templates.json` 和 `BUSINESS_TEMPLATE_CODE`，生产来自 `accountTemplates` 和 `businessTemplateCode`。
- `enabled=false` 会阻止该编码后续解析。只想停止展示时可先关 `visible`，同时核查已有绑定。`default_model` 和 `config` 不会自动配置模型。内网模型接入由 DSH 插件负责。
- 更换模板绑定不会主动重建运行中或暂停的虚机，也不会批量改写已有记录的 `backup_enabled`、`session_persist` 等策略。切换前验证旧快照与新模板兼容。

## 沙盒与配额

一个 `owner_sub` 可拥有多个 `sandbox_id`。默认沙盒的 ID 等于账号名，其他沙盒各有独立 ID。业务方使用稳定的 `sandbox_id` 选择沙盒，续聊时同时传 `session_id`。原生暂停和唤醒保留 `cube_sandbox_id`。销毁计算实例会清空该字段，重建后绑定新的 Cube 原生 ID。`lease_epoch` 用于隔离不同代的状态写入。正常跨副本访问运行中实例无需更换代次，`upstream_host` 不用作网关转发地址。

`sandbox_runs` 记录创建前的预占和绑定后的资源，暂停或回收后释放。`tenant_quotas` 按网站账号 `human` 和批处理应用 `sdk_client` 分别计数。首次预占默认上限为 2 个运行实例、4000 毫核、4096 MiB，和用户可创建的逻辑沙盒数分开计算。超限时交互路径可尝试暂停同一用户的其他空闲实例，仍超限会拒绝预占。

```sql
SELECT principal_type, principal_id, count(*) AS occupied,
       sum(cpu_mcpu) AS cpu_mcpu, sum(mem_mb) AS mem_mb
FROM sandbox_runs
WHERE ended_at IS NULL
  AND (expires_ms IS NULL OR expires_ms > (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint)
GROUP BY principal_type, principal_id;
```

同一业务库的网关共用恢复并发额度。所有副本使用相同的 `ARES_RESTORE_CONCURRENCY`，默认 12，范围 1 到 15。恢复占用在 300 秒后过期，旧恢复不能再提交为运行状态。
