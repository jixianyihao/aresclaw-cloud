# AresClaw Cloud

AresClaw 是面向企业内网的 DSH 多租户 Web 网关与云沙盒平台。员工经企业 W3 OIDC 登录后，在门户管理自己的多个云沙盒；Kubernetes 运行无状态网关副本、Restic 备份代理与 CubeSandbox 控制面，Linux 计算节点运行微虚机，DSH 与工具插件在隔离微虚机内运行。

## 从哪里开始

| 目标 | 入口 |
| --- | --- |
| 从 Git 在内网编译和部署 | [源码构建](deploy/intranet/FROM-GIT.md) → [两库 SQL 和业务模板](deploy/intranet/sql/README.md) → [生产部署](deploy/intranet/production/README.md) |
| 使用已经准备好的离线包 | [安装入口](deploy/intranet/START-HERE.md) · [离线重建](deploy/intranet/source/README.md) |
| 查阅网关与 DSH 接口 | [网关与 DSH 接口目录](docs/api/README.md) · [交互式索引](docs/api/index.html) |
| 配置不同业务的沙盒 | [业务对象与生命周期](docs/business-domain-model.md) · [可编辑流程图](docs/sandbox-lifecycle-fsm.drawio) · [模板与插件](deploy/intranet/template/README.md) |
| 查看架构、排查登录和恢复问题 | [4+1 架构视图](docs/implementation.md) · [运行参考](docs/implementation.md#reference) · [备份与导出](deploy/intranet/backup-proxy/README.md) · [编码建议](AGENTS.md) |

**网关以 `sandbox_id` 作为稳定业务主键。** 业务库的 `sandboxes` 表统一维护沙盒元数据、当前 `cube_sandbox_id`、加密凭据与最后确认的 Restic 快照。销毁实例后重建，`sandbox_id` 保持不变，`cube_sandbox_id` 随实例更换，文件与会话经来宾 Restic 从 S3（`users/<owner_sub>/sandboxes/<sandbox_id>/`）恢复。要保留个人配置和自装 Skill，请选允许这两项的业务模板。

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

`local` 模式下，每个沙盒的 DSH 数据保存在 `.data/sandboxes/<sandbox_id>/home/.dsh/`。从旧版本升级时，停服后将各沙盒 `home/` 下的 `.dsh-cloud` 重命名为 `.dsh`。如目标已存在，先核对数据，避免覆盖。微虚机内使用 `/home/aresclaw/.dsh/`，见 [K8s + CubeSandbox](deploy/cubesandbox/README.md) 和[生产部署](deploy/intranet/production/README.md)。
