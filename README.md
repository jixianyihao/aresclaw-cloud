# AresClaw Cloud

AresClaw 在企业内网提供 DSH 网页和任务 API。员工在门户管理自己的多个沙盒，业务系统通过 SDK 指定沙盒、创建会话、续聊和下载产物。Kubernetes 运行网关和 CubeSandbox 控制面，Linux 计算节点运行微虚机。DSH 和工具在用户的微虚机里运行。

## 从哪里开始

| 目标 | 入口 |
| --- | --- |
| 从 Git 在内网编译和部署 | [源码构建](deploy/intranet/FROM-GIT.md) → [两库 SQL 和业务模板](deploy/intranet/sql/README.md) → [生产部署](deploy/intranet/production/README.md) |
| 使用已经准备好的离线包 | [安装入口](deploy/intranet/START-HERE.md) · [离线重建](deploy/intranet/source/README.md) |
| 接入业务系统 | [网关与 DSH 接口目录](docs/api/README.md) · [交互式索引](docs/api/index.html) · [SDK 指南](sdk/SANDBOX.md) · [Python](sdk/aresclaw.py) · [TypeScript](sdk/aresclaw.ts) |
| 配置不同业务的沙盒 | [业务对象与生命周期](docs/business-domain-model.md) · [可编辑流程图](docs/sandbox-lifecycle-fsm.drawio) · [模板与插件](deploy/intranet/template/README.md) |
| 查看架构、排查登录和恢复问题 | [4+1 架构视图](docs/implementation.md) · [运行参考](docs/implementation.md#reference) · [备份与导出](deploy/intranet/backup-proxy/README.md) · [编码建议](AGENTS.md) |

**接入时保存 `sandbox_id` 和 `session_id`。** 前者标识用户选择的 AresClaw 沙盒，后者标识其中的 DSH 对话。网关在业务库的 `sandboxes` 表中维护沙盒与当前 CubeSandbox 实例的对应关系。销毁实例后重建，`sandbox_id` 保持不变，`cube_sandbox_id` 随实例更换。恢复依赖上次成功保存的数据。要保留个人配置和自装 Skill，请选允许这两项的业务模板。

## 本机开发

本机开发使用 Node.js 24 和 npm。在仓库根目录安装网关和 DSH 依赖，编译并启动服务。

```sh
npm ci
npm run typecheck
npm run build
npm ci --prefix template --ignore-scripts
ARES_USE_HOST_DSH_CREDENTIALS=0 npm run dev
```

Windows x64 可用 [PowerShell 脚本](scripts/setup-windows.ps1)准备本地 Node、项目依赖和编译产物。

```powershell
.\scripts\setup-windows.ps1
$env:ARES_USE_HOST_DSH_CREDENTIALS = '0'
npm.cmd run dev
```

访问 [本机门户](http://127.0.0.1:4318/_ac/)。仅在 `local` 模式且没有配置账号来源时，默认开发账号为 `demo1`，密码为 `dev-demo1`，可用 `ARES_DEV_PASS_DEMO1` 覆盖。上述命令关闭读取宿主机 DSH 凭据，真实推理需要另行配置。

`local` 模式直接使用开发机资源，数据默认写入 `.data/`。微虚机部署见 [K8s + CubeSandbox](deploy/cubesandbox/README.md)，多副本网关与 Restic 备份见[生产部署](deploy/intranet/production/README.md)，阿里云 E2B 配置见[运行模式](docs/implementation.md)。
