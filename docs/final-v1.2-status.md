# Final v1.2 实现与实测记录

[方案原文](final-architecture-plan.md) · [生产部署](../deploy/intranet/production/README.md) · [内网构建](../deploy/intranet/FROM-GIT.md) · [现场验收](../deploy/intranet/acceptance/README.md)

## 现场版本和时间口径

正式站运行提交 `d4ebe22`，在原有 K8s 加 WSL 计算节点上测试。其余各行使用本次源码编译的临时单网关，复用同一 CubeSandbox 节点、模板和 MiniMax-M4 通道，隔离 PostgreSQL 与 S3，配置共享状态密钥。使用已有登录账号，未创建测试用户。临时环境没有配置内网备份代理，工作区备份关闭，会话持久化开启。

从向网关进程发出 SIGTERM 开始计时。进程在同一 Pod 内由 K8s 重启。登录可用指重新收到 HTTP 200。唤醒从鉴权完成到 `/_ac/api/wake` 返回。会话可用以原会话 `session/state` 成功为准。首字用 `session/follow` 首个非空 `text-delta`，完成用 `turn/end`。各行是单次观测，单位均为秒。阶段耗时与累计耗时不可相加。

| 场景 | 沙盒 ID 前后 | 登录可用 | 唤醒阶段 | 会话可用 | 发送到首字 | 重启到首字 | 重启到完成 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 正式站 d4ebe22，运行中 | 7aa6edbbbd70 → 7c5d5ff1c4eb | 11.759 | 17.595 | 29.476 | 4.133 | 33.664 | 33.954 |
| 仅补 M4 接管，运行中 | ecc09ae9e734 → 原 ID | 2.024 | 0.230 | 2.293 | 1.886 | 4.202 | 4.247 |
| 整合工作区策略，运行中 | c50567456a2b → 原 ID | 2.019 | 0.328 | 2.389 | 1.305 | 3.720 | 3.955 |
| 先原生暂停，重启后唤醒 | bfe5e44ada90 → 原 ID | 0.944 | 6.579 | 7.626 | 2.307 | 10.156 | 10.894 |

四次均核对原会话 ID、对话游标和 M4 对随机码的复述。未记录密钥、Cookie、启动令牌或会话正文。正式站使用站点转发端口，临时网关使用 Pod 内回环端口。站点转发、备用实例和状态密钥配置不同，不能将全部差值归因于一处代码。

- 正式站原版的持久接管仅支持插件模式。现有 M4 使用内置转发通道，又没有 `ARES_STATE_KEY`。退出时保存第 13 版归档并回收，重新登录后创建新实例，DSH PID 从 446 变为 418。新建 Cube 用 0.209 秒，模型连接 0.520 秒，导入 0.419 秒，等 DSH 就绪 16.024 秒。
- 新版把通道 PID 与监听端口纳入加密接管记录，按账号与实例恢复代理凭据，重连 envd 原进程，丢弃历史帧。运行中接管不导入归档。首轮临时实测 DSH PID 保持 392。测试发生在两轮消息之间，未承诺恢复中断的推理或重放工具调用。
- 同一网关内原生暂停耗时 2.245 秒，唤醒到会话可用 5.401 秒。Cube connect 0.440 秒，模型重接 0.072 秒，DSH 探测 4.578 秒。先暂停再重启时，连接阶段 0.521 秒，认证、探测与接管收尾共 6.020 秒。还没有细分来宾内缺页和 DSH 运行时开销。
- 回收后从第 6 版 S3 分档恢复到 `b60e690fac86`。会话可用 27.973 秒，其中 DSH 等待 26.307 秒、归档读取和校验 0.007 秒、导入 0.300 秒。M4 调用工具并复述随机码，回合结束后 1.537 秒完成回收。检查两次临时实验的 PG，活动配额归零。

## 对照 Final v1.2

| 部分 | 现有实现 | 验证边界 |
| --- | --- | --- |
| §1、§5 混合部署 | [生产配置生成器](../deploy/intranet/production/)生成控制面、三网关、两个 restic-proxy，接外置 PG 15、Redis Sentinel、S3，业务层使用 PG 租约。保留单节点开发入口 | 原版 0.9.1-rc1 Chart 离线渲染。生产 LB、DNS、TLS、CNI、外部服务仍需现场 |
| §1 认证 | 网页 OAuth 2.0 按 issuer 与 sub 映射现有账户，HTTPS 共享加密 Cookie 最长 8 小时。密码会话可跨副本恢复。SDK 独立 PAT 或 JWT | 模拟认证中心和本机多副本通过。企业插件按单独约定接入 |
| §2.1 黑盒能力 | [SDK](../sdk/SANDBOX.md)支持生命周期、同步、后台和流式命令、工作区文件操作。仅代理已授权的 DSH 端口。底座管理能力隔离 | 本地测试包含跨副本鉴权、目录边界与链接检查。后台命令结果依赖原进程，持久任务使用 `/v1/agent/runs` |
| §2.2–2.4 权限与网络 | API Key、流量令牌、NetworkPolicy、来源网段和[节点防火墙方案](../deploy/intranet/compute/)。创建后立即 envd 初始化，普通操作固定为 user，root 仅用于固定备份程序。生产模板移除 sudo 与 setuid | 现有线上模板未重建。原始基础镜像可能向 user 授予免密 sudo，须重建并实机核验 |
| §3.1–3.2、§3.5 模板 | [双池模板](../deploy/intranet/template/)分别注册、按节点分发，设置资源上限，预热编译缓存，支持灰度和别名回退。PG 保存实际模板 ID | 实测 PG 存储模板 ID。跨物理节点隔离、扩容和真实镜像构建待现场 |
| §3.3–3.4 运行期 | 门户热切换四种模式，危险组合需二次确认。默认临时模式。暂停释放配额，唤醒先重新预占，超限返回 429。活动批量写入、续期、原生列表对账、网关排空与重连 | 已实测多种切换、暂停与 M4 恢复。浏览器真实滚动发布与长时间纯出站续期仍需演练 |
| §4.1–4.2 S3 | 独立 profile、会话、附件和产物，复用未变对象。直传不可用时个人配置和会话可经网关保存。工作区独立备份 | 隔离 MinIO 通过分档和恢复。预签名使用本地测试服务，内网 S3、CORS 和 CA 待验证 |
| §4.3–4.4 备份恢复 | [备份代理、GC 与单文件导出](../deploy/intranet/backup-proxy/README.md)按账号和租约版本鉴权。仅锁可删除，按 PG 最后快照恢复，默认 12 路。失败中止回收或清理新建实例 | 真实 restic 0.16.4 在本地回环服务验证 init、备份、检查、恢复和导出。生产模板要求支持 `--skip-if-unchanged` 的版本。未跑真实新镜像到企业 S3 的完整路径 |
| §5.1、§6 数据与容量 | [迁移 003](../deploy/intranet/sql/migrations/003_workspaces.sql)建立工作区、运行记录和配额，按人或 SDK 客户端预占。当前账号对应一个工作区，默认每实例计 1 核、2048 MiB | 临时 PostgreSQL 15.20 对账、冲突和接管测试通过。200 并发双池压测和断电重建待现场 |

## 切换和保留项

1. 现有控制库名沿用 `aresclaw_cube`，业务库 `aresclaw`。保留 `business_templates`、`code` 和 `visible`。工作区路径沿用 `/workspace/project` 和 `/home/user/.dsh-cloud`。密封连接记录沿用 `ac_sandbox_keys` 与 `ac_paused_sandboxes`，不在工作区表重复保存密钥。运行记录按 run_id 区分同一 VM 多次占用。
2. 内网使用 `ARES_DSH_PLUGIN_MODE=1`。按项目约定，建立 DSH 会话时通过 `w3-sso` Cookie 将 access_token 交给认证插件。仅此登录握手携带令牌。插件、企业模型配置和真实发行方由内网提供。外部兼容层 `/e2b/*` 属于二期。
3. `ARES_STATE_KEY` 需要各副本长期共享并备份。单机 [gateway.yaml](../deploy/cubesandbox/gateway.yaml) 读取可选 Secret `ac-gateway-state/key`。已启用后切勿删除或重新生成。旧版没有完整接管记录的现存 VM 无法追补通道，切换前应先完成旧版保存和有序回收。没有明确 404 时不会自动新建另一台实例。
4. 已关闭会话持久化的工作区不再归档新会话，既有历史不会被删除。备份关闭时不会启动 restic。免启动读取快照文件走运维导出命令，门户原有的 tar 下载接口不能读取 restic 仓库。GC 默认预览，执行前先核对仓库、保留策略和工作区状态。
5. 单机测试依赖 WSL 节点、转发与中继进程。宿主或 Docker Desktop 重启后，需复核 Pod 地址、允许来源、节点上报与转发。固定节点身份和当前可路由的中继 IP 独立配置。这套临时链路不属于内网生产部署。

## 可复现的构建和回归

Linux x86_64、Node 24.22.3 的隔离副本通过严格类型检查、编译和 151 项测试。另在临时 PostgreSQL 15.20 执行 001–003 迁移，将接管、工作区和任务测试连接到临时库，38 项通过。这些测试有重叠。部署代码的 18 项 Python 测试通过，Helm 离线渲染并检查 50 个资源对象。已跑通 `source/rebuild.sh` 的 `all` 目标并检查产物含网关、代理、GC 和 dump 入口。测试构建产物随临时目录清理，未向镜像仓库推送。

从仓库根目录在 Linux 运行以下检查。普通回归不需要设置业务数据库地址。数据库联调仅使用独立临时库。

```bash
npm ci
npm run typecheck -- --noUnusedLocals --noUnusedParameters
npm run build
npm test
python3 -B deploy/intranet/production/test_production.py
python3 -B deploy/intranet/template/test_register.py
python3 -B deploy/intranet/compute/test_node.py
node --import tsx deploy/intranet/acceptance/run.mjs
```

## 上线前

按[八项验收](../deploy/intranet/acceptance/README.md)在隔离内网环境执行。至少留存来宾权限、管理面隔离、出站白名单、纯出站 900 秒续期、四模式与插件依赖恢复、断电重建、旧租约写入拒绝、双池负载与滚动发布证据。验收工具不会注册账号、断电或自动发起压测。
