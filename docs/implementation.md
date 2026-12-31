# AresClaw Cloud 4+1 架构视图

AresClaw 是企业内网 DSH 多租户 Web 网关与云沙盒平台：网关负责认证、无状态路由、治理与沙盒生命周期，CubeSandbox 管理微虚机，DSH 与企业插件在微虚机内运行。**用户操作的是逻辑沙盒（`sandbox_id`），底层计算实例（`cube_sandbox_id`）可按策略暂停、销毁并无感重建。**

| 视图 | 回答的问题 |
| --- | --- |
| [逻辑视图](#logical) | 账号、业务模板、沙盒、计算实例与备份是什么关系？ |
| [开发视图](#development) | 哪些模块处理请求、调度沙盒和保存数据？ |
| [进程视图](#process) | 多副本怎样共享会话与路由，哪些操作需要互斥？ |
| [物理视图](#physical) | 网关、备份代理、Cube 控制面、计算节点和数据服务如何连接？ |
| [场景视图（+1）](#scenarios) | 登录、创建唤醒、跨副本接管、暂停恢复和销毁重建分别经过哪些组件？ |

各视图以开启沙盒策略的内网 CubeSandbox 部署为主。接口参数见[接口手册](api/README.md)，其他运行模式和故障定位见[运行参考](#reference)。

<a id="logical"></a>
## 1. 逻辑视图

`sandboxes` 单表以 `sandbox_id` 为主键，按 `owner_sub` 查找一个账号的全部沙盒，并统一保存当前实例绑定、加密凭据、Restic 快照指针与用量统计。

```mermaid
flowchart TB
    U["企业账号 · owner_sub"] -->|拥有 1 到多个| W["逻辑沙盒 · sandbox_id"]
    T["业务模板 · code"] -->|决定默认策略与镜像| W
    T -->|指向 ID 或别名| I["Cube 模板"]
    W -->|同时绑定 0 或 1 台| V["计算实例 · cube_sandbox_id"]
    W -->|来宾 Restic 增量备份| S["S3 仓库 · users/u/sandboxes/s/"]
    W -->|包含 0 到多条| D["DSH 对话 · session_id"]
    G["两层治理 · tier / user_policy"] -->|覆盖空闲、配额与规格| W
```

- **选择模板**　门户列出 `business_templates` 中启用且可见的模板（表为空且未配置站点默认编码时回退内置 `standard` 和 `developer`）。`profile_code` 引用业务编码，`cube_template_id` 决定新实例使用的 Cube 模板；切换模板别名不会替换运行中或已暂停的实例。
- **单表真理源**　默认沙盒的 `sandbox_id` 与账号同名，其他沙盒使用 `sb-*` ID。`sandboxes` 同一行保存 `cube_sandbox_id`、`dsh_pid`、`launch_path`、`vm_created_at` 与加密凭据（`envd_token_enc` / `traffic_token_enc` / `dsh_cookie_enc`）。原生暂停保留实例；销毁后清空这些字段，重建写入新实例 ID，`sandbox_id` 不变。

模板策略、配额和存储路径见[业务模型](business-domain-model.md)。[可编辑图第 1 页](sandbox-lifecycle-fsm.drawio)给出单个沙盒的状态转换，数据库字段见[业务库表速查](../deploy/intranet/sql/README.md)。

<a id="development"></a>
## 2. 开发视图

[网关入口](../src/index.ts)按配置装配存储、数据库、服务端会话、运行时、沙盒池与治理组件，并注入 Fastify。

```mermaid
flowchart TB
    Main["src/index.ts"] -.-> Web["server · Fastify 路由与 WS 升级"]
    Web --> Auth["auth · W3 OIDC 与服务端会话"]
    Web --> Pool["runtime/pool · 沙盒生命周期"]
    Web --> Proxy["proxy · HTTP 与 WS 透明代理"]
    Web --> Presign["server/presign · 会话文件 S3 直传"]
    Pool --> Runtime["SandboxRuntime · CubeSandbox / Local"]
    Pool --> Backup["runtime/guest-backup · 来宾 Restic 控制"]
    Pool --> DB["agent · sandboxes、配额、治理与租约"]
    Presign --> Storage["storage · S3 / LocalFS"]
```

| 位置 | 职责 | 代码入口 |
| --- | --- | --- |
| 网关服务 | Fastify 注册认证、门户、管理与透明代理路由；底层 Node.js `http(s).Server` 处理 WebSocket 升级 | [服务入口](../src/server/app.ts) · [鉴权与上下文](../src/server/context.ts) · [路由模块](../src/server/routes) |
| 认证与会话 | W3 OIDC（静态映射或 `USER_CLAIM` 动态映射）、本地开发 scrypt 账号、基于 `ac_web_sessions` + Redis 的服务端会话与原地 OAuth 刷新 | [OIDC 流程](../src/auth/web-oauth.ts) · [服务端会话](../src/auth/sessions.ts) · [加密封装](../src/auth/seal.ts) |
| 沙盒调度 | 核对归属、配额与两层治理策略，编排热备领取、唤醒、暂停、销毁、定时唤醒与后台对账 | [沙盒池](../src/runtime/pool.ts) · [沙盒管理](../src/runtime/sandbox-manager.ts) · [休眠协调](../src/runtime/sleep-coordinator.ts) · [后台治理](../src/runtime/governance-loop.ts) |
| CubeSandbox 适配 | 实例分配、热备池、无状态路由解析、按需 envd 挂载、原生 pause/connect 与列表对账 | [Cube 适配器](../src/runtime/cubesandbox.ts) · [热备池](../src/runtime/standby-pool.ts) · [来宾控制](../src/runtime/envd-control.ts) |
| 来宾 DSH 与代理 | 原版 Web、对话上下文、模型插件、工具和 Skill 在微虚机内运行；内网通过 `ARES_DSH_PLUGIN_MODE=1` 让企业插件接管模型 | [透明代理](../src/proxy/reverse-proxy.ts) · [DSH 客户端](../src/proxy/dsh-client.ts) · [模板](../deploy/intranet/template/README.md) |
| 来宾备份与代理 | 网关通过 envd 驱动来宾 `ac-backupd` 执行 Restic 备份/恢复；独立 `backup-proxy` 校验票据与租约代次并写入 S3 | [来宾备份](../src/runtime/guest-backup.ts) · [备份代理](../src/backup-proxy/proxy.ts) · [GC](../src/backup-proxy/gc.ts) |
| 治理与统计 | `PoolLifecycleObserver` 收集生命周期事件；两层治理（档位 + 用户覆盖）与按账号汇总存储统计 | [治理存储](../src/agent/governance.ts) · [策略解析](../src/agent/policy-store.ts) · [观察者](../src/runtime/governance-observer.ts) |

[网页代理](../src/server/routes/proxy.ts)通过[路由缓存](../src/runtime/route-cache.ts)取得目标实例与 DSH Cookie，再由 [reverse-proxy](../src/proxy/reverse-proxy.ts) 经 CubeProxy 透明转发。[备份代理](../src/backup-proxy/index.ts)独立运行，接收来宾通过 HTTPS 发起的 Restic 请求。

### 管理面与内部接口

[服务入口](../src/server/app.ts)向[管理路由](../src/server/routes/admin.ts)注入 `governance` 和 `templates`。`/_ac/admin/*` 通过 `ARES_ADMIN_TOKEN` Bearer 令牌鉴权，提供集群概览、沙盒列表、账号汇总、策略档位、用户覆盖和变更审计。进程内还保留 `pool.inspectSandbox`、`pool.forcePause`、`pool.forceStop` 和 `pool.addObserver` 供后续扩展，对外 HTTP 契约以[接口手册](api/README.md#s3-1)为准。

<a id="process"></a>
## 3. 进程视图

每个网关副本在单个 Node.js 进程内运行 Fastify、沙盒池与治理定时器。HTTP 请求可发往任一就绪副本，无需 Sticky Session；WebSocket 长连接由接入副本承载，副本下线时以 `1012` 优雅通知客户端重连。

```mermaid
flowchart LR
    subgraph Pod["一个无状态网关副本"]
        H["HTTP / WS 入口"] -->|会话校验| Sess["ac_web_sessions + Redis"]
        H -->|热路径转发| Route["运行路由解析"]
        H -->|显式控制| P["沙盒池"]
        L["治理定时器"] -->|续期、对账与回收| P
    end
    Route --> R["Redis 路由缓存 / PG sandboxes"]
    Route -->|经 CubeProxy| D["原实例中的 DSH"]
    P -->|分配、暂停、唤醒| C["CubeSandbox"]
    P -->|状态变更互斥| Lock["PG · ac_environments"]
```

| 路径 | 并发与故障边界 |
| --- | --- |
| 登录与会话刷新 | 浏览器仅携带 64-hex 随机 `sid` Cookie；会话和加密 OAuth 令牌存于 PG `ac_web_sessions` 并缓存在 Redis（60 秒）。OAuth 令牌临期时按 `sid_hash` 加锁（Redis + PG 双保险）原地刷新，**不轮换浏览器 Cookie**，登出全局立即失效 |
| 访问运行中的 DSH | 校验会话与沙盒归属后查本地/Redis 加密路由（30 秒）；未命中时直接查 PG `sandboxes` 行并解封凭据，零跳直连 CubeProxy，无需获取状态变更租约或调用 `Sandbox.connect()` |
| 显式唤醒与操作保护 | `wake` 与 `pool.use` 复用已校验句柄；缺少可用句柄时按 `sandbox_id` 申请 PG 租约，优先挂接运行实例或原生恢复暂停实例。`pool.use` 期间在 `ac_sandbox_pins` 维护带 TTL 的活跃引用，阻止其他副本暂停或 LRU 驱逐 |
| 暂停、同步和销毁 | 同一沙盒的状态变更经 `ac_environments` 互斥。`ARES_TRANSITION_LOCK_MS` 默认 30 秒，执行期间自动续期，结束即释放 |
| 后台治理 | 每个副本负责本机持有的沙盒续期；多副本通过 Redis 锁 + PG `:governance` 租约选出唯一主节点（无 Redis 或 Redis 异常时自动降级为纯 PG 单主），负责核对 Cube 列表、分页续期远端实例、唤醒到期 DSH 定时任务，以及清理过期暂停实例、过期会话与过期活跃引用 |

<a id="physical"></a>
## 4. 物理视图

下图按系统归属分组，副本数取自[内网生产清单](../deploy/intranet/production/manifests.py)。**AresClaw** 提供无状态业务网关和 Restic 备份代理；**CubeSandbox** 包含 K8s 控制面和集群外 Linux 计算节点。

```mermaid
flowchart TB
    Clients["企业浏览器"] -->|HTTPS、WSS| Ingress["内网 Ingress"]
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

- **控制面**　计算节点通过内网 LB 访问 Master `8089` 和 Ops `3010`。TemplateCenter 和 WebUI 各 2 副本，分别负责镜像构建与运维界面。
- **沙盒访问**　CubeProxy 通过节点端口 `20000–29999` 访问来宾 envd（`49983`）和 DSH（`3081`）。模板内的企业 DSH 插件负责内网模型接入。
- **数据备份**　来宾 `ac-backupd` 经 CubeEgress 访问备份代理入口，LB 将 `443` 转发至备份代理的 `8443`。

### 共享数据服务

```mermaid
flowchart LR
    G["网关"] --> PG[("业务库 aresclaw")]
    B["备份代理"] --> PG
    G --> R["Redis 主节点"]
    C["Cube 控制面"] --> R
    C --> CP[("控制库 aresclaw_cube")]
    G -->|会话直传文件| S[("S3 对象存储")]
    B -->|Restic 备份仓库| S
    C -->|artifacts、ops| S
```

两个逻辑库可共用一套 PostgreSQL 15。网关和 Cube 通过 Sentinel 发现 Redis 主节点。S3 各桶最小权限隔离：网关访问 `archives` 桶供 Web 会话文件预签名直传，备份代理访问 `restic` 桶保存来宾 Restic 仓库，Cube 访问 `artifacts` 和 `ops` 桶。详见[生产部署](../deploy/intranet/production/README.md)。

<a id="scenarios"></a>
## 5. 场景视图（+1）

[登录](#login) · [创建与打开](#open) · [跨副本接管](#handoff) · [暂停与唤醒](#resume) · [销毁与重建](#rebuild)

以下时序图省略 Ingress 和 CubeProxy 两个转发节点。

<a id="login"></a>
### 5.1 网页登录与服务端会话

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant G as 网关
    participant I as 企业 W3 OIDC
    participant P as PG + Redis
    participant D as DSH 与认证插件
    B->>G: GET /_ac/login
    G-->>B: 302 重定向至 W3 授权页（附加密 PKCE 临时 Cookie）
    B->>I: 登录授权
    I-->>B: 携 code/state 回调
    B->>G: GET /_ac/oauth/callback
    G->>I: 授权码 + PKCE 换取令牌
    I-->>G: ID Token 和 access_token / refresh_token
    G->>G: 校验 ID Token<br/>静态映射或 USER_CLAIM 动态映射账号
    G->>P: 写入 ac_web_sessions（加密 OAuth 凭据）并缓存 Redis
    G-->>B: 303 设置 64-hex 随机 sid Cookie
    B->>G: 唤醒并打开目标沙盒
    opt 目标 DSH 需要建立登录态
        G->>D: 访问启动地址，携带 w3-sso Cookie
        D-->>G: 返回 DSH 会话 Cookie（加密存入 sandboxes）
    end
    G-->>B: 返回沙盒入口
```

[网页 OAuth](../src/auth/web-oauth.ts) 支持静态 `ARES_WEB_OAUTH_USERS` 或通过 `ARES_WEB_OAUTH_USER_CLAIM` 从已验签 ID Token 声明动态映射企业用户，并支持 `ARES_WEB_OAUTH_AUTH_METHOD=basic|post`。建立 DSH 登录态时以 `Cookie: w3-sso=<access_token>` 传入并过滤回传头；OAuth 令牌临期时由[服务端会话](../src/auth/sessions.ts)在后端加锁原地刷新，浏览器 Cookie 保持不变。管理接口 `/_ac/admin/*` 使用独立 `ARES_ADMIN_TOKEN`。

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
    G->>P: 校验模板与 maxSandboxes 上限，登记沙盒
    G-->>B: 201 · sandbox_id、entryUrl=/w/{sandbox_id}/
    B->>G: POST /_ac/api/wake?sandbox_id={sandbox_id}
    G->>P: 核对归属与 sandboxes 状态
    alt 实例运行中
        G->>D: 复用或直连原进程
    else 原实例已暂停
        G->>C: connect 原实例
        G->>D: 校验原 DSH 进程
    else 首次分配或需要重建
        G->>P: 预占配额和恢复并发名额
        G->>C: 创建微虚机或领取匹配的热备
        opt 存在已确认 last_snapshot_id
            G->>C: 驱动来宾 ac-backupd 按快照 ID 恢复
        end
        G->>D: 启动 DSH 并等待就绪
    end
    G->>D: 按需建立 DSH 登录态
    opt 启用备份且没有已提交快照
        G->>C: 初始化备份并生成首份快照
        G->>P: 核对同一代次的快照 ID
    end
    G-->>B: 返回 running 和 redirect
    B->>G: 进入 redirect 入口（/ 或 /w/{sandbox_id}/）
    G->>D: 透明转发原生 HTTP / WebSocket
```

[创建接口](../src/server/portal-api.ts)只登记沙盒。热备需启用 `CUBE_WARM_STANDBY=1` 并匹配目标模板。运行实例被外部终止后，首页访问或重连可触发[按快照恢复](business-domain-model.md#故障时能恢复到哪里)。其他未运行的沙盒仍需显式唤醒，首页重定向至门户，动态请求返回 503，WebSocket 升级连接关闭。

<a id="handoff"></a>
### 5.3 网关副本切换与重连

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant A as 副本 A
    participant G as 副本 B
    participant R as Redis
    participant P as 业务 PG
    participant D as 原 DSH 进程
    B->>A: 访问运行中的沙盒
    A->>D: 代理原生 HTTP / WS
    Note over B,A: 副本 A 下线，现有连接断开
    B->>G: 原入口重连 HTTP 或 WS
    G->>G: 查 ac_web_sessions 校验会话与归属
    G->>R: 查询加密运行路由
    alt 缓存命中
        R-->>G: 原实例连接信息
    else 缓存未命中或 Redis 不可用
        G->>P: 按 sandbox_id 读 sandboxes 单表并解封凭据
        P-->>G: 运行中的原实例绑定
    end
    opt DSH 会话需重连
        G->>D: POST /_ac/api/reconnect 重新认证
    end
    G->>D: 经 CubeProxy 直连原实例继续会话
    D-->>G: 会话状态与流式回复
    G-->>B: 返回原会话数据
```

<a id="resume"></a>
### 5.4 暂停后唤醒原实例

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant G as 网关
    participant P as 业务 PG
    participant C as CubeSandbox
    participant D as 原 DSH 进程
    B->>G: POST /_ac/api/sleep?sandbox_id={id}（策略为 pause）
    G->>P: 取得该沙盒的状态变更租约
    G->>G: 检查在途任务、活跃引用与近期计划
    G->>G: 触发来宾 Restic 同步并清除路由缓存
    G->>C: pause
    C-->>G: 确认暂停
    G->>P: 更新 sandboxes 为 paused（保留实例凭据）并释放配额
    G-->>B: 休眠完成
    B->>G: POST /_ac/api/wake?sandbox_id={id}
    G->>P: 取得租约、核对 sandboxes 并重新预占配额
    G->>C: connect 原实例
    C-->>G: 原 cube_sandbox_id
    G->>D: 校验 DSH 进程并恢复登录态
    G->>P: 写回 running
    G-->>B: 返回原沙盒入口
```

<a id="rebuild"></a>
### 5.5 销毁计算实例后从 Restic 快照重建

以下路径适用于启用来宾备份的沙盒。备份代理按账号、沙盒 ID 和 `lease_epoch` 校验写入权限。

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
    V->>A: 上传 Restic 增量对象
    A->>S: 写入 users/{u}/sandboxes/{s}/
    V->>A: Restic 成功后提交快照 ID 和上次恢复点
    A->>S: 校验快照对象存在
    A->>P: 核对 lease_epoch 与原恢复点，更新 last_snapshot_id
    G->>P: 核对快照提交结果
    G->>C: 清除路由缓存后销毁原实例
    C-->>G: 确认销毁
    G->>P: 释放配额，清空 cube_sandbox_id 与凭据，标记 terminated
    Note over G,P: 再次打开同一个 sandbox_id（新微虚机）
    G->>P: 读取模板绑定和 last_snapshot_id，预占配额与恢复名额
    G->>C: 分配新实例
    G->>V: 指定完整 last_snapshot_id 执行 Restic 恢复
    V->>A: 读取指定快照
    A->>S: 读取 Restic 仓库对象
    S-->>A: 返回对象
    A-->>V: 转发对象
    V->>V: Restic 解密并恢复项目与 DSH 目录
    G->>V: 启动 DSH 并建立登录态
    G->>P: 写入新的 cube_sandbox_id 与加密凭据，标记 running
```

最终备份失败会中止销毁。暂停实例到期回收同样要求已启用文件备份且存在已确认的 `last_snapshot_id`。备份范围与大文件保护见[备份手册](../deploy/intranet/backup-proxy/README.md)。

<a id="reference"></a>
## 运行参考

### 运行模式

| `ARES_MODE` | 执行位置 | 适用范围 |
| --- | --- | --- |
| `local`（默认） | 开发机进程，使用本地 Bridge | 本机开发调试，默认使用 SQLite 和 `.data/` 本地目录直接落盘，无微虚机隔离 |
| `cubesandbox` | 网关通过 Cube API 分配 VM，经 CubeProxy 访问 envd 和 DSH | [内网部署](../deploy/intranet/FROM-GIT.md)，需要 `ARES_STATE_KEY` |

只有本机开发模式可回退内置开发账号，其他模式需配置账号来源或 `ARES_WEB_OAUTH_USER_CLAIM`。`ARES_DATABASE_URL` 选择 PostgreSQL，`ARES_STORAGE_MODE=s3` 选择对象存储。具体默认值见 [config.ts](../src/config.ts) 和 [启动入口](../src/index.ts)。

### Restic 备份与内网 S3 兼容

配置 `ARES_RESTIC_PROXY_URL` 时，来宾的 `ac-backupd` 经独立 `backup-proxy` 将项目与 DSH 目录写入 `users/{u}/sandboxes/{s}/`，代理核验账号、沙盒 ID 和写入代次并发布 `last_snapshot_id`。

对接华为 OceanStor Pacific 8.2 等企业对象存储前，先运行 `npx tsx scripts/verify-s3-compat.ts` 探测实际 S3 能力。网关与备份代理支持预设 `ARES_S3_COMPAT=basic`（同时关闭 AWS 2022+ Flexible Checksums 和 2024+ 条件 PutObject），也支持通过 `ARES_S3_CHECKSUMS=0|1`、`ARES_S3_CONDITIONAL_PUT=0|1` 单独覆盖；若浏览器或沙盒无法直连 S3，设置 `ARES_S3_PRESIGN=0` 关闭直传。

### 可观测性与探针

- `GET /_ac/health`：存活探针，返回运行模式和存储模式。
- `GET /_ac/ready`：就绪探针，检查排空状态并执行 `SELECT 1` 数据库探活（2 秒超时与缓存），失败返回 `503 database-unavailable`。
- `GET /_ac/metrics`：Prometheus 文本指标，包含 HTTP 请求、沙盒生命周期事件、冷启动/唤醒耗时直方图、备份成败、配额拒绝、排空状态、Redis 熔断器与进程内存；配置 `ARES_ADMIN_TOKEN` 时要求携带管理员 Bearer 令牌，排空期间仍放行抓取。
- 日志使用 `pino` 输出 JSON 到 `stderr`，通过 `ARES_LOG_LEVEL`（默认 `info`）控制级别。

### 常见故障

| 现象 | 先查什么 |
| --- | --- |
| 登录成功但打不开沙盒 | 核对 `sandbox_id` 归属与 `ARES_PUBLIC_ORIGIN`，再查 `business_templates` 的启用记录和实际 Cube 模板 |
| OAuth 令牌到期后刷新变慢 | [服务端会话](../src/auth/sessions.ts)按 `sid_hash` 加锁（Redis + PG）原地刷新；等待同行刷新最多 2 秒（8×250ms），超时或无法取得锁时返回 503 和 `Retry-After: 1` |
| 另一副本返回 503 | 区分 `gateway-draining`、状态变更租约冲突、PG 连接和凭据解封故障。对照 `sandboxes` 行与 Cube 原生状态 |
| 返回 429 | 区分运行配额（`tenant_quotas`）和并发恢复上限（`ARES_RESTORE_CONCURRENCY`），查看错误码与 `Retry-After` |
| 备份很慢，或有目录却没有文件 | 核对备份代理具备 `users/*/sandboxes/*/locks/*` 删除权限；Cube OverlayFS 上不可使用 `--one-file-system` |
| 恢复后找不到文件 | 对照 `sandboxes` 的 `backup_enabled`、`last_snapshot_id` 及备份排除项；默认沙盒可用[单文件导出](../deploy/intranet/backup-proxy/README.md)核对快照 |
| 主题或插件无法修改 | 查模板的 `profile_persist`、`allow_skill_install` 和来宾配置目录权限；需要个人设置时选用可写的开发者模板 |

### 耗时指标

`GET /_ac/api/state?sandbox_id=<sandbox_id>` 返回当前副本记录的生命周期事件。`dsh-ready` 用于新建，`sandbox-resumed` 用于唤醒。`elapsedMs` 各字段均为毫秒：`create` 或 `standby` 表示分配，`import` 表示快照恢复，`dshWait` 表示等待 DSH 就绪，`connect` 和 `dshProbe` 常见于原生唤醒。`total` 仅表示网关处理耗时，不含浏览器渲染与模型回复时间。
