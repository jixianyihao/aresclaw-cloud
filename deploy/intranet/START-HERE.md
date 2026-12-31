# Kubernetes 单节点开发环境

正式部署从 [FROM-GIT.md](FROM-GIT.md) 开始。本页只用于独立开发命名空间。单网关、PostgreSQL、Redis 和 MinIO 在 K8s 内运行，独立的 Linux KVM 计算节点运行沙盒。开发环境的 Redis 供 CubeSandbox 使用。

先按正式入口准备源码、控制面依赖和镜像。以下命令在 `deploy/intranet/` 下执行。开发脚本的 `control` 和 `gateway` 自动执行[数据库迁移](sql/README.md)，首次部署从空库初始化。升级前备份业务库并验证可恢复性。

## 1　先准备机器和地址

- 确认 `assets/helm-linux-amd64.tar.gz` 和 `cube/chart/` 已就位。安装器从 `k8s/` 读取 PostgreSQL 和网关清单。
- K8s 需能调度 amd64 Pod，有支持动态分配 RWO 卷的 StorageClass。使用独立命名空间，组件按单副本配置。PG、MinIO、Redis 和网关分别申请 10、32、2、2 GiB，模板中心申请 12 GiB 临时空间。计算机需有可用的 `/dev/kvm` 和位于 XFS 上的 `/data/cubelet`。各机时钟同步。

编辑 `site.env`，填内网镜像项目、K8s 上下文、两个实际 IP、无冲突的沙盒子网和模板别名。`REGISTRY` 填完整域名、IPv4 或主机加端口，附项目名，省略协议和尾斜线。`PUBLIC_ORIGIN` 先保留回环地址以使用端口转发。使用自签发的仓库 CA 时，先给 K8s 各节点容器运行时、Docker 配置信任，再将签发证书 PEM 放在部署目录 `registry-ca.crt` 供模板中心信任。此文件只放公有证书。网关访问认证中心需要的 CA 放到部署目录 `gateway-ca.crt`。插件在沙盒内使用的 CA 由插件团队随模板配置。

```bash
source ./site.env
python3 k8s/deploy.py check
kubectl --context "$CONTEXT" get nodes -o wide
kubectl --context "$CONTEXT" get storageclass
kubectl --context "$CONTEXT" create namespace "$NS"
```

已由平台创建专用命名空间时跳过最后一条。若镜像需要认证，先在该命名空间配好只读拉取 Secret，把名称填入 `PULL_SECRET`。`STORAGE_CLASS` 为空时使用集群默认值。`check` 校验迁移脚本、离线渲染结果、引用的镜像和 Service 选择器，不访问集群。若重新拷贝文件后丢失执行位，执行 `chmod +x k8s/postrender.py`。

把填好的 `site.env` 和 `compute/` 按原目录结构同步到计算机，在该机执行 `sudo python3 compute/node.py preflight --host-only`。详见 [计算节点说明](compute/README.md)。

## 2　构建开发模板

确认[网关镜像](gateway/README.md)已推送，按[插件说明](template/README.md)准备模板。`DSH_TOOLS_IMAGE` 留空。使用已有兼容模板时跳过本步骤和第 5 节中的注册命令。

```bash
bash template/build.sh
```

## 3　安装控制面并先修改运维密码

```bash
python3 k8s/deploy.py control
kubectl --context "$CONTEXT" -n "$NS" port-forward --address 127.0.0.1 svc/ac-cube-webui 14319:12088
```

在执行端口转发的机器上打开 [CubeSandbox 运维平台](http://127.0.0.1:14319/)。首次登录时请按运维要求及时修改初始凭据。它与 AresClaw 网站账号独立。保持转发终端打开，后续命令可在部署目录另开终端并重新执行 `source ./site.env`。

网关部署后，在 CubeSandbox 沙箱列表和详情中核对别名，例如 `创建人 alice · 上游沙盒 数据分析`。创建人取 AresClaw 账号，名称与门户一致。列表可按账号或名称搜索。预热实例分配后再显示归属。已有环境启用此功能需要更新网关镜像，依次执行 `control` 和 `gateway`，无需重建沙箱。集群内的 `ac-gateway:4319` 仅供 WebUI 查询，不要对外转发。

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

在管理机执行 `python3 k8s/deploy.py ports`。然后按 [计算节点安装说明第 2、3 节](compute/README.md) 在新 Linux 机器从内网仓库拉取 CubeEgress、检查连通性、生成配置并运行官方 `install-compute.sh`。安装器会配置这台机器的服务与网络。通过 WebUI 确认计算节点已在线。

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

多沙盒、三副本接管和来宾增量备份的配置见[生产部署](production/README.md)。
