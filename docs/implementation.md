# 网关架构与运行机制

本文按一次用户请求说明如何判断沙盒的状态。标识、业务模板、配额和存储路径见[业务模型](business-domain-model.md)。接口的鉴权和参数见[接口目录](api/README.md)。

## 运行模式

| `ARES_MODE` | 执行位置 | 适用范围 |
| --- | --- | --- |
| `local`（默认） | 开发机进程，使用本地 Bridge | 调试门户、DSH 和任务 API。默认使用 SQLite 和本地文件，不能验证微虚机隔离 |
| `cubesandbox` | 网关通过 Cube API 分配 VM，经 CubeProxy 访问 envd 和 DSH | [内网部署](../deploy/intranet/FROM-GIT.md)。多沙盒策略需要 `ARES_WORKSPACE_POLICIES=1` 和 `ARES_STATE_KEY` |
| `aliyun-e2b` | 阿里云 E2B 适配器 | 已有 E2B 环境的兼容运行方式，使用独立云端模板和出网配置 |

三种模式都要配置账号来源。只有本机开发模式可回退到内置开发账号。`ARES_DATABASE_URL` 选择 PostgreSQL，`ARES_STORAGE_MODE=s3` 选择对象存储。仅切换运行时不会自动启用它们。具体默认值由 [config.ts](../src/config.ts) 和 [启动入口](../src/index.ts) 决定。

## 组件职责

| 位置 | 职责 | 代码入口 |
| --- | --- | --- |
| 网关 | Fastify 注册门户、认证、管理和 SDK 路由，处理 HTTP 与 WebSocket 升级 | [服务入口](../src/server/app.ts) · [鉴权与上下文](../src/server/context.ts) |
| 沙盒调度 | 核对归属与配额，决定是否复用、暂停或重建。管理操作也经过同一套生命周期逻辑 | [沙盒池](../src/runtime/pool.ts) · [工作区管理](../src/runtime/workspace-manager.ts) · [后台治理](../src/runtime/governance-loop.ts) |
| CubeSandbox | 提供实例的创建、连接、暂停、续期、销毁和原生状态查询。envd 负责来宾中的受控启动和文件操作 | [Cube 适配器](../src/runtime/cubesandbox.ts) · [来宾控制](../src/runtime/envd-control.ts) |
| 来宾 DSH | 原版 Web、对话上下文、模型选择、工具、Skill 和插件在同一台 VM 中运行。内网模板通过 `ARES_DSH_PLUGIN_MODE=1` 让企业插件接管模型配置 | [模板](../deploy/intranet/template/README.md) · [DSH 调用](../src/proxy/dsh-client.ts) |
| SDK 任务 | 校验客户端、任务排队与去重、执行、计划调度、会话和产物查询 | [入口](../src/agent/http.ts) · [执行器](../src/agent/worker.ts) · [任务存储](../src/agent/tasks.ts) |
| 归档 | 业务网关保存 DSH 分片和清单，独立代理处理来宾 Restic 仓库 | [归档流程](../src/runtime/checkpoint.ts) · [备份代理](../src/backup-proxy/proxy.ts) |

网关通过 `PoolLifecycleObserver` 记录治理统计。`listActiveSnapshots()` 只列出当前进程持有的句柄，全局状态需结合 PG 和 Cube 原生列表判断。启动入口把当前运行时注册为 `default`，注册表本身不提供跨集群调度。

## 从门户进入指定沙盒

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant G as 任一网关副本
    participant P as Redis / 业务 PG
    participant C as CubeSandbox
    participant D as 沙盒内 DSH
    B->>G: 登录并选择逻辑沙盒
    G->>P: 校验账号与归属，定位运行绑定
    alt 实例运行中
        G->>D: 通过 CubeProxy 复用原进程
    else 原实例已暂停
        G->>C: connect 原实例
        G->>D: 检查 DSH 连接
    else 首次分配或确认需要重建
        G->>C: 领取匹配的热备或创建 VM
        opt 有可恢复的数据
            G->>C: 在来宾中恢复快照或导入归档
        end
        G->>D: 启动 DSH
    end
    opt 需要建立或更新 DSH Web 登录态
        G->>D: 访问启动地址，OAuth 登录携带 w3-sso
        D-->>G: DSH 会话 Cookie
    end
    B->>G: 打开页面或继续原对话
    G->>D: 转发 HTTP 或 WebSocket
```

- **网页身份**。`ARES_WEB_OAUTH_*` 配置网页登录，回调路径为 `/_ac/oauth/callback`。授权码流程按 `issuer` 与 `sub` 显式映射已有账号。启用跨副本登录时使用 HTTPS，各副本共享 `ARES_STATE_KEY`。密码会话可通过数据库恢复，OAuth 会话涉及加密 Cookie 及刷新、撤销状态。[登录实现](../src/auth/web-oauth.ts)和[会话存储](../src/auth/sessions.ts)分别处理这两部分。
- **DSH 身份**。网页使用 OAuth 授权时，网关在[建立 DSH Web 会话](../src/proxy/dsh-client.ts)时用 `Cookie: w3-sso=<access_token>` 把令牌交给插件。网关过滤返回的同名 Cookie，后续使用 DSH 自己的会话凭据。一次 Web 登录可以创建多条 DSH 对话，`session_id` 是对话标识。
- **业务系统**。`/v1/agent/*` 和 `/v1/artifacts/*` 使用独立客户端授权。个人任务传 `workspace_id`，续聊再带 `session_id`。网页原生连接用 WebSocket，SDK 任务可请求 SSE。文件导出和会话产物有不同的授权及存储路径，见 [SDK 示例](../sdk/SANDBOX.md)。
- **管理操作**。`/_ac/admin/*` 使用 `ARES_ADMIN_TOKEN` 对应的 Bearer 凭据。未配置时返回 404。企业插件、SDK 客户端与管理令牌分别配置。

### 请求换副本时

运行中的请求可通过[路由协调器](../src/runtime/route-cache.ts)读取加密缓存，未命中时根据 PG 的归属、实例 ID 和密封绑定解析连接。新请求能直连同一实例，无须由上个副本中转。已建立的 WebSocket 随连接所在副本断开，客户端需要重连并核对会话状态。不要自动重放可能已执行的工具调用。

创建、暂停、同步、销毁等状态变更使用按逻辑沙盒获取的短期租约。`ARES_TRANSITION_LOCK_MS` 默认 30000 毫秒，执行中续期，正常完成后释放。异常中断可能需要等待租约失效。后台治理另行选主，配置 Redis 时结合 PG 保护，Redis 连接异常可走 PG 降级路径。没有配置 Redis 时，各副本都可能启动治理扫描。生产副本需按[生产清单](../deploy/intranet/production/README.md)配置共享服务。

## 会话、定时任务与恢复

| 操作 | 数据来源与边界 |
| --- | --- |
| 门户查已归档历史 | 读取网关清单和索引，最新对话可能尚未同步。SDK 原生会话查询可触发唤醒 |
| 原生 DSH 计划 | 网关保存并检查最近到期时间，提前唤醒目标沙盒，由 DSH 在原会话执行。需要能恢复相应会话 |
| SDK 计划 | `ac_schedules` 持有计划，调度生成 `ac_runs`。个人任务遵循沙盒策略，批处理使用临时环境，结果和指定产物独立保存 |
| 原生暂停与连接 | 确认实例身份并连接原 VM，通常沿用原 DSH 进程。暂停本身不能替代持久备份 |
| 销毁后重建 | 根据业务策略和最近成功快照恢复。未同步的修改、运行中进程、临时目录和系统级安装没有恢复保证 |

**有两条 Restic 路径。** 开启工作区策略并配置 `ARES_RESTIC_PROXY_URL` 时，来宾的 `ac-backupd` 直接备份项目与 DSH 目录，代理核验账号、工作区和代次并发布快照 ID。关闭工作区策略时，才可用 `ARES_RESTIC_BIN` 启用旧式网关侧归档。网关的会话索引、配置分片和 SDK 产物仍有各自的存储流程。[备份手册](../deploy/intranet/backup-proxy/README.md)列出了目录、权限、导出和恢复要求。

## 排查顺序

| 现象 | 先查什么 |
| --- | --- |
| 登录成功但打不开沙盒 | 核对 `workspace_id` 归属、子域名与 `ARES_PUBLIC_ORIGIN`，再查 `business_templates` 的启用记录和实际 Cube 模板。核对插件收到令牌的时机，日志不要输出令牌 |
| 另一副本返回 503 | 区分 `gateway-draining`、状态变更租约冲突、PG 连接和密封绑定解析故障。对照 `workspaces` 记录与 Cube 原生状态。控制面超时不足以确认旧实例已丢失 |
| 返回 429 | 区分运行配额和并发恢复上限，查看响应错误码和 `Retry-After`。创建数量上限与同时运行数量分开计算 |
| 备份很慢，或有目录却没有文件 | 核对代理能删除 `locks/*`，并在目标镜像检查普通文件的实际内容。Cube 的 OverlayFS 上目录和文件可能有不同设备号，不能依赖 `--one-file-system` 过滤挂载点 |
| 恢复后找不到文件 | 对照逻辑沙盒、`backup_enabled`、`last_snapshot_id` 及备份排除项。门户的 tar 下载接口不能读取 Restic 仓库。默认沙盒可用[单文件导出](../deploy/intranet/backup-proxy/README.md)核对快照，其他沙盒需核对相应仓库 |
| 主题或插件无法修改 | 先查模板的 `profile_persist`、`allow_skill_install` 和来宾配置目录权限。标准模板保护受管配置，需要个人设置时使用可写的开发者模板 |

### 计时和静态资源

`GET /_ac/api/state?ws=<workspace_id>` 返回当前副本记录的事件。`dsh-ready` 用于新建，`sandbox-resumed` 用于恢复。`elapsedMs` 各字段均为毫秒，按实际路径出现。`create` 或 `standby` 表示分配，`import` 表示导入或快照恢复，`dshWait` 表示等待 DSH 就绪，`connect` 和 `dshProbe` 常见于唤醒。`total` 只覆盖网关后端流程。测端到端体验时，单独记录浏览器可输入、发送、首字、完整回复的时间点。

`ARES_WEB_ASSETS` 可指向由 [prepare-web-assets.mjs](../scripts/prepare-web-assets.mjs) 采集的同模板静态资源。该脚本需要编译产物和已配置的云环境，会创建临时实例。切换默认模板后重新采集，核对 `assets.json` 中的模板标识与每个文件的 SHA-256。网关能直接响应路径匹配的已缓存资源。门户的 `/_ac/api/*` 路由会先处理清单请求，当前 `GET /_ac/api/web-assets` 返回 404，不能用它判断缓存是否生效。

## 阿里云 E2B 兼容环境

先运行 `node template/aliyun.mjs --check` 检查构建输入。创建模板需要阿里云 CLI 和 `SANDBOX_TEAM_ID`，命令为 `node template/aliyun.mjs`。在运行环境设置 `ARES_MODE=aliyun-e2b`、`E2B_API_KEY`、`E2B_TEMPLATE` 及账号、模型配置。`npm run build` 之后可用 `npm run verify:aliyun` 做云端验证，会消耗云资源。Cube 的工作区策略和来宾备份代理不适用于此模式。
