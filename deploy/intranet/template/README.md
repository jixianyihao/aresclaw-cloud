# DSH 沙盒模板构建与注册

以下命令在 [Git 构建目录](../FROM-GIT.md) 或离线包根目录执行。先确认 `assets/dsh-linux-amd64.tgz` 已由[源码构建](../source/README.md)生成。构建机需要 Linux x86_64、Docker BuildKit 和镜像推送权限，注册机需要 Bash、Python 3、kubectl，以及读取 `cube-api-key` 和转发 `service/ac-cube-api` 端口的权限。

## 选择镜像和业务模板

| 目标 | 构建参数 | 推送的镜像名 | 注册参数及默认 Cube 别名 |
| --- | --- | --- | --- |
| [单节点开发](../START-HERE.md) | 无 | `ac-dsh-warm` | 无池参数，读取 `CUBE_TEMPLATE`，默认 `ac-dsh-warm` |
| 开发者交互 | `--production` | `ac-dsh-warm` | `--pool interactive` → `dsh-interactive` |
| 标准受管交互 | `--standard`，基于同标签生产镜像 | `ac-dsh-standard` | `--pool standard` → `dsh-standard` |
| SDK 批处理 | 复用 `--production` 镜像 | `ac-dsh-warm` | `--pool sdk-batch` → `dsh-sdk` |

`interactive` 和 `standard` 可使用同一组交互节点，`sdk-batch` 使用独立节点。基础版和生产版共用镜像名，构建时用不同的 `DSH_IMAGE_TAG`，避免覆盖。基础版不含 `ac-backupd`，不支持来宾侧 Restic 备份与恢复。

各版本均以 `aresclaw`（UID/GID 1000）运行 DSH。默认工作目录 `/home/aresclaw/workspace` 和数据目录 `/home/aresclaw/.dsh` 是同级的真实目录，权限均为 `0700`。

Cube 注册只生成镜像模板和别名。网关按 [业务模板表](../sql/README.md) 的 `code` 查找 `cube_template_id`，并分别读取 `profile_persist`、`allow_skill_install`、`workspace_backup`、`session_persist` 等策略。使用标准模板时将 `standard` 指向 `dsh-standard`，关闭个人配置和自装 Skill。需要保留自装 Skill 和个人配置时将 `developer` 指向 `dsh-interactive`，开启相应字段。两者可同时开启文件与会话备份。只改表中开关不能给只读镜像增加写权限。

[生产站点示例](../production/site.example.yaml) 的 `businessTemplateCode` 为 `standard`。发布前需登记并启用对应业务模板。预热和未单独指定模板的默认沙盒均使用该绑定。`interactiveTemplate` 提供 `CUBE_TEMPLATE` 的值，不能替代缺失的显式绑定。已有沙盒保留自己的 `sandboxes.backup_enabled` 和 `session_persist`。

## 放置企业插件

| 构建目录 | 沙盒位置或作用 |
| --- | --- |
| `template/overlay/dsh/` | 映射到 `/opt/dsh/`。放置 Linux amd64 插件及依赖，保留所需的 `node_modules/` 相对路径 |
| [web.patch.yml](overlay/aresclaw/web.patch.yml) | 映射到 `/opt/aresclaw/web.patch.yml`。按插件约定配置加载入口 |
| `site.env` 的 `DSH_ALLOW_OUT` 或生产站点的 `allowOut` | 填写 DNS、插件及依赖所需的具体出站目标。生产清单另加入备份代理和 S3 预签名端点 |

[Dockerfile](Dockerfile) 解包时排除归档内的 `web.patch.yml`，再将 `overlay/` 复制到 `/opt/`。内网镜像使用本目录的补丁，不会自动继承 `guest/web.patch.yml` 的改动。构建不会安装企业插件依赖。UID 1000 需要能读取插件，镜像中不要写入用户数据、私钥、访问令牌或站点密钥。

两种模板都使用非特权账号 `aresclaw`（UID/GID 均为 1000）的 `~/.dsh/`（`/home/aresclaw/.dsh/`）。允许用户安装 Skill 的模板应将 `/home/aresclaw/.agents/skills` 留空或不创建该目录。[来宾启动逻辑](../../../src/runtime/envd-control.ts)将它链接到 `/home/aresclaw/.dsh/agent-skills`。如果恢复出的备份已经包含目标目录，镜像中同名的非空目录会阻止建立链接，导致 DSH 无法启动。

升级时同步更新网关、备份代理和两种模板。更换模板只影响新建或重建的实例，休眠实例仍保留旧进程和旧备份程序。有可用快照的实例可通过[备份恢复](../backup-proxy/README.md)迁入新模板。没有快照的实例须保留原机，先核对数据，再停用旧进程、将原账号和组重命名为 `aresclaw`（保留 UID/GID）、迁移家目录、更新备份程序和 Skill 链接，并验证 DSH 重启。若两个目录都有数据，先核对差异，避免直接覆盖。

内网清单使用 `ARES_DSH_PLUGIN_MODE=1`，模型及授权由插件管理。OAuth 登录后，网关建立或重建 DSH 登录态时把 `Cookie: w3-sso=<access_token>` 交给认证插件。后续对话使用 DSH 会话。密码登录没有 OAuth 令牌。接入后验证身份映射和日志脱敏。

## 构建镜像

单节点开发使用 `site.env`。已有兼容模板时可直接填写 `CUBE_TEMPLATE` 的 ID 或别名，跳过构建和注册。核对 envd、用户 UID/GID、DSH 启动路径、目录权限及 Web 登录行为。

```bash
source ./site.env
docker login "${REGISTRY%%/*}"
SITE_ENV=./site.env bash template/build.sh
```

生产环境按[计算节点说明](../compute/README.md)准备 `prod.env`，在 `assets/intranet-ca.crt` 放一个 PEM 格式内网根 CA 公共证书。`DSH_TOOLS_IMAGE` 需保留 CubeSandbox 基础镜像的 envd、tini、sudo 和 UID/GID 1000 的 `user`。

若没有工具镜像，按 [Tools.Dockerfile](Tools.Dockerfile) 准备 `assets/dsh-tools/`。在 `debs/` 放入与基础镜像 Ubuntu 版本匹配的 git、curl、openssl、ca-certificates、python3、python3-pip、python3-venv、build-essential、ripgrep、zstd、util-linux 及缺失依赖。在 `bin/` 放入 uv、micromamba、独立版 pnpm 和支持 `--skip-if-unchanged` 的 restic。校验 `SHA256SUMS` 里每个制品的来源与摘要，路径相对工具目录。

```bash
source ./prod.env
docker login "${REGISTRY%%/*}"
DOCKER_BUILDKIT=1 docker build --platform linux/amd64 --network=none \
  --build-arg BASE="$REGISTRY/cubesandbox-base:latest" \
  -f template/Tools.Dockerfile -t "$DSH_TOOLS_IMAGE" assets/dsh-tools
docker push "$DSH_TOOLS_IMAGE"
```

已有工具镜像可从这里开始。脚本优先查找 `source/aresclaw-cloud/guest/ac-backupd`，直接在仓库的 `deploy/intranet/` 运行时可回退到仓库根目录。使用其他源码目录时将 `ARES_SOURCE` 指向同一版本仓库的绝对路径。

```bash
export SITE_ENV=./prod.env
bash template/build.sh --production
# 提供受管版时再执行
bash template/build.sh --standard
```

两种模板都保留 `sudo`。构建时清理旧账号 `user` 的免密规则，内网运维授权由站点的 `sudoers` 管理。生产镜像只保留 `/usr/bin/sudo` 的 setuid 位。DSH 以 `aresclaw` 运行，启动时设置 `no_new_privs`。DSH 内的终端、插件和自动任务继承该限制，不能通过 `sudo` 提权。需要提权的运维操作使用独立的管理终端。

生产镜像安装仅 root 可执行的 `/usr/local/bin/ac-backupd` 和[排除规则](restic.exclude)。[标准版](Standard.Dockerfile) 预生成只读 `profiles/web/`，仅 `cordis.yml` 留给 DSH 启动时写入。需创建锁文件的设置更新会被拒绝。会话与附件目录仍允许用户写入。备份范围和恢复条件见[备份代理](../backup-proxy/README.md)。

## 注册与分发

先确认计算节点在线、Cube 制品桶可写、CubeTemplateCenter 能访问并信任镜像仓库。注册使用临时回环端口转发，并轮询模板状态，最长等待 1800 秒。私仓创建任务时追加 `--private`，在交互终端输入只读仓库凭据。K8s 的 `imagePullSecrets` 不会自动传给模板中心。

单节点开发执行下列命令，允许匿名拉取时省略 `--private`。

```bash
SITE_ENV=./site.env bash template/register.sh --private
```

生产环境将示例节点替换为 CubeOps 实际节点 ID。首次注册每个模板时列出该模板的全部目标节点，按顺序执行。按需注册标准模板，避免只注册交互镜像却在业务表里引用未创建的 `dsh-standard`。

```bash
export SITE_ENV=./prod.env
bash template/register.sh --pool interactive --node interactive-1 --node interactive-2
bash template/register.sh --pool standard --node interactive-1 --node interactive-2
bash template/register.sh --pool sdk-batch --node batch-1
```

[注册脚本](register.py) 使用 XFS、4G 可写层、envd 探针 `49983/health` 和 DSH 端口 `3081`。单节点模板为 2000 毫核、4096 MiB。按池注册的模板初始为 1000 毫核、2048 MiB，上限为 8000 毫核、8192 MiB，配置了 `preStop` 调用 `ac-backupd flush`。模板参数与网关的配额记录分开核对。

同名别名已存在时脚本只校验，不会替换镜像。新增节点用 `--redo` 分发既有模板，不能同时传 `--private`。同一交互池的两种模板要分别分发。

```bash
export SITE_ENV=./prod.env
bash template/register.sh --pool interactive --redo --node interactive-3
bash template/register.sh --pool standard --redo --node interactive-3
```

确认别名、模板 ID 和副本均已就绪后再启用业务映射。开启 `CUBE_WARM_STANDBY=1` 时，日志 `CUBE_STANDBY_READY` 表示已预热一个未分配实例。注册失败时在 CubeOps 按任务 ID 检查镜像拉取、CA、制品桶、KVM、XFS 和节点连通性。

## 版本切换与回退

使用新的镜像标签和别名。别名由 1 到 64 个小写字母、数字或连字符组成，以字母或数字开头，禁用 `tpl-`、`snap-` 前缀。生产候选别名以对应正式别名加连字符开头。切换前确认插件、配置与[备份恢复](../backup-proxy/README.md)兼容，保留覆盖相同节点的旧版副本以便回退。

```bash
export SITE_ENV=./prod.env
bash template/register.sh --pool interactive --alias dsh-interactive-v2 \
  --node interactive-1 --node interactive-2 --node interactive-3
# 核实两份模板 ID 后再设置 old 和 new
bash template/register.sh --pool interactive --move-from "${old:?}" --target "${new:?}"
# 回退时反向切换
# bash template/register.sh --pool interactive --move-from "$new" --target "$old"
```

脚本检查当前别名和新旧副本节点，调用 `PUT /templates/{id}/alias` 后再读回。接口没有并发版本条件，请串行切换。直接绑定模板 ID 的映射需单独更新。别名变更只影响后续按该别名创建的实例，运行中和暂停中的原实例不会自动换版。
