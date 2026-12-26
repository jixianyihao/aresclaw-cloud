# AresClaw Cloud 业务领域模型与无状态架构规范

> **定位**：本文档固化企业内网云端 Agent 沙盒平台的**核心业务抽象、沙盒类型定义、数据资产边界、产品视角全量用户场景与架构硬约束**，作为系统架构演进的唯一设计准绳。  
> **关联文档**：[Final v1.2 架构方案](final-architecture-plan.md) · [v1.2 实现与实测记录](final-v1.2-status.md) · [架构评审](design-review.md)

---

## 1. 规模基线与四条架构底线

### 1.1 目标规模

| 指标 | 目标基线 | 说明 |
| :--- | :--- | :--- |
| 注册用户规模 | **10,000 人** | 企业内网全员及研发团队 |
| 同时活跃人数 | **~2,000 人** | 高峰期持续对话、文件操作、代码执行。活跃 MicroVM 数按各用户同时运行的沙盒数合计 |
| 物理计算资源 | **200+ 台物理机** | 算力充裕，以单用户独占沙盒换取强隔离与低维护成本 |

### 1.2 四条架构底线

1. **一个用户可以拥有多个沙盒**。每个沙盒由一台独立的 MicroVM 运行 DSH 和工具，仅供所属用户使用。同一用户可以在配额内同时运行多个沙盒，各沙盒独立启动、休眠、唤醒和回收。
2. **业务网关彻底无状态**：**每个沙盒归属一个用户，独立于网关副本**。任意网关副本均可根据请求的工作空间查 Redis/PG 路由，直连目标沙盒的 `CubeProxy`，不维护单主长租约，不做 Pod 间请求转发，支持秒级扩缩容与故障无感切换。
3. **核心主凭据不进沙盒**：企业 OAuth `client_secret`/`refresh_token`、模型主 API Key、S3 主凭据及二期保密 Skill 核心实现均留在沙盒外受控服务。在企业插件模式（`ARES_DSH_PLUGIN_MODE=1`）下，仅在建立 DSH 会话的一次性登录握手时通过 `w3-sso` Cookie 向认证插件传递短期 `access_token` 换取 DSH 会话 Cookie（不写入环境变量、不落盘、后续 HTTP/WS 流量均不携带）。
4. **一期单套高可用底座，预留多集群扩展位**：一期部署 1 套多副本高可用 CubeSandbox 控制面管理 200+ 计算节点；数据模型预留 `cluster_id` 字段，未来跨机房或需隔离升级半径时可无痛横向扩展多套控制面。

---

## 2. 核心业务对象（领域模型）

系统严格拆分为 **6 个核心业务对象**，彻底解耦“**用户长期资产**”与“**单用户专属执行壳**”：

```mermaid
erDiagram
    PRINCIPAL ||--o{ COMPUTE_SANDBOX : "owns (0..N)"
    SANDBOX_PROFILE ||--o{ COMPUTE_SANDBOX : "governs (1:N)"
    PRINCIPAL ||--o| USER_PROFILE : "optional (developer only)"
    PRINCIPAL ||--o{ PROJECT : "owns (1:N)"
    COMPUTE_SANDBOX ||--o{ MOUNTED_PROJECT : "hydrates on demand (0..N)"
    PROJECT ||--o| MOUNTED_PROJECT : "mounted directory"
    PROJECT ||--o{ SESSION : "contains (1:N)"
    PROJECT ||--o{ ARTIFACT : "stores (1:N)"
```

| 业务对象 | 职责与边界 | 核心规则 |
| :--- | :--- | :--- |
| **用户 / 主体（`Principal`）** | 员工账号（OAuth `owner_sub`）或业务系统（SDK `client_id`） | 持有角色权限、绑定的沙盒画像（`standard`/`developer`）及并发配额（`tenant_quotas`） |
| **沙盒画像（`SandboxProfile`）** | 平台预定义的沙盒类型模板（`profile_code`） | 统一规定镜像模板、Skill 权限、存储范围、恢复模式、生命周期与资源规格；**普通用户不可越权篡改** |
| **用户专属沙盒（`ComputeSandbox`）** | 归属于单个用户的按需 MicroVM（`1 用户 → 0..N 沙盒`） | 每个沙盒独立维护生命周期和 `lease_epoch`，可单独休眠、销毁或换机重建。长期资产归属不变 |
| **项目 / 工作空间（`Project`）** | 用户业务文件与 S3 备份的独立资产单元（`project_id`） | **1 人可拥有多个项目**；每个项目在 S3 拥有**独立 Restic 仓库与 `last_snapshot_id`**，在对应的沙盒内按需挂载到 `/workspace/projects/{project_id}` |
| **会话（`Session`）** | 归属于项目的对话记录（`session_id`） | 按 `session_id` 独立分片存储；门户离线可读派生索引，不依赖沙盒存活 |
| **输入与输出产物（`Artifact`）** | 用户上传的输入材料与 Agent 交付成果 | 独立于工作区归档与沙盒生命周期，支持免启沙盒 300s 预签名直传直下 |

### 2.1 用户与多个沙盒的关系及项目按需挂载（Hydrate）规则

- **项目按需挂载到对应沙盒**。用户打开项目 A 时，仅将项目 A 拉取到目标沙盒的 `/workspace/projects/proj-A`。再打开项目 B 时，可使用另一台沙盒，也可复用当前沙盒。复用时在该沙盒内执行 `hydrate`，通过 DSH 原生 `workspace/create` 绑定项目 B。
- **按需挂载防误删铁律**：沙盒内 `ac-backupd` 维护根权限挂载清单 `/run/ac-backupd/hydrated.json`（只登记本次沙盒已拉取的项目，如 `["proj-A", "proj-B"]`）；每个项目对应 S3 上**独立的 Restic 仓库** `users/{owner_sub}/projects/{project_id}/`。未点开的项目 C 不在挂载清单中、不落盘，备份进程绝不触碰项目 C 的 S3 仓库，**从机制上 100% 杜绝按需恢复导致的其他项目被误删**。
- **可选卸载（Dehydrate）释放本地磁盘**：若单台沙盒长期运行挂载过多项目导致本地磁盘紧缺，系统可对最久未使用的已挂载项目先强刷快照 → 确认 PG `last_snapshot_id` 已提交 → 移出 `hydrated.json` → 删除本地目录释放磁盘空间（S3 完整保留，下次再点开 1~3 秒重新拉回）。

---

## 3. 沙盒类型定义（`SandboxProfile` 规范）

所有用户与业务系统均通过平台定义的 `profile_code` 接入（按角色/组织分配，而非向普通用户暴露零散底层开关）：

### 3.1 三类沙盒画像矩阵

| 维度 | `standard`（普通受管型 · 主力） | `developer`（研发自定义型） | `batch`（批处理任务型 · SDK） |
| :--- | :--- | :--- | :--- |
| **面向群体** | 全员普通办公 / 业务分析（占大头） | 研发、数据、高阶业务人员 | OA / 业务系统 / 自动化调度 |
| **底座模板** | `dsh-standard`（内置合规 Skill，插件目录只读） | `dsh-dev`（完整工具链，允许装包与插件） | `dsh-sdk`（独立批处理计算池） |
| **计算池** | `interactive` | `interactive` | `sdk-batch` |
| **允许自装 Skill / 插件** | **否**（`allow_skill_install=false`） | **是**（`allow_skill_install=true`） | **否** |
| **持久化：对话记录** | ✅ 保留（按会话独立分片） | ✅ 保留（按会话独立分片） | ⭕ 默认不保留（按需审计） |
| **持久化：项目目录** | ✅ 保留（按项目独立仓库） | ✅ 保留（按项目独立仓库） | ❌ 不保留 |
| **持久化：输入/输出产物** | ✅ 独立预签名直传直下 | ✅ 独立预签名直传直下 | ✅ 独立预签名直传直下 |
| **持久化：个人配置/Skill** | **❌ 不保存、不恢复** | ✅ 跨项目保留（`profile/`） | ❌ 不保存、不恢复 |
| **恢复方式** | **按需恢复**（仅拉当前项目目录与会话） | **按需恢复** + 个人配置/插件 | **不恢复历史**（仅导入本次输入） |
| **默认生命周期** | 工作期长保活 → 空闲 `pause` → 过夜清理 | 可热切换 `pause` / `standalone` / `kill` | `ephemeral`（回合结束即毁，无 `paused`） |
| **默认资源规格** | `1C/2G`（200 机算力充裕可设 `2C/4G`） | `2C/4G`（支持向上动态扩至 `8C/8G`） | `1C/2G` |
| **用户可调范围** | 不可自改安全与存储策略（`403`） | 可在授权范围内切换 `pause`/`kill`/`standalone` | 由调用方按任务参数声明 |

### 3.2 普通用户“禁止安装 Skill”双层防线与保密 Skill 独立预留

1. **镜像与网络层（硬防线）**：`Standard.Dockerfile` 构建 `ac-dsh-standard` 时将 `/opt/dsh`、`/opt/aresclaw`、`/home/user/.dsh-cloud/profiles` 锁为 `root:user 0555`，包管理器（`pnpm`/`npm`/`pip3`/`uv`/`micromamba`）锁为 `0700`，内置 `setpriv --reuid=user` 构建期自检；网络白名单 `allowOut` 封禁公网包源。
2. **存储边界层（防污染）**：`profile_persist = false`，网关（`saveUserState`/`loadUserState`）与沙盒守护进程（`ac-backupd`）双端彻底剔除 `profiles/`，普通用户的临时脚本绝不跨项目污染运行环境。
3. **保密 / 加密 Skill 独立预留（与沙盒模板解耦）**：加密/涉密 Skill 的源码保护、密钥托管与受控执行**不与沙盒模板绑定**，二期作为独立的沙盒外受控 Skill 服务接入，各类沙盒统一通过受限白名单协议按权限调用，核心逻辑与密钥永不进入 MicroVM。

---

## 4. 数据资产分层与 S3 三路同步机制

### 4.1 五类数据资产归属矩阵

| 数据资产 | 归属粒度 | 离线可用（0 沙盒） | 沙盒销毁后保留 | S3 同步机制 |
| :--- | :--- | :---: | :---: | :--- |
| **对话记录（Sessions）** | `user + project + session` | ✅（门户直读索引） | ✅ | 按 `session_id` 独立分片 `tar.zst`；回合结束/周期同步，未变会话用 S3 `HEAD ETag` 复用，`manifest.json` 走 `If-Match` 乐观 CAS |
| **项目目录（Projects）** | `user + project`（每项目独立仓库） | ✅（列表/导出） | ✅（开启备份时） | 沙盒内 `ac-backupd` 按 `45s + 0~29s jitter` 错峰对已挂载项目跑 Restic 增量，经 `backup-proxy` 校验 `(owner, project, epoch)` 三元组并回写 PG `last_snapshot_id` |
| **输入与输出产物（Artifacts）** | `user + project + session` | ✅（直传直下） | ✅ | 300s 预签名直连 S3（`If-None-Match: *`、`ChecksumSHA256`、`If-Match: ETag`），单文件 ≤ 16 MiB，网关零字节中转 |
| **个人配置与 Skill（Profile）** | `user`（跨项目） | ❌ | ✅（仅 `developer`） | **仅 `profile_persist=true` 画像读写** `users/{u}/profile/`；`standard` 完全跳过 |
| **运行态瞬时数据** | 单个沙盒实例 | ❌ | ❌（休眠可留） | 内存、运行中进程、排除缓存（`node_modules`/`.venv`/`>100MiB` 大文件告警跳过） |

### 4.2 S3 统一存储键空间

```text
# 1. 工作空间 Restic 增量仓库（按项目独立，backup-proxy 独占 S3 主密钥）
restic/v1/users/{owner_sub}/projects/{project_id}/
├── config · keys/ · index/ · locks/
├── data/{hh}/{sha256}                  # 内容寻址去重加密块 (If-None-Match: *)
└── snapshots/{snapshot_id}             # 写入后原子更新 PG user_projects.last_snapshot_id

# 2. 会话、清单、个人配置与独立产物（网关 CAS 与预签名维护）
aresclaw/v1/users/{owner_sub}/
├── manifest.json                       # 权威指针 (revision 单调递增 + If-Match ETag CAS)
├── revs/{rev}/index.json               # 派生只读索引 (门户 U1 离线直读)
├── profile/{ver}.tar.zst               # 仅 developer 等 profile_persist=true 画像读写
├── sessions/{session_id}/{ver}.tar.zst # 按单会话独立分片，未变会话靠 HEAD 零拷贝复用
└── projects/{project_id}/artifacts/{session_id}/{uuid}   # 免启沙盒预签名直传直下
```

### 4.3 PG 15 与 Redis 哨兵职责划分

| 存储组件 | 保存内容 | 关键职责 |
| :--- | :--- | :--- |
| **PostgreSQL 15** | `business_templates`（画像）、`user_sandboxes`（1 用户 N 沙盒，每个沙盒独立维护状态和 `lease_epoch`）、`user_projects`（1 用户 N 项目 + 每项目独立 `last_snapshot_id`）、`sandbox_runs`、`tenant_quotas`、`ac_sandbox_jobs`、`ac_oauth_state` | 承担全部强一致状态流转、租约栅栏、恢复并发控制与配额预占 |
| **Redis 哨兵** | `route:{workspace_id}`（30s SecretBox 密文热路由，变更即失效）、`active:{workspace_id}`（10m 活跃心跳，每 60s 批量 `MGET` 刷回 PG）、Lua 限流、单活治理 Leader 锁、OAuth 刷新合并 | 吸收 2,000 活跃并发下的 95%+ 热读与心跳写，故障自动 fail-open 降级至 PG |

---

## 5. 产品视角全量 8 大场景与生命周期状态机

### 5.1 八大产品场景（用户旅程 + 异常兜底）

| 编号 | 分类 | 场景名称（产品视角） | 真实用户行为 | 系统核心行为与资产保留 | 预期/实测耗时 |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **U1** | 日常 | **随时回看历史与收发文件** | 门户翻历史对话、看文件列表、传输入材料、下报告 | 0 沙盒直读 S3 索引，产物 300s 预签名直传直下 | **< 0.5 秒** |
| **U2** | 日常 | **回到正在进行的工作** | 刷新页面、换设备登录、多标签页续聊 | 任意无状态网关查 Redis 热路由直连原沙盒 `CubeProxy`（0 锁、0 跳）；100% 保留现场 | **< 0.2 秒**（实测 P50 39.6ms） |
| **U3** | 日常 | **暂离工位后回来继续** | 午休/开会回来，环境已自动省电休眠 | PG CAS 递增 `lease_epoch` → 原节点 `connect()` 原地唤醒；保留全部进程与内存快照 | **2.5 ~ 6 秒** |
| **U4** | 日常 | **早间开工 / 首次进入项目** | 首次使用或过夜清理后点开某项目 | 按用户画像起 1 台 MicroVM → 仅按 `last_snapshot_id` 挂载当前项目目录与会话（`standard` 跳过 `profiles/`）→ 启 DSH | **16 ~ 28 秒** |
| **U5** | 日常 | **顺手切换 / 同时打开另一项目** | 同一用户已打开项目 A，顺手再开项目 B | 按项目 B 对应的沙盒状态连接、唤醒或新建。若复用项目 A 的沙盒，执行 `ac-backupd hydrate` 拉取项目 B 至 `/workspace/projects/{projB}` 并绑定 DSH。未打开的项目 C 不受影响 | 同沙盒挂载 **1 ~ 3 秒**，其他沙盒按 U2、U3 或 U4 计 |
| **U6** | 日常 | **边干活边自动留痕与一键保存** | 专注对话与改文件，或点击“立即保存” | 工作空间 45s+jitter 增量快照 + 会话回合结束单分片去重 CAS + 产物直传；超 100MiB 大文件红条提醒 | **后台无感** / 手动 1~3 秒 |
| **U7** | 兜底 | **平台发版升级或接入故障无感续接** | 平台滚动发布或某台网关 Pod 崩溃 | 沙盒不受影响；发版 Pod `/_ac/ready=503` + WS `1012`，流量毫秒级切健康副本直连原沙盒按游标续读 | **实测 15.29 ms**（0 个 503） |
| **U8** | 兜底 | **服务器突发故障时的自动找回** | 物理计算节点断电或实例独立确认 404 | 确认失联后递增 `lease_epoch`（旧机复活写入被 `backup-proxy` 返 `409` 拦截），健康节点按 `last_snapshot_id` 重建 | **20 ~ 30 秒** + 探测 |

### 5.2 沙盒生命周期与用户场景（U1–U8）及不同模板的对接

每个沙盒按自己的模板（`SandboxProfile`）独立管理生命周期。同一用户的多个沙盒可以同时处于不同状态。

| 模板（`SandboxProfile`） | 生命周期路径 | 休眠/回收策略 | 对应场景范围 |
| :--- | :--- | :--- | :--- |
| **`standard`**（普通受管 · 主力） | `terminated ↔ restoring → running ↔ pausing ↔ paused → terminated` | 平台固定托管：空闲 30m~2h 强刷转 `paused` → 满 24h 清理回 `terminated`（不可自改） | 全量 **U1–U8** |
| **`developer`**（研发自定义） | 可热切换 `pause`（5 态）/ `standalone`（无 `paused`，常驻 `running`）/ `kill`（无 `paused`，空闲直毁） | 允许用户在授权范围内切换，关闭备份转销毁需二次确认 | 全量 **U1–U8**（`standalone`/`kill` 不经过 U3） |
| **`batch`**（SDK 批处理） | 极简 3 态：`terminated → starting(仅导输入) → running → terminated` | **无 `paused` 态**；回合结束自动回收产物并立即销毁（`ephemeral`） | 仅 **U1(产物)** / **U4(输入启动)** / **U6(产出)** / **U7** / **U8**；不适用 U2、U3、U5 |

```mermaid
stateDiagram-v2
    [*] --> terminated
    terminated --> terminated : "U1 随时回看历史与收发文件 (0 沙盒)"
    terminated --> restoring : "U4 早间开工 / CAS(epoch+1, deadline)"
    restoring --> running : "挂载首个项目+DSH就绪 / CAS(epoch)"
    restoring --> terminated : "恢复失败(立即销毁VM, 不覆盖旧快照)"

    running --> running : "U2 回到工作 / U5 复用当前沙盒时 hydrate 新项目(1~3s) / U6 留痕 / U7 切流"
    running --> pausing : "standard 空闲30m 或 developer-pause 空闲15m"
    pausing --> paused : "确认 paused + 释放运行配额"
    pausing --> running : "存在活跃任务被拒(回退)"

    paused --> waking : "U3 暂离回来 / CAS(epoch+1)"
    waking --> running : "原节点 connect() 成功"
    waking --> restoring : "原节点确认 404 (自动降级 U4)"

    running --> terminated : "developer-kill / batch 回合结束即毁 / U8 404 失联"
    paused --> terminated : "休眠保留满 24h 清理 / U8 404 失联"
```

**三条数据底线**：
1. **`lease_epoch` 栅栏防脏写**：每次状态流转单调递增沙盒 `lease_epoch`；`backup-proxy` 校验 `(owner_sub, project_id, epoch)` 与 PG 实时状态一致才允许写入，旧节点复活写入返回 `409`。
2. **只认 `last_snapshot_id`**：每个项目的冷恢复/按需挂载严格按 PG 记录的最后一次成功提交快照 ID 还原，绝不使用 `latest`，绝不在恢复路径执行 `restic init`。
3. **恢复失败绝不覆写**：恢复任意一步失败立即销毁新建沙盒、不启动备份守护进程、保留原有 `last_snapshot_id`。

---

## 6. 无状态网关与大集群治理硬约束（防回归红线）

1. **彻底无状态**：永久禁止恢复 `GatewayFleet`、Pod IP 归属、Headless Service 副本发现、`x-ares-gateway-hop` 互转与 90s 长期独占租约；多副本关闭每副本独立 `CUBE_WARM_STANDBY`。
2. **彻底移除 `envd` 内置模型隧道**：生产走企业 DSH 插件直连内网模型网关，本地统一走独立外置模型代理地址 + `allowOut` 白名单。
3. **废除单副本内存活跃判定**：统一采用 Redis `active:{workspace_id}` + PG `last_active_at` + 暂停/销毁前查 DSH `session/list` 确认无运行中任务。
4. **单活治理消除对账风暴**：后台 30s 对账、远程续期与过夜清理收口为 Redis Leader 单活执行（所有变更仍经 PG CAS 兜底）；`ac-backupd` 按 `0~29s` 确定性 jitter 错峰刷盘。
5. **200+ 节点底座必配项**：单套高可用 CubeSandbox 控制面必须开启 `controlPlane.artifactStore.s3Backed: true`、`scheduler.score`（`real_time_weighted_average`）并调大 `scheduler.priority_select_num`（`5~10`）。
