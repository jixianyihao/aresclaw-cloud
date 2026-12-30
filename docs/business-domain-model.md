# 沙盒、业务模板与用户数据

适用于企业内网 CubeSandbox Web 网关部署（多沙盒生命周期管理）。相关文档有[网关架构](implementation.md)、[生命周期与路由图](sandbox-lifecycle-fsm.drawio)和[接口手册](api/README.md)。

## 一个用户可以有多个沙盒

**`sandboxes` 表中每行代表一个 AresClaw 沙盒。** 同一 `owner_sub` 可以有多行，每行用 `sandbox_id` 唯一标识。每个沙盒独立选择业务模板，拥有自己的文件、会话、运行状态、实例加密凭据和 Restic 备份仓库。运行或暂停时，`cube_sandbox_id` 指向当前 CubeSandbox 实例；首次分配前或确认销毁实例后，该字段与实例凭据均为空。

同一账号的标准沙盒和开发者沙盒可以同时运行。每个沙盒独立记录最后活动时间，在一个沙盒中操作不会延长另一个沙盒的空闲期限。暂停、销毁实例和从备份恢复都只影响选中的沙盒。

| 标识 | 由谁使用 | 何时变化 |
| --- | --- | --- |
| `owner_sub` | 网关认定的本地账号，用于检查沙盒归属 | OAuth 登录时按静态 `issuer`/`sub` 映射或 `ARES_WEB_OAUTH_USER_CLAIM` 动态声明解析 |
| `sandbox_id` | 门户和路径路由使用的稳定沙盒标识。默认沙盒使用账号名，新建沙盒由网关分配 `sb-` 开头的 ID | 暂停、续聊和重建均沿用 |
| `profile_code` | 引用 `business_templates.code`，决定业务模板 | 创建沙盒时确定 |
| `cube_sandbox_id` | Cube 原生 API 使用的完整实例 ID | 原生暂停再唤醒沿用，销毁重建后更换 |
| `session_id` | DSH 会话 ID，同一沙盒可有多条会话 | 由 DSH 管理，续聊沿用原 ID |

### 门户怎样选择沙盒

1. 门户调用 `GET /_ac/api/profiles` 取得可选模板，提交 `POST /_ac/api/sandboxes`，参数为 `name` 与 `profileCode`（缺省 `standard`）。创建只登记沙盒，首次唤醒时才分配实例。
2. 使用创建响应中的 `sandbox_id` 和 `entryUrl`，或通过 `GET /_ac/api/sandboxes` 查询已有沙盒。默认沙盒挂载在 `/`，非默认沙盒统一挂载在 `/w/{sandbox_id}/`；门户控制面通过 `?sandbox_id=` 选择目标，逐次校验归属。多个浏览器标签页可独立打开不同沙盒。

## 业务模板决定哪些内容可以保留

`business_templates.cube_template_id` 指向实际 Cube 模板。网关按业务编码选模板，`enabled` 控制能否解析，`visible` 控制门户列表。显式绑定可以使用隐藏模板。

`business_templates` 表为空且未配置默认编码时，门户与隐式默认 `standard` 沙盒回退使用[内置选项](../src/agent/templates.ts)；一旦表中登记了模板，按编码创建或恢复均需要对应的启用记录。

| 默认行为 | `standard` 标准受管 | `developer` 研发自定义 |
| --- | --- | --- |
| 沙盒文件与 DSH 会话 | 两者都保留 | 两者都保留 |
| DSH 的 `profiles/` | 使用模板自带配置，恢复时保护该目录 | 保留本沙盒的个人配置及插件 |
| 个人 Skill 目录 | 不开放安装，不备份个人 Skill | 允许安装，随本沙盒恢复 |
| 空闲后暂停 / 暂停保留 | 1,800 秒 / 86,400 秒 | 900 秒 / 86,400 秒 |

- `workspace_backup` 和 `session_persist` 在创建时写入 `sandboxes.backup_enabled` 与 `session_persist`。修改模板不会批量改写存量沙盒的策略，也不会自动替换运行中或暂停的实例；需要新建实例时会重新解析绑定的业务编码。
- `profile_persist` 和 `allow_skill_install` 分别控制个人配置与个人 Skill 的 Restic 备份与恢复。受管镜像的只读目录见 [Standard.Dockerfile](../deploy/intranet/template/Standard.Dockerfile)。沙盒内的 `/home/aresclaw/workspace` 仍可写，其中的项目 Skill 与脚本随文件一起备份。
- 空闲动作、暂停保留期、资源规格与备份开关完全由平台两层治理控制（管理员用户覆盖 → 策略档位 → 业务模板），门户只读展示，不开放用户侧热切换。非临时沙盒未开启文件备份时，治理不能将已保存的暂停或常驻动作改为自动销毁，手动休眠时保留原实例。详见[策略解析](../src/agent/policy-store.ts)和[生命周期策略](../src/runtime/lifecycle-policy.ts)。

## 打开、暂停与销毁

| 操作 | 实际行为 |
| --- | --- |
| 访问运行中沙盒 | 网关从本地或 Redis 取得有效加密路由。缓存未命中时直接从 PG 的 `sandboxes` 单表读取实例绑定与加密凭据，经 CubeProxy 直连 DSH。副本切换后客户端重新建立中断的连接即可 |
| 暂停 | 检查在途任务、活跃引用（`ac_sandbox_pins`）和即将触发的定时任务，按策略触发来宾 Restic 备份，调用 Cube 原生暂停。确认后标记 `paused` 并释放运行配额 |
| 唤醒 | 重新预占配额，使用原生 `connect` 恢复原实例与 DSH 进程。连接超时不能作为实例已丢失的依据 |
| 销毁运行中的实例 | 停止 DSH 以落盘会话，按策略执行最终 Restic 快照，确认销毁后清空 `cube_sandbox_id` 与实例凭据，将沙盒置为 `terminated`。备份失败时中止销毁 |
| 暂停到期 | 只有启用了文件备份、有 `last_snapshot_id` 且达到有效保留期，才自动清理暂停实例。缺少文件备份且暂停实例丢失时，网关保留记录并返回错误 |
| 新建或重建 | 占用恢复名额，进入 `restoring`。取得实例后，在同一事务中将实例 ID 写入沙盒和运行记录，保留配额。恢复已有快照并确认 DSH 可用后才进入 `running`。若启动失败且删除未确认，后续唤醒不得分配第二台。治理任务在原租约失效后核对实例与版本并重试删除，确认实例消失后释放配额 |
| 删除沙盒 | 只允许删除本人已终止且无在途操作和运行预占的非默认沙盒。删除时清理已结束的运行记录并移除该沙盒的定时唤醒记录，最后的快照指针与数据库计数保留至 `ac_retained_archives`。S3 直传对象仍保留并计入账号和集群用量 |

`sandboxes.sandbox_state` 持久状态包括 `running`、`pausing`、`paused`、`restoring`、`terminated`；网关内存态还包括 `sleeping`、`waking`、`syncing`、`error`。

### 数量与并发是两个限制

- [沙盒管理](../src/runtime/sandbox-manager.ts)创建时按治理策略检查 `maxSandboxes`（默认 20）。账号的默认沙盒始终占用一个名额，首次启动前也计入。暂停或销毁实例后，保留的沙盒仍计入数量。
- [运行预占](../src/agent/sandboxes.ts)按 `tenant_quotas` 检查同时运行的实例数、CPU 和内存总额（首次自动建立的默认配额为 2 个实例、4,000 mCPU、4,096 MB）。启动前写 `sandbox_runs`，同一沙盒最多一条未结束预占。
- 运行额度不足时，网关按最近活跃时间尝试暂停同一账号下其他允许暂停的空闲实例，再重试一次；仍超限返回 429。新建或重建还受 `ARES_RESTORE_CONCURRENCY` 限制（默认 12）。

## 状态和数据分别查哪里

| 组件 | 负责内容 |
| --- | --- |
| 网关 PG 库 `aresclaw` | `sandboxes` 统一保存每个沙盒的归属、策略、当前实例、`dsh_pid`/`launch_path`/`vm_created_at`、AES-256-GCM 加密凭据（`envd_token_enc` / `traffic_token_enc` / `dsh_cookie_enc`）、Restic 快照指针与用量统计。`ac_web_sessions` 保存服务端登录会话与加密 OAuth 凭据。`ac_sandbox_pins` 记录跨副本活跃操作引用，防止其他副本误暂停或 LRU 驱逐 |
| 治理与统计 | `policy_tiers`、`user_policies`、`policy_audit_logs` 管理策略档位、用户覆盖与变更审计。按 `owner_sub` 汇总 `sandboxes` 与 `ac_retained_archives` 中的文件和会话计数。启用 S3 时，直传产物按实际列举到的对象计量，仅签发上传链接不计入用量。已删除沙盒不占 `maxSandboxes` 名额 |
| Redis | 缓存加密运行路由（30 秒）、服务端会话快照（60 秒）、活跃时间及治理选主锁。缓存失效或 Redis 不可达时均可安全降级回 PG |
| Cube 控制面及其 PG 库 `aresclaw_cube` | 管理计算节点、模板及原生微虚机实例。核实实例是否存活时使用 `cube_sandbox_id` 查询 Cube API |
| S3 | 保存来宾 Restic 备份仓库及门户会话直传文件。网关与备份代理各自配置独立的桶、前缀与最小权限凭据 |

运行中请求直接读取路由并经 CubeProxy 访问原实例；创建、暂停、强制同步和销毁等状态变更由 `ac_environments` 按沙盒短期互斥。备份代理核对账号、沙盒 ID 和 `lease_epoch`，拒绝旧代次写入。[路由缓存](../src/runtime/route-cache.ts)与[沙盒池](../src/runtime/pool.ts)分别负责快路径路由和生命周期变更。

### 按沙盒定位对象存储

以下路径均相对于各服务自己的 `S3_PREFIX`。占位符 `{u}` 取账号，`{s}` 取 `sandbox_id`。重建实例沿用原路径：

| 对象 | 位置 |
| --- | --- |
| Restic 备份仓库 | 备份代理前缀下的 `users/{u}/sandboxes/{s}/`（默认沙盒 `{s}` 等于 `{u}`） |
| 网页会话文件（预签名直传） | 网关前缀下的 `users/{u}/sandboxes/{s}/artifacts/{sessionId}/{id}` |

[沙盒内的备份程序](../guest/ac-backupd)对 `/home/aresclaw/workspace` 和 `/home/aresclaw/.dsh` 做增量快照。首次自动检查等待 45 秒加 0 至 29 秒错峰，后续每轮结束后等待 45 秒。项目常见构建目录会跳过（项目 Skill 内的依赖例外）。项目目录下超过 100 MiB 的单文件会被跳过，启用文件备份时检测到此类遗漏会阻止暂停或销毁。备份范围与部署要求见[备份代理说明](../deploy/intranet/backup-proxy/README.md)。

重建时严格按 PG 的 `last_snapshot_id` 经来宾 Restic 恢复项目目录与 DSH 数据目录；本地开发模式（`local`）直接复用开发机 `.data/` 目录，不做打包/解压归档。
