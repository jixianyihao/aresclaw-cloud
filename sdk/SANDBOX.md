# 在账号自己的 CubeSandbox 里执行命令和管理文件

只在服务端使用 [sandbox.ts](./sandbox.ts)，需要 Node 24。调用 `/v1/agent/sandbox` 操作的是客户端绑定账号的个人环境，与该账号的网站会话共享工作区。独立批任务仍走 `/v1/agent/runs`，生命周期跟随任务。

## 授权

在网关的 `ARES_AGENT_CLIENTS` 为已有客户端设置 `user` 和所需的 `scopes`。不设 `scopes` 的原有客户端无法调用下面的接口。PAT 仍然只在网关配置 SHA-256 摘要。使用 OAuth 时，网关按已验证 JWT 的 `sub` 精确匹配 `subject`，令牌的 `scope` 还要同时包含 `aresclaw.run` 和本次操作的权限。

```json
[
  {
    "id": "reports",
    "user": "alice",
    "subject": "reports-service",
    "scopes": ["aresclaw.sandbox.files"]
  }
]
```

| 权限 | 能做什么 |
| --- | --- |
| `aresclaw.sandbox.lifecycle` | 查询、唤醒、暂停、销毁该账号的沙盒实例 |
| `aresclaw.sandbox.files` | 在 `/workspace/project` 读写普通文件、删除文件、列目录 |
| `aresclaw.sandbox.exec` | 在沙盒内以 Linux 账号 `user` 执行任意命令，具有该账号的文件和进程访问能力 |

这里的权限仅控制新增沙盒接口。已有的任务提交和 DSH 工具调用仍按原有授权执行。`exec` 允许执行 shell 命令，工作区路径限制仅适用于文件 API。网关不转发客户端指定的沙盒地址、端口、环境变量或管理员凭证。

## 调用示例

以下示例需要同时授予三项权限。在空闲的个人环境上运行，以免暂停正在使用的环境。

```ts
import { SandboxClient } from './sandbox.js'
const client = new SandboxClient(process.env.ARES_ORIGIN!, process.env.ARES_TOKEN!)
const instance = await client.wake()
const file = 'report-' + crypto.randomUUID() + '.txt'
await client.write(file, Buffer.from('hello\n'))
console.log((await client.read(file)).toString())
console.log(await client.run('id -u'))
for await (const event of client.stream('pwd')) console.log(event)
await client.remove(file)
if (instance.id) console.log(await client.control('pause', instance.id))
```

## HTTP 接口

所有地址以 `/v1/agent/sandbox` 开头。请求携带 `Authorization: Bearer <token>`。JSON 请求写明 `Content-Type: application/json`。

| 请求 | 输入 | 响应 |
| --- | --- | --- |
| `GET` 根路径 | 无 | `{id,state}`，从持有实例的网关查询，已启用工作区表时也能查到离线暂停状态 |
| `POST /wake` | 无 | 复用、恢复或创建后返回 `{id,state}` |
| `POST /pause`、`POST /destroy` | `{"sandboxId":"<id>"}` | `{id,state}`。使用最近一次唤醒返回的实例标识，实例已变更或仍忙时拒绝操作 |
| `POST /commands` | `{"command":"id -u","mode":"sync","timeoutMs":30000}` | 同步默认返回 `{exitCode,stdout,stderr}` |
| `GET /commands/{id}` | 后台命令标识 | `{id,state,exitCode?,stdout?,stderr?,error?}` |
| `GET /files?list=1` | 子目录可追加 `&path=reports` | `{items:[{name,kind}]}`，最多 1000 项 |
| `GET /files?path=report.txt` | 相对路径 | 原始二进制内容 |
| `PUT /files?path=report.txt` | 原始二进制内容 | 创建或替换，返回 `{"ok":true}` |
| `DELETE /files?path=report.txt` | 相对路径 | 仅删除普通文件，返回 `{"ok":true}` |

命令与文件操作会按需唤醒账号沙盒。文件路径按 URL 查询参数编码，父目录须存在。不接受绝对路径、`..`、符号链接和多重硬链接，单文件最多 16 MiB。任务产物也按文件提取，每次任务产物合计最多 16 MiB。

文件写入成功代表已写入沙盒。工作区的备份策略决定文件能否在销毁后恢复。启用工作区策略后，默认 `ephemeral` 模式关闭工作区备份。需要保留的批任务结果应在 `/v1/agent/runs` 指定 `outputs`，将文件作为产物单独保存。

命令从 `/workspace/project` 启动，传入 `user: "root"` 仍以 `user` 运行。`timeoutMs` 取值为 1000 至 900000，默认 30000。命令会产生副作用，网络错误后请先确认结果，避免盲目重试。

- `sync` 和 `background` 的标准输出与错误输出合计最多 1 MiB。非零退出码仍随结果返回。
- `stream` 按 NDJSON 逐行发送 `{type:"stdout"|"stderr",data}`，最后发送 `{type:"exit",exitCode}` 或 `{type:"error",error}`，输出上限 16 MiB。
- `background` 在账号沙盒就绪后返回 HTTP 202 和 `{id,state:"running"}`，随后以同一个客户端查询 `running`、`succeeded` 或 `failed`。多副本模式下，任一网关都能把轮询转给持有该账号租约的网关。命令结果在该网关进程内保留 300 秒，每客户端最多 8 条，每进程最多 64 条。租约迁移、实例销毁或网关重启后可能无法继续查询。需要跨重启保留的业务任务使用 `/v1/agent/runs`。
