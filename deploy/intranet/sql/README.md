# PostgreSQL 安装、迁移与模板绑定

部署需要两个逻辑库，可以共用一个 PostgreSQL 15 实例。开发脚本在 K8s 的 `ac-pg` 首次初始化空卷时建库。生产环境由 DBA 预建两个库与角色。

| 库 | 所有者 | 建表依据 |
| --- | --- | --- |
| `aresclaw` | `aresclaw` | 网关业务库，按 [migrations](migrations/) 顺序升级。使用 [aresclaw.sql](aresclaw.sql) 只能还原初始结构，仍需执行迁移 |
| `aresclaw_cube` | `cube` | CubeSandbox 控制面自管。可用 [aresclaw_cube.sql](aresclaw_cube.sql) 对照上游版本的结构 |

这两份 SQL 是 `pg_dump --schema-only` 快照，不含行数据、密码和所有权。新装无需手工导入。若要复现基础结构，使用匹配的 PostgreSQL 15.20 客户端，以两个库各自的所有者向对应空库导入。已有环境先备份，避免重复导入快照。

## 应用迁移

从部署目录根执行。`python3 k8s/migrate.py` 只打印生成的 psql 脚本。按环境选择一条执行路径。

- **开发**　`python3 k8s/deploy.py control` 和 `gateway` 会自动执行迁移。仅升级业务库用 `python3 k8s/deploy.py migrate`。
- **生产**　在更新应用之前单独执行 `python3 production/deploy.py migrate --site "$site"`。迁移 Job 使用 `ac-pg-migrator` 和 CA 直连业务库。`apps` 不执行迁移。

迁移器在同一事务里申请 PG 咨询锁、校验已有版本的 SHA-256、执行缺少的版本并登记 `ac_schema_migrations`。失败时整体回滚。新变更在 [迁移目录](migrations/) 末尾追加连续的三位编号和小写文件名，已发布文件保留原样。启动时网关会检查部分表和索引，不能替代迁移。

若 `business_templates` 已有业务数据但缺少 `code` 列，迁移前由管理员执行 `ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS code text;`，并为每条记录分配非空且唯一的业务编码。

## 业务库表速查

| 用途 | 表与关键字段 | 定义 |
| --- | --- | --- |
| 沙盒与模板 | `workspaces` 保存逻辑沙盒、`profile_code`、`cluster_id` 和 `cube_sandbox_id`。`business_templates` 保存模板绑定和策略 | [沙盒](migrations/003_workspaces.sql) · [模板](migrations/001_gateway.sql) · [策略字段](migrations/005_sandbox_profiles.sql) · [集群](migrations/004_stateless_gateway.sql) |
| 实例接管与并发 | `ac_paused_sandboxes` 保存运行和暂停实例的加密绑定。`ac_environments` 管理状态变更租约，`ac_sandbox_keys` 保存沙盒凭据 | [实例绑定](migrations/002_gateway_state.sql) · [租约和凭据](migrations/001_gateway.sql) |
| 运行配额 | `sandbox_runs` 记录资源占用，`tenant_quotas` 限制账号或应用的并发和资源总量 | [配额](migrations/003_workspaces.sql) |
| 登录 | `ac_web_sessions` 保存密码登录状态，`ac_oauth_state` 管理 OAuth 刷新和撤销 | [密码登录](migrations/002_gateway_state.sql) · [OAuth](migrations/004_stateless_gateway.sql) |
| SDK 任务 | `ac_runs` 保存执行结果，`ac_schedules` 保存计划，`ac_sandbox_jobs` 保存沙盒异步操作状态 | [任务与计划](migrations/001_gateway.sql) · [沙盒操作](migrations/004_stateless_gateway.sql) |
| 用户治理 | `policy_tiers`、`user_policies` 和 `policy_audit_logs` 保存策略等级、用户覆盖项和审计。`user_sandboxes` 与 `user_projects` 分别按账号和项目统计 | [治理与统计](migrations/006_user_governance_and_metrics.sql) |

在业务库核对迁移结果。开发环境可使用 `kubectl --context "$CONTEXT" -n "$NS" exec -it ac-pg-0 -c postgres -- psql -X -U aresclaw -d aresclaw` 进入 psql。

```sql
SELECT version, applied_at FROM ac_schema_migrations ORDER BY version;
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

- 门户 `GET /_ac/api/profiles` 按 `enabled` 和 `visible` 展示。查询结果为空时界面仍可能列出内置选项。显式编码必须能命中启用的业务行。`POST /_ac/api/workspaces` 的 `profileCode` 缺省为 `standard`。隐藏的非标准模板不能通过这个入口自选。
- 已有沙盒依照 `workspaces.profile_code` 解析。未绑定的默认沙盒先读账号映射，再读站点默认编码，均缺省时使用 `CUBE_TEMPLATE` 和内置标准策略。用户治理策略还可指定默认编码。开发部署的映射来自 `account-templates.json` 和 `BUSINESS_TEMPLATE_CODE`，生产来自 `accountTemplates` 和 `businessTemplateCode`。
- `enabled=false` 会阻止该编码后续解析。只想停止展示时可先关 `visible`，同时核查已有绑定。`default_model` 和 `config` 不会自动配置模型。内网模型接入由 DSH 插件负责。
- 更换模板绑定不会主动重建运行中或暂停的虚机，也不会批量改写已有记录的 `backup_enabled`、`session_persist` 等策略。切换前验证旧快照与新模板兼容。

## 沙盒与配额

一个 `owner_sub` 可拥有多个 `workspace_id`。默认沙盒的 ID 等于账号，新建沙盒使用独立 ID。`sandbox_id` 是网关实例标识，`cube_sandbox_id` 是 Cube 原生实例 ID。销毁计算实例后重新创建，两者都可能变化，业务方保留稳定的 `workspace_id`。`lease_epoch` 用于隔离不同代的状态写入。正常跨副本访问运行中实例无需更换代次，`upstream_host` 不用作网关转发地址。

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
