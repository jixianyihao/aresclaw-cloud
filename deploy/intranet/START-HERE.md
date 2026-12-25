# AresClaw 内网开发环境 V2 安装与交接

本文适用于单节点开发环境。采用外置 PostgreSQL、Redis Sentinel、S3 与独立双池的 Final v1.2 环境，请从[生产部署](production/README.md)进入，按[现场验收](acceptance/README.md)验证。

从 Git 拉取源码时先按 [内网构建说明](FROM-GIT.md) 准备好本地构建目录。已有完整离线包则直接从下方开始。

按现有 K8s 集群加独立 Linux x86_64 计算机准备。目标为一套全新的开发环境。所有命令按顺序从解压后的包根目录执行。无需从 GitHub 取代码，也无需在内网访问公网 npm 或镜像仓库。

| 位置 | 内容 |
| --- | --- |
| K8s | AresClaw 网站及网关、CubeSandbox v0.9.1-rc1 控制面、CubeOps 与 WebUI、PostgreSQL 15、Redis、MinIO |
| Linux 计算机 | KVM、XFS、Cubelet、CubeEgress、ops-agent，直接连接内网控制面，无需 WSL 或加入 K8s |
| 沙盒 | 内网镜像生成 `ac-dsh-warm` 模板，Node 24.22.3 和 DeepSeek Harness 0.3.0-rc.3。[DSH 插件入口](template/README.md) 由内网团队接入，网关不管理模型 |
| 源码 | [开发交接与 Git 历史](source/README.md) · [离线接口目录](source/aresclaw-cloud/docs/api/index.html) · [Final v1.2](source/aresclaw-cloud/docs/final-architecture-plan.md) |

原仓库里的 `HANDOFF.md` 和 `wsl-*.sh` 记录旧机操作，不要在内网照搬。包内没有原站账号、会话、模型密钥、数据库备份、对象存储数据或 VM 快照。[业务库建表 SQL](sql/aresclaw.sql) 含 `business_templates`（含 `code` 和 `visible`），[CubeSandbox 库建表 SQL](sql/aresclaw_cube.sql) 含全部控制面表。两份脚本仅包含结构，供对应空库使用 PostgreSQL 15.20 的 `psql` 手动导入，安装时不会自动执行。首次部署由脚本迁移业务库，控制面自行建表。参见 [两库升级与业务模板选择](sql/README.md)。

## 1　先准备机器和地址

- 管理机使用 Linux x86_64、Bash、Python 3.9+、kubectl、Docker BuildKit、tar、sha256sum，skopeo 可选。已附 Helm 3.19、PyYAML、网关编译产物和运行依赖、DSH 依赖与 13 个 OCI 镜像，CubeEgress 另附 Docker 归档。已附 Linux x64 glibc 的 Node 24、npm 离线缓存及 CubeSandbox 源码快照。锁定版本可离线重建。临时目录应有执行权限和足够空间。
- K8s 需能调度 amd64 Pod，有支持动态分配 RWO 卷的 StorageClass。使用独立命名空间，组件按单副本配置。PG、MinIO、Redis 和网关分别申请 10、32、2、2 GiB，模板中心另需临时空间。计算机需有可用的 `/dev/kvm` 和位于 XFS 上的 `/data/cubelet`。各机时钟同步。
- 源码中的本地端口转发仅供接手调试。这里不修改原集群、不迁移现有数据盘，计算节点预检和配置生成都不格式化磁盘。

```bash
sha256sum -c SHA256SUMS --quiet
cp site.env.example site.env
```

编辑 `site.env`，填内网镜像项目、K8s 上下文、两个实际 IP、无冲突的沙盒子网和模板别名。`REGISTRY` 填完整域名、IPv4 或主机加端口，附项目名，省略协议和尾斜线。`PUBLIC_ORIGIN` 先保留回环地址以使用端口转发。使用自签发的仓库 CA 时，先给 K8s 各节点容器运行时、Docker、skopeo 配置信任，再将签发证书 PEM 放在包根 `registry-ca.crt` 供模板中心信任。此文件只放公有证书。网关访问认证中心需要的 CA 放到包根 `gateway-ca.crt`。插件在沙盒内使用的 CA 由插件团队随模板配置。

```bash
source ./site.env
python3 k8s/deploy.py check
kubectl --context "$CONTEXT" get nodes -o wide
kubectl --context "$CONTEXT" get storageclass
kubectl --context "$CONTEXT" create namespace "$NS"
```

已由平台创建专用命名空间时跳过最后一条。若镜像需要认证，先在该命名空间配好只读拉取 Secret，把名称填入 `PULL_SECRET`。`STORAGE_CLASS` 为空时使用集群默认值。`check` 只做离线渲染、镜像和服务选择器检查。若重新拷贝文件后丢失执行位，执行 `chmod +x k8s/postrender.py`。

把填好的 `site.env` 同步到计算机，在该机执行 `sudo python3 compute/node.py preflight --host-only`。详见 [计算节点说明](compute/README.md)。

## 2　导入镜像并构建两个业务镜像

先确认 [插件接入方式](template/README.md)。如已提供兼容的 Cube 模板，跳过 `template/build.sh` 与 `template/register.sh`。在有项目推送权限的管理机执行。`images/import.sh` 先校验归档，再按 [镜像标签表](images/tags.txt) 推送。首次构建直接使用包内文件。

```bash
source ./site.env
docker login "${REGISTRY%%/*}"
if command -v skopeo >/dev/null; then
  skopeo login "${REGISTRY%%/*}" && bash images/import.sh
else
  python3 images/load.py --registry "$REGISTRY" --push
fi
bash gateway/build.sh
bash template/build.sh
```

## 3　安装控制面并先修改运维密码

```bash
python3 k8s/deploy.py control
kubectl --context "$CONTEXT" -n "$NS" port-forward --address 127.0.0.1 svc/ac-cube-webui 14319:12088
```

在执行端口转发的机器上打开 [CubeSandbox 运维平台](http://127.0.0.1:14319/)。首次安装时 CubeOps 自带的初始用户和密码均为 `admin`，请立即修改。它与 AresClaw 网站账号独立。保持转发终端打开，后续命令可在包根另开终端并重新执行 `source ./site.env`。

控制面以 Helm release `ac` 安装。PG 首次在空卷中创建业务库 `aresclaw` 和控制面库 `aresclaw_cube`，分别使用独立角色。归档用户只访问 `aresclaw-archives`，模板制品使用 `cube-volumes`。部署时生成的服务凭据在内网 Secret 保存。请将 `ac-bootstrap`、`ac-gateway-state`、网站 Secret、Helm release、PG、MinIO 和数据卷一起纳入内网备份，不要把已有数据卷直接接到一组新密码上。

## 4　放通双向连接，安装计算节点

NodePort 会在集群节点上生效。先在网络侧将以下入口限制在对应内网来源，确认端口未占用。示例端口可在 `site.env` 中修改。

| 发起方 | 目标 | TCP 端口 |
| --- | --- | --- |
| Linux 计算机 | `CONTROL_IP` 上的 Master / Ops / MinIO | 30889 / 31010 / 30900 |
| Master / Proxy / Ops Pod 或实际出口节点 | `COMPUTE_IP` 上的 Cubelet / 动态转发端口 / ops-agent | 9999 / 20000–29999 / 8890 |
| 模板中心、K8s 节点 | 内网镜像仓库 | 使用仓库实际端口 |
| 网关 | 启用 OAuth 后访问认证中心 | 使用实际服务端口 |
| 沙盒经 CubeEgress | 插件所需的内网目标，按 `DSH_ALLOW_OUT` 配置 | 使用实际服务端口 |

在管理机执行 `python3 k8s/deploy.py ports`。然后按 [计算节点安装说明第 2、3 节](compute/README.md) 在新 Linux 机器导入 CubeEgress、检查连通性、生成配置并运行官方 `install-compute.sh`。安装器会配置这台机器的服务与网络。通过 WebUI 确认计算节点已在线。

## 5　创建模板，启动网站

在管理机执行。内网镜像允许匿名拉取时省略 `--private`，否则交互输入模板中心使用的只读仓库凭据。详见 [模板构建说明](template/README.md)。

```bash
source ./site.env
bash template/register.sh --private
python3 k8s/deploy.py gateway
python3 k8s/deploy.py status
kubectl --context "$CONTEXT" -n "$NS" port-forward --address 127.0.0.1 svc/ac-gateway 14318:4318
```

`gateway` 复用 `ac-web-users` 的 `accounts`。首次没有该 Secret 时仅提示输入你要用的账号和站点密码。密码以 scrypt 校验值保存。不会创建演示或验收账号。管理机无浏览器时可通过 SSH 本地端口转发使用管理机的回环端口。

打开 [AresClaw 网站](http://127.0.0.1:14318/_ac/) 和 [健康检查](http://127.0.0.1:14318/_ac/health)。该地址仅在内网安装并启动端口转发后有效。要给同事共用，使用内网 HTTPS Ingress 指向 `ac-gateway:4318`，放行 WebSocket 和流式响应，将 `PUBLIC_ORIGIN` 改成浏览器使用的源地址后重新执行 `gateway`。

### 检查业务链路

1. 网关日志出现 `CUBE_STANDBY_READY` 后，用自己的账号登录，检查 DSH 首页、工作区创建和会话列表。没装企业插件时可先检查到这里。
2. 接好插件后发送一条消息，让 DSH 使用工具在工作区写入一段自定文本，再读回。确认工具结果、对话和文件均可见。
3. 点击“保存并休眠”，等到“已暂停 · 保留现场”，再点“唤醒原工作区”，在原会话继续提问。用 WebUI 核对实例 ID 保持一致，确认插件可以继续对话。当前按单节点验证，未配置跨机共享快照。
4. 归档恢复请使用可丢弃的工作内容。确认同步成功，在该账号最后一个登录会话点击“退出”，等旧实例正常回收后重新登录，核对新实例 ID、对话和文件。不要直接删除有业务数据的实例或卷。

排错先用 `python3 k8s/deploy.py status`。若 `ac-archive-init` 失败，查看该 Job 日志，修正原因后仅重建失败的 Job，再运行 `control`。网站就绪探针使用 `/_ac/health`。插件连通性请在沙盒侧检查 DSH 加载配置、出站目标、DNS 和 CA。详细用法见 [重建网关](gateway/README.md) 与 [上游混合部署指南](cube/hybrid-deploy.md)。

## OAuth 2.0 对接进度

网关已实现 OIDC 授权码与 PKCE，模拟认证中心和插件测试已通过。未配置 `ac-web-oauth` 时保留账号密码登录。真实认证中心和你们自己的 DSH 认证插件需要在内网联调。

- 在认证中心登记回调 `PUBLIC_ORIGIN/_ac/oauth/callback`。非回环入口使用 HTTPS。
- 在同一命名空间创建 `ac-web-oauth`，四个必填键为 `issuer`、`client-id`、`client-secret`、`users`。可选 `scope` 默认 `openid`。`users` 是 JSON 数组，每项包含 `issuer`、`sub`、`user`，显式映射至已有站点账号。
- 在自定义 DSH 模板安装接收 `w3-sso` 的插件。网关建立或重建 DSH 登录态时通过 `Cookie: w3-sso=<access_token>` 送入，后续对话使用 DSH 自己的会话 Cookie。更新已有 Secret 后需滚动重启网关使环境变量生效。
- 业务系统 `/v1` 使用独立的 Bearer 认证。见 [API 离线目录](source/aresclaw-cloud/docs/api/index.html)。

## 升级、回退与验证范围

- 按 [开发说明](source/README.md) 离线克隆与重建。保留旧镜像版本、模板、站点配置和数据备份。模板选择仅影响新建实例，保留旧模板直至相关实例自然回收。详见 [网关维护](gateway/README.md)。
- 网关单副本运行，跨进程接管限已确认暂停的实例。异常断电后的活动实例仍需排查，未同步改动无法保证恢复。归档按工作区和 DSH 状态分别复用，单个归档变化时整包更新。默认上限为 100 MiB，调整前核对内存。
- 本地已验证两库结构、业务库迁移、离线编译及测试、DSH 基础网页与会话、镜像归档和 Helm 渲染。OAuth 对端、跨网关恢复使用模拟服务测试。目标仓库上传、K8s 实际安装、节点注册、原生暂停恢复和企业插件联调留给内网环境。
