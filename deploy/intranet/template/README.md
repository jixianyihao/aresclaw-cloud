# DSH 插件接入口与沙盒模板

有内网仓库和 x86_64 Docker BuildKit 的机器负责构建。能运行 kubectl、Python 3.8+ 和 Bash 的 Linux 机器负责注册。两步可以在同一台机器执行。以下命令都从交付包根目录运行。

单节点开发按第 1 至 4 节操作。生产双池按第 1 节准备插件，再按第 5 至 7 节构建、分发和切换。

## 1. 接入你们维护的 DSH 插件

交付包只提供文件放置位置和认证传递。首次安装可以保留原样，先看网站、工作区和 DSH 会话。要使用内网模型和企业认证，请由插件维护方准备好 Linux x86_64 可运行的插件及其依赖。

| 包内位置 | 沙盒内位置 | 用途 |
| --- | --- | --- |
| `template/overlay/dsh/` | `/opt/dsh/` | 按你们的插件加载方式放文件，目录可自行创建。若使用 npm 包，可在此目录下保留 `node_modules/` 的相对路径 |
| [web.patch.yml](overlay/aresclaw/web.patch.yml) | `/opt/aresclaw/web.patch.yml` | 保留连接设置，按插件约定追加 DSH 加载配置 |
| `site.env` 中的 `DSH_ALLOW_OUT` | CubeSandbox 网络策略 | 按 Cube 的 allowOut 语法填插件所需目标，请写具体主机或 IP，多个用英文逗号分开。在沙盒侧核对 DNS、证书信任和访问权限 |

构建脚本将整个 `overlay/` 复制到 `/opt/`。文件由 UID 1000 读取，构建期间没有网络，也不会自动发现、安装或注册插件。请勿放入密钥、开发机的配置目录或个人令牌。网关使用 `ARES_DSH_PLUGIN_MODE=1`，由 DSH 插件管理模型、模型授权及连接。网关没有配置模型服务地址，未开通用互联网出口。

OAuth 登录时，网关在首次建立 DSH 登录态及需要重建时将 `Cookie: w3-sso=<access_token>` 发给沙盒。认证插件在登录请求处理该 Cookie，后续对话使用 DSH 会话。密码登录没有 OAuth 令牌。请在内网验证插件能识别对应用户，并确认日志里没有令牌原文。

## 2. 构建或沿用模板

新建别名用 1 到 64 位小写字母、数字或连字符，以字母或数字开头，不能带 `tpl-` 或 `snap-` 前缀。已有兼容模板时，可把 `CUBE_TEMPLATE` 设为其 ID 或别名，跳过下文构建和注册。该模板应具备相同的 envd、UID、DSH 启动路径、目录权限和 Web 登录行为，详见 [Dockerfile](Dockerfile) 与 [启动逻辑](../source/aresclaw-cloud/src/runtime/envd-control.ts)。

填写 `site.env` 并完成镜像导入后，使用有推送权限的账号登录内网仓库。Docker 与 skopeo 的登录状态可能相互独立。

```bash
source ./site.env
docker login "${REGISTRY%%/*}"
bash template/build.sh
```

构建只向 Docker 提交 `template/Dockerfile` 、`template/overlay/` 和 `assets/dsh-linux-amd64.tgz`。基础镜像是内网的 `cubesandbox-base:latest`，包内版本带 envd 2026.16、tini 和 UID 1000 的 user。脚本离线展开 Node、DSH 0.3.0-rc.3 和 Web 配置，检查工作目录、DSH 目录与编译缓存权限，向项目推送 `ac-dsh-warm:$DSH_IMAGE_TAG`。若仓库设置了标签不可变，首次成功后可跳过重复构建。

## 3. 让 CubeSandbox 创建模板

先确认计算节点在线，MinIO 已有 `cube-volumes` 桶，CubeTemplateCenter 能解析、访问并信任内网镜像仓库。执行人需有读取 `cube-api-key` 和使用 `ac-cube-api` 端口转发的权限。

若模板镜像需要认证，执行下面这条命令。输入只读仓库账号和密码，脚本通过 CubeAPI 的 `registryUsername`、`registryPassword` 传给模板构建流程。K8s Pod 的 `imagePullSecrets` 不会自动给模板中心使用。

```bash
bash template/register.sh --private
```

若允许内网匿名拉取此镜像，改用 `bash template/register.sh`。脚本从所选命名空间读取 CubeAPI 密钥，使用临时回环端口转发访问 `POST /templates`。只输出任务标识和状态，退出即关闭端口转发。首次创建后最多等待 30 分钟。若同名模板已存在，只检查状态和别名。更新插件时同时更换 `DSH_IMAGE_TAG` 和 `CUBE_TEMPLATE`，构建并注册新别名。切换网关或业务模板映射后，新建实例使用新模板，运行中和暂停中的实例保留原版本直至回收。

## 4. 启动网关前核对

看到 `模板已就绪 ac-dsh-warm tpl-…` 后再部署网关。本包从镜像生成内网自己的 XFS 模板快照，初始规格 2 vCPU、4096 MiB 内存、4 GiB 可写层。开发机的快照、访问令牌、会话与密钥都不参与构建。模板内部的 `49983/health` 是 envd 探针，`3081` 留给 DSH，两个端口均由 CubeProxy 转发。

模板就绪后，网关通过 `CUBE_WARM_STANDBY=1` 预热空沙盒。它启动并停止一次 DSH，日志出现 `CUBE_STANDBY_READY` 表明首次预热已完成。正式分配时才恢复用户目录并建立 DSH 登录态。

若任务失败，在 CubeOps 中按任务 ID 查看阶段。拉取阶段重点检查镜像地址、只读权限和 CA，制品上传阶段检查 MinIO，快照阶段检查计算节点注册、XFS、KVM 及双向网络。

## 5. 构建生产镜像

按 [计算节点说明](../compute/README.md) 准备 `prod.env`。构建机要有同版本网关源码和 `assets/dsh-linux-amd64.tgz`。放一个 PEM 格式内网根 CA 公共证书到 `assets/intranet-ca.crt`，不带私钥。`DSH_TOOLS_IMAGE` 指向内网已预装工具的 CubeSandbox 基础镜像，保留官方 envd、tini 和 UID/GID 1000 的 user。

可复用现有工具镜像。需要从头构建时，从内网源准备 `assets/dsh-tools/` 目录。`debs/` 放与基础镜像 Ubuntu 版本匹配的 amd64 和 all 包及全部缺失依赖，包含 git、curl、openssl、ca-certificates、python3、python3-pip、python3-venv、build-essential、ripgrep、zstd、util-linux。`bin/` 放内网审核过的 Linux amd64 可执行文件 uv、micromamba、独立版 pnpm、支持 `--skip-if-unchanged` 的 restic。`SHA256SUMS` 使用制品发布端提供且已验证的摘要，按 `sha256sum debs/*.deb bin/*` 格式记录相对路径。工具镜像和业务镜像分别用固定的版本标签。

```bash
source ./prod.env
DOCKER_BUILDKIT=1 docker build --platform linux/amd64 --network=none \
  --build-arg BASE="$REGISTRY/cubesandbox-base:latest" \
  -f template/Tools.Dockerfile -t "$DSH_TOOLS_IMAGE" assets/dsh-tools
docker push "$DSH_TOOLS_IMAGE"
```

```bash
export SITE_ENV=./prod.env
ARES_SOURCE="$repo" bash template/build.sh --production
```

构建使用临时 HOME，以 user 身份执行 DSH 帮助命令生成 `/opt/dsh-compile` 缓存，验证非空后删除临时 HOME。构建会移除基础镜像赋予 user 的免密 sudo。备份程序 `/usr/local/bin/ac-backupd` 只允许 root 执行。[排除文件](restic.exclude) 仅匹配项目中的构建产物，不会滤掉 DSH 插件依赖。令牌、restic 密码和用户数据不进镜像。每次备份的主要触发点在网关，`preStop` 调用 `ac-backupd flush` 仅作回收兜底。

## 6. 两个模板分别注册

生产镜像构建时卸载 sudo、清除普通文件的 setuid 位并检查结果。旧模板及其运行中的实例不会因此自动更新。切换别名前需在候选模板上复核权限隔离。

从 CubeOps 复制实际节点 ID，替换下面的示例。相同镜像在两个池分别创建 XFS 模板，每个池首次列齐所有节点。脚本通过 kubectl 临时转发 CubeAPI，逐一核对副本状态与另一池正式别名的节点。首次两池请串行执行。私仓认证时追加 `--private`。

```bash
export SITE_ENV=./prod.env
bash template/register.sh --pool interactive --node interactive-1 --node interactive-2
bash template/register.sh --pool sdk-batch --node batch-1
# 新节点上线后仅向该节点分发，复用既有模板 ID，已就绪副本不会重复构建。
bash template/register.sh --pool interactive --redo --node interactive-3
```

正式别名分别为 `dsh-interactive` 与 `dsh-sdk`。CubeMaster 通过 `template_locality` 选有副本的节点。创建使用 `nodes`，追加节点向 `POST /templates/{id}` 传 `distribution_scope`，避免未限定范围的分发。两池规格均为 1000 毫核、2048 MiB、4G 可写层。仅支持 x86_64 向上扩容，CPU 每次增加 1000 毫核，上限 8000，内存每次增加 128 MiB，上限 8192 MiB。可写层在新建沙盒时由 `rootfsSize` 按 512 MiB 步进扩容。

## 7. 灰度、切换与回退

更新 `DSH_IMAGE_TAG` 并按第 5 节重建。新别名须使用所属池正式别名加连字符的前缀。按当前池的完整节点列表构建。使用返回的模板 ID 在灰度工作区确认原有配置、插件、对话和恢复兼容后再切换。新旧模板均保留副本以便回退，扩容时也要考虑回退模板所覆盖的节点。

```bash
export SITE_ENV=./prod.env
bash template/register.sh --pool interactive --alias dsh-interactive-v2 \
  --node interactive-1 --node interactive-2 --node interactive-3
old=tpl-replace-current-id
new=tpl-replace-candidate-id
bash template/register.sh --pool interactive --move-from "$old" --target "$new"
# 仅需回退时执行
# bash template/register.sh --pool interactive --move-from "$new" --target "$old"
```

脚本检查当前别名、全部副本及节点一致性，随后调用 `PUT /templates/{id}/alias`，再读回核实。CubeAPI 没有并发版本条件，请串行切换。一个模板只能绑定一个别名，正式别名迁移后灰度别名消失。运行中和暂停中的沙盒仍使用原模板，只有下一次通过正式别名新建时才生效。业务模板若直接绑定模板 ID，需单独更新其映射。
