# 沙盒、业务模板与用户数据

本文说明启用 `ARES_WORKSPACE_POLICIES=1` 的 CubeSandbox 交互式部署。参见[架构与实现](implementation.md)、[可编辑的生命周期与路由图](sandbox-lifecycle-fsm.drawio)和[接口手册](api/README.md)。

## 一个用户可以有多个沙盒

**一个工作区（`workspace_id`）就是一个可反复打开的逻辑沙盒。** 门户中的“项目”和代码中的 `createProject` 也指这个对象。每个工作区独立选择业务模板，拥有自己的文件、会话、运行状态和备份。运行时，每个工作区绑定一台独立的 CubeSandbox 实例，项目文件在 `/workspace/project`。

例如，同一账号可以同时打开标准沙盒 A 和开发者沙盒 B。只在 B 安装的个人 Skill 随 B 备份和恢复。暂停 A 不会暂停 B。销毁 B 的计算实例后再打开 B，网关会创建新实例并按 B 的备份恢复。

| 标识 | 由谁使用 | 何时变化 |
| --- | --- | --- |
| `owner_sub` | 网关认定的本地账号，用于检查工作区归属 | OAuth 登录时按 `issuer`、`sub` 映射已有账号 |
| `workspace_id` | 业务系统和 SDK 保存的沙盒标识。默认工作区使用账号名，另建工作区使用 `ws-` 加 12 位十六进制字符 | 暂停、续聊和重建均沿用 |
| `profile_code` | 引用 `business_templates.code`，决定业务模板 | 创建工作区时确定 |
| `cube_sandbox_id` | Cube 原生 API 使用的完整实例 ID | 原生暂停再唤醒沿用，销毁重建后更换 |
| `sandbox_id` | 网关从完整实例 ID 的 SHA-256 取前 12 位十六进制字符，控制操作用它核对目标实例 | 随完整实例 ID 更换 |
| `session_id` | DSH 会话 ID，同一工作区可有多条会话 | 续聊使用原 ID。调用方连同 `workspace_id` 保存 |
| SDK 的 `run_id` | 对应 `ac_runs.id`，用于查执行状态、结果和产物。运行配额表另有自己的 `sandbox_runs.run_id` | 同一会话可有多次执行 |

### 业务系统怎样选择沙盒

1. 门户调用 `GET /_ac/api/profiles` 取得可选模板，提交 `POST /_ac/api/workspaces`，参数为 `name` 与 `profileCode`。省略模板时使用 `standard`。创建只登记逻辑沙盒，首次打开时才分配实例。
2. 使用返回的 `workspaceId` 和 `entryUrl` 进入对应沙盒。网关从子域名、`/w/{workspaceId}/` 或门户 API 的 `?ws=` 解析目标，逐次校验归属。多个标签页可独立选择沙盒。
3. 个人模式的 [DSH SDK](../sdk/aresclaw.ts) 创建会话时指定 `workspace_id`，续聊时同时传 `workspace_id` 和 `session_id`。省略工作区会选默认沙盒。SDK 的 `batch` 执行使用独立的临时实例，按客户端计运行配额，不能借批处理任务续聊个人会话。

## 业务模板决定哪些内容可以保留

`business_templates.cube_template_id` 指向实际 Cube 模板。网关按业务代码选模板，`enabled` 控制能否解析，`visible` 控制门户列表。显式绑定可以使用隐藏模板。

下表给出[代码内置默认值](../src/agent/templates.ts)。没有启用且可见的记录时，列表会回退到这两个内置选项。若数据库表存在，按代码创建时仍须找到对应的启用记录。部署时应核对实际模板及其能力。

| 默认行为 | `standard` 标准受管 | `developer` 研发自定义 |
| --- | --- | --- |
| 工作区文件与 DSH 会话 | 两者都保留 | 两者都保留 |
| DSH 的 `profiles/` | 使用模板自带配置，恢复时保护该目录 | 保留本沙盒的个人配置及插件 |
| 个人 Skill 目录 | 不开放安装，不归档个人 Skill | 允许安装，随本沙盒恢复 |
| 用户修改生命周期策略 | 关闭 | 开放，更新需要 `expectedVersion` |
| 空闲后暂停 / 暂停保留 | 1,800 秒 / 86,400 秒 | 900 秒 / 86,400 秒 |

- `workspace_backup` 和 `session_persist` 在创建时写入 `workspaces.backup_enabled` 与 `session_persist`。查看存量沙盒先查该行。修改模板不会批量改写已有策略，也不会自动替换运行中或暂停的实例。需要新建实例时会重新解析绑定的业务代码。
- `profile_persist` 和 `allow_skill_install` 分别控制个人配置与个人 Skill 的归档和恢复。受管镜像的只读目录见 [Standard.Dockerfile](../deploy/intranet/template/Standard.Dockerfile)。工作区仍可写，项目内 Skill 和脚本按工作区文件处理。
- 启用治理后，空闲时间、暂停保留期等按用户覆盖、策略档位、业务模板的顺序取值。实际回收动作还要看工作区的 `idle_policy` 与 `ephemeral`。详见[策略解析](../src/agent/policy-store.ts)和[生命周期策略](../src/runtime/lifecycle-policy.ts)。

## 打开、暂停与销毁

| 操作 | 实际行为 |
| --- | --- |
| 访问运行中沙盒 | 网关从本地或 Redis 取得有效路由。缓存未命中时按 PG 的工作区和加密绑定找到原实例，经 CubeProxy 访问 DSH。副本切换后客户端需重新建立中断的连接 |
| 暂停 | 检查在途任务和即将触发的定时任务，按策略同步，调用 Cube 原生暂停。确认后标记 `paused` 并释放运行配额 |
| 唤醒 | 重新预占配额，使用原生 `connect` 恢复原实例与 DSH 进程。连接超时不能作为实例已丢失的依据 |
| 销毁运行中的实例 | 停止 DSH 以写完会话，按策略做最后一次同步，确认销毁后将工作区置为 `terminated`。同步失败时中止销毁 |
| 暂停到期 | 只有启用了文件备份、有 `last_snapshot_id` 且达到有效保留期，才自动清理暂停实例。没有文件备份的暂停实例丢失时保留记录并报错，避免创建空实例冒充恢复 |
| 新建或重建 | 占用恢复名额，进入 `restoring`。按模板分配实例，恢复已有归档，启动 DSH，确认运行后写回 `running`。首次启动没有旧快照可拉取 |
| 删除逻辑沙盒 | 只允许删除本人已终止的非默认工作区。历史 `sandbox_runs` 的外键可能阻止删除。该接口不会清空 S3 归档 |

`workspaces.sandbox_state` 还允许 `pausing`。常规暂停路径会在 Cube 侧等待确认，再把数据库状态更新为 `paused`。网关内部的 `waking`、`syncing` 以及管理平台的汇总状态使用独立枚举。

### 数量与并发是两个限制

- [工作区管理](../src/runtime/workspace-manager.ts)创建时按治理策略检查 `maxProjects`，默认上限为 20。暂停或销毁实例后，保留的工作区仍计入数量。
- [运行预占](../src/agent/workspaces.ts)按 `tenant_quotas` 检查并发数、CPU 和内存总额，首次自动建立的配额默认为 2 个实例、4,000 毫核和 4,096 MB。启动前写 `sandbox_runs`，已有预占也计入。同一工作区最多一条未结束的预占。
- 运行额度不足时，网关可以按最近活跃时间尝试暂停同一账号下其他允许暂停的实例，再重试一次。仍超限返回 429。新建或重建还受 `ARES_RESTORE_CONCURRENCY` 限制，默认 12。

## 状态和数据分别查哪里

| 组件 | 负责内容 |
| --- | --- |
| 网关 PG 库 `aresclaw` | `workspaces` 保存每个沙盒的归属、策略、实例绑定和快照指针。加密的 `ac_paused_sandboxes` 也保存运行绑定，`revision=0` 表示运行，正数需匹配暂停时的归档版本 |
| 治理与任务表 | `user_sandboxes` 按账号汇总，`user_projects` 用于项目统计。要枚举用户的实际沙盒应按 `owner_sub` 查询 `workspaces`。SDK 执行与计划分别查 `ac_runs`、`ac_schedules` |
| Redis | 缓存加密路由（30 秒）、活跃时间及治理选主信息。路由失效时可从 PG 重新解析。原生多副本模式的后台治理另有 PG 租约保护 |
| Cube 控制面及其 PG 库 `aresclaw_cube` | 管理计算节点、模板及原生实例。核实实例是否存活时使用完整 ID 查询 Cube API |
| S3 | 保存 Restic 仓库、网关会话分片与索引、配置归档和产物对象。应区分网关和备份代理各自的桶、前缀与凭据 |

运行中请求可以直接访问原实例。创建、暂停、强制同步和销毁等状态变更由 `ac_environments` 按工作区短期互斥。备份代理核对账号、工作区和 `lease_epoch`，拒绝旧代写入。复用运行中的绑定时可以保留原代次。[路由解析](../src/runtime/route-cache.ts)与[沙盒生命周期](../src/runtime/pool.ts)分别负责这两条路径。

### 按工作区定位归档

以下路径均相对于各服务自己的 `S3_PREFIX`。设账号为 `u`，工作区为 `w`。

| 对象 | 位置 |
| --- | --- |
| Restic 仓库 | 代理前缀下的 `users/{u}/workspaces/{w}/`。默认工作区也保留 `workspaces/{u}/` 这一段 |
| 网关归档根目录 | 具名工作区为 `users/{u}/workspaces/{w}/`，默认工作区沿用 `users/{u}/` |
| 归档清单与索引 | 网关根目录下的 `manifest.json` 和 `revs/{version}/index.json`。使用 Restic 时索引中的文件列表可能为空 |
| 会话与配置 | 网关根目录下的 `sessions/{sessionId}/{version}.tar.zst` 和 `profile/{version}.tar.zst`。附件使用 `sessions/_attachments/`。已有清单引用的旧版账号级配置仍可读取 |
| 产物 | 网页会话预签名对象位于网关根目录的 `artifacts/{sessionId}/{id}`。SDK 任务产物使用调用方独立路径，按已成功执行的 `ac_runs.output` 关联工作区和会话 |

[沙盒内的备份程序](../guest/ac-backupd)对项目目录和 `/home/user/.dsh-cloud` 做增量快照。首次自动检查等待 45 秒加 0 至 29 秒错峰，后续每轮结束后等待 45 秒。项目常见构建目录会跳过，项目 Skill 内的依赖例外。工作区单文件超过 100 MiB 会被跳过，启用文件备份时检测到此类遗漏会阻止暂停或销毁。备份范围及部署要求见[备份代理说明](../deploy/intranet/backup-proxy/README.md)。

重建时按 PG 的 `last_snapshot_id` 恢复。只有手动或周期归档与已恢复快照匹配时，才会补入该次导出的 DSH 状态，避免旧归档覆盖更新的快照。没有 Restic 快照时按已有清单和持久化策略恢复。会话内容和模型选择由 DSH 管理，PG 中的任务记录不能单独重建会话。SDK 查询会话历史可能唤醒沙盒，查询和下载已完成任务的产物无需唤醒。
