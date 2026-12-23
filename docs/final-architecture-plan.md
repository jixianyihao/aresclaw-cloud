# 企业内网 DSH 云端沙盒平台最终方案

> **版本**：Final v1.2（合并两轮源码级深度检视，共 23 项修订）  
> **日期**：2026-12-22  
> **底座基线**：CubeSandbox `v0.9.0+`（核对源码 `v0.9.1-rc1`）

## 0. v1.2 修订摘要

| 级别 | 修订项 |
| :--- | :--- |
| **P0** | ① envd 默认无访问令牌，沙盒内普通用户可经 `localhost:49983` 以 root 执行，现改为创建后立即 `/init` 安装令牌；② CubeAPI / CubeProxy 默认零鉴权、计算节点映射端口可绕过 CubeProxy，现补齐 API Key、NetworkPolicy 与节点防火墙；③ CubeMaster 不鉴权却经 LoadBalancer 暴露，现限制来源网段；④ `rest:` 代理全禁 `DELETE` 会导致 restic 无法删锁，现改为 append-only（仅允许删除 `locks/*`） |
| **P1** | 长任务被 300 秒空闲超时误杀；`pg_advisory_lock` 长持占满连接池；容量数字与模板基线矛盾；Webhook 无法经 Helm 配置；模型网关鉴权缺失；恢复路径误 `init`；危险开关组合；插件依赖被排除；`ephemeral` 丢失个人配置；双池“同模板双别名”不成立 |
| **P2** | restic 代理流量需独立部署；大文件静默跳过需告警；表述修正；DSH 升级策略；`allowPublicTraffic` 与 CubeProxy TLS；网关自动记录快照 ID；内网服务地址漂移；`/e2b/*` 延后；网关滚动发布断连 |

---

## 1. 总体架构与技术栈定案

| 维度 | 最终定案 | 关键依据 |
| :--- | :--- | :--- |
| **网络环境** | 纯企业内网（无公网） | `allowInternetAccess: false` + `allowOut` 白名单（见 2.4） |
| **身份体系** | 企业现有 OAuth 2.0 | 浏览器用 AES-GCM 加密 HttpOnly Cookie（8h，零 DB 表；需即时踢人时再补 `oauth_sessions`）；SDK 用 `client_credentials` / PAT；OAuth Token 与模型 Key 不进沙盒 |
| **沙盒权限** | 非 root（`user`，UID/GID `1000:1000`） | 业务代码、DSH、命令与文件操作均以 `user` 运行；envd 安装访问令牌并设默认用户为 `user`；备份进程以 root 运行 |
| **沙盒底座** | CubeSandbox `v0.9.0+` 混合部署 | K8s 跑无状态控制面（`cubeNode.enabled=false`）；物理机/VM 跑计算节点（本地 XFS `/data/cubelet`）；关闭 Cubestor 与 JuiceFS |
| **数据库** | 现有 HA **PostgreSQL 15**（1.2ms） | 不用 MySQL 5.7（迁移脚本依赖 MySQL 8.0.4+ 的 `JSON_TABLE`，见 [20260916120000_snapshot_rootfs_artifact.sql](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/pkgs/cubedb/migrate/migrations/mysql/20260916120000_snapshot_rootfs_artifact.sql#L25)）；分 `cube_mvp` 与 `aresclaw` 两库 |
| **缓存与锁** | 现有 Redis 哨兵（仅底座用） | 业务层零 Redis，只连 PG 15（短事务 CAS 租约 + 30s 只读路由缓存） |
| **对象存储** | 现有内网共享 S3 | 禁用 Helm 内置 MinIO |
| **计算节点** | 48C / 380G，`x86_64` | 1~2 TB 本地 XFS；`interactive` 与 `sdk-batch` 双池 |
| **业务层** | 3 实例无状态网关 + 独立 `restic-proxy` | 网关承载 OAuth、生命周期、WS 反代；`restic-proxy` 单独部署承载备份流量 |
| **对外 API** | 一期仅 Web BFF + `/v1/agent/*` | `/e2b/*` 兼容层需代理 envd 流式协议并注入令牌，延后到二期 |

```mermaid
flowchart TB
    subgraph Users["接入层 (企业内网)"]
        Web["员工浏览器"]
        Biz["业务系统 (/v1/agent)"]
    end

    subgraph K8S["K8s 控制面 (NetworkPolicy 隔离)"]
        Ingress["Ingress / Nginx (WS, 3600s)"]
        GW["业务网关 x3 (OAuth2 / 生命周期 / 反代)"]
        RP["restic-proxy x2 (append-only, epoch 校验)"]
        CubeAPI["cube-api (ClusterIP + API Key)"]
        CubeProxy["cube-proxy (ClusterIP, 无 Ingress)"]
        CubeMaster["cube-master (LB 限源)"]
        CubeOps["cube-ops (LB 限源, 仅运维)"]
    end

    subgraph Infra["公司现有基础设施"]
        PG["HA PostgreSQL 15"]
        Redis["Redis 哨兵 (仅底座)"]
        S3["内网共享 S3"]
        LLM["内网模型网关"]
    end

    subgraph Nodes["48C/380G 计算池 (本地 XFS)"]
        PoolA["interactive 池 (dsh-interactive)"]
        PoolB["sdk-batch 池 (dsh-sdk)"]
    end

    Web --> Ingress
    Biz --> Ingress
    Ingress --> GW
    GW -->|"CAS 租约 / 路由 / 配额"| PG
    GW -->|"API Key"| CubeAPI
    GW -->|"traffic token + envd token"| CubeProxy
    RP -->|"主凭据 (仅代理持有)"| S3
    RP -->|"epoch / 快照 ID"| PG
    CubeAPI --> CubeMaster
    CubeOps --> CubeMaster
    CubeMaster --> PG
    CubeMaster --> Redis
    CubeProxy --> Redis
    CubeMaster -->|"gRPC 9999"| PoolA
    CubeMaster -->|"gRPC 9999"| PoolB
    CubeProxy -->|"20000-29999 (仅 cube-proxy 可达)"| PoolA
    CubeProxy -->|"20000-29999 (仅 cube-proxy 可达)"| PoolB
    PoolA -->|"allowOut: restic 备份"| RP
    PoolA -->|"allowOut: 预签名直传"| S3
    PoolB -->|"allowOut: 预签名直传"| S3
    PoolA -->|"allowOut + 每沙盒令牌"| LLM
    PoolB -->|"allowOut + 每沙盒令牌"| LLM
```

---

## 2. 安全边界

### 2.1 黑盒能力边界（仅 4 项）

| 对外能力 | 约束 |
| :--- | :--- |
| **生命周期** | 创建（默认执行完即毁）/ 暂停 / 唤醒 / 销毁 |
| **命令执行** | 同步 / 后台 / 流式；网关强制 `user`，外部传入 `root` 一律改写 |
| **文件读写** | 读 / 写 / 列目录 / 删除；网关强制 `user` |
| **受控端口** | 校验归属后仅放行白名单端口（如 DSH Web `:3081`） |

> 不对外：模板管理、快照/克隆/分叉/回滚、Volume、出网规则修改、所有底座管理端口。

### 2.2 管理面访问控制（P0）

1. **CubeAPI 鉴权**：不设 `CUBE_API_KEY` 与 `AUTH_CALLBACK_URL` 时所有请求放行（[authentication.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/docs/guide/authentication.md#L18)）。必须通过 `controlPlane.api.env` 设置 `CUBE_API_KEY`，仅业务网关持有。
2. **K8s NetworkPolicy**：`cube-api:3000`、`cube-proxy` 仅允许业务网关 Pod 访问；`restic-proxy` 仅允许计算节点网段访问。
3. **CubeMaster / CubeOps 限源**：Chart 渲染的 CubeMaster 配置为 `auth.enable: false`（[conf.yaml](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/deploy/kubernetes/chart/files/cube-master/conf.yaml#L53-L54)）。`cube-master:8089` 与 `cube-ops:3010` 的 LoadBalancer 必须用安全组或 Service 来源限制，只放行计算节点网段与 K8s Pod 网段。
4. **计算节点防火墙**：映射端口不经 CubeProxy 校验即可直连（[values.yaml](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/deploy/kubernetes/chart/values.yaml#L498-L503)）。节点上 `20000-29999` 仅放行 cube-proxy Pod 网段，`9999` 仅放行 cube-master，`8890` 仅放行 cube-ops。
5. **流量令牌**：创建沙盒时设 `network.allowPublicTraffic: false`（[models/mod.rs](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/CubeAPI/src/models/mod.rs#L56)），网关访问 CubeProxy 时携带 traffic token。CubeProxy 默认自签证书，网关需信任该证书或走 80 端口。

### 2.3 沙盒内权限隔离（P0）

1. **问题**：CubeAPI 未实现 `secure`（[sandboxes.rs](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/CubeAPI/src/services/sandboxes.rs#L2741) 写死 `secure: None`）。envd 未安装令牌时不做令牌校验，默认用户为 `root`，可通过 `--user root:` 选择 root（[cube-envd-api.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/cube-envd/doc/cube-envd-api.md#L35-L51)）。
2. **修法**：`Sandbox.create` 返回后、启动任何用户进程之前，网关立即调用 envd `POST /init`（[cube-envd-api.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/cube-envd/doc/cube-envd-api.md#L106-L139)）：
   ```json
   { "accessToken": "<每沙盒随机 32 字节>", "defaultUser": "user", "defaultWorkdir": "/home/user/workspace" }
   ```
   令牌加密存入 PG `workspaces.envd_token_enc`；之后所有 envd 调用都带 `X-Access-Token`。网关只在内部运维动作（启动备份进程、恢复）中使用 root。
3. **镜像加固**：固定 `user`（`1000:1000`），不装 `sudo`，清除提权 `setuid` 位；用户进程以 `setpriv --no-new-privs` 启动。
4. **纵深防御**：备份凭据即使泄露，也只能经 `restic-proxy` 写本空间、不能删除（见 4.3）。

### 2.4 出网白名单与模型网关鉴权

1. **默认封禁私网段**：默认模板写死 `denyOut` 包含 `10.0.0.0/8`、`100.64.0.0/10`、`172.16.0.0/12`、`192.168.0.0/18`（[conf.yaml](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/deploy/kubernetes/chart/files/cube-master/conf.yaml#L76)）。创建时必须注入：
   ```json
   {
     "allow_internet_access": false,
     "network": {
       "allowPublicTraffic": false,
       "allowOut": [
         "llm.internal.example:443:tcp",
         "restic-proxy.internal.example:443:tcp",
         "s3.internal.example:9000:tcp",
         "mirror.internal.example:443:tcp"
       ]
     }
   }
   ```
2. **用域名而非 IP**：拒绝所有出网时 `allowOut` 支持域名与 `域名:端口:协议`（[models/mod.rs](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/CubeAPI/src/models/mod.rs#L58-L69)），可避免内网服务 IP 变更导致失效。新装集群默认开启 DNS 服务器 IP 校验，需确保内网 DNS 的 `<resolver>:53:udp` 获得授权（[network-policy.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/docs/guide/network-policy.md#L858)）。
3. **模型网关鉴权（二选一）**：
   - **首选**：网关为每个沙盒签发短期模型令牌（绑定用户、配额，沙盒销毁即吊销），注入沙盒环境变量；令牌泄露影响限于本人短期配额。
   - **备选**：CubeEgress 注入 `Authorization`（真实凭据不进沙盒），要求 HTTPS 且沙盒信任 CubeEgress CA（[security-proxy.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/docs/guide/security-proxy.md#L222-L290)）。

---

## 3. 模板、双池与生命周期

### 3.1 基础镜像与动态扩容

1. **镜像**：Node 24 + 原生 DSH + 预热 `NODE_COMPILE_CACHE` + `envd` + `restic` + 常用工具（`git`/`curl`/`python3`/`build-essential`/`ripgrep`/`uv`/`micromamba`/`zstd`）+ 内网 CA + `preStop` 兜底钩子；暴露端口 `49983`（envd）与 `3081`（DSH Web）。用户装包走 `uv`/`pip`/`pnpm`/`micromamba`。
2. **扩容前提**（[dynamic-cpu-memory-resize.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/docs/guide/dynamic-cpu-memory-resize.md#L7-L32)）：仅向上扩、仅 `x86_64`；模板按 `cpu=1000`、`memory=2048` 构建，并声明 `maxCpu=8000`、`maxMemory=8192`（CPU 按 1000 毫核、内存按 128 MiB 步进）；`rootfsSize` 创建时直接扩，无需模板上限。

### 3.2 双池路由

- 每个模板最多一个别名，一个别名只属于一个模板（[template-aliases.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/docs/guide/template-aliases.md)），因此**用同一镜像构建 2 个模板**：
  - `dsh-interactive`：`tpl create-from-image ... --node <interactive 节点>`；
  - `dsh-sdk`：`tpl create-from-image ... --node <sdk-batch 节点>`；
  - 依靠调度器的 `template_locality` 过滤实现池隔离；带 `--node` 范围的模板不会自动同步到新节点，扩容时执行 `tpl redo --template-id <id> --node <新节点>`（[cli-tools.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/docs/guide/cli-tools.md#L46-L54)）。
- **备选**：创建时传 `distributionScope: [节点ID...]`，CubeMaster 会将其转为调度约束（[util.go](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/CubeMaster/pkg/service/sandbox/util.go#L76-L85)）。

### 3.3 三个开关与四种模式

| 开关 | 默认值 | 含义 |
| :--- | :--- | :--- |
| `ephemeral` | `true` | 任务/回合结束立即销毁 |
| `idle_policy` | `kill` | `none` 不暂停 / `pause` 空闲 15 分钟暂停、过夜 12~24h 销毁 / `kill` 空闲 30 分钟刷盘后销毁 |
| `backup_enabled` | 见下表 | 工作区 `restic` 备份；关闭时零进程、零 S3 写入、零凭据 |
| `session_persist` | `true` | 保存会话原文；批量 SDK 设为 `false` 则零 S3 写入 |

| 模式 | `ephemeral` | `idle_policy` | `backup_enabled` 默认 | 底层兜底参数 |
| :--- | :---: | :---: | :---: | :--- |
| `ephemeral`（默认） | `true` | `kill` | `false` | `timeout=300`、`onTimeout="kill"`，运行中由网关续期 |
| `standalone` | `false` | `none` | `true` | `timeout=86400`（网关维护最长保护时限），`onTimeout="kill"` |
| `pause` | `false` | `pause` | `true` | `timeout=86400`，网关 15 分钟主动 `pause` |
| `kill` | `false` | `kill` | `true` | `timeout=2100`，网关 30 分钟刷盘后销毁 |

**开关组合约束**：
- `idle_policy=kill` 且 `backup_enabled=false`：销毁即丢数据，界面必须二次确认。
- `idle_policy=pause` 且 `backup_enabled=false`：节点资源不足时 `connect` 返回 409，只能排队重试，不能换节点恢复。
- 非 `ephemeral` 模式默认开启备份。

**热互转**：创建后不能修改 `onTimeout`，但可随时调用 `set_timeout` / `pause` / `connect` / `DELETE`（[routes.rs](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/CubeAPI/src/routes.rs#L98-L155)）。底层统一 `onTimeout="kill"` 作为兜底；模式切换由网关修改 PG 字段并调用对应接口（必要时经 envd 以 root 启停备份进程），不重启沙盒、不换 ID。

### 3.4 运行期行为

1. **长任务续期**：空闲计时只统计转发到映射端口的入站流量，出站请求的回包（包括 LLM 流式返回）不续期（[lifecycle.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/docs/guide/lifecycle.md#L173-L174)）。任务运行期间网关每 60 秒调用 `POST /sandboxes/{id}/timeout` 续期，任务结束后恢复原策略。
2. **活跃度写入**：网关内存聚合，每 60 秒批量更新 `last_active_at`。
3. **暂停被拒**：存在活跃 `exec` 会话时 `pause` 会被拒绝（[lifecycle.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/docs/guide/lifecycle.md#L76)），网关下一轮重试，不标记失败。
4. **断连重连**：`pause` 与网关滚动发布都会断开 WS；网关发布采用优雅下线（停止接新连接、等待存量连接迁移），前端自动重连。
5. **令牌续期**：暂停唤醒后，备份进程与模型令牌按需向网关刷新。

### 3.5 DSH 升级策略

1. 新版本先构建新模板，在灰度空间验证 `~/.dsh` 向前兼容后再迁移别名。
2. 别名迁移只影响之后新建的沙盒；已运行或 `paused` 的沙盒保持旧版本，直到自然销毁。
3. `workspaces.template_id` 记录当前沙盒使用的模板，回滚时把别名移回旧模板。

---

## 4. S3 路径、备份与恢复

### 4.1 沙盒内路径

| 路径 | 属主 | 内容 | 备份范围 |
| :--- | :--- | :--- | :--- |
| `/home/user/.dsh/` | `user` `0700` | DSH 配置、会话、个人插件（`profiles/` 含插件依赖） | 全量（`profiles/` 不做任何排除） |
| `/home/user/workspace/` | `user` `0700` | 用户代码与工作文件 | 排除依赖与缓存 |
| `/tmp/restic-cache/` | `root` `0700` | restic 本地缓存 | 不备份 |
| `/etc/aresclaw/restic.exclude` | `root` `0644` | 排除清单 | 不备份 |
| `/usr/local/bin/ac-backupd` | `root` `0700` | 备份守护进程 | 不备份 |

### 4.2 S3 路径

| S3 路径 | 内容 | 写入方式 |
| :--- | :--- | :--- |
| `cube-artifacts/` | 底座模板与组件 | 仅底座控制面 |
| `users/{user_id}/profile/` | 个人设置与插件（`~/.dsh/profiles/` 等） | 所有模式启动时拉回；插件或设置变更后由网关签发预签名 URL 回传 |
| `users/{user_id}/workspaces/{workspace_id}/` | 工作区 `/home/user` 唯一 restic 仓库 | 仅 `backup_enabled=true`，经 `restic-proxy` 写入 |
| `users/{user_id}/sessions/{session_id}/` | 会话原文 | `session_persist=true` 时，回合结束、销毁前由网关签发预签名 PUT 直传 |
| `users/{user_id}/artifacts/{session_id}/` | 输入附件与输出产物 | 预签名直传直下，免启沙盒 |

### 4.3 restic 规则

1. **密钥**：全集群一个固定 `RESTIC_PASSWORD`（K8s Secret）。
2. **传输（首选 `rest:` 经 `restic-proxy`）**：
   - 沙盒内 `restic` 使用 `rest:https://epoch-{E}:{JWT}@restic-proxy.internal.example/{workspace_id}/`，不持有任何 S3 凭据；
   - 代理每个请求校验 `epoch == workspaces.lease_epoch`，不一致返回 409；
   - **append-only**：允许读、写新对象，`DELETE` 只允许 `locks/*`，其余一律拒绝；
   - 代理在转发快照写入时直接记录快照 ID 到 `workspaces.last_snapshot_id`，无需沙盒上报；
   - 独立部署、流式转发不缓冲，与 WS 网关分离，按早高峰恢复并发评估带宽。
3. **备选（STS 直传）**：内网 S3 `AssumeRole` 下发仅限本空间前缀的短期凭据；每次备份成功后由网关校验 `epoch` 并写入 `last_snapshot_id`；恢复严格使用 `last_snapshot_id`，不用 `latest`。
4. **仓库初始化**：开启 `backup_enabled` 时由网关预先 `restic init` 并置 `repo_initialized=true`。恢复流程只执行 `restore`，绝不 `init`，避免网络抖动被误判为仓库不存在。
5. **排除清单**（只作用于 `/home/user/workspace/` 与家目录缓存）：`/home/user/.cache/`、`/home/user/.npm/`、`/home/user/.pnpm-store/`、`/home/user/.local/share/uv/`、`/home/user/workspace/**/node_modules/`、`/home/user/workspace/**/.venv/`、`/home/user/workspace/**/__pycache__/`、`/home/user/workspace/**/target/`、`/home/user/workspace/**/dist/`；`--exclude-larger-than 100M` 跳过的文件需在界面和日志中告警。
6. **同步节奏**：30~60 秒防抖 + 每轮对话结束、`pause`/`kill` 前强制刷盘；`preStop` 与 `SIGTERM` 共享 5 秒预算（[template-from-image.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/docs/guide/tutorials/template-from-image.md#L129)），只作兜底。
7. **离线 GC**：不在沙盒内 `forget --prune`；凌晨由运维任务用独立凭据，对 `sandbox_state='terminated'` 的空间串行执行 `restic forget --keep-last 20 --keep-hourly 24 --keep-daily 7 --prune`。免沙盒读单文件用 `restic dump {last_snapshot_id} {路径}`。
8. **25 GB 边界**：不可拆分的 25 GB 级工作区全量恢复需 1~4 分钟；要求秒开的此类空间改用内网 NFS/NAS（`nfs` Volume）或 JuiceFS Volume。

### 4.4 恢复流程

**判定**：`running` 直连；`paused` 先 `connect`，成功则复用本地盘；唤醒失败或已销毁则新建恢复。

**5 步**（不长时间持锁）：
1. **抢占租约（短事务）**：
   ```sql
   UPDATE workspaces
      SET sandbox_state = 'restoring',
          lease_epoch = lease_epoch + 1,
          restore_deadline = NOW() + INTERVAL '5 minutes',
          updated_at = NOW()
    WHERE workspace_id = $1
      AND (sandbox_state = 'terminated'
           OR (sandbox_state = 'paused' AND $2 = TRUE)          -- $2: 唤醒已失败
           OR (sandbox_state = 'restoring' AND restore_deadline < NOW()))
   RETURNING lease_epoch;
   ```
   未返回行说明其他实例正在恢复，当前请求等待并轮询状态。
2. **创建沙盒**：按池选择模板，注入白名单与 `allowPublicTraffic: false`。
3. **初始化与恢复**：立即 `/init` 安装 envd 令牌；拉回 `profile/`；`backup_enabled=true` 时按 `last_snapshot_id` 执行 `restic restore`（并发限流池），否则若续聊仅拉回对应会话。
4. **启动进程**：以 `user` 启动 DSH，以 root 启动备份进程（携带新 `epoch`）。
5. **提交**：带 `lease_epoch` 条件更新为 `running` 并写入 `sandbox_id`；条件不满足说明租约已被接管，立即销毁本沙盒。

```mermaid
sequenceDiagram
    actor User as 用户
    participant GW as 业务网关
    participant PG as PG 15
    participant Cube as CubeAPI
    participant SB as 新沙盒
    participant RP as restic-proxy

    User->>GW: 进入空间或会话
    GW->>PG: 1. 短事务 CAS: restoring, epoch+1, deadline
    GW->>Cube: 2. 创建沙盒 (白名单, allowPublicTraffic=false)
    Cube-->>GW: sandbox_id
    GW->>SB: 3a. envd /init (accessToken, defaultUser=user)
    GW->>SB: 3b. 拉回 profile, 按 last_snapshot_id 恢复
    SB->>RP: restic restore (携带新 epoch)
    RP-->>SB: 数据流
    Note over GW,SB: 恢复失败: 立即销毁沙盒, 不启动备份
    GW->>SB: 4. 以 user 启动 DSH, 以 root 启动备份
    GW->>PG: 5. 按 epoch 条件提交 running
    GW-->>User: 转发流量
```

**3 条底线**：
1. 恢复不放进 `postStart`（10 秒硬超时，[template-from-image.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/docs/guide/tutorials/template-from-image.md#L128)）。
2. 全集群并发恢复限制 10~15 路。
3. 恢复失败立即销毁沙盒，绝不在空目录上启动备份。

---

## 5. 业务层与部署配置

### 5.1 PostgreSQL 15

```sql
CREATE USER cube WITH PASSWORD '<STRONG_PASSWORD_CUBE>';
CREATE DATABASE cube_mvp OWNER cube;
CREATE USER aresclaw WITH PASSWORD '<STRONG_PASSWORD_ARESCLAW>';
CREATE DATABASE aresclaw OWNER aresclaw;
```

`aresclaw` 库（每实例连接池上限 20；所有 I/O 不在事务内进行）：

```sql
CREATE TABLE workspaces (
    workspace_id      TEXT PRIMARY KEY,
    owner_sub         TEXT NOT NULL,
    name              TEXT NOT NULL,
    ephemeral         BOOLEAN NOT NULL DEFAULT TRUE,
    idle_policy       TEXT NOT NULL DEFAULT 'kill' CHECK (idle_policy IN ('none', 'pause', 'kill')),
    backup_enabled    BOOLEAN NOT NULL DEFAULT FALSE,
    session_persist   BOOLEAN NOT NULL DEFAULT TRUE,
    repo_initialized  BOOLEAN NOT NULL DEFAULT FALSE,
    template_id       TEXT,
    sandbox_id        TEXT,
    sandbox_state     TEXT NOT NULL DEFAULT 'terminated'
                      CHECK (sandbox_state IN ('running', 'pausing', 'paused', 'restoring', 'terminated')),
    envd_token_enc    TEXT,
    traffic_token_enc TEXT,
    dsh_cookie_enc    TEXT,
    upstream_host     TEXT,
    pool_label        TEXT NOT NULL DEFAULT 'interactive',
    lease_epoch       BIGINT NOT NULL DEFAULT 0,
    restore_deadline  TIMESTAMPTZ,
    last_snapshot_id  TEXT,
    last_active_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    paused_at         TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_ws_owner ON workspaces (owner_sub, updated_at DESC);
CREATE UNIQUE INDEX idx_ws_sandbox ON workspaces (sandbox_id) WHERE sandbox_id IS NOT NULL;
CREATE INDEX idx_ws_reclaim ON workspaces (sandbox_state, idle_policy, last_active_at);

CREATE TABLE sandbox_runs (
    sandbox_id      TEXT PRIMARY KEY,
    principal_type  TEXT NOT NULL CHECK (principal_type IN ('human', 'sdk_client')),
    principal_id    TEXT NOT NULL,
    workspace_id    TEXT,
    pool_label      TEXT NOT NULL,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at        TIMESTAMPTZ,
    end_reason      TEXT
);
CREATE INDEX idx_runs_active ON sandbox_runs (principal_type, principal_id) WHERE ended_at IS NULL;

CREATE TABLE tenant_quotas (
    principal_type         TEXT NOT NULL CHECK (principal_type IN ('human', 'sdk_client')),
    principal_id           TEXT NOT NULL,
    max_running_sandboxes  INT NOT NULL,
    max_cpu_mcpu           INT NOT NULL DEFAULT 4000,
    max_mem_mb             INT NOT NULL DEFAULT 4096,
    PRIMARY KEY (principal_type, principal_id)
);
```

### 5.2 CubeSandbox Helm `values.yaml`（已对照 Chart 校验）

```yaml
# placement.controlPlane.nodeSelector 已有默认值，只需给控制面节点打
# cube.tencent.com/cube-control=true 标签

cubeNode:
  enabled: false
cubeCubestor:
  enabled: false
volumeJuicefs:
  enabled: false

database:
  driver: postgres
postgres:
  host: "<ha-pg15-host>"
  port: 5432
  database: "cube_mvp"
  user: "cube"
  password: "<STRONG_PASSWORD_CUBE>"

redis:
  host: ""
  masterName: "mymaster"
  sentinelNodes: "10.x.x.11:26379,10.x.x.12:26379,10.x.x.13:26379"
  sentinelPassword: ""
  password: "<REDIS_DATA_PASSWORD>"
  db: 0

minio:
  enabled: false

controlPlane:
  artifactStore:
    s3Backed: true
    s3AddressingStyle: "path"
  master:
    replicas: 2
    persistence:
      enabled: false
    service: { type: LoadBalancer, port: 8089 }   # 必须用安全组/来源限制，只放行计算节点与 Pod 网段
  templateCenter:
    replicas: 2
    colocateWithMaster: false
  api:
    replicas: 2
    sandboxDomain: "sandbox.internal"
    service: { type: ClusterIP, port: 3000 }
    env:
      - name: CUBE_API_KEY
        valueFrom:
          secretKeyRef: { name: cube-api-key, key: key }

cubeOps:
  enabled: true
  replicas: 2
  defaultPausedReleaseRatio: "1"
  service: { type: LoadBalancer, port: 3010 }     # 同样限制来源
  s3:
    bucket: "cube-ops"         # 不继承 volumeS3.bucket；无建桶权限时预建并设 createBucket=false
    pathStyle: true
    createBucket: true

cubeProxy:
  enabled: true
  domain: "sandbox.internal"
  service: { type: ClusterIP }
  ingress:
    enabled: false             # Chart 默认为 true，必须显式关闭

volumeS3:
  endpoint: "http://<intranet-s3>:9000"
  accessKeyId: "<S3_AK>"
  secretAccessKey: "<S3_SK>"
  bucket: "cube-volumes"
  region: "us-east-1"
  extraOpts: "-ouse_path_request_style"
```

- **生命周期事件**：Chart 渲染的 CubeMaster 配置没有 `webhooks` 段。一期由网关每 30 秒调用 `GET /sandboxes` 对账（覆盖崩溃、超时销毁等状态变化）；如需 Webhook，需 fork `files/cube-master/conf.yaml` 自行加入 `webhooks` 块（[webhooks.md](https://github.com/TencentCloud/CubeSandbox/blob/v0.9.1-rc1/docs/guide/webhooks.md#L48-L63)）。
- **`cubeProxy.configureClusterDNS`**：需要修改 `kube-system/coredns` 的权限；无权限时设为 `false` 并自行配置 `*.sandbox.internal` 解析。
- **计算节点前提**：`/data/cubelet` 为 XFS（1~2 TB）、非 Snap Docker、内核 `>= 5.4` + KVM/PVM、NTP 偏差 `< 15s`；网段不与 K8s 及内网重叠；防火墙规则见 2.2 第 4 条。
- **Ingress / Nginx**：WS `Upgrade`、`proxy_read_timeout 3600s`、`proxy_buffering off`。

---

## 6. 容量、防线与验收

**容量（按 4 倍 CPU 超卖、约 1.3 倍内存超卖，可用 44C/340G）**：

| 规格 | 单机同时运行 | 首批 3 台 |
| :--- | :--- | :--- |
| **1C/2G**（模板基线，推荐默认） | 约 150~190 个 | 支撑约 3,000~5,000 人 |
| **2C/2G**（按需扩容） | 约 96 个（受 `mcpu_limit=192000` 限制） | 支撑约 2,000~3,000 人 |

> 若需单机运行 150 个 2C 沙盒，`mcpu_limit` 需约 `300000`（约 6 倍超卖），上线前按实际 CPU 负载压测确认。1 TB / 2 TB 数据盘约可保留 450~550 / 900~1,100 个 `paused` 沙盒。

| 参数（WebUI `:12088` 可热改） | `interactive` 池 | `sdk-batch` 池 |
| :--- | :---: | :---: |
| `mcpu_limit` | `192000` | `240000` |
| `mem_limit` | `"500G"` | `"520G"` |
| `mvm_limit` | `400`（开 pause）/ `200`（纯 kill） | `250` |
| `creation_concurrent_num` | `15` | `20` |
| `paused_resource_release_ratio` | `1.0`（Helm 已预设） | 不适用（该池不暂停） |
| `disk_usage_max_percent` | `80` | `80` |

**三道防线**：① 网关按人、按 SDK 应用限额；② 双模板分池隔离；③ 单机配额、并发创建限流、磁盘水位、CubeAPI 读写分离限流。

**上线验收（8 项）**：
1. **envd 提权封堵**：沙盒内以 `user` 调用 `localhost:49983`（含 `--user root:`）必须返回 401；无法读取备份进程环境变量。
2. **管理面封堵**：集群内非网关 Pod 访问 `cube-api`/`cube-proxy` 被拒；内网普通机器访问 `cube-master:8089`、`cube-ops:3010` 及计算节点 `20000-29999` 被拒。
3. **出网白名单**：沙盒可访问模型网关、`restic-proxy`、S3、内部镜像源，其余内网地址不可达。
4. **长任务续期**：持续 15 分钟仅出站的 Agent 任务不被空闲超时销毁。
5. **开关热互转**：`ephemeral → standalone → pause（暂停唤醒）→ kill（销毁重建）`，前三步 `sandbox_id` 不变，最后一步换节点后数据、文件属主（`1000:1000`）与个人插件（含依赖）完整。
6. **断电恢复**：节点断电后在新节点按 `last_snapshot_id` 恢复，校验耗时与 RPO。
7. **防脑裂与失败清理**：旧节点恢复网络后其写入被 `restic-proxy` 以 409 拒绝；restic 锁可正常删除；模拟恢复失败时空沙盒被立即销毁。
8. **双池隔离压测**：`sdk-batch` 池 200 并发 `ephemeral` 任务期间，`interactive` 池对话不受影响；网关滚动发布期间前端自动重连。
