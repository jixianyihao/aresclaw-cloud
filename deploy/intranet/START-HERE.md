# 内网部署入口

架构采用混合部署。K8s 承载 AresClaw 网关和 CubeSandbox 控制面，独立 Linux x86_64 节点通过 KVM 运行 DSH 沙盒。计算节点无需加入 K8s。按环境选一条路径，分别使用独立命名空间。

| 环境 | 网关与控制面数据 | 沙盒与持久化 | 入口 |
| --- | --- | --- | --- |
| 单节点开发 | 单网关，集群内 PostgreSQL 15、Redis、MinIO。Redis 供 Cube 使用 | 默认沙盒，支持原生暂停和恢复。网关将工作目录和 DSH 状态分别打包到 S3 | 本文第 1 至 5 节 |
| 生产 | 网关 3 副本、备份代理 2 副本，外置 PostgreSQL 15、Redis Sentinel、HTTPS S3 | 多沙盒、业务模板、Restic 来宾备份、DSH 会话归档、交互与 SDK 批处理分池 | [生产部署](production/README.md) |

**从 Git 拉取并在内网编译**　先按 [从 Git 构建](FROM-GIT.md) 准备部署目录和镜像。开发环境回到第 1 节完成现场检查，镜像已发布可跳过第 2 节。生产环境按独立部署入口继续。

**已有离线包**　从解压后的根目录运行 `sha256sum -c SHA256SUMS --quiet`，再复制 `cp site.env.example site.env`。源码、缓存和镜像须来自同一版本。锁文件变化时按[离线重建](source/README.md)更新 npm 缓存。

两条路径使用 [两个逻辑库](sql/README.md)，无需预先导入 SQL 快照。内网模型和业务插件由 [DSH 模板](template/README.md) 提供。

**已有站点升级**　从 006 或更早的库结构升级时，先按[沙盒迁移说明](sql/README.md#保留已有沙盒和会话)备份并停写。开发脚本的 `control` 和 `gateway` 都会自动执行数据库迁移。

## 1　先准备机器和地址

- 管理机使用 Linux x86_64、Bash、Python 3.9+、PyYAML、kubectl、Docker BuildKit、tar 和 sha256sum，skopeo 可选。检查 `assets/helm-linux-amd64.tar.gz`、`cube/chart/` 和 `source/aresclaw-cloud/deploy/cubesandbox/` 已就位。模板使用 Node 24 和 `template/package-lock.json` 锁定的 DSH。
- K8s 需能调度 amd64 Pod，有支持动态分配 RWO 卷的 StorageClass。使用独立命名空间，组件按单副本配置。PG、MinIO、Redis 和网关分别申请 10、32、2、2 GiB，模板中心申请 12 GiB 临时空间。计算机需有可用的 `/dev/kvm` 和位于 XFS 上的 `/data/cubelet`。各机时钟同步。

编辑 `site.env`，填内网镜像项目、K8s 上下文、两个实际 IP、无冲突的沙盒子网和模板别名。`REGISTRY` 填完整域名、IPv4 或主机加端口，附项目名，省略协议和尾斜线。`PUBLIC_ORIGIN` 先保留回环地址以使用端口转发。使用自签发的仓库 CA 时，先给 K8s 各节点容器运行时、Docker、skopeo 配置信任，再将签发证书 PEM 放在包根 `registry-ca.crt` 供模板中心信任。此文件只放公有证书。网关访问认证中心需要的 CA 放到包根 `gateway-ca.crt`。插件在沙盒内使用的 CA 由插件团队随模板配置。

```bash
source ./site.env
python3 k8s/deploy.py check
kubectl --context "$CONTEXT" get nodes -o wide
kubectl --context "$CONTEXT" get storageclass
kubectl --context "$CONTEXT" create namespace "$NS"
```

已由平台创建专用命名空间时跳过最后一条。若镜像需要认证，先在该命名空间配好只读拉取 Secret，把名称填入 `PULL_SECRET`。`STORAGE_CLASS` 为空时使用集群默认值。`check` 校验迁移脚本、离线渲染结果、引用的镜像和 Service 选择器，不访问集群。若重新拷贝文件后丢失执行位，执行 `chmod +x k8s/postrender.py`。

把填好的 `site.env` 和 `compute/` 按原目录结构同步到计算机，在该机执行 `sudo python3 compute/node.py preflight --host-only`。详见 [计算节点说明](compute/README.md)。

## 2　导入镜像并构建两个业务镜像

先确认 [插件接入方式](template/README.md)。如已提供兼容的 Cube 模板，跳过 `template/build.sh` 与 `template/register.sh`。在有项目推送权限的管理机执行。`images/import.sh` 先校验归档，再按 [镜像标签表](images/tags.txt) 推送。从 Git 构建时，仓库内仅有镜像清单，按 [在线镜像导入](FROM-GIT.md) 准备。以下命令针对含完整镜像归档的离线包。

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

在执行端口转发的机器上打开 [CubeSandbox 运维平台](http://127.0.0.1:14319/)。首次登录时请按运维要求及时修改初始凭据。它与 AresClaw 网站账号独立。保持转发终端打开，后续命令可在包根另开终端并重新执行 `source ./site.env`。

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

`gateway` 复用 `ac-web-users` 的 `accounts`。首次没有该 Secret 时仅提示输入你要用的账号和站点密码。密码以 scrypt 校验值保存。管理机无浏览器时可通过 SSH 本地端口转发使用管理机的回环端口。

打开 [AresClaw 网站](http://127.0.0.1:14318/_ac/) 和 [健康检查](http://127.0.0.1:14318/_ac/health)。该地址仅在内网安装并启动端口转发后有效。要给同事共用，使用内网 HTTPS Ingress 指向 `ac-gateway:4318`，放行 WebSocket 和流式响应，将 `PUBLIC_ORIGIN` 改成浏览器使用的源地址后重新执行 `gateway`。

网关就绪探针访问 `/_ac/ready`。启用预热时，日志中的 `CUBE_STANDBY_READY` 表示空闲实例已就绪。

如 `ac-archive-init` 失败，先查看该 Job 日志。修正原因后仅重建失败的 Job，再运行 `control`。插件连通性问题从 DSH 加载配置、允许的出站目标、DNS 和 CA 排查。详见 [网关维护](gateway/README.md)。

## 可选的 OAuth 2.0 登录

默认使用站点账号密码。开发清单已连接 PostgreSQL。启用共享 OIDC 登录前先设置 HTTPS 入口和 `PUBLIC_ORIGIN`，确保 `ac-gateway-state` 已持久保存。默认 HTTP 端口转发仅适合密码登录。

1. 在认证中心登记 `<PUBLIC_ORIGIN>/_ac/oauth/callback`。网关使用授权码和 PKCE。
2. 同一命名空间的 `ac-web-oauth` 需要 `issuer`、`client-id`、`client-secret` 三个必填键，以及静态 `users`（JSON 数组，按 `issuer` 和 `sub` 显式映射到已有站点账号）或环境变量 `ARES_WEB_OAUTH_USER_CLAIM`（按已验签 ID Token 声明如 `preferred_username`/`email` 动态映射企业员工）。可选 `scope` 默认 `openid`。
3. 在 DSH 模板安装接收 `w3-sso` 的认证插件。网关建立或重建 DSH 登录态时通过 `Cookie: w3-sso=<access_token>` 传入令牌，之后使用 DSH 会话 Cookie。更新 Secret 后滚动重启网关。

网页 OAuth 与业务系统 `/v1` 认证分开配置。单节点开发清单未配置 SDK 客户端。多沙盒、三副本接管和来宾增量备份的配置见[生产部署](production/README.md)。
