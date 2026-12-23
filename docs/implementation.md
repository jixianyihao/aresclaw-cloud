# AresClaw 企业网关使用说明

Windows 项目在 `D:\code\aresclaw-cloud`。网关用 TypeScript 编写。员工打开原版 DSH Web，业务系统可用 HTTP、Python 或 TypeScript 提交任务。一个员工账号同时使用一个个人执行环境，DSH 自己管理多个对话。系统批处理有独立的工作目录和生命周期。

## 在 Windows 上试跑

在 Windows PowerShell 进入项目。已安装依赖时直接运行下面的检查。测试使用临时目录和本机回环端口，完成后自动退出。

```powershell
Set-Location -LiteralPath 'D:\code\aresclaw-cloud'
$env:ARES_USE_HOST_DSH_CREDENTIALS = '0'
$env:PATH = (Join-Path $PWD '.runtime\node_modules\node-win-x64\bin') + ';' + $env:PATH
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
npm.cmd run verify:local
```

新副本需要先安装 Windows x64 的 Node 24 和 npm，再运行 `.\scripts\setup-windows.ps1`。安装脚本按两份锁文件安装网关和 DSH，并在 `.runtime` 下单独安装 Node 24.22.3。系统 Node 和其他项目不受影响。

需要手动打开页面时，在上述终端执行 `npm.cmd start`，用本机浏览器打开 [开发门户](http://127.0.0.1:4318/_ac/)。开发用的账号见 [README](../README.md#本地运行与验证)。真实对话需要由运行环境另行提供 `DEEPSEEK_API_KEY` 或 `MINIMAX_CN_API_KEY`。`verify:local` 自建测试模型端点，只对该次回归有效。开发服务仅供本机可信用户使用，DSH 调用工具时拥有当前 Windows 用户的文件访问能力。

## 请求如何运行

| 入口 | 网关处理 | 结束后的行为 |
| --- | --- | --- |
| Web 登录和查看历史 | 读取账号、会话和工作区索引 | 不启动 DSH |
| 进入工作区、切换对话和追问 | 查找账号实例。首次启动先恢复文件，再启动原版 DSH。已有实例直接复用 | 默认空闲 5 分钟。最后一个用户登出会尝试提前回收，正在执行的任务会推迟回收 |
| SDK 个人任务 | 由服务端凭据确定账号，按 `session_id` 追问，或选择 `workspace_id` 新建对话 | 保存本轮回答和指定产物，个人存档完成后才将任务标记成功。无网页在线时普通追问仍可复用 5 分钟 |
| SDK 系统批处理 | 分配临时环境，仅导入该调用方提供的输入文件 | 导出指定文件后销毁环境，保留任务记录和产物 |
| 原版 DSH 计划 | 归档时记录最近一次到期时间。网关提前唤醒，DSH 向原对话投递 | 网关不再重复投递，执行结束且无活动用户后回收 |
| SDK 计划 | 数据库保存单次时间或 Cron。每次按计划 ID 和到期时间创建一条任务 | 同一触发时间只生成一条运行记录，后续按个人或批处理规则执行 |

## 业务系统接入

网关默认没有可调用的 SDK 客户端。服务端的 `ARES_AGENT_CLIENTS` 为 JSON 数组。每个元素需要唯一的 `id`，另提供 `tokenSha256` 或 `subject`。`tokenSha256` 是高强度随机令牌的 SHA-256 小写十六进制摘要。调用端发送 `Authorization: Bearer <原始令牌>`。不要把原始令牌写进项目、前端或镜像。

绑定 `user` 后，调用方有权访问该账号的个人空间和对话。未绑定的应用只能使用批处理。调用方不能通过请求头或正文切换员工身份。该授权粒度为整个账号。每个应用应使用不同的客户端标识，停用后不要将原标识分配给其他应用。

OAuth 接入使用 `ARES_OAUTH_ISSUER`、`ARES_OAUTH_AUDIENCE` 和 HTTPS 的 `ARES_OAUTH_JWKS_URL`。将客户端的 `subject` 配成已授权主体。JWT 必须通过签名、签发方、受众、到期时间和 `aresclaw.run` 权限检查。Web 登录仍由原门户处理。

| 接口 | 用法 |
| --- | --- |
| `POST /v1/agent/runs` | 提交 `prompt`，可指定 `mode` 为 `personal` 或 `batch`。重试时沿用原 `Idempotency-Key` |
| `GET /v1/agent/runs` 和 `GET /v1/agent/runs/{id}` | 列出最近 100 个任务或读取单个任务状态、回答、会话 ID 和产物 |
| `POST /v1/agent/runs/{id}/cancel` | 可取消排队任务和运行中的独立任务。已投递的个人任务需从原对话取消，避免中断同一对话的其他请求 |
| `POST /v1/agent/schedules` | 指定带时区的 ISO 时间 `at` 或五字段 `cron`。默认时区为 `Asia/Shanghai` |
| `GET /v1/agent/schedules` 和 `GET /v1/agent/schedules/{id}` | 查计划。单个计划支持 `DELETE`，子路径支持 `POST pause`、`POST resume`、`POST run` 和 `GET runs` |
| `POST /v1/artifacts?name=report.csv` 和 `GET /v1/artifacts/{id}` | 上传二进制文件或读取本调用方的产物。批处理输入合计最多 16 MiB，单个产物最多 16 MiB，输出文件名限工作区根目录 |

Python 3.10 以上可在项目根目录使用 [Python SDK](../sdk/aresclaw.py)。[TypeScript SDK](../sdk/aresclaw.ts) 供 Node 服务使用。以下示例中的地址和令牌来自调用方环境，业务单号需按实际请求生成并在重试时复用。

```python
import os
from sdk.aresclaw import AresClaw

api = AresClaw(os.environ["ARES_ORIGIN"], os.environ["ARES_TOKEN"])
run = api.submit("列出工作区里的文件并总结内容", mode="personal", key="inventory-20261222-01")
result = api.wait(run["run_id"])
if result["state"] == "succeeded":
    print(result["text"])
    api.submit("按类型分组", session_id=result["session_id"], key="inventory-20261222-02")
else:
    print(result["state"], result.get("error"))
```

`waiting` 表示需要用户处理，`unknown` 表示已投递但结果尚未确认。请先查原会话和业务结果。工作进程丢失后，网关只重新排队尚未投递的任务。涉及发信、下单或写入外部系统时，业务接口也需按单号去重。

## 部署参数和恢复

| 配置 | 行为 |
| --- | --- |
| `ARES_MODE=local` | 本机默认值，使用本地进程和开发 Bridge，供单机测试 |
| `ARES_MODE=aliyun-e2b` | 沿用阿里云 E2B SDK、envd 和原版 Web。配置 `E2B_API_KEY`、`E2B_TEMPLATE`、账号与模型授权。可另设 `E2B_BATCH_TEMPLATE`。模板选择本身不保证物理节点分池 |
| `ARES_DATABASE_URL` | PostgreSQL 连接串。未配置时使用 `.data/agent.db` 中的 SQLite。任务正文、结果和计划进入数据库，应限制访问并备份 |
| `ARES_STORAGE_MODE=s3` | 由 `S3_BUCKET`、`S3_ENDPOINT`、`S3_ACCESS_KEY`、`S3_SECRET_KEY` 和 `S3_PREFIX` 指定存储位置。存储服务需要支持条件写入。默认开发模式使用本地目录 |
| `ARES_RESTIC_BIN` | 指向可执行文件。仓库需事先初始化，并配置 `RESTIC_REPOSITORY`、`RESTIC_PASSWORD_FILE` 和对应的存储授权。启用后项目归档只在 restic 保存，恢复旧版本时仍能读此前的普通压缩包 |
| `ARES_IDLE_TIMEOUT_MS`、`ARES_SYNC_INTERVAL_MS` | 默认空闲 300000 毫秒，周期存档间隔 60000 毫秒。Web 回复可先显示，回收必须等待最后一次成功保存 |
| `ARES_WAKE_LEAD_MS`、`ARES_WAKE_BATCH` | 默认提前 10000 毫秒唤醒，每轮最多 10 个账号 |
| `ARES_RUN_CONCURRENCY`、`ARES_MAX_RUN_MS` | 默认每个工作进程同时处理 4 个 SDK 任务，默认等待结果 1 小时 |

存档时先写入工作区、DSH 状态和门户索引，逐项读回校验，再用条件写入切换版本。DSH 状态含会话、计划和个人配置。工作区与插件目录采用不同的依赖排除规则。产物是任务主动发布的独立副本，即便工作区以后被覆盖也能按 ID 下载。

启用 restic 时，网关将工作区 tar 送入 restic。只有备份退出码为 0 且读回校验通过才发布新版本。网关在切换版本前预记较早的到期时间，发布完成再校准数据库。中途退出最多可能导致提前唤醒，具体投递仍由 DSH 决定。备份失败会中止本次主动销毁。节点突然损坏时只能恢复上次成功提交的版本。配置 restic 后，历史引用所在的仓库、密码和访问权限也要一并保留。

## 已验证范围

| 测试环境 | 已通过的检查 |
| --- | --- |
| Windows x64，Node 24.22.3，原版 DSH 0.3.0-rc.3 | 编译、类型检查、22 项测试、门户登录、HTTP 页面、WebSocket 101、真实 Shell 写文件、销毁重建、会话恢复、个人追问、TypeScript SDK 批处理、定时唤醒与自动回收 |
| macOS，临时 PostgreSQL 16、MinIO 和 restic 0.20.0 | 8 次同号并发提交只生成一个任务。过期持有者不能提交，丢失结果不会自动重放。工作区从 restic 恢复，S3 未另存工作区压缩包。跨调用方读取文件返回 404 |
| macOS，Python 3.11 | 对编译后的网关运行 `python3 -B scripts/verify-sdk.py`，检查文件传输、计划创建、暂停、恢复、删除和越权拒绝 |

两套端到端测试均在本地启动原版 DSH，模型由本地测试服务器响应。HTTP 和 WebSocket 测试没有覆盖人工浏览器操作。服务集成回归需要本机 Docker、POSIX shell 和已装好的 DSH。设置 `ARES_TEST_RESTIC` 为 restic 可执行文件的绝对路径后运行 `npm run verify:services`，脚本会创建并清理两个临时容器。

## 仍需上线前验证

- [原架构方案](final-architecture-plan.md) 和[架构评审](design-review.md)描述了目标架构。本版由 AresClaw 网关直接调用 DSH。[OpenAgentCore 选型](sdk-evaluation.md)只作参考。尚未接入 OpenAgentCore 调度、CubeSandbox、企业实际身份源或保密 Skill。
- 租约限制同账号同时运行。多个网关之间尚无跨节点请求转发，Web 登录态保存在本进程。当前按单网关试用，不能据此承诺故障无感切换或千人并发。
- 工作区仍需整包导出和恢复，开发模式压缩包默认上限 100 MiB，restic 的原始 tar 暂存上限 512 MiB。25 GB 工作区仍需分块或按需恢复方案。
- 尚未在现有内网服务、真实阿里云沙盒、真实模型及生产 S3 上复验本次改动。独立 Windows 项目不需要 Mac 常驻。
