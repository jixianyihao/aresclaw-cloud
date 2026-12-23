# AresClaw Cloud 开发交接

更新于 2026-12-23 · Windows `10.10.10.3` · `D:\code\aresclaw-cloud` · 分支 `codex/enterprise-gateway`

**2026-12-23 已跑通 K8s + WSL 单节点验证。** `docker-desktop` 的 `aresclaw-cube-poc` 命名空间运行 CubeSandbox v0.9.1-rc1 控制面。Ubuntu-24.04 内的独立计算环境已用 KVM 运行原版 DSH。K8s 临时验证 Pod 复用网关沙盒池、envd 和 S3 代码，实测两台 MicroVM 间回收、恢复和继续追问，输出 `CUBE_WSL_E2E_OK`。先看[实测记录和复跑方法](deploy/cubesandbox/README.md)。现有节点和模板可用时无需再次安装。

**当前边界。** 此次使用沙盒内回环测试模型，未接真实模型或发布公共门户。生产入口仍只识别 `local`、`aliyun-e2b`。下一步把验证脚本中的集成落到正式运行时，先解决 envd 的身份与令牌隔离、内网模型凭据和 DNS，再按第 4 节验收真实模型与双用户。不要直接把 `ARES_MODE` 改成尚未实现的值。

> **注意 Git 状态。** 交接时仓库已初始化，尚无首次提交。`git status -sb` 中的 `?? src/`、`?? docs/` 等就是项目源码和文档。不要用 `git clean` 清理。修改前先核对现状，保留 Windows 上的新工作。`19443`、`19444` 是原有内网入口，本项目尚未替换它们。开发和测试使用独立端口、账号及存储前缀。

## 1. 我们要交付什么

企业内部的云工作空间，交互体验参考 Kimi Work、MiniMax Code 和 ChatGPT。员工用统一网址登录，无需手工申请机器。业务系统通过同一网关提交任务。文件、对话和可下载成果能跨沙盒保留，运行资源按需分配。

| 场景 | 已选方案 | 理由 |
| --- | --- | --- |
| 员工使用 Web | 公共门户显示历史，进入工作区后使用沙盒里的原版 `dsh --profile web`。网关转发 HTTP 和 WebSocket | 复用原版对话、插件、工具和终端，避免长期维护两套聊天 UI |
| 多对话和多项目 | 同一账号、同一权限范围内复用一个交互沙盒和 DSH 进程。新对话由 DSH 创建 | 用户、沙盒、DSH 对话、SDK 运行各有独立 ID。追问无需每轮启动，目录也不能充当权限隔离 |
| 业务系统 | 员工授权的个人任务可以续聊。公共服务任务用独立的临时环境，交付文件后销毁 | 公共任务不应继承某个员工的插件、会话或个人文件 |
| 基础设施 | 网关用 E2B SDK 管理执行环境。云端由 envd 启停进程和传文件，网关直接连接 DSH | 云端无需常驻 Bridge。完整 Agent 在沙盒内，不要求每个员工常驻一个 K8s Pod，也不依赖 Mac 转发 |
| 调度 | 首期由网关直接调用 DSH RPC。原生计划由 DSH 投递，企业计划由网关生成任务 | OpenAgentCore 可参考其调度与失败处理。其 Session 与 DSH 会话没有现成的一对一适配。当前未引入 OpenAgentCore 服务 |

**范围约定。** 保持 DSH 源码不变，不引入 ACP。优先在网关、模板、部署配置和外部插件中扩展。Git 只用于项目开发，员工工作区持久化无需 Git。先验收沙盒和恢复，再做保密 Skill。现有模式下，登录和浏览历史可以不启动沙盒，进入原版 DSH 聊天需要活动实例。早期讨论过的“仅工具调用时才启动沙盒”尚未实现。

## 2. 目标部署和当前实现

### 目标部署与实际调用路径

| 位置 | 运行内容 | 业务边界 |
| --- | --- | --- |
| 企业内网入口 → K8s | AresClaw 公共门户、HTTP/WS 网关、SDK API、定时任务 | 用户和业务系统只访问网关。沿用账号到沙盒的映射，不为每人常驻一个 Pod |
| K8s 的 CubeSandbox 控制面 | Helm 安装 CubeAPI、CubeMaster、CubeOps、TemplateCenter、CubeProxy 等，`cubeNode.enabled=false` | AresClaw 用 E2B SDK 调用 CubeAPI 管理生命周期。网关经 CubeProxy 访问 envd 和 DSH Web。管理界面仅运维可见 |
| K8s 外的 Linux 计算节点 | 同版本 `install-compute.sh` 和 systemd 管理节点组件。每台节点可承载多台 MicroVM | 每个员工的活动环境中运行 envd 和原版 DSH。不同对话复用环境，批处理另开临时实例。用户终端无 root 权限 |
| 内网现有服务 | PostgreSQL、Redis、S3、模型服务 | AresClaw 与 CubeSandbox 分库。Redis 供 CubeSandbox 使用。模板制品与员工存档分桶或分前缀并隔离权限。两侧都需能访问相关 S3 端点 |

**数据怎么走。** 登录与浏览已归档历史留在门户。进入工作区时，网关取得账号租约，经 CubeAPI 分配 MicroVM，恢复工作区和个人状态，再经 envd 启动 DSH。浏览器继续走同一个域名，由网关代理到实例的 3081 端口。空闲回收前先确认归档成功。计算节点故障时，核实旧实例已失去写入资格，再在可用节点上恢复最后一次提交。首期按文件与会话恢复验收，不承诺迁移内存和运行中的终端。

### 当前实现

网关用 Node.js 和 TypeScript 实现。`src/index.ts` 在同一个进程内装配 Web 服务、账号沙盒池和 SDK 任务执行器。当前按单网关试用。

```text
员工浏览器  ── /_ac/ 门户与原版 Web ─┐
业务系统    ── /v1/agent/* 与产物接口 ─┴─ AresClaw 网关
                                         ├─ 账号租约、任务和计划 → SQLite 或 PostgreSQL
                                         ├─ 工作区、会话和产物   → 本地目录或 S3
                                         └─ 执行环境             → 本地进程或阿里云 E2B
```

### 员工打开工作区、追问、离开

1. 登录 `/_ac/` 后读最近一次已提交的索引。`POST /_ac/api/wake` 才显式唤醒个人环境。没有运行实例时直接请求 DSH API 可能收到 `503 sandbox-sleeping`。原版 Web 服务运行后，浏览器的请求按服务端登录态路由，客户端不能靠自填用户头切换身份。
2. 网关按账号加锁、取得数据库租约，读取 `users/{user}/manifest.json`。已有实例直接复用。冷启动时校验并导入工作区和 DSH 状态，再启动原版 Web，换取内部登录凭据，绑定工作区。阿里云路径使用 3081，原版 DSH 和工具以普通用户运行。阿里云路径由沙盒直连模型，出网规则将实例专属占位符换成模型凭据。本地开发保留 Bridge，工具可以访问当前 Windows 用户能访问的资源，只适合可信开发测试。
3. Web 回复无需等待最后一次归档。默认每 60 秒检查变化，空闲 5 分钟尝试回收。最后一次显式登出会提前尝试回收。网关会检查 SDK 占用、DSH 运行中的会话和临近计划。关闭标签页、显式登出和网关退出是三条不同路径，需分别验收。
4. 回收前停止 DSH，导出并校验数据，按预期版本更新清单，成功后销毁环境。归档失败时中止主动销毁并尝试续租、重启 DSH。节点突然丢失只能恢复最近一次已提交的版本。终端进程、内存和未归档的临时依赖没有恢复保证。

### 企业 SDK 与定时任务

- `POST /v1/agent/runs` 提交任务。默认 `ARES_AGENT_CLIENTS` 为空，未配置时 SDK 无访问权限。调用方使用 Bearer 凭据，同一个业务请求重试时复用 `Idempotency-Key`。网关以调用方和请求号去重，返回 `run_id`。`GET /v1/agent/runs/{id}` 查状态和结果。当前个人授权覆盖整个账号，尚无独立的项目级授权。
- `personal` 可用 `session_id` 追问，或提供 `workspace_id` 新建对话。读取结果时按 `run_id → requestId → user/message.source.rpcId` 匹配执行轮次，结合 `session/wait` 返回的 `state.cursor` 和事件确认回答。不要取“最后一条消息”冒充本次结果。个人任务在提交存档后才标记成功。
- `batch` 只导入本调用方提供的附件，导出指定产物并回收。当前输入合计及单个产物各限 16 MiB，输出限工作区根目录。`waiting` 需要人工处理，`unknown` 要先核对原会话及业务结果。已投递但结果不明的任务不会自动重放。涉及发信或写外部系统时，业务侧仍需去重。
- DSH 原生计划由网关保存最近唤醒时间，默认提前 10 秒唤醒，DSH 自己执行。`/v1/agent/schedules` 的单次时间或五字段 Cron 由网关处理，按计划和触发时间去重。不要把同一个计划同时注册到两个调度器。

### 哪些数据能恢复

| 数据 | 当前保存方式 | 接手时注意 |
| --- | --- | --- |
| 项目文件 | 云端 `/workspace/project`，默认 `workspace.tar.zst`，配置 restic 后改记快照引用 | 排除 `node_modules`、`.venv`、`__pycache__`、`.cache` 等。当前按账号整包恢复，项目按需拉取尚未实现 |
| 对话、原生计划、个人设置、插件 | `/home/user/.dsh-cloud` 对应 `dsh-state.tar.zst`。`profiles/` 下保留已装包和允许的相对链接 | 用户自装 Skill 能否恢复取决于安装路径。需用真实安装入口分别验证工作区内、DSH 个人目录内及归档范围外的行为 |
| 离线门户和产物 | `index.json` 是只读派生索引。离线下载普通文件仍需读取工作区归档。指定产物作为独立版本保存 | 成果副本可独立下载，也会产生额外存储。索引不能替代 DSH 原始会话状态 |
| 账号租约、运行和计划 | `ac_environments`、`ac_runs`、`ac_schedules`。默认 SQLite，可接 PostgreSQL | Web 登录态和活动实例句柄仍在网关进程内。数据库租约能限制同时持有，跨网关自动转发和无感接管尚未完成 |

**备份开关容易混淆。** 当前 `ARES_RESTIC_BIN` 选择工作区的备份方式。未设置时仍会保存压缩包。v1.2 的按空间 `backup_enabled` 还没有实现。restic 仓库需提前初始化，代码只在备份成功且读回校验通过后才发布新清单。`profiles/` 可能包含用户自行填写的凭据，应按私有数据管理。

## 3. 在 Windows 复现当前基线

在新的 PowerShell 窗口运行。以下环境变量只作用于当前进程，先清除可能指向共享数据库或云服务的测试配置。交接机已有依赖，无需重装。全新副本的安装方法见[使用说明](docs/implementation.md)。

```powershell
Set-Location -LiteralPath 'D:\code\aresclaw-cloud'
git.exe status -sb
$env:PATH = (Join-Path $PWD '.runtime\node_modules\node-win-x64\bin') + ';' + $env:PATH
Get-ChildItem Env: | Where-Object { $_.Name -match '^(ARES_|E2B_|S3_|RESTIC_|DEEPSEEK_|MINIMAX_)' } |
  ForEach-Object { [Environment]::SetEnvironmentVariable($_.Name, $null, 'Process') }
$env:ARES_USE_HOST_DSH_CREDENTIALS = '0'
$env:ARES_MODE = 'local'
$env:ARES_HOST = '127.0.0.1'
$env:ARES_STORAGE_MODE = 'local-fs'
node.exe -v
npm.cmd run typecheck
npm.cmd test
npm.cmd run verify:local
```

手动打开门户时再运行 `npm.cmd run build` 和 `npm.cmd start`，访问 [本机门户](http://127.0.0.1:4318/_ac/)。测试脚本使用自己的临时地址和测试模型，退出即清理。手动启动后如需模型回复，应在启动前由运行环境另行提供授权。不要把凭据、个人会话、SSH 信息或真实数据写进文档、模板和代码。

| 证据 | 能说明什么 |
| --- | --- |
| 2026-12-23 混合部署后的回归 | Windows Node 24.22.3 类型检查、构建通过，`verify:local` 输出 `LOCAL_E2E_OK`。Windows 单测 21/22，`test/profile-archive.test.ts:28` 建相对符号链接报 `EPERM`，沙箱外复现。相同锁文件和测试在 WSL Ubuntu 上 22/22 通过。独立 K8s 单节点复验输出 `CUBE_WSL_E2E_OK`，见[复跑方法](deploy/cubesandbox/README.md) |
| 此前在 Mac 的隔离测试 | 临时 PostgreSQL 16、MinIO、restic 0.20.0 验证过存储和任务。8 次同号并发提交只生成一条运行记录，跨调用方读取产物返回 404。Python SDK 测过附件、计划和权限。Windows 尚未重跑这组外部服务测试 |
| 历史 `19444` 灰度 | 旧版本用过阿里云北京自定义模板、envd 与真实模型。当前 Windows 版本未在该环境发布。本次没有重新测旧服务、真实模型、浏览器完整交互或真实云端性能 |

## 4. 接下来按什么顺序做

### 第一项 · 在隔离环境验证 K8s 控制面和一个计算节点

**初次预检已由实测更新。** 开发机有 4 个 Ready 节点，未更改节点标签。WSL 里的 Helm 3.19.0 位于测试目录，`/data/cubelet` 使用独立的 XFS 文件镜像。以下为[官方混合部署](https://cubesandbox.com/zh/guide/hybrid-deploy)验收清单。第 1 至 3 步已在单机试验环境完成，控制面与节点间使用临时中继。第 4 步已验证 SDK 生命周期、文件、命令和 HTTP/WS，envd 管理权限仍需收紧。第 5 步和第 6 步中的真实模型部分仍待完成。

1. **先准备部署清单。** 将 [v1.2 方案](docs/final-architecture-plan.md)第 5.2 节作为输入，生成不含密钥的测试配置。参考 [Chart 源码 v0.9.1-rc1](https://github.com/TencentCloud/CubeSandbox/tree/v0.9.1-rc1/deploy/kubernetes/chart)，确定实际采用的发行版本，并使 Chart、镜像、计算节点安装包一致。使用 Helm ≥ 3.10 先做 `helm template`，检查节点选择器、Service 和权限。测试使用独立命名空间和发布名，不直接复用现有 `aresclaw` 服务。
2. **隔离集群变更。** 用匹配目标节点的选择器或经确认的专用标签。共享集群建议显式设置 `cubeProxy.configureClusterDNS=false`，另配网关可解析的沙盒泛域名、内网路由和受信任 TLS。使用外部 S3 时关闭内置 MinIO。控制面和节点间的管理端口仅对需要的内网来源开放。
3. **校验计算节点。** 按[官方指南第 2、3 节](https://cubesandbox.com/zh/guide/hybrid-deploy)确认 Linux 的 KVM 实际可用或满足 PVM 条件，`/data/cubelet` 在 XFS 上，有非 Snap Docker、统一时钟和不冲突的网段。验证节点能访问内网 Master/Ops，控制面和代理能直达节点。不要把 Windows D 盘项目目录当作计算盘，也不要直接在现有业务机上重分区、换内核或改集群 DNS。
4. **验证 E2B 接入。** 本仓库锁定 Node `e2b@2.68.0`。依次验证创建、延长有效期、envd 命令和文件传输、DSH 端口 HTTP/WS、停止及销毁确认。分别验证 [CubeAPI 鉴权](https://cubesandbox.com/zh/guide/authentication)、[CubeProxy 流量令牌](https://cubesandbox.com/zh/guide/restrict-public-access)和 envd 管理权限。管理密钥不能进入员工浏览器或沙盒。对照 [E2B 兼容说明](https://cubesandbox.com/zh/guide/e2b-compatibility)，记录本版本各项实测结果。
5. **落到网关代码。** 基于 [SandboxRuntime](src/runtime/types.ts) 增加独立 CubeSandbox 适配器，更新 [配置解析](src/config.ts) 和 [运行时装配](src/index.ts) 的个人、批处理分支。复用 envd 控制和原版 DSH 代理。单独核对 [阿里云适配器](src/runtime/aliyun-e2b.ts) 的厂商出网凭据替换及 [启动脚本](src/runtime/envd-control.ts) 的证书路径、模板目录与用户身份。只换 API 地址无法验证模型鉴权和工具执行。
6. **最小通过条件。** 网关从 K8s 唤醒一台集群外节点上的真实 MicroVM。原版 DSH 完成一轮真实模型对话、一次工具写文件和一次追问。确认进程复用、S3 归档、旧实例销毁，并在新实例读回同一会话和文件。单节点只能验证重建，跨节点故障接管至少需要两个可用计算节点。

**已做的离线检查。** 用本地 `v0.9.1-rc1` Chart 渲染 v1.2 示例时，未生成集群内计算节点工作负载，但生成了修改 CoreDNS 的 Job。加上 `cubeProxy.configureClusterDNS=false` 后，这些 Job 消失。示例仍会为 Master 和 Ops 生成 LoadBalancer，需要按目标环境配置内网地址和访问范围。此次仅使用 Mac 上 Helm 3.9.4 检查模板输出，未向集群提交资源。正式部署前按官方要求使用匹配版本复验。

### 第二项 · 补两位员工同时在线的回归

等待计算节点期间可先补以下用例。修改 [scripts/verify-local-e2e.ts](scripts/verify-local-e2e.ts)。沿用现有原版 DSH、临时目录和测试模型，增加第二个测试账号，分别保存 Cookie 和会话 ID。当前脚本已有个人 SDK 和服务调用方，不能将它们当作两个 Web 账号。

1. A、B 登录后状态均为 `sleeping`。A 并发进入两次，只创建一个实例。A 建两个对话、再追问，沙盒 ID 和 DSH 进程不变。B 进入后获得不同实例。
2. A、B 分别在同名 `report.txt` 写入不同随机标记。通过原版会话、门户历史和文件下载逐一核对。B 请求 A 的会话 ID 时不能看到 A 的内容。不能只验证页面显示了不同用户名。
3. A 的任务停在可控的等待点时登出或触发空闲检查，确认任务仍可完成。完成并成功归档后回收 A，B 继续追问。A 再次登录，应得到新沙盒、原会话和原标记，B 的实例始终不变。
4. 存储写入失败时，旧清单仍可恢复，当前实例不应被主动销毁。用 [test/pool.test.ts](test/pool.test.ts) 的可控时钟覆盖 5 分钟边界，避免测试实际等待 5 分钟。需要的进程身份断言只在测试侧采集。
5. 复跑第 3 节命令和 `npm.cmd run build`。保留原有 `LOCAL_E2E_OK`，新增双用户测试的独立成功标记。任何失败都记录触发条件和失败断言。

### 后续验收

| 阶段 | 工作与通过条件 |
| --- | --- |
| 真机灰度 | 用独立测试入口、测试账号、独立 S3 前缀和预装 DSH 的 CubeSandbox 模板。实际浏览器完成登录、进入、发消息、追问、工具写文件、安装普通插件和 Skill、回收、恢复与继续调用。记录脱敏后的前后实例标识、同一会话 ID、文件摘要、模型响应和销毁确认。在 `GET /_ac/api/state` 查 `dsh-ready.elapsedMs`。冷启动约 5 秒是体验目标，分开记录后端就绪、浏览器可输入、首字和总耗时 |
| 企业身份与环境隔离 | 现有 SDK 已有令牌摘要和 JWT 校验，Web 仍是门户账号。接入企业 OAuth，校验账号、应用、空间和会话授权，验证撤权。检查普通用户不能访问管理接口、其他用户文件或真实密钥。云模板当前配置 `DSH_PERMISSION_MODE=danger-full-access`，需单独验收实际操作系统权限和网络限制 |
| 故障与多副本 | 验证网关退出时仍在运行的 Web 任务、终端、审批等待、旧持有者迟到写入和备份中断。`shutdown` 路径跳过部分空闲检查，要单独测。补跨网关路由、会话恢复和停止接单流程。用同一业务请求号核对无重复执行，再分级压测 100、1000 并发 |
| 存储与大项目 | 当前云端单份压缩归档上限 100 MiB，restic 原始 tar 暂存上限 512 MiB。25 GB 工作区需单独验证按项目或文件版本分批恢复。关闭工作区备份时仍要保留会话、计划、个人配置和已发布产物。未下载文件不能被误判为删除 |
| 双池与容量 | 共用控制面，交互与批处理可分计算池。节点选择和容量配额需要实际调度验证。两个模板名不能证明物理分池 |

**阿里云对照脚本的覆盖边界。** 两个脚本都不能代替 CubeSandbox 验收。 `npm.cmd run verify:aliyun` 会创建真实沙盒，按凭据决定是否测试真实模型，直接在两个实例之间传递归档。它不覆盖网关、生产 S3 和浏览器全链路。`node scripts/verify-profiles.mjs` 需要已编译产物和隔离的云存储配置，会创建实例并清理随机测试账号的数据。两者均可能产生费用，不纳入默认回归。

## 5. 第二阶段 · 保密 Skill 的发布和使用

这是设计方向，当前 Windows 项目尚未实现保密执行。普通插件恢复测试不能证明保密 Skill 的安全性。

1. **发布。** 作者提交公开名称、参数、示例和私有实现。平台审核、签名、加密、版本化并配置授权。DSH 只注册公开说明和动作入口。私有正文不进入模型上下文、普通插件目录、会话、日志和镜像。
2. **调用。** 员工在原对话中请求处理工作区文件。网关核对员工、项目、动作、版本和输入输出范围，发放本次执行授权。员工与 Agent 保持非 root 权限。
3. **执行。** 优先验证同一沙盒内不同系统身份、独立进程和文件视图。仅向受信执行器提供私有实现和指定输入，写入限定输出目录。阻断普通终端读取实现、进程环境、密钥和调试信息。保密执行期间禁止把明文带入备份、暂停快照或崩溃转储。
4. **交付。** 校验产物后写回工作区或发布为独立产物，原对话只接收结果和回执。清理临时材料并记录审计信息。用无业务价值的测试标记查验普通终端、模型请求、会话导出和恢复包都没有私有内容。若同机隔离无法达到保密要求，再评估独立受信执行服务。

## 6. 从哪些文件开始读

| 问题 | 入口 |
| --- | --- |
| 配置和进程装配 | [src/config.ts](src/config.ts)、[src/index.ts](src/index.ts)、[Windows 初始化](scripts/setup-windows.ps1) |
| 登录、门户、原版 Web 代理 | [app.ts](src/server/app.ts)、[portal-api.ts](src/server/portal-api.ts)、[reverse-proxy.ts](src/proxy/reverse-proxy.ts)、[activity.mjs](public/activity.mjs) |
| 复用、续租、唤醒、回收 | [pool.ts](src/runtime/pool.ts)、[db.ts](src/agent/db.ts)、[native.ts](src/agent/native.ts)、[envd-control.ts](src/runtime/envd-control.ts)、[aliyun-e2b.ts](src/runtime/aliyun-e2b.ts) |
| SDK、执行结果和计划 | [HTTP 路由](src/agent/http.ts)、[身份](src/agent/auth.ts)、[任务](src/agent/tasks.ts)、[执行器](src/agent/worker.ts)、[产物](src/agent/files.ts)、[Python](sdk/aresclaw.py)、[TypeScript](sdk/aresclaw.ts) |
| 归档、版本发布和恢复 | [归档过滤](guest/archive.mjs)、[索引解析](src/storage/archive.ts)、[S3 条件写](src/storage/s3.ts)、[restic](src/storage/restic.ts)、[插件恢复测试](test/profile-archive.test.ts) |

当前接口、环境变量和 SDK 示例见[使用说明](docs/implementation.md)。[架构评审](docs/design-review.md)记录 v1.2 的修正，[OpenAgentCore 选型](docs/sdk-evaluation.md)保留调研依据。原方案中的每轮销毁、暂停策略、独立备份代理和集群容量均不可当作现网事实。接手后若文档与代码不符，先用测试复现，再更新文档。
