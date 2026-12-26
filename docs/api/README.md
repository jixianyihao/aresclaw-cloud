<a id="top"></a>
# AresClaw 接口手册

**[打开可搜索的离线目录](index.html)**　·　[Excel 可筛选清单](gateway-api.csv)　·　[Apifox 导入文件](aresclaw-all.openapi.json)　·　[Postman 集合](aresclaw-gateway.postman_collection.json)

## 先选你要做的事

| 入口 | 常用功能 | 如何调用 |
| --- | --- | --- |
| **网站功能** | [登录与沙盒](#s1-1) · [发消息与选模型](#s1-2) · [会话记录与导出](#s1-3) · [文件与工作区](#s1-4) · [网页定时任务](#s1-5) | 登录网站后沿用 Cookie |
| **外部系统接入** | [会话与历史](#sdk-sessions) · [执行任务](#s2-1) · [任务输入与结果文件](#s2-2) · [定时计划](#s2-3) | 使用单独的 Bearer 令牌 |
| **开发与维护** | [智能体与工具](#s3-1) · [终端与后台进程](#s3-2) · [模型服务与设置](#s3-3) · [账号与设备](#s3-4) · [插件管理](#s3-5) · [客户端与桌面](#s3-6) · [健康检查与网页资源](#s3-7) | 按功能查看权限及运行条件 |

## 常用调用顺序

将 `baseUrl` 设为实际网关地址。`http://127.0.0.1:14318` 是内网端口转发示例。本地开发默认使用 `http://127.0.0.1:4318`。浏览器同源请求的 Origin 需匹配站点地址。外部系统单独配置 `agentToken`。

| 目的 | 顺序 | 要点 |
| --- | --- | --- |
| 第一次发消息 | 登录 → 唤醒 → 新建对话 → 发送消息 → 等待回答 | [查看对话示例](#chat)。返回 accepted 只表示已收到请求 |
| 休眠后续聊 | 唤醒 → 查找原对话 → 发送消息 | 有 `sessionId` 时可跳过查找。需要流式回复时先[建立订阅](#stream) |
| 切换模型 | 列出可选模型 → 切换当前会话模型 | 需要 `sessionId`、`provider` 和 `model` |
| 查已同步内容 | 登录 → [会话列表](#s1-3) 或 [文件列表](#s1-4) → 查看详情或下载 | 无需唤醒沙盒。刚编辑的内容要等下次同步 |
| 外部系统执行任务 | 可选上传文件 → 提交任务 → 按 `run_id` 查询结果 → 按需下载 | [查看接入示例](#sdk)。有定时需求时用[外部定时计划](#s2-3) |

**如何区分同名功能**　网页定时任务由沙盒执行，外部定时计划由客户端凭据管理。工作区的“隐藏会话”只改变列表显示，保存会话和文件用 `POST /_ac/api/sync`。

下表按用途列出全部请求。WS 行表示同一个 `/api/remote.mux` 连接里的订阅名。每个调用的请求体示例见 [离线目录](index.html)。

<a id="area1"></a>
## 网站功能

用户登录后操作自己的沙盒、聊天与文件。使用网站登录后的 Cookie。

<a id="s1-1"></a>
### 登录与沙盒

先通过浏览器登录。OAuth 模式由认证中心回调，密码模式提交表单。查看上次同步的内容无需唤醒。

**登录与退出**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 打开登录页或发起 OAuth 登录 | `GET /_ac/login` | 无必填参数 |
| 接收 OAuth 登录回调 | `GET /_ac/oauth/callback` | 查询 code、state，iss 可选 |
| 使用账号和密码登录 | `POST /_ac/login` | 表单 user、pass |
| 退出网站并清除 Cookie | `POST /_ac/logout` | 无请求体 |

**查看运行情况**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 查看账号、沙盒和最近同步的内容 | `GET /_ac/api/overview` | 无必填参数 |
| 查询沙盒状态和最近同步时间 | `GET /_ac/api/state` | 无必填参数 |
| 记录用户活动，更新空闲时间 | `POST /_ac/api/activity` | 无请求体 |

**唤醒、同步与休眠**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 唤醒或复用当前用户的沙盒 | `POST /_ac/api/wake` | 无请求体 |
| 立即同步会话和工作区文件 | `POST /_ac/api/sync` | 无请求体 |
| 保存数据并休眠沙盒 | `POST /_ac/api/sleep` | 无请求体 |

<a id="s1-2"></a>
### 发消息与选模型

新对话先创建会话，续聊用已有 sessionId。提交消息后可等待结果，也可在发送前订阅实时回复。

**新对话与续聊**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 新建对话，获取会话 ID | `POST /api/session/create` | args.request |
| 查找可继续的对话 | `POST /api/session/list` | args._request |
| 查看会话是否正在回答或等待输入 | `POST /api/session/state` | args.request（sessionId） |

**选择模型**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 列出可选模型 | `POST /api/models/catalog` | args 为空对象 |
| 切换当前会话的模型 | `POST /api/session/selectModel` | args.request（sessionId、provider、model） |

**发送与接收**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 发送消息 | `POST /api/session/prompt` | args.request（requestId、sessionId、mode、content） |
| 实时接收回复和工具调用进度 | `WS session/follow` | args.request（address） |
| 等待本轮回答或用户输入 | `POST /api/session/wait` | args.request（sessionId） |
| 读取消息和工具调用记录 | `POST /api/session/events` | args.request（address） |
| 停止本轮回答 | `POST /api/session/cancel` | args.request（sessionId） |
| 修改排队中的消息 | `POST /api/session/updateQueue` | args.request（sessionId、itemId、action） |

**附件与用户确认**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 上传聊天附件或图片 | `POST /api/session/uploadFileBinary` | 查询 sessionId，查询 name（可选），查询 mediaType（可选），原始文件字节（application/octet-stream） |
| 上传 Base64 编码的附件 | `POST /api/fileUploads/upload` | args.agentId，args.request（data） |
| 读取对话中的图片附件 | `POST /api/session/attachment` | args.request（sessionId、attachment） |
| 回答智能体提出的问题 | `POST /api/userQuestions/answer` | args.agentId，args.callId，args.answer（answers） |
| 处理对话中的操作卡片 | `POST /api/actionCards/act` | args.agentId，args.cardId，args.verb |

<a id="s1-3"></a>
### 会话记录与导出

上次同步的记录可以直接查。在线会话的搜索、整理和导出需要沙盒运行。

**上次同步的会话 · 无需唤醒**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 列出上次同步的会话 | `GET /_ac/api/sessions` | 无必填参数 |
| 读取已同步的消息与工具记录 | `GET /_ac/api/sessions/{sessionId}` | 路径 sessionId |

**查找与导出在线记录**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 搜索对话内容 | `POST /api/session/search` | args.request（query） |
| 分页读取历史消息 | `POST /api/session/page` | args.request（address） |
| 导出对话为 Markdown | `GET /api/session.markdown` | 查询 sessionId |
| 下载会话日志 ZIP | `GET /api/session.export` | 查询 sessionId，查询 includeDescendants（可选） |
| 查询 Markdown 导出文件信息 | `HEAD /api/session.markdown` | 查询 sessionId |
| 查询 ZIP 导出文件信息 | `HEAD /api/session.export` | 查询 sessionId，查询 includeDescendants（可选） |

**整理在线会话**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 修改对话标题 | `POST /api/session/rename` | args.request（sessionId、title） |
| 从历史消息创建对话分支 | `POST /api/session/fork` | args.request（sessionId） |
| 置顶会话 | `POST /api/workspace/pinSession` | args.request（sessionId） |
| 取消置顶 | `POST /api/workspace/unpinSession` | args.request（sessionId） |
| 调整会话显示顺序 | `POST /api/workspace/insertSessionBefore` | args.request（workspaceId、sessionId） |
| 从工作区列表隐藏会话 | `POST /api/workspace/archiveSession` | args.request（sessionId） |
| 将隐藏的会话放回工作区 | `POST /api/workspace/unarchiveSession` | args.request（sessionId） |
| 隐藏工作区中全部可见会话 | `POST /api/workspace/archiveAllSessions` | args.request（workspaceId） |

**已读状态与反馈**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 更新已读或未读状态 | `POST /api/sessionStatus/mark` | args.sessionId，args.action |
| 订阅阅读进度变化 | `WS sessionStatus/follow` | args 为空对象 |
| 提交消息反馈 | `POST /api/messageFeedback/put` | args.request（sessionId、messageId、rating、ifVersion） |
| 列出消息反馈 | `POST /api/messageFeedback/list` | args.request（sessionId） |
| 删除消息反馈 | `POST /api/messageFeedback/delete` | args.request（sessionId、messageId、ifVersion） |
| 提交会话反馈 | `POST /api/sessionFeedback/record` | args.request（sessionId） |

<a id="s1-4"></a>
### 文件与工作区

取回上次保存的文件可直接下载。读取正在编辑的文件时先唤醒沙盒。发给模型的附件在“发消息与选模型”中。

**上次同步的文件 · 无需唤醒**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 列出上次同步的文件 | `GET /_ac/api/files` | 无必填参数 |
| 按工作区相对路径下载已同步文件 | `GET /_ac/api/files/download` | 查询 path |

**查看在线文件**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 浏览工作区目录 | `POST /api/workspaceFiles/list` | args.workspaceFileScopeId，args.path |
| 搜索工作区文件 | `POST /api/workspaceFiles/search` | args.workspaceFileScopeId，args.request（query、excludedPaths、includeHidden、respectGitignore） |
| 分页读取文本文件 | `POST /api/workspaceFiles/read` | args.workspaceFileScopeId，args.path，args.range |
| 读取文件的全部或部分字节 | `POST /api/workspaceFiles/readBytes` | args.workspaceFileScopeId，args.path，args.options |
| 查询文件大小、路径和版本 | `POST /api/workspaceFiles/stat` | args.workspaceFileScopeId，args.path |
| 按沙盒内绝对路径获取文件 | `GET /api/file` | 查询 path，查询 v（可选） |
| 查询在线文件的响应头 | `HEAD /api/file` | 查询 path，查询 v（可选） |
| 订阅文件或目录变化 | `WS workspaceFiles/changes` | args.workspaceFileScopeId，args.path |
| 查找可引用的文件 | `POST /api/fileReferences/list` | args.agentId，args.query |

**工作区和目录**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 订阅工作区与会话列表 | `WS workspace/follow` | args 为空对象 |
| 将已有目录添加为工作区 | `POST /api/workspace/create` | args.request（path） |
| 修改工作区名称 | `POST /api/workspace/rename` | args.request（workspaceId、title） |
| 调整工作区显示顺序 | `POST /api/workspace/insertBefore` | args.request（workspaceId） |
| 初始化默认工作区 | `POST /api/workspace/initializeDefault` | args 为空对象 |
| 移除工作区，保留文件与会话 | `POST /api/workspace/delete` | args.request（workspaceId） |
| 列出可选择的目录 | `POST /api/directoryPicker/list` | args 为空对象 |
| 创建目录 | `POST /api/directoryPicker/createDirectory` | args.path，args.name |
| 打开目录选择器 | `POST /api/directoryPicker/pick` | args 为空对象 |

**文件变更与预览**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 查看本轮改动的文件清单 | `GET /api/changes.summary` | 查询 sessionId，查询 seq |
| 对比单个文件的修改内容 | `GET /api/changes.diff` | 查询 sessionId，查询 seq，查询 index |
| 转换并预览办公文档 | `POST /api/officeKit/render` | args.workspaceFileScopeId，args.path，args.priority |
| 查询文档预览版本 | `POST /api/officeKit/generation` | args 为空对象 |

<a id="s1-5"></a>
### 网页定时任务

任务由沙盒内的 DSH 执行，结果投递到会话。外部系统创建的计划在“外部系统接入”下管理。

**创建和执行**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 创建网页定时任务 | `POST /api/schedule/create` | args.request（title、prompt、timing） |
| 修改或删除指定网页任务 | `POST /api/schedule/edit` | args.request |
| 立即执行一次，保留原定时间 | `POST /api/schedule/run` | args.request（id） |

**查询与清理**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 分页列出网页任务 | `POST /api/schedule/list` | args.request |
| 查看完整任务目录 | `POST /api/schedule/catalog` | args 为空对象 |
| 查看单个任务详情 | `POST /api/schedule/view` | args.request（id） |
| 查看执行历史 | `POST /api/schedule/history` | args.request（id、limit） |
| 查询任务结果的投递限制 | `POST /api/schedule/deliveryLimits` | args 为空对象 |
| 删除所有已结束的网页任务 | `POST /api/schedule/deleteInactive` | args 为空对象 |

[回到目录](#top)

<a id="area2"></a>
## 外部系统接入

业务客户端使用独立的 Bearer 令牌。网站登录和 DSH 插件的凭据不用于这些操作。

<a id="sdk-sessions"></a>
### DSH 会话与历史

仅限绑定账号的客户端。用 AresClaw 的 `workspace_id` 选沙盒，省略时使用该账号的默认沙盒。POST 在 JSON 中传，GET 在查询参数中传。查询也会按需唤醒目标沙盒。

| 操作 | 接口 | 说明 |
|---|---|---|
| 创建 | `POST /v1/agent/sessions` | 请求体为 `{"workspace_id":"ws-..."}` 或 `{}`。返回 `workspace_id` 和 `session_id`，请一起保存 |
| 列表 | `GET /v1/agent/sessions` | 只返回所选沙盒的会话 |
| 详情 | `GET /v1/agent/sessions/{sessionId}` | 查询运行状态、队列和待处理输入 |
| 历史 | `GET /v1/agent/sessions/{sessionId}/messages` | `records` 是按时间正序排列的 DSH 原生事件，默认读取最近 50 条消息 |
| 恢复 | `POST /v1/agent/sessions/{sessionId}/restore` | 请求体同创建。返回原会话状态和最近一页历史，不会再次提交消息 |
| 续聊 | `POST /v1/agent/runs` | 同时传两项 ID 和新的 `prompt`，按 `run_id` 取结果 |

翻看更早的历史时，将第一页的 `cursor` 固定传给 `through_seq`，将上一页的 `next_before_seq` 传给 `before_seq`，直到 `has_more=false`。可用 `max_messages` 调整每页消息数。

沙盒销毁后只能恢复已按工作区策略保存的会话。目标沙盒找不到会话时返回 404，不会切换到其他沙盒或创建替代会话。

```typescript
const session = await client.createSession(workspaceId)
const first = await client.continueSession(session, '列出项目文件')
await client.wait(first.run_id)
const restored = await client.restoreSession(session)
const next = await client.continueSession(restored, '继续分析其中的测试文件')
```

Python SDK 对应方法为 `create_session`、`list_sessions`、`get_session`、`session_messages`、`restore_session` 和 `continue_session`。创建结果或列表中的单条记录可直接作为会话参数。

<a id="s2-1"></a>
### 执行任务

用 prompt 提交任务，保存 run_id，按这个 ID 查询进度和最终回答。

**实时输出**

同一个 `POST /v1/agent/runs` 加 `Accept: text/event-stream` 即返回 SSE。普通提交仍返回 202 JSON。续聊时传目标工作区和会话，网关只订阅该沙盒的 DSH 原生 WebSocket。

```typescript
const session = { workspace_id: workspaceId, session_id: sessionId }
for await (const event of client.stream({ ...session, prompt: '继续分析' })) {
  if (event.type === 'text.delta') process.stdout.write(event.text)
}
```

```python
for event in client.stream("继续分析", workspace_id=workspace_id, session_id=session_id):
    if event["type"] == "text.delta":
        print(event["text"], end="", flush=True)
```

保存 `run.started` 的 `run_id`。工具事件为 `tool.started` 和 `tool.completed`，完成时 `run.completed.text` 是完整回答，避免重复拼接。断开订阅不会取消任务。若中途断流，可按 `run_id` 查询最终结果。用相同幂等键和请求体重试只返回已有任务快照，不补发历史增量。

**提交与查询**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 提交一次任务，获取 run_id | `POST /v1/agent/runs` | 请求头 Idempotency-Key（可选），JSON 必填 prompt |
| 查询任务进度、回答和结果文件 | `GET /v1/agent/runs/{runId}` | 路径 runId |
| 列出最近提交的任务 | `GET /v1/agent/runs` | 无必填参数 |
| 取消指定任务 | `POST /v1/agent/runs/{runId}/cancel` | 路径 runId |

<a id="s2-2"></a>
### 任务输入与结果文件

**按 DSH 会话保存和下载产物**

在普通提交、流式提交或续聊时，用 `outputs` 指定要保留的工作区根目录文件名。每次最多 20 个，合计不超过 16 MiB。任务成功后，网关已将这些文件保存到沙盒外。同名文件按轮次保留，每份都有独立的 `id` 和来源 `run_id`。未声明的工作区文件不会自动成为会话产物。

| 操作 | 接口 | 说明 |
| --- | --- | --- |
| 列出会话产物 | `GET /v1/agent/sessions/{sessionId}/artifacts?workspace_id=...` | `items` 按任务创建时间倒序排列，包含 `id`、`name`、`bytes`、`sha256`、`run_id` 和 `created_at`（毫秒） |
| 下载指定版本 | `GET /v1/agent/sessions/{sessionId}/artifacts/{artifactId}?workspace_id=...` | 返回文件字节，文件不存在或不属于该会话时返回 404 |

两项操作都使用原 SDK 客户端及其绑定账号，省略 `workspace_id` 时使用默认工作区。只查询已成功的个人任务，沙盒销毁后仍可调用，无需先恢复会话。保存好创建会话时返回的两个 ID 即可。

```typescript
const run = await client.continueSession(session, '把分析写到 report.txt', { outputs: ['report.txt'] })
await client.wait(run.run_id)
const { items } = await client.listArtifacts(session)
const report = items.find(item => item.run_id === run.run_id && item.name === 'report.txt')
if (report) await client.downloadArtifact(session, report.id)
```

```python
run = client.continue_session(session, "把分析写到 report.txt", outputs=["report.txt"])
client.wait(run["run_id"])
for item in client.list_artifacts(session)["items"]:
    if item["run_id"] == run["run_id"] and item["name"] == "report.txt":
        data = client.download_artifact(session, item["id"])
```

**批处理输入与按 ID 下载**

上传返回的 id 可传给批处理任务。执行成功后，从任务结果的 artifacts 中获取下载 ID。

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 上传任务输入文件 | `POST /v1/artifacts` | 查询 name，原始文件字节（application/octet-stream） |
| 下载任务文件 | `GET /v1/artifacts/{artifactId}` | 路径 artifactId |

<a id="s2-3"></a>
### 定时计划

用 at 约定单次执行时间，或用 cron 配置周期。用 schedule_id 管理计划，用 run_id 查询某一次执行。

**创建与查询**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 创建一次性或周期计划 | `POST /v1/agent/schedules` | 请求头 Idempotency-Key（可选），JSON 必填 prompt 和 at 或 cron |
| 列出当前客户端的计划 | `GET /v1/agent/schedules` | 无必填参数 |
| 查看计划详情和下次执行时间 | `GET /v1/agent/schedules/{scheduleId}` | 路径 scheduleId |

**执行与管理**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 立即额外执行一次 | `POST /v1/agent/schedules/{scheduleId}/run` | 路径 scheduleId，请求头 Idempotency-Key（可选） |
| 查看计划历次执行结果 | `GET /v1/agent/schedules/{scheduleId}/runs` | 路径 scheduleId |
| 暂停计划 | `POST /v1/agent/schedules/{scheduleId}/pause` | 路径 scheduleId |
| 恢复计划 | `POST /v1/agent/schedules/{scheduleId}/resume` | 路径 scheduleId |
| 删除计划 | `DELETE /v1/agent/schedules/{scheduleId}` | 路径 scheduleId |

[回到目录](#top)

<a id="area3"></a>
## 开发与维护

排查运行问题、管理智能体和插件、接入客户端时使用。扩展功能取决于宿主环境及插件状态。

<a id="s3-1"></a>
### 智能体与工具

查看技能、命令和权限，管理智能体预设、目标与子任务。

**技能、命令与工具**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 查看当前会话可用技能 | `POST /api/skills/list` | args.request（sessionId） |
| 列出可执行命令 | `POST /api/commands/list` | args.agentId |
| 直接执行已注册命令 | `POST /api/commands/execute` | args.agentId，args.line，args.submittedAttachments |
| 订阅指定工具的执行结果 | `WS toolResults/watch` | args.request（sessionId、seq） |
| 检查 MCP 服务连接 | `POST /api/mcpManager/probe` | args.name |
| 订阅 MCP 服务状态 | `WS mcpManager/watch` | args 为空对象 |
| 重启 MCP 服务 | `POST /api/mcpManager/restart` | args.name |
| 列出网页搜索服务 | `POST /api/web/listProviders` | args 为空对象 |

**智能体预设与权限**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 列出智能体预设 | `POST /api/agentPresets/list` | args 为空对象 |
| 查看预设的插件配置 | `POST /api/agentPresets/read` | args.agentPreset |
| 查看会话当前生效的预设 | `POST /api/agentPresets/composed` | args.agentId |
| 为会话选择预设 | `POST /api/agentPresets/select` | args.agentId，args.agentPreset |
| 列出权限方案 | `POST /api/permissionPresets/catalog` | args 为空对象 |
| 切换权限方案 | `POST /api/permissionPresets/set` | args.request（sessionId、preset） |

**目标管理**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 创建目标 | `POST /api/goals/create` | args.agentId，args.request（objective） |
| 查询当前目标 | `POST /api/goals/get` | args.agentId |
| 修改目标或轮数上限 | `POST /api/goals/edit` | args.agentId，args.ref（id、revision），args.request |
| 暂停追踪目标 | `POST /api/goals/pause` | args.agentId，args.ref（id、revision） |
| 恢复追踪目标 | `POST /api/goals/resume` | args.agentId，args.ref（id、revision） |
| 标记目标完成 | `POST /api/goals/complete` | args.agentId，args.ref（id、revision） |
| 清除当前目标 | `POST /api/goals/clear` | args.agentId，args.ref（id、revision） |

**团队与子智能体**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 开关智能体团队 | `POST /api/agentTeams/setEnabled` | args.agentId，args.enabled |
| 向子智能体发送消息 | `POST /api/subagents/prompt` | args.request（requestId、childSessionId、delivery、content） |
| 为子智能体选择模型 | `POST /api/subagents/selectModelByUser` | args.request（childSessionId、provider、model） |
| 停止子智能体执行 | `POST /api/subagents/interruptByUser` | args.childSessionId |

<a id="s3-2"></a>
### 终端与后台进程

这里管理沙盒中的终端和进程。业务系统提交的任务使用外部系统接入下的执行任务。

**终端**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 查询工作目录和终端限制 | `POST /api/terminal/environment` | args.agentId |
| 列出可用 Shell | `POST /api/terminal/shells` | args.agentId |
| 创建终端 | `POST /api/terminal/create` | args.agentId，args.request（id、cols、rows） |
| 列出终端 | `POST /api/terminal/list` | args.sessionId |
| 连接终端输入和输出 | `WS terminal/attach` | args.agentId，args.id |
| 保持终端连接 | `WS terminal/retain` | args.sessionId，args.id |
| 订阅终端列表变化 | `WS terminal/watch` | args.sessionId |
| 修改终端名称 | `POST /api/terminal/rename` | args.agentId，args.id，args.title |
| 把输入控制权交回智能体 | `POST /api/terminal/handBack` | args.agentId，args.id，args.confirmed |
| 关闭终端并结束进程 | `POST /api/terminal/close` | args.agentId，args.id |

**后台进程**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 订阅后台进程列表 | `WS job/list` | args.request（sessionId） |
| 订阅指定进程的输出 | `WS job/follow` | args.request（jobId） |
| 终止指定后台进程 | `POST /api/job/kill` | args.request（sessionId、jobId） |

<a id="s3-3"></a>
### 模型服务与设置

配置模型来源和服务凭据。只想更换对话模型时，使用网站功能下的选模型接口。

**模型服务**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 列出已接入的模型服务 | `POST /api/llm/listProviders` | args 为空对象 |
| 查询可配置的模型服务 | `POST /api/llm/listConfigurableProviders` | args 为空对象 |
| 探测服务支持的模型 | `POST /api/llm/discoverModels` | args.settingsNs，args.request |
| 初始化账号默认模型 | `POST /api/models/initializeDefaultModel` | args 为空对象 |

**服务凭据**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 查询凭据配置状态 | `POST /api/credentials/describe` | args.refs |
| 保存服务凭据 | `POST /api/credentials/set` | args.ref，args.value |
| 移除服务凭据 | `POST /api/credentials/unset` | args.ref |

**应用配置**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 查看配置项和脱敏值 | `POST /api/settings/describe` | args 为空对象 |
| 合并更新配置 | `POST /api/settings/update` | args.ns，args.patch |
| 按字段路径修改配置 | `POST /api/settings/mutate` | args.ns，args.ops |
| 整体替换指定配置 | `POST /api/settings/replace` | args.ns，args.section |
| 在本机编辑器打开配置文件 | `POST /api/settings/openSettingsDocument` | args 为空对象 |

<a id="s3-4"></a>
### 账号与设备

这里管理 DSH 账号、连接器和远程设备。网站登录使用“网站功能”中的登录接口。

**DSH 账号与通知**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 发起 DSH 账号登录 | `POST /api/account/startSignIn` | args.client（version、locale、timezoneOffsetSeconds），args.callbackOrigin，args.loginSource |
| 取消 DSH 账号登录 | `POST /api/account/cancelSignIn` | args.attemptId |
| 查看账号登录状态 | `POST /api/account/getState` | args 为空对象 |
| 订阅账号状态 | `WS account/watch` | args 为空对象 |
| 接收凭据到期通知 | `WS account/watchExpiry` | args 为空对象 |
| 读取账号资料 | `POST /api/account/getProfile` | args.client（version、locale、timezoneOffsetSeconds） |
| 查询账号余额 | `POST /api/account/getBalance` | args.client（version、locale、timezoneOffsetSeconds） |
| 检查账号是否有任务在运行 | `POST /api/account/hasRunningAccountTasks` | args 为空对象 |
| 查询通知列表 | `POST /api/account/getNotifications` | args.client（version、locale、timezoneOffsetSeconds） |
| 查看通知内容 | `POST /api/account/getNotificationContent` | args.id，args.client（version、locale、timezoneOffsetSeconds） |
| 上报通知操作 | `POST /api/account/reportNotificationEvent` | args.id，args.event，args.client（version、locale、timezoneOffsetSeconds） |
| 退出 DSH 账号 | `POST /api/account/signOut` | args.client（version、locale、timezoneOffsetSeconds） |

**连接器账号**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 发起连接器授权 | `POST /api/connectorAccounts/start` | args.key，args.operation |
| 订阅连接器账号状态 | `WS connectorAccounts/watch` | args 为空对象 |
| 取消连接器授权 | `POST /api/connectorAccounts/cancel` | args.key，args.id |

**设备与远程访问**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 列出关联设备 | `POST /api/deviceHub/list` | args 为空对象 |
| 维持当前设备在线状态 | `WS deviceHub/presence` | args 为空对象 |
| 上报浏览器信息 | `POST /api/deviceHub/reportBrowserDetails` | args.details |
| 上报设备识别结果 | `POST /api/deviceHub/reportRecognition` | args.source，args.evidence |
| 请求指定设备退出 | `POST /api/deviceHub/requestLogout` | args.deviceId |
| 订阅远程访问权限 | `WS remoteAccess/follow` | args 为空对象 |
| 发起远程连接邀请 | `POST /api/remoteConnection/create` | args 为空对象 |
| 获取远程登录链接 | `POST /api/remoteConnection/loginUrl` | args 为空对象 |
| 查询邀请状态 | `POST /api/remoteConnection/status` | args.id |
| 撤销连接邀请 | `POST /api/remoteConnection/cancel` | args.id |
| 查询设备配对请求 | `POST /api/remoteConnection/pairingRequests` | args 为空对象 |
| 处理设备配对请求 | `POST /api/remoteConnection/decidePairing` | args.id，args.decision |
| 提交原生配对申请 | `POST /pairing/request` | JSON 必填 id、secret |
| 查询原生配对状态 | `POST /pairing/status` | JSON 必填 id、secret |
| 取消原生配对 | `POST /pairing/cancel` | JSON 必填 id、secret |

<a id="s3-5"></a>
### 插件管理

查询已装插件、安装与更新插件包，或排查动态插件运行问题。

**查询插件**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 查看插件加载状态 | `POST /api/pluginInventory/list` | args 为空对象 |
| 列出插件 | `POST /api/pluginManager/listPlugins` | args 为空对象 |
| 列出插件包 | `POST /api/pluginManager/listBundles` | args 为空对象 |
| 查询插件包详情 | `POST /api/pluginManager/readBundleDetail` | args.name，args.language |
| 查询可用版本 | `POST /api/pluginManager/listVersions` | args.name |
| 查询插件源 | `POST /api/pluginManager/registries` | args 为空对象 |
| 选择响应最快的插件源 | `POST /api/pluginRegistryProbe/fastest` | args 为空对象 |
| 检查插件包 | `POST /api/pluginManager/inspect` | args.spec |
| 查看推荐插件 | `POST /api/pluginRecommendations/describe` | args.agentId，args.cardId |
| 读取插件详情图片 | `GET /api/plugin-manager/detail-file` | 查询 bundle，查询 document，查询 path，查询 sources（可选） |

**安装、升级与停用**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 安装插件包 | `POST /api/pluginManager/installBundle` | args.spec |
| 等待安装完成 | `POST /api/pluginManager/waitForInstall` | args.requestId |
| 取消安装 | `POST /api/pluginManager/cancelInstall` | args.requestId |
| 更新插件包 | `POST /api/pluginManager/updateBundle` | args.name，args.version |
| 启用或停用插件包 | `POST /api/pluginManager/setBundleEnabled` | args.name，args.enabled |
| 启用或停用单个插件 | `POST /api/pluginManager/setPluginEnabled` | args.id，args.enabled |
| 移除插件包 | `POST /api/pluginManager/removeBundle` | args.name |
| 查询版本兼容例外 | `POST /api/pluginManager/listVersionExemptions` | args 为空对象 |
| 修改版本兼容例外 | `POST /api/pluginManager/setVersionExemption` | args.packageVersion，args.runtimeVersion，args.enabled |
| 订阅前端插件更新 | `WS pluginEvents/follow` | args 为空对象 |

**动态插件运行与排错**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 查询动态插件清单 | `POST /api/dynamicCordisRunner/inventory` | args 为空对象 |
| 获取客户端代码 | `POST /api/dynamicCordisRunner/getClientCode` | args.agentId，args.pluginId，args.pluginRunId |
| 调用宿主方法 | `POST /api/dynamicCordisRunner/invoke` | args.pluginId，args.pluginRunId，args.method，args.args |
| 处理插件运行请求 | `POST /api/dynamicCordisRunner/resolveRequestRun` | args.requestId，args.resolution |
| 启动宿主端代码 | `POST /api/dynamicCordisRunner/runHostHalf` | args.agentId，args.pluginId，args.packageId，args.mode，args.requestId，args.approveFutureVersions |
| 提交客户端运行结果 | `POST /api/dynamicCordisRunner/settleUserRun` | args.agentId，args.pluginId，args.resolution |
| 从面板停止插件 | `POST /api/dynamicCordisRunner/stopFromPanel` | args.agentId，args.pluginId |
| 从面板移除插件 | `POST /api/dynamicCordisRunner/undefineFromPanel` | args.agentId，args.pluginId |
| 同步检查清单 | `POST /api/dynamicCordisRunner/syncInspectManifest` | args.providers |
| 回传检查结果 | `POST /api/dynamicCordisRunner/resolveInspectQuery` | args.agentId，args.requestId，args.resolution |
| 上报客户端检查失败 | `POST /api/dynamicCordisRunner/reportClientGuardFailure` | args.agentId，args.pluginId，args.pluginRunId，args.failure（message） |
| 上报渲染错误 | `POST /api/dynamicCordisRunner/reportRenderFailure` | args.agentId，args.pluginId，args.pluginRunId，args.failure（slot、message、abdicated） |

<a id="s3-6"></a>
### 客户端与桌面

供前端同步界面和调用宿主桌面。桌面打开操作依赖宿主系统支持。

**界面状态与实时事件**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 订阅会话控制状态 | `WS session/control` | args 为空对象 |
| 订阅会话运行状态 | `WS session/observeState` | args.request（sessionId） |
| 仅接收新增会话事件 | `WS session/observeEvent` | args.request（address） |
| 读取会话界面数据 | `POST /api/session/projections` | args.request（sessionId） |
| 订阅会话界面数据变化 | `WS session/observeProjections` | args.request（sessionId） |
| 列出可引用的会话 | `POST /api/sessionReferenceResolver/candidates` | args.agentId，args.query |
| 保持当前答题等待 | `WS userQuestions/attachWait` | args.agentId，args.callId |
| 订阅答题超时状态 | `WS userQuestions/watchTimeout` | args.agentId，args.id |
| 取消当前问题的超时限制 | `POST /api/userQuestions/holdTimeout` | args.agentId，args.id |
| 接收客户端事件 | `WS $events` | args 为空对象 |
| 回传事件处理结果 | `POST /api/$events/result` | args.clientId、eventId、outcome |
| 建立 DSH 原生连接 | `GET /connect` | 查询 token，查询 interactions（可选） |

**宿主桌面**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 查询宿主桌面可用性 | `GET /api/present.host` | 无必填参数 |
| 检查桌面能否打开文件 | `POST /api/desktopFiles/canOpen` | args 为空对象 |
| 查询支持文件的应用 | `POST /api/desktopFiles/applications` | args.request（path） |
| 在桌面打开文件 | `POST /api/desktopFiles/open` | args.request（path） |
| 查询可打开交付文件的应用 | `GET /api/present.open` | 查询 sessionId，查询 seq，查询 index，查询 action（可选） |
| 打开或定位交付文件 | `POST /api/present.open` | 查询 sessionId，查询 seq，查询 index，查询 action（可选），查询 application（可选） |
| 查询可打开变更文件的应用 | `GET /api/changes.open` | 查询 sessionId，查询 seq，查询 index，查询 action（可选） |
| 打开或定位变更文件 | `POST /api/changes.open` | 查询 sessionId，查询 seq，查询 index，查询 action（可选），查询 application（可选） |
| 查询本机应用列表 | `GET /open-in-app/apps` | 无必填参数 |
| 读取应用图标 | `GET /open-in-app/icon/{appId}` | 路径 appId |
| 用本机应用打开指定目录 | `POST /open-in-app/open` | JSON 必填 app、path |

<a id="s3-7"></a>
### 健康检查与网页资源

仅检查服务是否可访问时，调用健康检查即可。页面和脚本供浏览器加载。

**服务检查**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 检查网关运行和存储模式 | `GET /_ac/health` | 无必填参数 |

**网页入口**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 跳转到门户首页 | `GET /_ac` | 无必填参数 |
| 显示门户首页 | `GET /_ac/` | 无必填参数 |
| 打开对话网页 | `GET /` | 无必填参数 |
| 打开对话网页入口文件 | `GET /index.html` | 无必填参数 |

**静态资源**

| 我要做什么 | 请求或订阅名 | 参数 |
| --- | --- | --- |
| 加载门户样式 | `GET /_ac/portal.css` | 无必填参数 |
| 加载门户脚本 | `GET /_ac/portal.js` | 无必填参数 |
| 加载活动上报脚本 | `GET /_ac/activity.mjs` | 无必填参数 |
| 加载浏览器兼容脚本 | `GET /_ac/http-compat.js` | 无必填参数 |
| 获取已缓存的前端资源清单 | `GET /_ac/api/web-assets` | 无必填参数 |

[回到目录](#top)

<a id="chat"></a>
## 示例一 · 登录后发消息

1. 用浏览器访问 `GET /_ac/login`。按站点启用的方式完成登录。

   - **OAuth 2.0 / OIDC**　网关返回 302 并写入临时 HttpOnly Cookie，浏览器前往认证中心。认证完成后，由同一浏览器在 300 秒内回到 `GET /_ac/oauth/callback`，携带 `code` 和 `state`。如传 `iss`，它应匹配配置的发行方。网关通过 PKCE 授权码流程校验身份，按 `issuer + sub` 映射已有账号，成功后返回 303，跳转到 `/_ac/`。认证中心不可用时登录入口可返回 502，回调失败或账号未映射时返回 401。Postman 中的回调条目只供查阅，请勿复制或重放真实授权码。
   - **账号密码**　未启用 OAuth 时返回登录页。可在 Postman 设置 `user` 和 `pass`，以 URL 编码表单发送 `POST /_ac/login`，成功返回 303。OAuth 启用时此接口返回 405。

   两种登录方式都使用网关会话 Cookie。HTTP 回环环境使用 `acaccess`，启用安全 Cookie 时使用 `__Host-acaccess`。门户退出调用 `POST /_ac/logout`，上游登录状态由认证中心管理。

2. 发送 `POST /_ac/api/wake`，等待 `state=running`。采用 OAuth 时，网关在建立或重新建立 DSH 登录态时向认证插件发送 `Cookie: w3-sso=<access_token>`。业务调用方无需提交该 Cookie。后续 HTTP 与 WebSocket 代理仅使用 DSH 登录后签发的会话 Cookie。手动休眠调用 `POST /_ac/api/sleep`，再用 `wake` 恢复。

3. 发起 `POST /api/session/create` 创建会话。集合会保存 `result.value.sessionId`。续聊时，用 `POST /api/session/list` 找到已有会话，将其 ID 填入 `sessionId`。列表参数是 `{"_request":{}}`。`GET /_ac/api/sessions` 读取最近归档，和在线会话列表的时点可能不同。
4. 由企业 DSH 插件提供模型。可先调 `POST /api/models/catalog` 查询当前账号可用模型，再调 `POST /api/session/selectModel` 更改会话选择。集合中模型标识仅作示例。
5. 发送 `POST /api/session/prompt`。`result.value.accepted=true` 仅表示已受理。可接着调用 `session/wait` 和 `session/events` 读取结果。要接收流式输出，先按下节建立订阅，再发消息。

每次 HTTP RPC 使用新的 `rpcId`，消息内的 `requestId` 用于关联本轮输入。URL 中 `/api/` 后的字符串须与 `method` 相同。以下为提交提示词的 JSON 示例。

```json
{
  "type": "client-request",
  "rpcId": "a0000000-0000-4000-8000-000000000001",
  "method": "session/prompt",
  "payload": {
    "args": {
      "request": {
        "sessionId": "example-session",
        "requestId": "b0000000-0000-4000-8000-000000000002",
        "mode": "queue",
        "content": [
          {
            "type": "text",
            "text": "你好，请简短回复。"
          }
        ]
      }
    }
  }
}
```

HTTP 200 时也要检查 `result.ok`。失败详情在 `result.error`。若返回 multipart，请解析 `metadata` 和对应的二进制分段。示例中的 ID、名称、路径和空字符串须按实际数据替换。

<a id="stream"></a>
## 示例二 · 实时接收回复

使用 `ws://127.0.0.1:14318/api/remote.mux`，HTTPS 部署使用 wss。连接要携带相同站点的登录 Cookie。带 Origin 时必须与网关同源。Postman 普通 HTTP 集合不含 WebSocket 连接。

用真实会话 ID 替换 `example-session`，以文本帧发送以下 JSON。

```json
{
  "type": "open",
  "streamId": "s1",
  "endpoint": "session/follow",
  "payload": {
    "args": {
      "request": {
        "address": {
          "kind": "session",
          "sessionId": "example-session"
        },
        "maxMessages": 10,
        "activate": true,
        "assistantStream": true
      }
    }
  }
}
```

收到 `type=item` 且 `value.type=snapshot` 后提交消息。按 `streamId` 区分并发订阅。

| 事件 | 处理 |
| --- | --- |
| `value.type=assistant-stream` | 当 `value.frame.type=chunk` 且 `value.frame.chunk.type=text-delta` 时追加 `value.frame.chunk.text` |
| `value.type=event` | `value.event.type=turn/end` 时检查 `value.event.data.reason.kind`，completed 表示正常完成 |
| `type=error` 或 `type=end` | 处理流错误或结束。需要取消订阅时发送 `{"type":"cancel","streamId":"s1"}` |

<a id="sdk"></a>
## 示例三 · 从外部系统执行任务

`/v1` 使用独立注册的客户端凭据。网站登录 Cookie 和传给 DSH 认证插件的 `w3-sso` 都不用于这些接口。

- 请求头使用 `Authorization: Bearer <token>`，在 Postman 填 `agentToken`。支持服务端登记的 PAT 或映射到已登记主体且带 `aresclaw.run` 权限的 JWT。
- 提交任务后按 `run_id` 查询。成功后读取 `text`、`artifacts`。`waiting` 需要人工处理，`unknown` 表示执行结果待确认。客户端应先确认执行情况，避免重复提交。
- `personal` 仅限绑定账号的客户端。用 `workspace_id` 指定 AresClaw 工作区，省略时进入账号默认沙盒。新建会话只传 `workspace_id`，续聊时再带上该沙盒的 `session_id`。
- `batch` 支持 `input_artifact_ids`。输入文件总计最多 16 MiB，文件名去重时忽略大小写。输入和输出列表各最多 20 项。
- `POST /v1/artifacts?name=example.txt` 直接发送文件字节。下载使用返回的 `id`。集合会保存新建的 `runId`、`scheduleId` 和 `artifactId`。归档下载使用 `archivePath`，归档会话详情使用 `archiveSessionId`。
- 创建任务、创建计划、立即执行计划可启用 `Idempotency-Key` 请求头。同一次重试使用相同的键，新业务请求生成新键。任务和计划按服务端配置分配沙盒。当前接口不接受 `code`、`template` 或 `model` 参数。

提交批处理任务时使用 `POST /v1/agent/runs` 和 `application/json`。

```json
{
  "mode": "batch",
  "prompt": "请简短介绍你的能力。"
}
```

## 导入与版本

导入 [完整 OpenAPI](aresclaw-all.openapi.json) 或 [Postman 集合](aresclaw-gateway.postman_collection.json)。也可单独导入 [网关部分](aresclaw-gateway.openapi.json) 或 [DSH 部分](dsh.openapi.json)。请按需逐条发送请求，集合含删除、休眠和运行模型等操作。

网关 OpenAPI 包含 41 个 HTTP 操作。DSH `0.3.0-rc.3` 默认模板声明 180 个 HTTP 操作，共 221 个 HTTP 操作。另有 24 个 WebSocket 逻辑流。

- 网关路由依据 `src/server/app.ts`、`src/server/portal-api.ts`、`src/server/web-assets.ts`、`src/agent/http.ts` 与 `src/agent/tasks.ts`。登录与代理逻辑见 `src/auth/web-oauth.ts`、`src/runtime/pool.ts` 及 `src/proxy/dsh-client.ts`。
- [DSH 方法目录](dsh-catalog.json) 按默认 Linux Web 模板静态分类。可选插件、桌面专用和未启用的方法不计入默认清单。企业插件和实际权限会影响可用方法及模型。
- 本目录已按源码整理，具体上线状态需在内网核对。`GET /_ac/api/web-assets` 可查询预缓存网页资源。模型代理、CubeAPI、envd、运维平台不在网站外部 API 范围内。
