# AresClaw 内网沙盒架构评审 · Antigravity v1.2

> 此文记录开发前的评审。当前项目的实现、限制和复测结果见[使用说明](implementation.md)。

**建议保留统一网关、原版 DSH、交互和批处理分池。上线前先解决用户复用、任务归属和可验证恢复。** 只有原版 DSH 一个执行引擎时，首期可以沿用网关接入 DSH 的现有路径。OpenAgentCore 可用于独立企业任务，需要单独验证 DSH 适配成本。

本次对照了[项目中的最终稿](./final-architecture-plan.md)和 Antigravity 留存的同名文件，内容一致。早期接口草案补充了 SDK 用法。以下是源码和文档评审，未修改项目、部署服务或进行容量压测。

## 业务分工

| 使用场景 | 执行位置和身份 | 结束与恢复 |
|---|---|---|
| 员工打开多个项目、多个对话 | 一个企业账号默认复用一个交互沙盒和一套 DSH。DSH 自己管理项目目录和会话 | 任务都结束且无用户操作 5 分钟，确认归档后回收。下次恢复原配置、记录和已备份文件 |
| 经员工授权，SDK 继续指定对话 | 网关验证应用、员工、空间、会话的关联，复用同一个实例。应用令牌本身不能代表员工授权 | 取消只针对本次执行。共用实例上还有其他任务时继续保留 |
| 员工在聊天里安排每日 9 点日报 | DSH 保存计划。网关记录下次唤醒时间，提前恢复该用户的环境。由 DSH 自行投递 | 无人登录也保活。核对目标对话的执行结果，确认归档后再回收 |
| OA 每夜汇总 100 份报表 | 服务账号进入批处理池，按授权读取输入版本。默认不加载员工个人插件和历史 | 产物提交后回收。每项有独立的运行记录，可查询、取消和核对结果 |

项目目录适用于同一权限范围。权限不同的项目分配不同执行环境。两个池都要使用同一个沙盒管理入口，禁止两个实例同时写同一个个人工作区。

## 上线前的六项修改

| 优先级 | 原文和影响 | 建议与验收 |
|---|---|---|
| 高 | [生命周期](./final-architecture-plan.md#L158)默认每轮销毁。[数据表](./final-architecture-plan.md#L303)给每个空间绑定唯一沙盒。如果多个空间对应多个项目，就无法直接共享一个实例 | 把可运行环境与项目目录分开。交互默认复用，独立批处理默认即用即销。打开两个项目三个会话，追问时沙盒 ID 和 DSH PID 保持一致 |
| 高 | [恢复流程](./final-architecture-plan.md#L255)在关闭工作区备份时只恢复个人配置和目标会话。[DSH 定时计划](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/schedule/schedule/README.md#L82)另存在存储域中。用户已退出时，[当前回收逻辑](../src/runtime/pool.ts)还会主动关机 | 有个人计划的空间必须持久化调度状态和相关项目数据。同步下次唤醒时间，后台执行中禁止退出和空闲回收。实测零登录、跨节点、执行超过 5 分钟，确认原会话只收到一次指令 |
| 高 | [恢复步骤](./final-architecture-plan.md#L237)先启动 DSH 再确认租约归属。[DSH 启动时](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/schedule/schedule/src/index.ts#L340)会检查过期任务。若恢复超时被另一实例接管，旧实例可能抢先发出日报 | 在启动 DSH 前确认独占执行权，恢复期间续租。先标记已取得执行权，服务就绪后才开放访问。旧实例失去执行权时阻断外部写入。外部发送按计划 ID 和应触发时间去重，模拟两次恢复竞争 |
| 高 | [代理记录快照](./final-architecture-plan.md#L221)时直接更新恢复点。restic 在部分源文件不可读时仍会写入快照，退出码为 3。[官方说明](https://restic.readthedocs.io/en/stable/040_backup.html#exit-status-codes) | 代理先记候选快照。受控备份进程报告退出码为 0，核对所需文件、版本和租约后再提交。验证缺文件时仍保留上次完整版本，正常回收被阻止。明确处理超过 100 MB 的必存文件 |
| 高 | [S3 分层](./final-architecture-plan.md#L199)对整个用户目录做快照，又独立写入个人配置和会话。[恢复顺序](./final-architecture-plan.md#L255)先取配置再还原整包，旧插件可能覆盖新版本 | 每类数据指定唯一恢复来源。跨空间个人配置单独版本化，从空间快照中排除。DSH 对话和调度状态按同一版本恢复，门户列表只读派生索引。用新插件与旧空间快照交叉恢复验收 |
| 中 | [恢复判定](./final-architecture-plan.md#L237)把唤醒失败归为重建。CubeSandbox v0.9.1-rc1 的 [503](https://github.com/TencentCloud/CubeSandbox/blob/2a3c257b0793009f0ff9eeaa64fa6aae580b2f60/docs/guide/lifecycle.md#L134) 可能表示正在恢复，[409](https://github.com/TencentCloud/CubeSandbox/blob/2a3c257b0793009f0ff9eeaa64fa6aae580b2f60/docs/guide/lifecycle.md#L281) 也可能表示节点暂缺配额 | 网关按具体状态重试并核查旧实例。确认实例消失或旧实例已被隔离后才重建。并发唤醒时只允许一台实例取得执行权 |

## SDK 和 OpenAgentCore 的选择

[最终稿](./final-architecture-plan.md#L29)保留 `/v1/agent/*`。早期版本列出了提交、查结果、取消和附件访问。最终稿里的 [sandbox_runs](./final-architecture-plan.md#L333) 以沙盒 ID 为主键，只能说明哪台沙盒什么时候在运行。同一台实例中执行的 10 个任务仍需 10 个独立运行 ID。

建议网关保存运行 ID、调用身份、业务请求号、用户环境、DSH 对话、实际投递标识、状态和产物版本。计划需有目标、时区、下次时间和每次触发记录。只对采纳的计划启用一个投递方。个人定时任务由 DSH 投递，平台只负责唤醒。若已有企业定时平台，可以按时间调用同一任务 API，按业务请求号去重。

[OpenAgentCore Automations](https://openagentcore.dev/zh/contracts/agents-api/automations) 可以管理独立服务任务。其[目标校验](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/internal/api/automations.go#L290)只接受新建或已有的 OAC 会话。连接已有原版 DSH 要补[执行适配](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/apps/daemon/internal/agent/harness.go#L133)，关联输入、结果、取消和重试。[投递成功](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/internal/api/automation_delivery.go#L72)后仍需核对执行和产物。首期可先通过[现有 RPC 调用](../scripts/verify-aliyun-e2b.ts)验证指定工作空间，不要求改动 DSH 源码。

## 容量和迁移

[三台机器支撑 3,000 至 5,000 人](./final-architecture-plan.md#L442)是估算。若三台按两台交互、一台批处理分配，沿用原文每台 150 至 190 个 1C/2G 实例的估算，则交互池对应 300 至 380 个同时运行的沙盒。在 5,000 名员工中相当于 6% 至 7.6% 同时占用。失去一台交互节点后减半。计算尚未计入冷恢复、空闲保留、存储和模型配额，不能用来承诺并发能力。

[19444 对应的网关源码](../src/runtime/aliyun-e2b.ts)使用 `/workspace/project` 和 `/home/user/.dsh-cloud`，[现有存档](../src/runtime/pool.ts)通过清单关联两份压缩包与索引。v1.2 改为不同路径和 restic。若需要承接旧数据，应保留原路径或显式迁移，并验证旧对话工作目录、个人插件、定时计划和附件。新装环境可直接采用统一路径。
