# 两个库如何安装与升级

本套使用一台 PostgreSQL 15 实例。新数据卷首次启动时创建两个独立角色和数据库。建库由 `k8s/deploy.py control` 负责，以下两份 `pg_dump --schema-only` 是原环境的结构快照，不含行数据、密码和所有权。

| 数据库 | 角色 | 结构与升级 |
| --- | --- | --- |
| `aresclaw` | `aresclaw` | [原有 5 张表](aresclaw.sql)，包括 `business_templates`。V2 安装后共 8 张表，新增 `ac_web_sessions`、`ac_paused_sandboxes` 和迁移记录 `ac_schema_migrations` |
| `aresclaw_cube` | `cube` | [控制面 40 张表](aresclaw_cube.sql)。新装或升级均由配套版本的 CubeSandbox 服务初始化和管理 |

正常部署执行 `control` 或 `gateway` 会自动应用 [业务库迁移](migrations/)。不用先导入快照。仅需对照或在隔离空库复现旧结构时，用 PostgreSQL 15.20 的 psql 以相应库的所有者导入同名 SQL。不要向现有库重复导入完整快照，也不要将两份 SQL 交叉使用。

## 单独检查或升级业务库

从部署包根目录执行。第一条仅输出迁移事务，第二条在目标集群执行。升级前备份两库及相关 Secret。

```bash
python3 k8s/migrate.py
python3 k8s/deploy.py migrate
source ./site.env
kubectl --context "$CONTEXT" -n "$NS" exec ac-pg-0 -c postgres -- psql -X -U aresclaw -d aresclaw -c '\dt' -c '\d business_templates' -c 'SELECT version, applied_at FROM ac_schema_migrations ORDER BY version'
kubectl --context "$CONTEXT" -n "$NS" exec ac-pg-0 -c postgres -- psql -X -U cube -d aresclaw_cube -c '\dt'
```

迁移在同一事务内加锁并校验历史版本的 SHA256。失败整体回滚。以后新增 `003_用途.sql` 时用英文小写字母、数字或下划线命名，保留已有文件原文。回退镜像前先确认新表结构和加密格式与旧版本兼容。需要回退数据时从匹配的备份恢复。

若旧表已有业务行但没有 code，先在业务库确认业务与编码的对应关系。可用 `ALTER TABLE public.business_templates ADD COLUMN IF NOT EXISTS code text;` 补列，按真实 id 为每行填写唯一且非空的编码，核对后再执行迁移。脚本不会替已有业务猜测编码。

## 业务模板如何生效

没有配置业务编码时可以空表启动。要用业务模板，先在 CubeSandbox 注册对应模板，再在业务库录入 `name`、`code`、`cube_template_id`（模板 ID 或别名）。下例是参数化 SQL，参数由内网管理程序传入。

```sql
INSERT INTO business_templates (name, code, cube_template_id, enabled, visible)
VALUES ($1, $2, $3, true, $4);
```

新建沙盒时，按以下顺序选择模板。

1. 包根可选的 `account-templates.json`，格式为 `{"已有账号":"业务编码"}`。
2. `site.env` 的 `BUSINESS_TEMPLATE_CODE`。
3. 未指定编码时直接用 `CUBE_TEMPLATE`。

显式指定编码必须能查到 `enabled=true` 的模板，否则返回错误。`visible` 供业务系统筛选展示，允许后台显式分配隐藏模板。网关不读取 `default_model` 或 `config` 设置模型。本版没有模板选择页面。修改站点文件后重新部署网关。新映射仅影响新建实例。暂停和运行中的实例继续使用原模板。
