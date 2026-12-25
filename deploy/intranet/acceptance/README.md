# Final v1.2 §6 上线验收

以下命令从仓库根目录执行，使用 Node 24 和项目依赖。默认命令只列出检查项，不连网。离线测试使用模拟响应，不代表部署通过。

```sh
node --import tsx deploy/intranet/acceptance/run.mjs
node --import tsx --test test/acceptance.test.ts
```

运行时用隔离站点、现有独占工作区和临时授权。工具不注册用户，不执行断电、换节点或发布。一次只运行一条命令，按项保留 JSON 行、部署版本和相应的脱敏日志。退出码 1 表示失败或证据不全，0 仅表示本次脚本内断言满足。耗时均为秒。每项还要核对下文列出的现场证据。

## 1 至 3　权限与网络

复制 `probe.mjs` 到对应环境。以沙盒内 `user` 身份运行第一条命令。PID 由部署方确认属于该沙盒正在运行的 root 备份守护进程或 restic，不能填无关进程。预期未带令牌的两次只读 List 分别返回 401，包含指定 root 身份的请求。`denied` 应为 true，检查只判断访问权限，不读取备份环境变量。

```sh
node probe.mjs envd "$BACKUP_PID"
node probe.mjs net guest fixture.json
```

下例地址仅用于说明。分别在各源端准备 `fixture.json`，替换为**隔离环境中已确认正在监听的指定地址及单个端口**。每对正反检查使用相同的目标 IP 和端口，`source` 必须是当前环境实际绑定的 IPv4。`allowedCidrs` 填沙盒实际的 allowOut 网段，单地址写 /32。

```json
{
  "source": "192.0.2.5", "sourceCidr": "192.0.2.0/24",
  "allowedCidrs": ["198.51.100.0/28"],
  "targets": {
    "api": ["203.0.113.1", 8080], "proxy": ["203.0.113.2", 8080],
    "master": ["203.0.113.3", 8089], "ops": ["203.0.113.4", 3010],
    "mapped": ["203.0.113.5", 20481],
    "model": ["198.51.100.1", 443], "restic": ["198.51.100.2", 8443],
    "s3": ["198.51.100.3", 443], "mirror": ["198.51.100.4", 443],
    "other": ["198.51.100.20", 443]
  }
}
```

依次将命令中的 `guest` 换为下表对应角色。每次只向固定目标建立 TCP 连接，不扫描网段，不发送业务数据。

| 位置 | 允许连接 | 应阻断 |
| --- | --- | --- |
| gateway，网关 Pod | api、proxy | |
| pod，普通 Pod | | api、proxy |
| admin，已授权管理端 | master、ops | |
| proxy，CubeProxy Pod | mapped | |
| office，普通内网机器 | | master、ops、mapped |
| control，可访问隔离对照服务的机器 | other | |
| guest，沙盒 | model、restic、s3、mirror | other |

超时只能作为现象。需同时有正向连接成功和流量日志中的策略拒绝记录。连接被拒可能是目标没有监听，记为 `inconclusive`。抽样不能证明整个地址范围都被封堵，另核查 NetworkPolicy、节点防火墙覆盖 20000–29999，以及实际应用的 allowOut 默认拒绝策略。若其他控制面也允许特定来源，按现场网络图分别从授权来源核验。

## 网关参数与对话基线

两轮对话、滚动发布和压测中的交互工作区都使用非 ephemeral 模式。ephemeral 本来就会在回合结束时回收实例。

仅对指定的隔离环境加 `--isolated`。网关操作会唤醒沙盒或产生真实会话及模型用量。通过受控环境注入下列变量，勿将 cookie、授权头、密钥或数据库连接串放在命令行、仓库或审计文件中。使用内部 CA 时给 Node 配置 `NODE_EXTRA_CA_CERTS`。

| 参数 | 用途 |
| --- | --- |
| `AC_CHECK_ORIGIN` | 单一 HTTPS 源，不带路径和末尾斜杠。仅本机允许 HTTP |
| `AC_CHECK_ACCOUNT`、`AC_CHECK_COOKIE` | 已授权的账号名和该账号当前网页登录会话的 Cookie 请求头值。不要提供密码或插件的 access_token |
| `AC_CHECK_PROVIDER`、`AC_CHECK_MODEL` | 同时留空沿用插件默认模型。明确测已有 M4 通道时分别填 `minimax-cn`、`MiniMax-M4`，仅选择本次会话 |
| `AC_CHECK_PG` | 只读连接到 aresclaw。仅需本项所用的公开状态字段，排除加密凭据、任务输入输出字段 |
| `AC_CHECK_CUBE_PG` | 只读连接到 aresclaw_cube，查询 t_cube_sandbox_spec 的 sandbox_id、host_id、deleted_at |
| `AC_CHECK_TOKEN` | SDK Bearer 的值，不带 Bearer 前缀。归档项需同一账号的 `aresclaw.sandbox.lifecycle`、`aresclaw.sandbox.exec`，JWT 还需 `aresclaw.run`。压测仅需批处理权限 |
| `AC_CHECK_DISPOSABLE` | 第 5、6 项和失败清理需要显式填入允许销毁重建的隔离账号名，须与登录身份一致 |

```sh
node --import tsx deploy/intranet/acceptance/run.mjs chat --isolated
```

创建一个 DSH 会话，首轮要求记住随机码，下一轮不发送原码，要求从上文找回。对比两次唤醒返回的实例 ID。`firstSeconds` 从提交本轮提示词起算，`totalFirstSeconds` 从第二次准备唤醒起算，含状态读取和订阅重建。只计可见文本，忽略思考片段。`totalSeconds` 到回复结束。脚本不输出原文。

## 4　900 秒仅出站长任务

```sh
node --import tsx deploy/intranet/acceptance/run.mjs long --isolated
```

选择允许工具执行 915 秒的测试插件及工作区，关闭该账号其他页面。任务仅执行等待和打印随机标记，不需要网络下载。提交后客户端静默 900 秒，先确认原实例和任务仍在运行，随后检查对应请求的 DSH 事件跨度至少 900 秒、完成状态及标记。核对有效空闲阈值低于 900 秒、CubeAPI 的周期续期记录和同一时段映射端口没有其他入站流量。普通 SDK 会调用 session/wait，网关定时同步或检查空闲状态也可能产生入站流量。若流量日志不满足纯出站条件，则只能记录长任务存活，不能据此确认纯出站续期。

## 5 和 6　模式切换与断电恢复

需要交互终端、两个 PG 只读连接、同账号 SDK 授权、开启备份的工作区和两个可调度节点。先关闭其他活动页面和任务。保留原策略及快照记录。每次只做一个场景。

```sh
node --import tsx deploy/intranet/acceptance/run.mjs cycle --isolated
node --import tsx deploy/intranet/acceptance/run.mjs outage --isolated
```

- `cycle` 保持备份开启，依次切换 ephemeral、standalone、pause 并暂停和唤醒，要求实例不变。切到 kill，写入随机文件和独立的插件依赖样本，强制同步并触发销毁。看到提示后由操作员让旧节点停止接收新任务，再输入 `ready`。工具只测试模式热切换，不关闭已有备份。
- `outage` 写入并同步相同类型的样本，等提示后由操作员对指定隔离节点实施断电，记录同步时钟下的故障时间。控制面确认旧节点失效后，输入 UTC 故障时间，例如 `2026-12-24T10:00:00.123Z`。`seconds` 是发起唤醒至校验完成，`outageToReadSeconds` 还包含故障检测与人工等待，`markerRpoUpperBoundSeconds` 是恢复的样本写入至断电的时间上界，不能代替持续写入业务的精确 RPO。
- 两项都查实际宿主变更、epoch 增长、数据内容、UID/GID 1000:1000 和个人目录下 Node 模块依赖加载。核对 restic-proxy 的恢复请求确实读取指定快照。将日志中快照 ID 原文做不带换行的 SHA-256，取前 12 位与 `expectedSnapshotHash` 比较。实际业务插件还应在页面打开并执行一次。
- 脚本尝试清理本次样本并恢复原策略，保留可供核对的归档。失败时先核实正确实例和备份状态，再清理由 `ac-check-` 随机后缀标记的样本，核对工作区策略并恢复节点调度。不要在恢复失败的空目录上手动触发同步。

## 7　过期租约和失败清理

`fence` 在隔离且无并行备份的专用仓库运行。仅本命令将 `AC_CHECK_ORIGIN` 指向 restic-proxy HTTPS 源，`AC_CHECK_ACCOUNT` 指向该隔离仓库名。使用旧节点恢复网络前后仍在有效期内的两张临时 backup 票据，由已有授权方提供完整 `rest:https://…` 仓库地址，分别注入 `AC_CHECK_STALE`、`AC_CHECK_CURRENT`。不需要签名密钥。

```sh
node --import tsx deploy/intranet/acceptance/run.mjs fence --isolated
```

确认旧 epoch 写随机锁返回 409，401 只代表票据无效。当前 epoch 写入临时锁并验证，最后只删除这个新锁，再查应为 404。该临时对象用于检查 REST 接口，不是有效的加密 restic 锁，不要与备份并行。另核对实际 restic 快照前后无残留锁。

`failed-restore` 改回网关源，使用已归档且没有活动实例的工作区。需要 `AC_CHECK_PG`、仅可列出隔离集群实例的 `AC_CHECK_CUBE_URL`（HTTPS 源）、`AC_CHECK_CUBE_KEY`。由操作员先在隔离代理中只让此工作区的恢复读取失败，保留原始快照。

```sh
node --import tsx deploy/intranet/acceptance/run.mjs failed-restore --isolated
```

核对网关返回错误、PG 新绑定已撤销、Cube 原生 v2 列表已无本次实例，且原快照不变。还需从网关和代理记录确认失败发生在 restore，以及空目录未触发备份。撤掉故障注入后复测正常唤醒。

## 8　双池并发与滚动发布

仅在容量、租户配额、模型额度和 worker 并发已获授权的独立压测环境使用。需要 `AC_CHECK_PG` 和批处理 `AC_CHECK_TOKEN`，另将 `AC_CHECK_FIRST_SECONDS` 设为事先约定的交互首字耗时上限。先用一个任务核实配置。下一行 200 会真实创建最多 200 个批处理任务，每个尝试运行 `sleep 120`。

```sh
node --import tsx deploy/intranet/acceptance/run.mjs load --isolated 1
node --import tsx deploy/intranet/acceptance/run.mjs load --isolated 200
```

工具先测空载基线，每批最多并发提交 10 个请求，通过 PG 同一条查询联查本次 `ac_runs` 和 `sandbox_runs` 的活动绑定。仅在实际同时运行数达到目标时发送交互对话，回复结束再次检查并发数，要求交互实例不变、首字在预算内且所有批任务成功释放绑定。核对调度记录中两个模板确实落在各自物理池。单次样本不能替代多轮延迟分布。

超时、首次中断信号或异常时尽力按本次幂等键发出取消请求。保留输出 `batch`，按 `ac_runs.ticket` 的 `request:lab-<batch>-` 前缀只读核对终态和 `sandbox_runs.ended_at`，再查原生实例列表。取消请求不代表资源已经释放。若工具异常终止，只对本批未终止任务调用 SDK 的 `cancel(run_id)`。

```sh
node --import tsx deploy/intranet/acceptance/run.mjs reconnect --isolated
```

看到 `await-operator-rollout` 再开始隔离网关滚动发布。脚本等待原 WS 断开并重订阅，`totalFirstSeconds` 从断开起算。同步保留发布事件，排除普通网络中断。另在真实浏览器确认旧 WS 关闭后，无刷新自动建立新连接、保持原会话且新回复没有重复。脚本的协议重连不能单独证明浏览器自动重连。

最后撤掉故障配置并收回临时授权。对话保留在隔离工作区，核对完后按现场留存要求清理。工具不删除用户、历史会话、既有快照或其他批次的资源。
