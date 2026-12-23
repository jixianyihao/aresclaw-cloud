# AresClaw SDK 网关与 OpenAgentCore 选型

> 此文记录开发前的评审。当前项目的实现、限制和复测结果见[使用说明](implementation.md)。

**建议让 AresClaw 继续做企业统一入口，个人任务交给原版 DSH，独立的系统任务可以接入 OpenAgentCore。** 如果首期所有请求最终都要操作员工的 DSH 对话，先在现有网关补上离线唤醒和执行期间的保活即可。引入 OpenAgentCore 的主要收益来自独立任务的 API、定时投递、执行记录和故障处置。

本次核对 [OpenAgentCore e6788d1](https://github.com/MiniMax-AI/OpenAgentCore/tree/e6788d1ded0bffa1efde9c7f5d55691e0a04252f)、现有 19444 网关源码和本机原版 DSH。未修改这三个项目的源码和线上部署。本文的接入方案尚未上线。[本地测试记录](verification.txt)

## 一、先看两笔业务

| 业务 | 员工在 DSH 里说“每个工作日上午 9 点更新这个项目的日报” | 业务系统通过 SDK 提交“每晚检查一批项目，交付报表” |
|---|---|---|
| 使用谁的权限 | 员工授权，执行前重查工作空间权限 | 业务系统的服务身份，显式授权输入和输出位置 |
| 上下文 | 同一用户的原会话、文件、插件和 Skill | 指定 Agent、输入文件、环境模板和版本化 Skill |
| 谁保管计划 | DSH 原生 Schedule | OpenAgentCore Automations |
| 谁负责按时启动 | 常驻网关根据下一次时间唤醒用户沙盒 | Core 记录到期投递，按目标新建或继续 OAC 会话 |
| 怎么判断完成 | 核对目标会话执行结果和文件版本 | 关联 invocation、session、turn 及产物，验证业务结果 |
| 适用条件 | 使用用户已有的 DSH 环境 | 既有适配器能执行任务，或者已实现 DSH 适配器 |

建议的请求路径如下。两种请求共用企业入口，每条计划只由一方投递。

```text
企业应用 / Python SDK / TypeScript SDK / 原版 Web
                  │
      AresClaw 网关（身份、授权、任务归属、审计）
                  ├─ 个人或指定 DSH 会话
                  │     → 用户沙盒 → 原版 DSH Web / Schedule → S3 存档
                  └─ 独立系统任务
                        → OpenAgentCore /v1 → Core + PostgreSQL
                        → Runtime → 已适配的 Agent → 结果和产物
```

对于同一份可写工作空间，只允许一个生命周期管理方创建、续租、回收并提交存档。独立任务若需要读取个人项目，建议传递经过授权的只读版本，输出单独发布，回写时检查版本，防止覆盖员工刚刚完成的修改。

## 二、OpenAgentCore 可以直接提供哪些 SDK 能力

| 能力 | 公开 API | 接入时要做的事 |
|---|---|---|
| Agent 定义和启动 | `/v1/agents`、`/v1/agents/sessions` | 模型、工具、Agent 和环境必须通过所选引擎的能力校验 |
| 追加指令、取消和实时输出 | `/v1/agents/sessions/{id}/events` | POST 投入消息或取消事件，GET 读 SSE。断线后查 Turns 和 Items 补齐结果 |
| 查询执行和交付物 | `.../turns`、`.../items`、`.../artifacts` | 区分消息已接收、单轮执行已结束、业务产物可用 |
| 输入文件、Skill 和环境模板 | `/v1/files`、`/v1/skills`、`/v1/agents/environments/templates` | 资源属于 OAC 项目，个人 DSH 中的已安装内容没有自动映射 |
| 定时、暂停、恢复、立即触发、查询记录 | `/v1/agents/automations` | 10 个操作均通过官方 Python SDK 的本地 HTTP 测试 |

**身份仍由企业网关管理。** OAC 的应用 API 接受项目密钥。一个项目中的多个密钥共享同一权限和资源范围，不能用它们区分员工的文件访问权。现有 OAuth 2.0 可在网关校验，服务端从授权记录确定企业、调用方、实际执行身份、工作空间和允许访问的会话。调用方传入的用户头或会话 ID 只用于选择目标。任务到期时再次检查授权，包括员工离职、权限撤销和项目归档。普通 SDK 只应接触应用 API，管理密钥和机器凭据留在服务端。

- [API 与凭据](https://openagentcore.dev/zh/docs/api/) · [项目权限说明](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/docs/concepts.md#L7) · [会话、事件与历史](https://openagentcore.dev/zh/contracts/agents-api/sessions-events)
- [固定版本](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/contracts/agents-api/upstream.json)为 OpenAI Python 3.45.0 的 `beta.agents`，请求头包含 `OpenAI-Beta: agents=v1`。这次使用 PyPI 同版本包。仓库中 [TypeScript 客户端](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/packages/agents-client/package.json) 标为 private，生成了 Automation 类型，在 [client.ts](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/packages/agents-client/src/client.ts) 中未找到对应的高级方法。内部 TypeScript SDK 可以按 OpenAPI 补齐定时接口。

## 三、定时任务是怎样运行的

1. 应用创建 `once` 或 `periodic` 计划。前者指定 Unix 秒数，后者使用五字段 Cron 和 IANA 时区。计划只保存，立即执行使用手动 invocation。[路由和校验](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/internal/api/automations.go#L33)
2. Core 生产入口每秒触发一次检查，每轮最多选取 100 条到期计划。存储层按计划加锁、复查到期条件，在同一事务内记入投递和推进下次时间。数据库对 `automation_id + scheduled_at` 加唯一约束。[入口](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/cmd/server/main.go#L330) · [存储层](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/internal/persistence/postgres/automationpg/store.go#L146) · [数据表](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/migrations/000013_automations.sql)
3. 每轮最多并行投递 16 条，每次投递限时 5 秒。这个限制只约束投递，不能用来推算 Agent 并发数或运行时间。调度器按 invocation ID 做创建会话或提交输入的幂等处理。[投递代码](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/internal/api/automation_delivery.go#L18)
4. `new_session` 复用创建会话的内部逻辑。`existing_session` 将 instructions 作为消息送给指定 OAC 会话。目标没有任意 HTTP 回调、直接执行 shell 或调用 DSH 会话的选项。内联目标不接受 `x_agents_core`，可预先配置 Agent 后引用其 ID。[目标校验](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/internal/api/automations.go#L290)
5. 投递接受后，invocation 标记 `completed`。实际运行可能仍在等待环境、工具或模型。对于新会话可按返回的 session ID 查询首轮。已有会话会混入人工对话，invocation 记录没有独立的 DSH 对话 ID 或执行轮次 ID。需要可靠的轮次关联，不能直接把最后一条回复当作本次结果。

### 业务上容易踩到的边界

| 情形 | 源码行为 | 对业务的影响 |
|---|---|---|
| 服务离线错过多次 | 恢复时只记录最近一次到期 | 每小时都要结算的任务需按业务时间窗补账 |
| 上次投递仍在排队 | 新到期记录可被标为 `skipped / pending_delivery` | 前一次一旦投递成功，后台工作仍可能在运行。需另做任务互斥 |
| 投递服务错误、超时、当前轮冲突 | 暂留队列等待重试。永久请求错误标失败 | 重试的是指令交付。下游发信、写库仍需业务幂等 |
| 暂停计划 | 不取消已启动的会话，仍可手动触发 | 撤销授权和停止当前执行要单独处理 |
| 聊天中要求建立计划 | OAC 此版本不支持 Agent 直接使用 `automations` 工具 | 由应用调用计划 API，或保留 DSH 自带的聊天创建能力 |

[官方定时任务协议](https://openagentcore.dev/zh/contracts/agents-api/automations) · [错过任务和跳过规则](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/internal/automations/automation.go#L103) · [投递选择 SQL](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/internal/db/queries/automations.sql#L82)

### 用 Python SDK 设置每周一至周五 9 点的日报

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url=os.environ["OAC_BASE_URL"],  # 服务端配置，末尾含 /v1
    api_key=os.environ["OAC_PROJECT_KEY"],
    max_retries=0,
)
schedule = client.beta.agents.automations.create(
    name="项目日报",
    type="periodic",
    expression="0 9 * * MON-FRI",
    timezone="Asia/Shanghai",
    target={
        "type": "existing_session",
        "session_id": os.environ["OAC_SESSION_ID"],
        "instructions": "读取已授权的项目数据，生成日报并返回产物。",
    },
)
print(schedule.id)
```

示例供服务端集成参考。会话必须属于当前 OAC 项目并具备相应能力，不能传入 19444 的 DSH 会话 ID。周一至周五不包含法定节假日和调休逻辑。创建计划的超时重试由企业网关使用业务请求号去重，避免重复创建。此次未创建长期计划。

## 四、一个 OAC Session 对应一个用户，能否沿用

这种映射能把多个 DSH 对话放进同一个沙盒。它解决的是资源复用。定时投递还需要区分用户在 DSH 里开的销售日报、代码检查和临时聊天。

- `existing_session` 的业务目标只带 OAC session ID 和指令。同一用户的两条计划如果都指向一个 OAC Session，适配器无法仅凭这个 ID 得知要进哪个 DSH 会话。把对话 ID 混在提示词里也无法充当授权。
- `new_session` 可以单独保存运行历史，但同一个 OAC Environment 在已有存活会话时不能再挂另一个会话。本地 SDK 集成测试实际检查了第二次挂载返回 409。[官方环境协议](https://openagentcore.dev/zh/contracts/agents-api/environments) · [测试](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/tests/official_environments.py#L57)
- 只创建独立 Environment 可以管理计算资源，但 Automations 无法直接对 Environment 发指令。要让 OAC 原生管理 DSH 执行，必须在 Runtime 一侧接入 DSH 的输入、事件、取消和结束状态。现有适配器覆盖 Codex、Claude Code 和 MiniMax Code。[引擎适配协议](https://openagentcore.dev/zh/contracts/agents-api/harness-onboarding) · [Go 接口](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/apps/daemon/internal/agent/harness.go#L133)

若要通过同一个 SDK 指定用户已有对话，建议由网关保存 `企业 + 用户 + 工作空间 + DSH会话` 的授权绑定，调用现有网关已用过的 DSH `session/create`、`session/prompt` 和 `session/wait`。把 SDK 任务 ID、实际执行记录、会话 ID 和输出文件版本分开保存。用户 ID 长期稳定，沙盒 ID 和访问凭据会随回收变化。

## 五、让员工下线后定时任务仍能运行

DSH Web 已经装载 [Schedule 服务及管理界面](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/bundle/web-app/cordis.patch.yml#L153)，也有 [聊天创建任务的工具](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/bundle/web-app/presets/standard.patch.yml#L35)。[管理接口](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/schedule/schedule/src/index.ts#L394) 包括 `schedule/create`、`list`、`view`、`history`、`run` 和 `edit`。任务在 DSH Host 运行时才能投递。[DSH 的重启与补投规则](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/schedule/schedule/README.md#L12)

**推荐先只加一个常驻唤醒能力。** 具体实现可放在现有网关。以下流程是改造建议。

1. 用户在原版 DSH 里创建任务。网关读取有效任务及最早的 `scheduledAt`，将账号、工作空间、时间、配置版本和对应存档版本写入可按时间查询的持久索引。任务变更和回收前都要校正，网关重启时重新读取。无需再存一份完整提示词。
2. 到期前检查授权和计划版本，按账号取得独占执行权。已有沙盒则复用，否则从已确认的 S3 版本恢复，启动原版 DSH。提前量由冷启动分位数和排队时间确定。
3. 由 DSH 的 Schedule 自行投递。平台只唤醒，不再发送同一条 prompt，也不额外调用 `schedule/run`。查询 `schedule/history` 核对任务、原定时间、目标会话和消息 ID，随后追踪本轮结果。
4. 任务执行中保持沙盒存活，用户退出、页面空闲和长任务等待都不能提前停止它。当前 [pool.tick](../src/runtime/pool.ts) 会回收无在线登录的实例，[最后一次退出](../src/server/app.ts) 也会触发回收。两条路径都需要检查后台执行状态，不能只修改 5 分钟超时。
5. 完成后校验产物和 S3 存档，更新下次唤醒时间，再按空闲策略释放实例。重复唤醒和外部副作用分别去重。执行中故障且结果不明时先核对目标会话及业务记录，禁止盲目重投。

### 网关和 SDK 的首期范围

| 调用 | 建议承诺 |
|---|---|
| 提交任务 | 返回稳定任务 ID。授权后支持独立执行或指定现有 DSH 对话 |
| 管理计划 | 创建、查看、修改、暂停、恢复、删除、立即执行。标明由 DSH 或 OAC 管理 |
| 观察任务 | 区分已排队、已投递、执行中、等待用户处理、成功、失败、结果待核对 |
| 取回结果 | 按权限返回执行摘要和已确认的产物引用。流式断线后可查询历史 |
| 取消 | 分清暂停未来触发和取消已开始的单次执行 |

这些是建议给企业 SDK 的语义，19444 的现有门户 API 尚未提供完整实现。无需为每个用户常驻一个 Pod。

## 六、实测依据和上线条件

- **OpenAgentCore 共 20 项指定测试通过。** 7 项规则及投递单测、13 项数据库或接口集成测试。Python 3.12 与 OpenAI 3.45.0 实际访问了 10 个 Automation 操作，覆盖一次性到期、周期计划配置、手工投递至新旧会话、项目隔离和错误请求。8 个并发扫描者只为同一期生成 1 条记录。调度器的投递并发和线上吞吐量需要另测。
- **故障接管有明确限制。** [执行租约](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/internal/persistence/postgres/pgunit/lease.go#L20) 每个 PostgreSQL 数据库只允许一个执行服务持有写入权。两项故障测试在 PostgreSQL 13.1 因缺少双参数 `pg_terminate_backend` 无法执行，换用仓库 CI 对应的 16 版后均通过。[接管测试](https://github.com/MiniMax-AI/OpenAgentCore/blob/e6788d1ded0bffa1efde9c7f5d55691e0a04252f/services/core/tests/integration/worker_lease_loss_test.go#L14) 中，接任者保留排队中的工作，把失去确认的在途轮次记为失败。不能据此承诺任意任务从断点无感继续。
- **DSH 本地两次实验。** 原版 Web 0.3.0-rc.2、临时本地存档、模拟模型。第一次关停实例并错过时间，模型调用数为 0，随后手动唤醒补投 1 次。第二次注销全部登录，测试程序提前 4.5 秒唤醒，重建后向原会话投递 1 次，模拟模型收到 1 次请求，完成后成功回收。实验使用临时计时器，运行期间未启用生产周期回收检查。它证明唤醒后能投递，尚未验证生产保活和多副本竞争。
- **版本差异。** 本次主测的 e6788d1 使用 PostgreSQL，路径为 `/v1/agents/automations`。早期内网实验的 MySQL 版源码使用 `/v1/automations`，提供不同的 `SessionInvokerPort`。两者接口、存储和扩展方式不同。没有对旧部署做升级，也没有假定旧服务已启用自动化。
- **尚待联调。** 19444 使用阿里云沙盒和 DSH 0.3.0-rc.3。本次没有上线外部唤醒、没有把 OAC 连接到 DSH，也没有跑阿里云版定时任务。正式试点应覆盖零登录、沙盒冷启动、同用户两条计划同时到期、注销时正运行、执行超过五分钟、网关重启、授权撤销、S3 上传失败和结果不明时的去重。

**决策建议**　先用员工已有工作空间验证离线日报。只有独立业务任务需要统一管理多种 Agent、跨系统任务记录和 API 时，再把 OAC 置于企业网关之后。两条路径共用企业身份和任务查询接口。

[验证清单及脱敏输出](verification.txt)　·　[官方架构](https://openagentcore.dev/zh/docs/architecture)　·　[本机网关调用 DSH 的接口](../scripts/verify-aliyun-e2b.ts)
