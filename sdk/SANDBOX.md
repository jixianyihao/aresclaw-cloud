# AresClaw 服务端 SDK

网关地址填站点源地址，例如 `https://gateway.example.com`。SDK 自动拼接 `/v1`，仅在回环地址允许 HTTP。令牌留在服务端。完整请求和响应见[接口手册](../docs/api/README.md)。

| 业务操作 | 客户端 | 沙盒选择 |
| --- | --- | --- |
| DSH 会话、对话、历史和会话产物 | [TypeScript](aresclaw.ts) 或 [Python](aresclaw.py) 的 `AresClaw` | `sandbox_id` 指定绑定账号名下的一个沙盒，省略时选默认沙盒 |
| 提交任务、定时计划、传输产物 | 同上 | `personal` 复用个人沙盒，`batch` 按任务创建独立实例 |
| 直接执行命令、管理文件和实例 | [TypeScript](sandbox.ts) 的 `SandboxClient` | 构造时传入 `sandbox_id`，省略时选默认沙盒 |

## 授权

所有请求携带 `Authorization: Bearer <token>`。网关的 `ARES_AGENT_CLIENTS` 是客户端配置数组。绑定已有账号 `user` 后可访问该账号的个人会话。未绑定时只能执行独立批任务和相应的计划、产物操作。

- **PAT**　配置 `tokenSha256`，值为令牌的 SHA-256 小写十六进制摘要。客户端使用原始令牌。
- **OAuth**　配置 `ARES_OAUTH_ISSUER`、`ARES_OAUTH_AUDIENCE` 和 HTTPS 的 `ARES_OAUTH_JWKS_URL`。网关校验 JWT，按 `sub` 匹配客户端的 `subject`。`scope` 必须含 `aresclaw.run`。网站登录 Cookie 与 DSH 插件的 `w3-sso` 不用于 SDK 鉴权。

以下 OAuth 客户端可提交个人任务和操作绑定账号的沙盒文件。直接调用 `/v1/agent/sandbox` 还需要配置对应的 `scopes`，使用 OAuth 时令牌也必须包含该权限。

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

## 指定沙盒，创建并继续 DSH 会话

一个账号可拥有多个沙盒。使用网站登录态请求门户 `GET /_ac/api/sandboxes`，从列表中选择目标的 `sandbox_id`。业务系统保存 `sandbox_id` 和 `session_id` 这两个值即可继续会话。已有会话引用沿用原值，包括 `ws-` 开头的沙盒 ID。SDK 不接受 CubeSandbox 实例 ID 作为沙盒选择参数。

暂停唤醒后仍使用同一对 ID。销毁重建后，恢复对话还需要模板开启会话持久化并成功归档。调用 `restoreSession` 或 `restore_session` 加载原会话即可，无需重发历史消息。

下面从仓库根目录运行 Python 3.10+ 示例。两个请求使用不同的业务键，同一请求重试时复用原键和相同参数。跨进程重试时还要复用已保存的会话引用。

```python
import os
from sdk.aresclaw import AresClaw

api = AresClaw(os.environ["ARES_ORIGIN"], os.environ["ARES_TOKEN"])
session = api.create_session(os.environ["SANDBOX_ID"])
print(session["sandbox_id"], session["session_id"])
order = os.environ["REQUEST_ID"]
run = api.continue_session(session, "列出沙盒工作目录的文件", key=order + ":list")
result = api.wait(run["run_id"])
if result["state"] == "succeeded":
    print(result["text"])
    follow = api.continue_session(session, "按类型分组并写入 report.txt",
                                  outputs=["report.txt"], key=order + ":report")
    done = api.wait(follow["run_id"])
    if done["state"] == "succeeded":
        print(api.download_artifact(session, done["artifacts"][0]["id"]))
else:
    print(result["state"], result.get("error"))
```

| 操作 | TypeScript | Python |
| --- | --- | --- |
| 新建、列出该沙盒的会话 | `createSession`、`listSessions` | `create_session`、`list_sessions` |
| 读取状态、分页取历史事件 | `getSession`、`sessionMessages` | `get_session`、`session_messages` |
| 读取原会话状态及截至该游标的历史 | `restoreSession` | `restore_session` |
| 提交下一轮，返回任务 | `continueSession` | `continue_session` |
| 列出、下载会话产物 | `listArtifacts`、`downloadArtifact` | `list_artifacts`、`download_artifact` |

会话接口按需唤醒目标沙盒。恢复按 ID 查找原会话，不会自动创建替代会话或重发消息。历史返回 `records`，如 `has_more` 为真，将 `next_before_seq` 传作下一页的 `before_seq`，可固定 `through_seq` 并用 `max_messages` 控制每页消息数。销毁后恢复历史依赖该沙盒的会话持久化和已保存的数据。

## 流式对话

在 Node.js 24 项目中引入 TypeScript SDK，以下示例使用已保存的会话引用。

```ts
import { AresClaw } from './aresclaw.js'

const api = new AresClaw(process.env.ARES_ORIGIN!, process.env.ARES_TOKEN!)
const job = {
  sandbox_id: process.env.SANDBOX_ID!,
  session_id: process.env.SESSION_ID!,
  prompt: '总结刚才的结果',
}
for await (const event of api.stream(job, process.env.REQUEST_ID!)) {
  if (event.type === 'run.started') console.log(event.run_id)
  if (event.type === 'text.delta') process.stdout.write(event.text)
  if ('state' in event) console.log(event.state, event.error)
}
```

`stream()` 提交一次任务。不要先用 `submit()` 再用新键调用 `stream()`。Python 对应 `api.stream(prompt, sandbox_id=..., session_id=..., key=...)`。

网关通过 DSH 原生 WebSocket `/api/remote.mux` 订阅 `session/follow`，按本次任务过滤事件。SDK 对外使用 `POST /v1/agent/runs` 和 `Accept: text/event-stream` 接收 SSE，包括 `session.ready`、`text.delta`、`tool.started`、`tool.completed`。关闭订阅不会取消任务。出现 `stream.interrupted` 时仍可等待最终事件，掉线后用 `run(run_id)` 查询结果。复用已提交的请求键不会重放增量，返回 `run.existing` 时按同一任务继续查询。

## 任务、计划和产物

- `submit` 返回任务，`run` 查询，`wait` 等待，`cancel` 请求取消。绑定账号时默认 `personal`，否则默认 `batch`。`personal` 省略 `session_id` 时由 DSH 新建会话。任务和计划均不接受客户端指定的模板或模型。
- 为提交任务、创建计划和手动执行计划传入稳定的 `key`。对应请求头为 `Idempotency-Key`，限 1 至 128 个英文字母、数字或 `_.:-`。同一客户端在同一操作范围内复用键但改变任务参数会返回 409。SDK 未指定键时自动生成 UUID。
- `wait` 遇到 `waiting` 也会返回，此时需要用户在原会话处理输入。已经运行或等待输入的个人任务应在原会话取消。状态为 `unknown` 时先核对原会话及外部业务结果，避免重复执行。
- `schedule` 使用同一套任务参数，另选带时区的 `at` 或五段式 `cron`，后者的 `timezone` 默认 `Asia/Shanghai`。`plans()` 列出计划，`plan(id, action)` 支持 `get`、`pause`、`resume`、`delete`、`run`、`runs`。网关按计划生成任务，个人沙盒按自身策略同步与回收，批任务结束时回收独立实例。DSH 插件内的原生计划由 DSH 调度。
- `batch` 不接受 `sandbox_id` 或 `session_id`。用 `upload(name, data)` 上传文件，再将 ID 放入 `input_artifact_ids`。开启 CubeSandbox 沙盒策略时，批任务需配置独立的 `CUBE_BATCH_TEMPLATE`。
- 两种模式都可用 `outputs` 声明要提取的工作目录根部文件名。输入和输出分别最多 20 项，每组总计最多 16 MiB。缺少指定的输出文件会导致任务失败。成功后用 `download(id)` 取回文件。
- 会话产物接口按 **客户端、沙盒、会话** 查询已成功的个人任务产物。它直接读取任务记录和存储中的文件，计算实例销毁后也可下载，无需唤醒。普通文件不会自动成为任务产物。

## 直接操作指定沙盒

| 权限 | 能做什么 |
| --- | --- |
| `aresclaw.sandbox.lifecycle` | 查询、唤醒、暂停、销毁指定沙盒的计算实例 |
| `aresclaw.sandbox.files` | 读写或删除沙盒普通文件、列目录 |
| `aresclaw.sandbox.exec` | 在沙盒内以 Linux 账号 `user` 执行 shell 命令，具有该账号的文件和进程访问能力 |

以下示例需要全部三项权限。只在允许暂停的空闲沙盒运行。

```ts
import { SandboxClient } from './sandbox.js'

const client = new SandboxClient(process.env.ARES_ORIGIN!, process.env.ARES_TOKEN!, process.env.SANDBOX_ID!)
const sandbox = await client.wake()
const file = 'report-' + crypto.randomUUID() + '.txt'
await client.write(file, Buffer.from('hello\n'))
console.log((await client.read(file)).toString())
console.log(await client.run('id -u'))
for await (const event of client.stream('pwd')) console.log(event)
await client.remove(file)
console.log(await client.control('pause', sandbox.sandbox_id))
```

以下地址以 `/v1/agent/sandbox` 开头。查询状态、提交命令和访问文件均可用查询参数 `sandbox_id` 选择沙盒。命令和文件操作按需唤醒目标沙盒。SDK 的 `status(id)` 和 `wake(id)` 只对本次调用生效，后续文件和命令操作仍使用构造时选择的沙盒。

| 请求 | 输入 | 响应 |
| --- | --- | --- |
| `GET` 根路径 | 可选查询参数 `sandbox_id` | `{sandbox_id,state}` |
| `POST /wake` | `{"sandbox_id":"<id>"}`，默认沙盒可传 `{}` | 复用、恢复或创建后返回 `{sandbox_id,state}` |
| `POST /pause`、`POST /destroy` | 必填 `{"sandbox_id":"<id>"}` | `{sandbox_id,state}`，实例仍忙时拒绝操作 |
| `POST /commands` | `{"command":"id -u","mode":"sync","timeoutMs":30000}` | 同步默认返回 `{exitCode,stdout,stderr}` |
| `GET /commands/{id}` | 后台命令标识 | `{id,state,exitCode?,stdout?,stderr?,error?}` |
| `GET /files?list=1` | 子目录可追加 `&path=reports` | `{items:[{name,kind}]}`，最多 1000 项 |
| `GET /files?path=report.txt` | 相对路径 | 原始二进制内容 |
| `PUT /files?path=report.txt` | 原始二进制内容 | 创建或替换，返回 `{"ok":true}` |
| `DELETE /files?path=report.txt` | 相对路径 | 仅删除普通文件，返回 `{"ok":true}` |

文件路径相对于 `/workspace/project`，按 URL 查询参数编码。父目录须存在，不接受绝对路径、`..`、符号链接和多重硬链接。单文件最多 16 MiB。写入成功只确认文件已落入沙盒，销毁重建时能否恢复取决于沙盒备份策略和最近一次成功备份。

命令从 `/workspace/project` 启动，即使传入 `user: "root"` 仍以 `user` 运行。`timeoutMs` 为 1000 至 900000 的整数，默认 30000。命令可能产生副作用，网络错误后应先核对执行结果。

- `run` 使用同步模式，非零退出码也随结果返回。
- `stream` 使用 NDJSON 发送标准输出、标准错误和退出码，输出上限 16 MiB。流内收到错误时 SDK 抛出异常。
- `start` 使用后台模式，HTTP 202 返回命令 ID，再用同一客户端的 `job(id)` 轮询。同步和后台模式的标准输出与错误输出合计最多 1 MiB。
- 后台命令在单个网关进程内每客户端最多保留 8 条，进程总计最多 64 条。完成后结果保留 300 秒。配置共享数据库或 Redis 时其他副本可查记录，执行进程中断仍可能没有最终结果。需要持久任务状态时使用 `/v1/agent/runs`。
