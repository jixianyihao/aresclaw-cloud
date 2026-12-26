# AresClaw Cloud 核心框架与管理面扩展指南

本文档面向后续在网关上持续扩展**企业管理面功能**（运营大盘、策略配置、人工运维干预、审计、计费等）的研发同学，说明核心的 **沙盒分配、沙盒连接、状态机与扩展插槽** 分层边界。

---

## 一、四层模块化架构地图

```text
[Fastify 接入层 src/server/]
  ├── app.ts              (120 行：全局安全头、优雅排水、统一错处理、插件组装)
  ├── context.ts          (共享会话解析、领域错误映射 writeDomainError)
  └── routes/
        ├── health.ts     (/_ac/health、/_ac/ready、静态资源)
        ├── auth.ts       (/_ac/login、/_ac/oauth/callback、/_ac/logout)
        ├── admin.ts      (/_ac/admin/*：统一 Bearer 鉴权 + JSON Schema 参数校验)
        ├── portal.ts     (/_ac/、/_ac/api/*：员工门户与工作区控制)
        └── proxy.ts      (/v1/agent/*、原生 DSH 零拷贝 HTTP/WS 反向代理)

[核心连接代理层 src/proxy/]
  ├── reverse-proxy.ts    (256 连接池 Keep-Alive HTTP 代理 + 15s WS 握手防挂死 + 双向半关闭清理)
  ├── dsh-client.ts       (DSH Token 换 Cookie 鉴权、工作区绑定、RPC 封装)
  └── model-proxy.ts      (按沙盒签发短期模型凭据，真实 API Key 永不进沙盒)

[沙盒生命周期与调度核心 src/runtime/]
  ├── pool.ts             (纯沙盒状态机 + 面向管理面的控制面方法)
  ├── pool-types.ts       (领域类型 + PoolLifecycleObserver 观察者接口)
  ├── workspace-manager.ts(模板/策略解析、项目 CRUD、配额与归属权校验)
  ├── route-cache.ts      (Redis 30s 热路由缓存 + 跨副本直连 + DSH 握手合并)
  ├── governance-loop.ts  (Redis+PG 双选主、远程续期/空闲回收、闹钟唤醒、活跃刷盘、失联对账)
  ├── governance-observer.ts (外挂监听器：把状态/耗时/S3 记账同步写入 PG)
  ├── factory.ts          (ClusterRuntimeRegistry 多集群运行时注册表)
  ├── cubesandbox.ts      (CubeSandbox 底座编排：分配/连接/暂停/恢复/对账)
  ├── cube-api.ts         (CubeAPI 控制面 HTTP 客户端)
  ├── cube-relay.ts       (隔离 loopback envd 隧道 + /init 鉴权锁 + Keep-Alive 池)
  └── standby-pool.ts     (可配池大小的空白热备池，默认 1，支持横向扩至 N)

[治理与资产数据层 src/agent/]
  ├── governance-schema.ts (006 表 DDL、内置 VIP/Active/Normal 等级、UTC 映射)
  ├── policy-store.ts      (三级策略引擎：按人覆盖 > 等级默认 > 模板默认 + 审计日志)
  ├── sandbox-catalog.ts   (user_sandboxes 全息档案 + user_projects 明细 + S3 大盘聚合)
  └── governance.ts        (UserGovernanceStore 统一门面)
```

---

## 二、后续开发管理面的 4 个标准扩展点（零侵入核心调度）

### 1. 新增管理 API：直接在 `src/server/routes/` 加 Fastify 插件
在 `src/server/app.ts` 挂入 `/_ac/admin` 前缀即可复用统一 Bearer 鉴权和 Schema 校验，无需手写路由分发：

```ts
// 示例：新增管理端“实时连接监控与运维强控”插件
app.get('/connections', async () => ({
  clusters: deps.clusters?.list() ?? [],
  active: deps.pool.listActiveSnapshots(),
}))

app.post<{ Params: { user: string } }>('/users/:user/force-pause', async (req) => {
  return deps.pool.forcePause(req.params.user)
})
```

### 2. 直接调用 `AccountSandboxPool` 暴露的管理控制面方法
不要操作内部 `Map`，统一调以下稳定接口（[pool.ts](file:///D:/code/aresclaw-cloud/src/runtime/pool.ts)）：
- `pool.inspectSandbox(user, workspaceId?)`：一次查看运行态、活跃 WS 连接数、最近生命周期事件及 PG 治理档案；
- `pool.forcePause(user, workspaceId?)`：安全强刷 S3 后强制暂停；
- `pool.forceStop(user, workspaceId?)`：安全强刷 S3 后销毁 VM（云端数据零丢失）；
- `pool.listActiveSnapshots()`：返回当前网关副本持有的全部活跃沙盒句柄与 WS 数（适合大盘监控或排水前检查）。

### 3. 新增计费 / 告警 / Prometheus 监控：挂载 `PoolLifecycleObserver`
不用改 `pool.ts` 任何一行代码，实现 [PoolLifecycleObserver](file:///D:/code/aresclaw-cloud/src/runtime/pool-types.ts) 并调用 `pool.addObserver(...)`：
- 支持监听：`onStarted`、`onResumed`、`onSynced`、`onPaused`、`onStopped`、`onError`、`onProjectCreated`、`onProjectDeleted`、`onActivityFlushed`。

### 4. 扩展多集群底座 / 扩热备池
- **多集群**：通过 `clusters.register('zone-b', runtimeB, { label: 'GPU 集群' })` 注册新控制面集群（[factory.ts](file:///D:/code/aresclaw-cloud/src/runtime/factory.ts)）；
- **扩热备池**：`CubeSandboxRuntime` 构造函数最后一位 `standbySize`（[standby-pool.ts](file:///D:/code/aresclaw-cloud/src/runtime/standby-pool.ts)）可按需调大，无需改分配逻辑。
