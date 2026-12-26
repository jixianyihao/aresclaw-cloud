# AresClaw 企业版 Agent 运行位置决策

本决策针对内网部署包 DSH 0.3.0-rc.3。建议采用下述生产基线，尚未变更线上配置。本文的“内外”均以用户的 CubeSandbox 为界。

## 生产基线

**DSH 主进程和工具留在同一个用户工作区的 CubeSandbox 中。K8s 运行平台控制面。** 标准与研发环境按用户、工作区和策略隔离。禁止让多名员工的可变 DSH profile 共用一个主进程。保留现有 DSH Web 和会话接口，不重写 Read、Write、Bash，也不让模型管理沙盒 ID。暂不另建第二套 Agent Runtime。

| 位置 | 职责 |
|---|---|
| K8s 网关及企业服务 | 身份映射、工作区授权、任务路由、生命周期、模型与业务服务授权、外部审计、模板版本和恢复索引 |
| CubeSandbox 中的 DSH | Agent Loop、上下文与会话、Skill 发现和注册、子 Agent、工具调用、获准的本地插件和 stdio MCP |
| 同一沙盒中的执行环境 | 项目文件、脚本解释器、虚拟环境、CLI、后台进程 |
| 企业计算服务 | 需要专用操作系统、硬件或许可证的任务，按服务接入 |

模型请求可经过企业网关。沙盒外保存长期密钥，沙盒仅获得当前任务必需的短期权限。须核验现有登录插件收到的令牌、保存位置与有效期。备份排除凭据文件不能证明运行时无凭据。

## 决策证据

核查对象为本仓库 `.runtime/intranet-v2/assets/dsh-linux-amd64.tgz` 中 `opt/dsh/node_modules/@deepseek-ai/` 的发行源码。下表路径相对该目录。上游 [Exec Host 设计说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/exec-host.md) 仅作参考，版本判断以部署包为准。

| 证据 | 对选型的影响 |
|---|---|
| `dsh-tool-exec-host/src/index.ts:95-100`、`src/switch-style.ts`、`src/style.ts` | switch 模式保留工具名和参数。平台可预选主机，关闭模型切换。explicit、independent 工具有各自处理路径。 |
| `dsh-tool-fs/src/index.ts:2-6`、`dsh-tool-fs-search/src/index.ts`、`dsh-tool-bash/src/exec-host.ts:83-105` | 文件读写、检索和 Bash 已具备远程路径。cat、Python 和 Git 可复用 Bash。Exec Host 需要显式装配，包存在不能证明 Web profile 已启用。 |
| `dsh-skill-filesystem/src/index.ts:228-254`、`src/discover.ts:169-185`、`dsh-tool-skill/src/index.ts:102-124` | 指定远端时能发现远端项目 Skill。禁止模型切换且已绑定远端时，远端家目录根替代本机根，本机自定义和内置目录不会自然透传。Web 菜单与模型目录要分别验收。 |
| `dsh-tool-exec-host/README.zh.md:192-203`、`src/selection.ts:91-94`、`dsh-working-directory/src/index.ts:66-80` | 子会话默认从本机开始。目录变更缺少 host、恢复时缺失插件可能让工具回到本机。已有远端选择时，不支持的普通工具通常报 HOST_UNSUPPORTED。两种情况应分开测试。 |
| `dsh-plugin-manager/README.zh.md:14-33` | profile 变更影响使用它的会话。Host 插件在 DSH 宿主进程执行。把 DSH 迁到共享服务会扩大可执行插件的影响范围。 |
| `dsh-tool-workspace-dependencies/src/index.ts:3,211-253` | 该工具按本机平台处理随包运行时，不能假定它返回的绝对路径在远端可用。 |

本地探针直接导入发行包 SwitchStyle，使用模拟的会话绑定函数和工具定义。五项断言通过，分别是名称、参数保持、已绑定目标、未绑定返回 undefined、independent 定义不变。未运行真实 SSH、模型、CubeSandbox 或生产并发测试。本机回退与子会话行为依据发行说明及源码，探针未执行宿主命令。

对照 [Kimi 远程环境](https://github.com/MoonshotAI/kimi-code/blob/1289ded9510e16f5ab9715829478ecb50c06205c/docs/en/guides/remote-environment.md) 和 [MiniMax ComputeEnvironment](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/packages/harness/src/compute/contracts.ts)，外置模式可以保留原生工具体验。Kimi 对子 Agent 的继承承诺不能直接套用到 DSH。MiniMax 的文件、进程和传输接口也不覆盖所有宿主插件。

## 现有配置需要验证的边界

1. [启动器](../src/runtime/envd-control.ts) 在来宾中设置 DSH_PERMISSION_MODE=danger-full-access，且会尝试补 pnpm 入口。不得把此启动配置直接搬到 K8s。该设置也不能用来证明来宾具有 root 权限。
2. [策略定义](../src/agent/templates.ts) 区分 standard、developer、batch 和 restricted。[标准模板](../deploy/intranet/template/Standard.Dockerfile) 保护部分路径和安装器。[备份程序](../guest/ac-backupd) 按 profilePersist 排除 profiles。可写工作区仍可存放项目 Skill。禁止安装、禁止自动发现、禁止执行用户脚本和不持久化是四项不同要求。
3. [SDK](../sdk/SANDBOX.md) 的文件接口限于工作区，命令具有来宾用户权限。现有命令输出流尚未证明可作为 DSH daemon 的双向传输，不按已经打通处理。
4. [历史实测](final-v1.2-status.md) 有一次新建 Cube 耗时 0.209 秒、等待 DSH 16.024 秒，另一次恢复共 27.973 秒。样本不足以估算线上分位数。外置若仍需启动沙盒扫描项目 Skill，也会有唤醒成本。

## 实施顺序与验收

### 第一步，先验证标准受管模式

在一次性测试工作区放入仅含随机标识的项目 Skill，核对模型目录、Web 菜单、显式调用、子 Agent 和恢复后的结果。另测用户目录、插件管理 API、profile 写入与工作区恢复。建议 standard 仅加载审批目录，developer 允许项目及个人 Skill。若标准模式仍发现自定义 Skill，先限制 DSH 发现来源并复测。若要求禁止用户代码执行，还要另行限制 Shell 和解释器权限，不能只隐藏 Skill。高敏环境在权限验证前不开放自定义扩展。

### 第二步，再优化现有启动路径

分别采集冷启动、暂停唤醒和归档恢复的首条响应、首个工具结果、失败率和每活跃会话资源成本。优先复用已授权的原实例，按实测评估模板预热，不跨用户复用已载入个人数据的进程。验证网关重启不会重复发起写操作，区分会话可恢复与推理可续跑。

### 第三步，仅在成本或延迟仍不达业务目标时试点外置

先用隔离的单用户 DSH 测试实例与独立 Cube 做原生 Exec Host 验证，禁用用户 Host 插件，使用受控连接。验证提供方、daemon、Node、rg 和双向通信。采用 switch、allowHostSwitch=false，服务端按用户及工作区绑定会话。SDK 若不能承载协议，再评估专用连接器。避免为各 CLI 添加独立 API。

迁移必须同时满足以下条件。

- 主会话、子 Agent、workflow、恢复、目录切换、缺插件和断线场景下，未绑定目标一律拒绝，宿主机与其他用户工作区的测试标记从未被读取或改写。
- 沙盒独有的 Skill 可发现，能读取相对资源、运行独立 Python 环境、写出产物。Read、cat、搜索、编辑和子 Agent 看见同一结果，模型不需要指定目标或搬运文件。
- 插件、Hooks、MCP、后台任务及依赖工具逐一确认执行位置。无法确定的能力默认关闭。无权工作区不能注册或选择别人的执行主机。
- 与同负载的内置方案比较，首响应或单位成本达到团队事先确定的改善目标，工具成功率及审计完整性达标。无收益则维持当前架构。试点失败时停止新会话分流，原会话按原运行方式结束，禁止双写。
