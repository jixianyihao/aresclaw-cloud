# AresClaw Cloud 4+1 架构视图

网关负责认证、路由和沙盒生命周期，CubeSandbox 管理微虚机，DSH 在沙盒内处理对话和工具调用。**用户选择的是沙盒，计算实例可以更换。** 业务系统用 `sandbox_id` 定位沙盒，用 `session_id` 继续其中的一条对话。

| 视图 | 回答的问题 |
| --- | --- |
| [逻辑视图](#logical) | 账号、业务模板、实例、会话和产物是什么关系？ |
| [开发视图](#development) | 哪些模块处理请求、调度沙盒和保存数据？ |
| [进程视图](#process) | 多副本怎样共享状态，哪些操作需要互斥？ |
| [物理视图](#physical) | 网关、Cube 控制面、计算节点和数据服务如何连接？ |
| [场景视图（+1）](#scenarios) | 登录、创建、续聊、接管、暂停唤醒和销毁重建分别经过哪些组件？ |

各视图以开启沙盒策略的内网 CubeSandbox 部署为主。接口参数见[接口手册](api/README.md)，其他运行模式和故障定位见[运行参考](#reference)。

<a id="logical"></a>
## 1. 逻辑视图

`sandboxes` 以 `sandbox_id` 为主键，按 `owner_sub` 查找一个账号的全部沙盒。每个沙盒有独立的模板、生命周期和备份。图中的数量均以箭头起点为单位。

```mermaid
flowchart TB
    U["站点账号"] -->|拥有 0 到多个| W["沙盒 · sandbox_id"]
    T["业务模板 · code"] -->|供多个沙盒选用| W
    T -->|指定 ID 或别名| I["Cube 模板"]
    W -->|同时绑定 0 或 1 台| V["计算实例 · cube_sandbox_id"]
    W -->|按策略保存| S["文件与配置备份"]
    W -->|包含 0 到多条| D["DSH 对话 · session_id"]
    D -->|关联 0 到多次| R["SDK 个人任务 · run_id"]
    R -->|成功后可产出多个| F["任务产物 · id"]
```

- **选择模板**　门户列出 `business_templates` 中启用且可见的模板（仅当该表尚未创建时回退显示内置的 `standard` 和 `developer`）。若业务模板表为空且未配置默认编码，默认 `standard` 沙盒仍可跨副本恢复；一旦表中配置了模板记录，按编码创建与恢复均需对应的启用记录。`profile_code` 引用业务编码，`cube_template_id` 决定新实例使用的 Cube 模板。切换模板别名不会替换运行中或已暂停的实例。
- **识别实例**　默认沙盒的 `sandbox_id` 与账号同名。网关在同一行通过 `cube_sandbox_id` 记录当前 CubeSandbox 实例。原生唤醒沿用原实例。确认销毁后清空该字段，重建时写入新实例 ID，`sandbox_id` 不变。
- **区分数据**　DSH 管理对话和模型选择。个人任务可复用对话，批任务使用独立的临时实例。SDK 按客户端、沙盒和会话查询成功任务的产物，下载无需唤醒沙盒。

模板策略、配额和存储路径见[业务模型](business-domain-model.md)。[可编辑图第 1 页](sandbox-lifecycle-fsm.drawio)给出单个沙盒的状态转换，数据库字段见[业务库表速查](../deploy/intranet/sql/README.md)。

<a id="development"></a>
## 2. 开发视图

[网关入口](../src/index.ts)按配置创建运行时、存储、沙盒池和任务执行器，再把它们注入 Fastify。图中箭头表示主要调用或依赖，虚线表示启动时装配。

```mermaid
flowchart TB
    Main["src/index.ts"] -.-> Web["server · Fastify 路由"]
    Main -.-> Worker["agent/worker · 任务执行"]
    Web --> Auth["auth · 网页身份与会话"]
    Web --> API["agent/http · SDK 接口"]
    Web --> Pool["runtime/pool · 沙盒生命周期"]
    Web --> Proxy["proxy · HTTP 与 WS 代理"]
    API -->|会话| Pool
    API -->|流式执行| Worker
    Worker -->|个人任务| Pool
    Worker -->|批处理| Runtime["SandboxRuntime · 运行时适配"]
    Pool --> Runtime
    Pool --> DB["agent · 沙盒、配额与租约"]
    Pool --> Save["runtime/checkpoint · 归档"]
    Save --> Storage["storage · 本地文件或 S3"]
```

| 位置 | 职责 | 代码入口 |
| --- | --- | --- |
| 网关 | Fastify 注册门户、认证、管理和 SDK 路由，底层 Node.js 服务处理 WebSocket 升级 | [服务入口](../src/server/app.ts) · [鉴权与上下文](../src/server/context.ts) |
| 沙盒调度 | 核对归属与配额，决定是否复用、暂停或重建。管理操作也经过同一套生命周期逻辑 | [沙盒池](../src/runtime/pool.ts) · [沙盒管理](../src/runtime/sandbox-manager.ts) · [休眠与归档协调](../src/runtime/sleep-coordinator.ts) · [后台治理](../src/runtime/governance-loop.ts) |
| CubeSandbox | 提供实例的创建、连接、暂停、续期、销毁和原生状态查询。envd 负责来宾中的受控启动和文件操作 | [Cube 适配器](../src/runtime/cubesandbox.ts) · [来宾控制](../src/runtime/envd-control.ts) |
| 来宾 DSH | 原版 Web、对话上下文、模型选择、工具、Skill 和插件在同一台 VM 中运行。内网模板通过 `ARES_DSH_PLUGIN_MODE=1` 让企业插件接管模型配置 | [模板](../deploy/intranet/template/README.md) · [DSH 调用](../src/proxy/dsh-client.ts) |
| SDK 任务 | 校验客户端、任务排队与去重、执行、计划调度、会话和产物查询 | [入口](../src/agent/http.ts) · [执行器](../src/agent/worker.ts) · [任务存储](../src/agent/tasks.ts) |
| 治理统计 | 沙盒池通过 `PoolLifecycleObserver` 发布生命周期事件。运行时长和存储用量按沙盒记录，按账号汇总 | [治理观察者](../src/runtime/governance-observer.ts) · [统计存储](../src/agent/sandbox-catalog.ts) |
| 归档 | 业务网关保存 DSH 分片和清单，独立代理处理来宾 Restic 仓库 | [归档流程](../src/runtime/checkpoint.ts) · [备份代理](../src/backup-proxy/proxy.ts) |

[网页代理](../src/server/routes/proxy.ts)通过[路由协调器](../src/runtime/route-cache.ts)取得目标实例和 DSH Cookie，再由 [reverse-proxy](../src/proxy/reverse-proxy.ts)转发。SDK 的[会话接口](../src/agent/sessions.ts)与任务执行器通过 [DSH 客户端](../src/proxy/dsh-client.ts)调用原生方法。[备份代理](../src/backup-proxy/index.ts)有独立启动入口，接收来宾通过 HTTPS 发起的 Restic 请求。

### 管理面与内部接口

[服务入口](../src/server/app.ts)向[管理路由](../src/server/routes/admin.ts)注入 `governance` 和 `templates`。`/_ac/admin/*` 通过 Bearer 令牌鉴权，提供用量、策略与审计查询等能力。下表区分管理路由使用的服务和仅供进程内调用的方法。

| 入口 | 作用与边界 |
| --- | --- |
| `governance`、`templates` | 管理路由读写治理策略，查询用户汇总时结合业务模板计算生效值。`/_ac/admin/sandboxes` 每个沙盒一行，`/_ac/admin/overview` 按沙盒统计状态，按不同的所属账号统计用户数 |
| [沙盒池](../src/runtime/pool.ts)的 `inspectSandbox(user, sandboxId)` | 返回共享状态和账号治理信息。`localAttached`、连接数与事件只反映当前网关副本 |
| `pool.forcePause`、`pool.forceStop` | 接收账号和沙盒 ID，默认操作该账号的默认沙盒。前者暂停运行实例，后者销毁计算实例。两者都走沙盒池的状态和同步检查，保留沙盒 |
| `pool.addObserver(observer)` | 注册本进程的生命周期监听器，返回注销函数。事件类型见 [PoolLifecycleObserver](../src/runtime/pool-types.ts) |

`pool` 的管理方法没有直接暴露为 HTTP 接口。外部调用以[接口手册](api/README.md#s4-1)为准。

<a id="process"></a>
## 3. 进程视图

每个网关副本在同一个 Node.js 进程内运行 Fastify、沙盒池、任务执行器和治理定时器。HTTP 请求可以分配给任一就绪副本。WebSocket 与 SSE 的连接状态留在接入副本。

```mermaid
flowchart LR
    subgraph Pod["一个网关进程"]
        H["HTTP / WS 入口"] -->|原生请求| Route["运行路由解析"]
        H -->|显式唤醒| P["沙盒池"]
        H -->|流式任务| A["AgentWorker"]
        A -->|个人任务| P
        L["治理定时器"] -->|续期与回收| P
    end
    H -->|普通任务入队| Q["PG · ac_runs"]
    A -->|领取任务、写结果| Q
    Route --> R["Redis 路由 / PG 绑定"]
    Route -->|经 CubeProxy| D["原实例中的 DSH"]
    P -->|连接或分配| C["CubeSandbox"]
    P -->|变更互斥| Lock["PG · ac_environments"]
```

| 路径 | 并发与故障边界 |
| --- | --- |
| 访问运行中的 DSH | 校验登录与沙盒归属，核对本地句柄和共享状态。Redis 路由加密缓存 30 秒，未命中时从 PG 的 `sandboxes` 和 `ac_paused_sandboxes` 解析运行绑定。正常转发无需获取状态变更租约 |
| 显式唤醒和个人 SDK 调用 | `wake` 和 `pool.use` 复用已校验的本地实例。缺少可用句柄时按 `sandbox_id` 申请 PG 租约，优先挂接原实例，再根据绑定决定连接或创建；`pool.use` 期间在共享表 `ac_sandbox_pins` 维护带 TTL 的活跃引用，防止其他副本暂停或 LRU 驱逐正在执行后台命令/SDK 操作的沙盒 |
| 暂停、归档和销毁 | 同一沙盒的状态变更互斥。`ARES_TRANSITION_LOCK_MS` 默认 30 秒，执行期间续期，正常结束即释放。持有者异常退出时，冲突操作可能需要等待租约失效 |
| 后台治理 | 每个副本为本地实例续期。多副本通过 Redis 选主并用 PG `:governance` 租约保护全局扫描；即使未配置 Redis 或 Redis 不可达，仍由 PG `:governance` 租约保证单主，避免多副本重复扫描。主副本核对 Cube 列表、分页续期、唤醒到期计划并清理过期暂停实例、过期命令、过期 OAuth 状态和过期活跃引用 |
| 定时任务 | DSH 原生计划由网关按最近到期时间提前唤醒，DSH 在原会话执行。SDK 计划从 `ac_schedules` 生成 `ac_runs`（单条异常计划隔离标记 `error`，不阻塞其他租户），普通任务可由任一副本领取 |

[治理循环](../src/runtime/governance-loop.ts)与请求处理独立。`listActiveSnapshots()` 只列出本进程持有的句柄，全局状态以业务库和 Cube 原生实例列表交叉核对。路由与归档总览见[可编辑图第 2 页](sandbox-lifecycle-fsm.drawio)。

<a id="physical"></a>
## 4. 物理视图

下图按系统归属分组，副本数取自[内网生产清单](../deploy/intranet/production/manifests.py)。**AresClaw** 提供业务网关和备份代理。**CubeSandbox** 包含集群内的控制面和集群外的计算节点。CubeProxy 是 CubeSandbox 的流量代理，负责把请求送到目标微虚机的端口。

```mermaid
flowchart TB
    Clients["浏览器 / SDK"] -->|HTTPS、WSS| Ingress["内网 Ingress"]
    subgraph AC["AresClaw · Kubernetes"]
        G["业务网关 ×3"]
        BP["备份代理 ×2"]
    end
    subgraph Cube["CubeSandbox"]
        subgraph Control["控制面 · Kubernetes"]
            API["CubeAPI ×2"] --> Master["CubeMaster ×2"]
            PX["CubeProxy ×2"]
            Ops["CubeOps ×2"]
        end
        subgraph Linux["计算节点 · 集群外 Linux x86_64"]
            Node["Cubelet / ops-agent"]
            VM["KVM 微虚机 · envd、DSH、ac-backupd"]
            Node -->|管理| VM
            VM --> Egress["CubeEgress"]
        end
        Master -->|9999| Node
        Ops -->|8890| Node
        PX -->|映射端口| VM
    end
    Ingress -->|HTTPS 4318| G
    G -->|HTTP 3000| API
    G -->|HTTP、WS 80| PX
    Egress -->|HTTPS 443| BP
```

- **控制面**　计算节点通过内网负载均衡器访问 Master 的 `8089` 和 Ops 的 `3010` 端口。图中省略的 TemplateCenter 和 WebUI 各有 2 个副本，分别负责模板构建和运维界面。
- **沙盒访问**　交互沙盒和 SDK 批任务分池调度。CubeProxy 通过节点端口 `20000–29999` 访问来宾 envd（`49983`）和 DSH（`3081`）。模板中的企业 DSH 插件负责模型与授权。
- **数据备份**　来宾中的 AresClaw 备份助手 `ac-backupd` 经 CubeEgress 访问备份入口，负载均衡器将 `443` 转发至备份代理的 `8443`。

### 共享数据服务

```mermaid
flowchart LR
    G["网关"] --> PG[("业务库 aresclaw")]
    B["备份代理"] --> PG
    G --> R["Redis 主节点"]
    C["Cube 控制面"] --> R
    C --> CP[("控制库 aresclaw_cube")]
    G -->|archives| S[("S3 对象存储")]
    B -->|restic| S
    C -->|artifacts、ops| S
```

两个逻辑库可以共用一套 PostgreSQL 15。网关和 Cube 通过 Sentinel 发现 Redis 主节点。S3 的四个桶各自授权，网关的 `archives` 保存 DSH 归档和业务产物，`artifacts` 存放 Cube 制品。使用预签名 URL 时，客户端可直接与归档桶传输文件。实际地址和可选的 OAuth、SDK 客户端、沙盒子域名见[生产部署](../deploy/intranet/production/README.md)。

<a id="scenarios"></a>
## 5. 场景视图（+1）

[登录](#login) · [创建与打开](#open) · [续聊与产物](#chat) · [跨副本接管](#handoff) · [暂停与唤醒](#resume) · [销毁与重建](#rebuild)

以下时序图省略 Ingress 和 CubeProxy 两个转发节点。浏览器先请求网关，网关通过 CubeProxy 访问沙盒内的 DSH 与 envd。

<a id="login"></a>
### 5.1 网页登录与 DSH 认证

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant G as 网关
    participant I as 认证中心
    participant D as DSH 与认证插件
    B->>G: GET /_ac/login
    G-->>B: 重定向至授权地址
    B->>I: 登录授权
    I-->>B: 携授权码重定向
    B->>G: GET /_ac/oauth/callback
    G->>I: 授权码与 PKCE 换取令牌
    I-->>G: ID Token 和 access_token
    G->>G: 校验 ID Token<br/>静态映射或 USER_CLAIM 动态映射账号
    G-->>B: 设置站点登录 Cookie
    B->>G: 打开指定沙盒
    opt 目标 DSH 已就绪且需要建立或更新登录态
        G->>D: 访问启动地址，携带 w3-sso Cookie
        D-->>G: 返回 DSH 会话 Cookie
    end
    G-->>B: 返回沙盒入口
```

[网页 OAuth](../src/auth/web-oauth.ts)启用时，网关支持静态 `ARES_WEB_OAUTH_USERS` 映射，或通过 `ARES_WEB_OAUTH_USER_CLAIM` 从已验签 ID Token 声明（如 `preferred_username`、`email`、`employee_id`）动态映射企业用户（无需维护静态账号表），并可通过 `ARES_WEB_OAUTH_AUTH_METHOD=basic|post` 适配不同企业 IdP。网关在[建立 DSH 登录态](../src/proxy/dsh-client.ts)时以 `Cookie: w3-sso=<access_token>` 传递令牌，过滤返回的 `w3-sso`，后续请求使用 DSH 会话 Cookie。密码登录没有 OAuth 令牌。多副本共享 `ARES_STATE_KEY`，密码会话可从 PG 恢复，OAuth 使用加密 Cookie 和共享的刷新、撤销状态。

业务系统的 `/v1/agent/*`、`/v1/artifacts/*` 使用独立客户端授权。管理接口 `/_ac/admin/*` 使用 `ARES_ADMIN_TOKEN` 对应的 Bearer 凭据，未配置时返回 404。

<a id="open"></a>
### 5.2 从门户创建并打开指定沙盒

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant G as 任一网关副本
    participant P as 业务 PG
    participant C as CubeSandbox
    participant D as 沙盒内 DSH
    B->>G: GET /_ac/api/profiles
    G-->>B: 可选业务模板
    B->>G: POST /_ac/api/sandboxes<br/>name、profileCode
    G->>P: 校验模板与上限<br/>登记沙盒
    G-->>B: 201 · sandbox_id=sb-0123456789ab、entryUrl
    B->>G: POST /_ac/api/wake?sandbox_id=sb-0123456789ab
    G->>P: 核对归属与绑定
    alt 实例运行中
        G->>D: 复用或挂接原进程
    else 原实例已暂停
        G->>C: connect 原实例
        G->>D: 连接原 DSH
    else 首次分配或需要重建
        G->>P: 预占配额和恢复名额
        G->>C: 创建微虚机或领取匹配的热备
        opt 有可恢复的数据
            G->>C: 在来宾中恢复快照或导入归档
        end
        G->>D: 启动 DSH 并等待就绪
    end
    G->>D: 按需建立登录态
    G-->>B: 返回 running 和 redirect
    B->>G: 进入 redirect 指定的入口
    G->>D: 转发原生 HTTP 或 WebSocket
```

[创建接口](../src/server/portal-api.ts)只登记沙盒。热备需启用 `CUBE_WARM_STANDBY=1` 并匹配目标模板。首次启动会查找归档清单，无可恢复数据时跳过导入。门户使用 `?sandbox_id=…`，原生 DSH 请求使用 `redirect` 中的路径或子域名。直接访问未运行的沙盒时，首页跳转门户，普通动态请求返回 503，WebSocket 升级连接关闭。

<a id="chat"></a>
### 5.3 创建会话、流式续聊和下载产物

网页通过原生 `/api/session/create` 创建对话，续聊沿用 `sessionId`。浏览器可先通过 `/api/remote.mux` 订阅 `session/follow`，再发 `/api/session/prompt`。

下图是个人 SDK 任务的成功路径。网关通过 `pool.use` 打开指定沙盒。DSH 为沙盒内的目录分配自己的 ID，业务系统使用 AresClaw 的 `sandbox_id`，省略时选择默认沙盒。

```mermaid
sequenceDiagram
    participant B as 业务系统
    participant G as 网关与 Worker
    participant D as 沙盒内 DSH
    participant P as 业务 PG
    participant S as S3 归档桶
    opt 创建新对话
        B->>G: POST /v1/agent/sessions<br/>指定 sandbox_id
        G->>D: 绑定项目目录<br/>调用 session/create
        G->>G: 同步会话
        G-->>B: sandbox_id 和 session_id
    end
    B->>G: POST /v1/agent/runs<br/>两个 ID、prompt，接收 SSE
    G->>P: 按幂等键写入并认领任务
    G-->>B: run.started，返回 run_id
    G->>D: 查询 session/state
    G->>D: WS 订阅 session/follow
    D-->>G: 初始快照
    G-->>B: session.ready
    G->>D: HTTP session/prompt
    D-->>G: WebSocket 消息与工具事件
    G-->>B: SSE 文本增量与工具事件
    G->>D: 等待 session/wait<br/>读取 session/events
    opt 声明了 outputs
        G->>S: 提取并保存指定文件
    end
    G->>G: 同步持久沙盒<br/>或尝试回收临时沙盒
    G->>P: 写入成功结果和产物清单
    G-->>B: run.completed
    B->>G: 查询并下载原会话的产物
    G->>P: 按客户端、沙盒与会话核对产物
    G->>S: 读取文件
    G-->>B: 返回文件
```

[流式任务](../src/agent/worker.ts)由接入副本执行。普通提交返回 202，任务由任一副本领取。断流后按 `run_id` 查结果，幂等重试不重放增量。[恢复会话](../src/agent/sessions.ts)读取 DSH 状态和事件，可能唤醒沙盒。门户的归档历史只读最近同步的索引。请求和响应示例见 [SDK 指南](../sdk/SANDBOX.md)。

<a id="handoff"></a>
### 5.4 网关副本退出后继续原对话

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant A as 副本 A
    participant G as 副本 B
    participant R as Redis
    participant P as 业务 PG
    participant D as 原 DSH 进程
    B->>A: 访问运行中的沙盒
    A->>D: 代理原生连接
    Note over B,A: A 退出，已有连接断开
    B->>G: 原入口重连 HTTP 或 WS
    G->>G: 校验登录、来源与归属
    G->>R: 查询加密运行路由
    alt 缓存命中
        R-->>G: 原实例连接信息
    else 缓存不可用或未命中
        G->>P: 按 sandbox_id 读取沙盒和加密绑定<br/>核对 cube_sandbox_id
        P-->>G: 运行中的原实例绑定
    end
    opt 需要新的 DSH 登录态
        G->>D: 重新认证
    end
    G->>D: 连接原实例，按 sessionId 继续会话
    D-->>G: 会话状态和新事件
    G-->>B: 返回原会话数据
```

[原生代理](../src/server/routes/proxy.ts)可以直接复用有效的运行绑定。`POST /_ac/api/reconnect` 只为运行中实例重新建立 DSH 登录态。没有可用实例时由门户调用 `wake`。副本切换后先核对会话状态，避免重复执行已受理的工具调用。

<a id="resume"></a>
### 5.5 暂停后唤醒原实例

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant G as 网关
    participant P as 业务 PG
    participant C as CubeSandbox
    participant D as 原 DSH 进程
    B->>G: POST /_ac/api/sleep?sandbox_id=sb-0123456789ab<br/>沙盒策略为 pause
    G->>P: 取得该沙盒的状态变更租约
    G->>G: 检查在途任务和近期计划
    G->>G: 按策略同步并清除路由缓存
    G->>C: pause
    C-->>G: 确认暂停
    G->>P: 保存暂停绑定和归档版本<br/>标记 paused 并释放配额
    G-->>B: 休眠完成
    B->>G: POST /_ac/api/wake?sandbox_id=sb-0123456789ab
    G->>P: 取得租约并核对绑定<br/>重新预占配额
    G->>C: connect 原实例
    C-->>G: 原 cube_sandbox_id
    G->>D: 恢复登录并检查 DSH 就绪状态
    G->>P: 写回 running 和运行绑定
    G-->>B: 返回原沙盒入口
```

原生唤醒可能读取归档清单以核对版本，连回原实例时无需重新导入文件。连接超时不能证明实例丢失。未启用文件备份的暂停实例丢失时，网关保留记录并报错。

<a id="rebuild"></a>
### 5.6 销毁计算实例后从备份重建

以下路径适用于启用来宾备份的运行中沙盒。网关持有状态变更租约，备份代理按账号、沙盒和 `lease_epoch` 校验写入权限。

```mermaid
sequenceDiagram
    participant G as 网关
    participant C as CubeSandbox
    participant V as 来宾
    participant A as 备份代理
    participant S as S3
    participant P as 业务 PG
    G->>V: 确认空闲，停止 DSH 并请求最终快照
    V->>A: 查询上次确认的恢复点
    V->>A: 上传 Restic 仓库对象
    A->>S: 写入沙盒的 Restic 仓库
    V->>A: Restic 成功退出后提交快照 ID 和上次恢复点
    A->>S: 确认快照对象存在
    A->>P: 核对写入代次和上次恢复点，再更新 last_snapshot_id
    G->>P: 核对快照 ID 与写入代次
    G->>S: 按策略保存 DSH 分片、索引和清单
    G->>C: 清除路由缓存后销毁原实例
    C-->>G: 确认销毁
    G->>P: 释放配额，清空 cube_sandbox_id<br/>标记 terminated
    Note over G,P: 再次打开同一个 sandbox_id，以下来宾为新实例
    G->>P: 读取模板绑定和恢复点，申请配额
    G->>S: 读取归档清单
    G->>C: 分配新实例
    G->>V: 指定快照 ID，在新来宾中恢复
    V->>A: 请求指定快照
    A->>S: 读取 Restic 仓库
    S-->>A: 返回仓库对象
    A-->>V: 转发仓库对象
    V->>V: Restic 解密<br/>按策略恢复项目和 DSH 数据
    G->>V: 按需补入匹配的归档，再启动 DSH
    G->>P: 写入新的 cube_sandbox_id<br/>标记 running
```

- 最终同步失败会中止销毁。暂停实例到期回收使用暂停时的归档，要求启用文件备份且有快照指针。
- [来宾备份助手](../guest/ac-backupd)在沙盒内解密并恢复文件。[恢复逻辑](../src/runtime/pool.ts)优先使用 PG 指定的快照。只有引用同一快照的手动或周期归档能补入 DSH 状态。没有快照时按可用清单和持久化策略恢复。
- `profile_persist` 和 `allow_skill_install` 分别控制个人配置和自装 Skill。恢复原对话需要已保存的会话数据。未同步修改、运行中进程和系统级安装没有恢复保证。范围与限制见[备份手册](../deploy/intranet/backup-proxy/README.md)。

<a id="reference"></a>
## 运行参考

### 运行模式

| `ARES_MODE` | 执行位置 | 适用范围 |
| --- | --- | --- |
| `local`（默认） | 开发机进程，使用本地 Bridge | 门户、DSH 和任务 API 在本机运行，默认使用 SQLite 和本地文件，无微虚机隔离 |
| `cubesandbox` | 网关通过 Cube API 分配 VM，经 CubeProxy 访问 envd 和 DSH | [内网部署](../deploy/intranet/FROM-GIT.md)。多沙盒策略需要 `ARES_WORKSPACE_POLICIES=1` 和 `ARES_STATE_KEY` |

只有本机开发模式可回退到内置开发账号，其他模式需配置账号来源或 `ARES_WEB_OAUTH_USER_CLAIM`。`ARES_DATABASE_URL` 选择 PostgreSQL，`ARES_STORAGE_MODE=s3` 选择对象存储。具体默认值由 [config.ts](../src/config.ts) 和 [启动入口](../src/index.ts) 决定。

### Restic 备份与内网 S3 兼容

开启沙盒策略并配置 `ARES_RESTIC_PROXY_URL` 时，来宾的 `ac-backupd` 通过独立备份代理将项目与 DSH 目录写入 Restic 仓库，代理核验账号、沙盒 ID 和写入代次并发布快照 ID。网关单独保存会话索引、配置分片和 SDK 产物。目录、权限、导出和恢复要求见[备份手册](../deploy/intranet/backup-proxy/README.md)。

对接华为 OceanStor Pacific 8.2 等企业对象存储前，先运行 `npx tsx scripts/verify-s3-compat.ts` 探测实际 S3 能力。网关与备份代理支持预设 `ARES_S3_COMPAT=basic`（同时关闭 AWS 2022+ Flexible Checksums 和 2024+ 条件 PutObject），也支持通过 `ARES_S3_CHECKSUMS=0|1`、`ARES_S3_CONDITIONAL_PUT=0|1` 单独覆盖；若浏览器或沙盒无法直连 S3，设置 `ARES_S3_PRESIGN=0` 回退网关代理传输。

### 可观测性与探针

- `GET /_ac/health`：存活探针，返回运行模式和存储模式。
- `GET /_ac/ready`：就绪探针，检查网关排空状态并执行 `SELECT 1` 数据库探活（2 秒超时与缓存），失败返回 `503 database-unavailable`。
- `GET /_ac/metrics`：Prometheus 文本指标，包含 HTTP 请求、沙盒生命周期事件、冷启动/唤醒耗时直方图、备份成败、配额拒绝、任务队列深度与最长等待时间、排空状态、Redis 熔断器与进程内存；配置 `ARES_ADMIN_TOKEN` 时要求携带管理员 Bearer 令牌，排空期间仍放行抓取。
- 日志使用 `pino` 输出 JSON 到 `stderr`，通过 `ARES_LOG_LEVEL`（默认 `info`）控制级别，自动脱敏凭据与令牌。

### 常见故障

| 现象 | 先查什么 |
| --- | --- |
| 登录成功但打不开沙盒 | 核对 `sandbox_id` 归属、子域名与 `ARES_PUBLIC_ORIGIN`，再查 `business_templates` 的启用记录和实际 Cube 模板。核对插件收到令牌的时机，日志不要输出令牌 |
| OAuth 令牌到期后刷新变慢 | [登录会话](../src/auth/sessions.ts)先复用已轮换的凭据。启用 Redis 时先尝试 Redis 锁，配置共享数据库时还要取得数据库锁。Redis 不可用时可单独用数据库锁。锁被占用时最多等待 8 秒复用结果。等待超时或无法取得所需锁时返回 503 和 `Retry-After: 1`，请稍后重试 |
| 另一副本返回 503 | 区分 `gateway-draining`、状态变更租约冲突、PG 连接和密封绑定解析故障。对照 `sandboxes` 记录与 Cube 原生状态。控制面超时不足以确认旧实例已丢失 |
| 返回 429 | 区分运行配额和并发恢复上限，查看响应错误码和 `Retry-After`。创建数量上限与同时运行数量分开计算 |
| 备份很慢，或有目录却没有文件 | 核对代理能删除 `locks/*`，并在目标镜像检查普通文件的实际内容。Cube 的 OverlayFS 上目录和文件可能有不同设备号，不能依赖 `--one-file-system` 过滤挂载点 |
| 恢复后找不到文件 | 对照沙盒、`backup_enabled`、`last_snapshot_id` 及备份排除项。门户的 tar 下载接口不能读取 Restic 仓库。默认沙盒可用[单文件导出](../deploy/intranet/backup-proxy/README.md)核对快照，其他沙盒需核对相应仓库 |
| 主题或插件无法修改 | 先查模板的 `profile_persist`、`allow_skill_install` 和来宾配置目录权限。标准模板保护受管配置，需要个人设置时使用可写的开发者模板 |

### 耗时指标与静态资源

`GET /_ac/api/state?sandbox_id=<sandbox_id>` 返回当前副本记录的事件。`dsh-ready` 用于新建，`sandbox-resumed` 用于恢复。`elapsedMs` 各字段均为毫秒，按实际路径出现。`create` 或 `standby` 表示分配，`import` 表示导入或快照恢复，`dshWait` 表示等待 DSH 就绪，`connect` 和 `dshProbe` 常见于唤醒。`total` 仅表示网关处理耗时，不含浏览器渲染和模型回复耗时。

`ARES_WEB_ASSETS` 可指向由 [prepare-web-assets.mjs](../scripts/prepare-web-assets.mjs) 采集的同模板静态资源。该脚本需要编译产物和已配置的云环境，会创建临时实例。切换默认模板后重新采集，核对 `assets.json` 中的模板标识与每个文件的 SHA-256。

- **门户预加载**　概览返回 `webAssets: true` 时，门户在启动沙盒的同时请求 `GET /_ac/api/web-assets`。[门户路由](../src/server/routes/portal.ts)对未登录请求返回 401。登录后，网关已加载非空资源清单时返回 200 和路径列表，清单本身使用 `no-store`。没有可用清单时返回 404，浏览器仍可按页面引用加载文件。
- **静态文件缓存**　[代理路由](../src/server/routes/proxy.ts)单独处理实际资源请求。路径精确匹配、接受 gzip 且不带 Range 的 GET 请求可由[网关缓存](../src/server/web-assets.ts)响应。浏览器可私有缓存这些带版本标识的文件。
- **浏览器计时**　门户记录唤醒请求耗时，对话页记录浮层加载、发送、首字和完整回复时间。浮层加载时 DSH 可能还在初始化。未关联到本轮消息时最多观察 5 分钟，关联后最多观察 30 分钟。计时中断不代表任务已停止。
