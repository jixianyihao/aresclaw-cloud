# 沙盒、业务模板与用户数据

适用于开启 `ARES_WORKSPACE_POLICIES=1` 的 CubeSandbox 交互式部署。相关文档有[网关架构](implementation.md)、[生命周期与路由图](sandbox-lifecycle-fsm.drawio)和[接口手册](api/README.md)。

## 一个用户可以有多个沙盒

**`sandboxes` 表中每行代表一个 AresClaw 沙盒。** 同一 `owner_sub` 可以有多行，每行用 `sandbox_id` 唯一标识。每个沙盒独立选择业务模板，拥有自己的文件、会话、运行状态和备份。运行或暂停时，`cube_sandbox_id` 指向当前 CubeSandbox 实例。首次分配前或确认销毁实例后，该字段为空。

同一账号的标准沙盒和开发者沙盒可以同时运行。每个沙盒独立记录最后活动时间，在一个沙盒中操作不会延长另一个沙盒的空闲期限。暂停、销毁实例和从备份恢复都只影响选中的沙盒。

| 标识 | 由谁使用 | 何时变化 |
| --- | --- | --- |
| `owner_sub` | 网关认定的本地账号，用于检查沙盒归属 | OAuth 登录时按静态 `issuer`/`sub` 映射或 `ARES_WEB_OAUTH_USER_CLAIM` 动态声明解析 |
| `sandbox_id` | 业务系统和 SDK 保存的沙盒标识。默认沙盒使用账号名，新建沙盒由网关分配 `sb-` 开头的 ID。已有 `ws-` 开头的 ID 也直接使用原值 | 暂停、续聊和重建均沿用 |
| `profile_code` | 引用 `business_templates.code`，决定业务模板 | 创建沙盒时确定 |
| `cube_sandbox_id` | Cube 原生 API 使用的完整实例 ID | 原生暂停再唤醒沿用，销毁重建后更换 |
| `session_id` | DSH 会话 ID，同一沙盒可有多条会话 | 续聊使用原 ID。调用方连同 `sandbox_id` 保存 |
| SDK 的 `run_id` | 对应 `ac_runs.id`，用于查执行状态、结果和产物。运行配额表另有自己的 `sandbox_runs.run_id` | 同一会话可有多次执行 |

### 业务系统怎样选择沙盒

1. 门户调用 `GET /_ac/api/profiles` 取得可选模板，提交 `POST /_ac/api/sandboxes`，参数为 `name` 与 `profileCode`。省略模板时使用 `standard`。创建只登记沙盒，首次打开时才分配实例。
2. 使用创建响应中的 `sandbox_id` 和 `entryUrl`，或通过 `GET /_ac/api/sandboxes` 查询已有沙盒。网关从子域名、`/w/{sandbox_id}/` 或门户 API 的 `?sandbox_id=` 解析目标，逐次校验归属。多个标签页可独立选择沙盒。
3. 个人模式的 [DSH SDK](../sdk/aresclaw.ts) 创建会话时指定 `sandbox_id`，续聊时同时传 `sandbox_id` 和 `session_id`。省略沙盒 ID 时选择默认沙盒。SDK 的 `batch` 执行使用独立的临时实例，按客户端计运行配额，不能借批处理任务续聊个人会话。

## 业务模板决定哪些内容可以保留

`business_templates.cube_template_id` 指向实际 Cube 模板。网关按业务代码选模板，`enabled` 控制能否解析，`visible` 控制门户列表。显式绑定可以使用隐藏模板。

`business_templates` 表尚未创建（如本地开发库）时，门户列出以下[内置选项](../src/agent/templates.ts)。若表已创建但为空且未配置默认编码，隐式默认 `standard` 沙盒仍可跨副本恢复；一旦表中登记了模板，按编码创建或恢复均需要对应的启用记录。

| 默认行为 | `standard` 标准受管 | `developer` 研发自定义 |
| --- | --- | --- |
| 沙盒文件与 DSH 会话 | 两者都保留 | 两者都保留 |
| DSH 的 `profiles/` | 使用模板自带配置，恢复时保护该目录 | 保留本沙盒的个人配置及插件 |
| 个人 Skill 目录 | 不开放安装，不归档个人 Skill | 允许安装，随本沙盒恢复 |
| 兼容接口 `/_ac/api/sandbox/policy` 写入权限 | 关闭 | 开放，更新需要 `expectedVersion` |
| 空闲后暂停 / 暂停保留 | 1,800 秒 / 86,400 秒 | 900 秒 / 86,400 秒 |

- `workspace_backup` 和 `session_persist` 在创建时写入 `sandboxes.backup_enabled` 与 `session_persist`。查看存量沙盒先查该行。修改模板不会批量改写已有策略，也不会自动替换运行中或暂停的实例。需要新建实例时会重新解析绑定的业务代码。
- `profile_persist` 和 `allow_skill_install` 分别控制个人配置与个人 Skill 的归档和恢复。受管镜像的只读目录见 [Standard.Dockerfile](../deploy/intranet/template/Standard.Dockerfile)。沙盒内的 `/workspace/project` 仍可写，该目录中的 Skill 和脚本随文件一起备份。
- 门户展示沙盒类型和保存范围。空闲动作、暂停保留期和备份由平台管理，门户不提供生命周期设置。兼容接口读取的是沙盒保存的策略。
- 治理按管理员对账号的单独设置、策略档位、业务模板的顺序取值。非临时沙盒未开启文件备份时，治理不能将已保存的暂停或常驻动作改为自动销毁。此类沙盒手动休眠时保留原实例。详见[策略解析](../src/agent/policy-store.ts)和[生命周期策略](../src/runtime/lifecycle-policy.ts)。

## 打开、暂停与销毁

| 操作 | 实际行为 |
| --- | --- |
| 访问运行中沙盒 | 网关从本地或 Redis 取得有效路由。缓存未命中时按 PG 的沙盒记录和加密绑定找到原实例，经 CubeProxy 访问 DSH。副本切换后客户端需重新建立中断的连接 |
| 暂停 | 检查在途任务和即将触发的定时任务，按策略同步，调用 Cube 原生暂停。确认后标记 `paused` 并释放运行配额 |
| 唤醒 | 重新预占配额，使用原生 `connect` 恢复原实例与 DSH 进程。连接超时不能作为实例已丢失的依据 |
| 销毁运行中的实例 | 停止 DSH 以写完会话，按策略做最后一次同步，确认销毁后清空 `cube_sandbox_id`，将沙盒置为 `terminated`。同步失败时中止销毁 |
| 暂停到期 | 只有启用了文件备份、有 `last_snapshot_id` 且达到有效保留期，才自动清理暂停实例。缺少文件备份且暂停实例丢失时，网关保留记录并返回错误 |
| 新建或重建 | 占用恢复名额，进入 `restoring`。按模板分配实例，恢复已有归档，启动 DSH，确认运行后写回 `running`。首次启动跳过归档恢复 |
| 删除沙盒 | 只允许删除本人已终止且无在途操作和运行预占的非默认沙盒。已结束的运行记录会归档到 `ac_migration_archive`（来源 `deleted-sandbox-run`），同时移除该沙盒的定时唤醒记录。该接口不会清空 S3 归档 |

`sandboxes.sandbox_state` 还允许 `pausing`。常规暂停路径会在 Cube 侧等待确认，再把数据库状态更新为 `paused`。网关内部的临时状态还包括 `waking` 和 `syncing`。

### 数量与并发是两个限制

- [沙盒管理](../src/runtime/sandbox-manager.ts)创建时按治理策略检查 `maxSandboxes`，默认上限为 20。账号的默认沙盒始终占用一个名额，首次启动前也计入。暂停或销毁实例后，保留的沙盒仍计入数量。
- [运行预占](../src/agent/sandboxes.ts)按 `tenant_quotas` 检查并发数、CPU 和内存总额，首次自动建立的配额默认为 2 个实例、4,000 毫核和 4,096 MB。启动前写 `sandbox_runs`，已有预占也计入。同一沙盒最多一条未结束的预占。
- 运行额度不足时，网关可以按最近活跃时间尝试暂停同一账号下其他允许暂停的实例，再重试一次。仍超限返回 429。新建或重建还受 `ARES_RESTORE_CONCURRENCY` 限制，默认 12。

## 状态和数据分别查哪里

| 组件 | 负责内容 |
| --- | --- |
| 网关 PG 库 `aresclaw` | `sandboxes` 保存每个沙盒的归属、策略、当前实例、快照指针和用量。加密的 `ac_paused_sandboxes` 保存恢复连接所需的凭据，`revision=0` 表示运行，正数需匹配暂停时的归档版本。`ac_sandbox_pins` 记录跨副本活跃操作引用，保护运行中的后台命令和 SDK 调用不被其他副本暂停或驱逐 |
| 治理与任务 | 按 `owner_sub` 查询 `sandboxes` 获取该账号的沙盒清单并汇总用量。管理概览中的 `byState` 统计沙盒数，`totalUsers` 统计不同的所属账号数。SDK 执行与计划分别查 `ac_runs`、`ac_schedules` |
| Redis | 缓存加密路由（30 秒）、活跃时间及治理选主信息。路由失效时可从 PG 重新解析。原生多副本模式的后台治理另有 PG 租约保护 |
| Cube 控制面及其 PG 库 `aresclaw_cube` | 管理计算节点、模板及原生实例。核实实例是否存活时使用 `cube_sandbox_id` 查询 Cube API |
| S3 | 保存 Restic 仓库、网关会话分片与索引、配置归档和产物对象。应区分网关和备份代理各自的桶、前缀与凭据 |

账号和集群按同一口径汇总用量，包括现有沙盒、`ac_retained_archives` 中已删除沙盒最后记录的归档用量，以及 `ac_migration_archive` 中归属到账号的历史产物。已删除的沙盒不占沙盒名额。统计值是网关记录的逻辑字节数，不能用来推算 Restic 仓库的实际占用。

运行中请求可以直接访问原实例。创建、暂停、强制同步和销毁等状态变更由 `ac_environments` 按沙盒短期互斥。备份代理核对账号、沙盒 ID 和 `lease_epoch`，拒绝旧代写入。复用运行中的绑定时可以保留原代次。[路由解析](../src/runtime/route-cache.ts)与[沙盒生命周期](../src/runtime/pool.ts)分别负责这两条路径。

### 按沙盒定位归档

以下路径均相对于各服务自己的 `S3_PREFIX`。占位符 `{u}` 取账号，`{s}` 取 `sandbox_id` 原值。对象键中的 `workspaces` 是固定目录名。重建实例沿用原路径。

| 对象 | 位置 |
| --- | --- |
| Restic 仓库 | 代理前缀下的 `users/{u}/workspaces/{s}/`。默认沙盒也保留 `workspaces/{u}/` 这一段 |
| 网关归档根目录 | 具名沙盒为 `users/{u}/workspaces/{s}/`，默认沙盒沿用 `users/{u}/` |
| 归档清单与索引 | 网关根目录下的 `manifest.json` 和 `revs/{version}/index.json`。使用 Restic 时索引中的文件列表可能为空 |
| 会话与配置 | 网关根目录下的 `sessions/{sessionId}/{version}.tar.zst` 和 `profile/{version}.tar.zst`。附件使用 `sessions/_attachments/`。网关也能读取清单引用的账号级配置 |
| 产物 | 网页会话预签名对象位于网关根目录的 `artifacts/{sessionId}/{id}`。SDK 任务产物使用调用方独立路径，按已成功执行的 `ac_runs.output` 关联沙盒和会话 |

[沙盒内的备份程序](../guest/ac-backupd)对项目目录和 `/home/user/.dsh-cloud` 做增量快照。首次自动检查等待 45 秒加 0 至 29 秒错峰，后续每轮结束后等待 45 秒。项目常见构建目录会跳过，项目 Skill 内的依赖例外。项目目录下超过 100 MiB 的单文件会被跳过，启用文件备份时检测到此类遗漏会阻止暂停或销毁。备份范围及部署要求见[备份代理说明](../deploy/intranet/backup-proxy/README.md)。

重建时按 PG 的 `last_snapshot_id` 恢复。只有手动或周期归档与已恢复快照匹配时，才会补入该次导出的 DSH 状态，避免旧归档覆盖更新的快照。没有 Restic 快照时按已有清单和持久化策略恢复。会话内容和模型选择由 DSH 管理，PG 中的任务记录不能单独重建会话。SDK 查询会话历史可能唤醒沙盒，查询和下载已完成任务的产物无需唤醒。
