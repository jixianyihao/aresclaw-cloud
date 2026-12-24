# DSH 插件接入口与沙盒模板

有内网仓库和 x86_64 Docker BuildKit 的机器负责构建。能运行 kubectl、Python 3.8+ 和 Bash 的 Linux 机器负责注册。两步可以在同一台机器执行。以下命令都从交付包根目录运行。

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
