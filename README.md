# AresClaw Cloud

**K8s + CubeSandbox · Final v1.2**　[实现与实测记录](docs/final-v1.2-status.md) · [内网生产部署](deploy/intranet/production/README.md) · [上线验收](deploy/intranet/acceptance/README.md) · [SDK 沙盒接口](sdk/SANDBOX.md)

[内网从 Git 构建并部署 K8s + CubeSandbox](deploy/intranet/FROM-GIT.md) · [DSH 插件接入](deploy/intranet/template/README.md) · [两库 SQL](deploy/intranet/sql/README.md)

[Windows 快速开始、SDK 接入与验证记录](docs/implementation.md) · [架构方案](docs/final-architecture-plan.md) · [评审结论](docs/design-review.md) · [OpenAgentCore 选型](docs/sdk-evaluation.md)

本项目独立于 DSH 仓库。当前实现包含 Web 网关、账号环境复用、定时唤醒、任务和产物 API、[Python SDK](sdk/aresclaw.py) 与 [TypeScript SDK](sdk/aresclaw.ts)。以下 19444 部分介绍原有灰度版。新代码尚未部署到该端口。

公共门户和 TypeScript 网关管理用户登录、沙盒生命周期与 S3 持久化。北京模板中的原版 `@deepseek-ai/dsh@0.3.0-rc.3` 提供 Web 页面、会话、模型调用和工具执行。DSH 源码保持原样。

## 19444 的运行流程

1. 用户登录 `/_ac/` 后可通过 S3 索引查看已保存的会话和下载文件。首次进入云工作区才创建沙盒。同一账号的多个会话共享该实例和 DSH 进程，默认空闲 5 分钟后回收。
2. 网关用 E2B SDK 创建北京沙盒，指定 `secure: true` 和 `network.allowPublicTraffic: false`。如果创建响应缺少流量令牌，网关终止本次创建。用户服务与 envd 控制接口的凭据独立。
3. 已有存档时，网关从 S3 并行读取两份归档并校验 SHA-256。envd 的文件接口传输压缩包，短时执行的 `guest/archive.mjs` 校验路径并解压，完成后才启动 DSH。
4. `src/runtime/envd-control.ts` 用 `sandbox.commands.run` 在普通用户下执行 `setpriv --no-new-privs` 和原版 `dsh --profile web`，绑定沙盒内具体 IPv4 地址的 3081 端口。网关从启动输出取得一次性登录地址，再换取 DSH 会话凭据。模型请求从沙盒直连厂商，模型凭据由阿里云出网规则替换。
5. 网关将 HTTP 和 WebSocket 直接转给 `sandbox.getHost(3081)`，在服务端添加流量令牌与 DSH Cookie。浏览器只保存门户登录凭据。云端没有 3080 代理。旧模板里的 Bridge 脚本不运行，新构建的云模板也不再复制这些脚本。本地开发模式仍保留独立的 Bridge 以支持没有 envd 的环境。
6. 网关定期检查工作区、会话和个人配置变动。回收时先校验 DSH 进程身份、发送 SIGTERM 并等待退出，再分别压缩 `/workspace/project` 和 `/home/user/.dsh-cloud`。网关上传不可变 S3 对象及索引，回读校验后按版本条件更新 manifest，再销毁沙盒并确认控制面返回 404。归档失败时中止主动销毁并尝试续租。
7. 文件和会话直接用 S3 管理，创建工作区、归档与恢复均不要求 Git。原有隐藏文件保留。工作区排除 `node_modules`、`.venv`、`__pycache__` 和 `.cache` 等目录。每个账号的 `dsh-state.tar.zst` 同时保存 `$DSH_HOME/profiles/`，包含 Web 个人设置、插件选择、依赖清单、锁文件、已安装的包及其目录内相对链接。插件包不会出现在工作区下载清单或历史会话索引里。

## 插件和个人设置

恢复发生在原版 DSH 读取配置之前，无需再次安装已归档的插件。Node 模板若只有 Corepack，网关在沙盒内为普通用户提供 pnpm 命令。首次安装可能需要访问包仓库，已归档的插件启动时无需再次下载。浏览器本地设置、沙盒中另装的系统软件、指向归档目录外的链接和绝对链接不随个人配置恢复。旧存档没有的内容需要重新设置一次。写入个人配置的用户密钥也会随私有归档持久化，应限制 S3 访问权限。

单份云端归档压缩后上限为 100 MiB。正常回收以回读校验和清单更新成功为前提，实例意外消失只能恢复到最近一次成功同步。

已配置云端测试环境时，编译后执行 `node scripts/verify-profiles.mjs`。脚本在随机账号中创建两个临时沙盒，使用原版 `dsh plugin` 安装测试包，检查定期同步、回收及重新启动后插件实际读取的个人设置，最后删除该测试账号的临时 S3 对象。

## 本地运行与验证

```bash
npm ci
npm ci --prefix template --ignore-scripts
npm run typecheck
npm run build
npm test
npm run verify:local
node template/aliyun.mjs --check
```

使用 Node 24.22.3 启动本地开发服务。网关优先读取项目内 `template/node_modules` 的原版 DSH 0.3.0-rc.3。

```bash
ARES_USE_HOST_DSH_CREDENTIALS=0 npm run dev
# 访问 http://127.0.0.1:4318/_ac/
# 本地开发默认账号：demo1 / dev-demo1，demo2 / dev-demo2（可通过 ARES_DEV_PASS_DEMO1/2 覆盖）
```

## 北京灰度模板

构建机需要阿里云 CLI 和现有沙箱团队的模板管理权限。网关只需要 E2B 接入参数、S3 和模型配置，不依赖构建机。启动前由部署环境提供凭据，不将密钥写入镜像或构建参数。

```sh
# 设置 SANDBOX_TEAM_ID。非默认 CLI 配置还可设置 ALIYUN_PROFILE 和 ALIYUN_CONFIG_PATH。
node template/aliyun.mjs --check
node template/aliyun.mjs
# 如果构建进程被中断，配置 ARES_BUILD_ID 为刚返回的模板 ID，重复上行命令即可继续查询。
# 需要原位更新时，同时指定 ARES_BUILD_ID、对应的 E2B_TEMPLATE_NAME 和 --update。
```

构建使用阿里云北京官方运行镜像、Node 24.22.3、固定版本 DSH 和 `guest/web.patch.yml`。临时 Web 进程只用于生成编译缓存，退出后清理临时目录。验证脚本使用合成会话和普通文本文件，先检查原版 API、端口鉴权、模型、文件，再释放第一个沙盒并在新实例验证恢复。S3 和浏览器流程另行通过部署入口验证。

```sh
# 在服务机上提供 E2B_API_KEY 和模型环境变量。E2B_TEMPLATE 使用状态为 ready 的模板 ID。
export ARES_MODE=aliyun-e2b
unset ARES_RUNTIME_BUNDLE
npm run build
npm run verify:aliyun
# 可选。独立空白沙盒准备原版 Web 的公共版本化 JS 和 CSS，完成后回收。
export ARES_WEB_ASSETS="$PWD/.data/web-assets"
node scripts/prepare-web-assets.mjs
# 配置 S3_ENDPOINT、S3_BUCKET、S3_ACCESS_KEY、S3_SECRET_KEY、S3_PREFIX 和账号来源后启动。
ARES_STORAGE_MODE=s3 npm start
```

模板更新后重新准备同版本静态资源。只有已认证请求且 URL 完全匹配时才使用这些文件。网关在启动时校验模板 ID 和每个文件的 SHA-256。原版首页、工作区、API、WebSocket 和其他插件仍由用户沙盒提供。模型请求从沙盒直连厂商，令牌由阿里云出口规则替换。DSH 由普通用户运行，启动程序通过 setpriv 限制子进程提权。

## 启动耗时

门户的「运行与存档记录」和 `GET /_ac/api/state` 的 `dsh-ready.elapsedMs` 记录最近一次实际创建。每次计时单位均为毫秒，事件只在当前网关进程内保存。已有实例直接复用，没有新的创建事件。

| 字段 | 实际范围 |
| --- | --- |
| manifest | 读取账号的 S3 存档清单 |
| create | 请求 E2B 创建实例，直到取得沙盒句柄 |
| envd | envd 接收启动命令并返回后台进程句柄 |
| readAndVerify | 并行下载工作区和 DSH 存档，校验两份摘要 |
| import | 并行传输、校验并解压到各自目录，等两者完成 |
| dshWait | 从取得进程句柄到原版 DSH 打印就绪地址 |
| auth | 使用一次性启动地址换取沙盒内 Web 会话 |
| workspace | 打开或创建工作区，必要时重命名 |
| fingerprint | 建立后续增量检测所需的文件指纹 |
| total | 后端唤醒总耗时。浏览器导航、页面渲染和模型推理另计 |

云端要求预装 DSH 的模板。回滚需要恢复对应的旧网关构建和兼容模板，避免混用不同启动方式。
