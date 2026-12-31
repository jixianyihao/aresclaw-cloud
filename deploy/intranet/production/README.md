# 内网生产部署

适用于独立生产命名空间、外置 PostgreSQL 15、自建或外部 Redis Sentinel、HTTPS S3、K8s 控制面和集群外 Linux 计算节点。与单节点开发脚本 `k8s/deploy.py` 使用不同命名空间。工具不创建账号、数据库、桶、DNS、LB 控制器、集群权限或机器防火墙。

| 入口 | 配置和职责 |
| --- | --- |
| `gateway/build.sh` 和 `template/*.sh` | 从 `site.env` 读取镜像仓库和标签。模板注册还用到 `CONTEXT`、`NS` |
| `production/deploy.py` | 读取 [站点 YAML](site.example.yaml)。管理业务库迁移、可选的 Redis 主从和哨兵、Cube 控制面、3 个网关副本、2 个备份代理副本、网络和入口 |
| `compute/node.py` | 每台集群外主机使用独立的 `prod.env`，见 [计算节点](../compute/README.md) |

## 一、部署前渲染检查

先按[正式部署入口](../FROM-GIT.md)检出发布版本、准备 Helm 与 Cube Chart 并构建应用镜像。以下命令从同一版本仓库的 `deploy/intranet/` 执行。

```bash
site="$HOME/ares-production.yaml"
if [ ! -e "$site" ]; then cp production/site.example.yaml "$site"; fi
# 填写站点配置后，从同一文件读取 kubectl 的目标集群与命名空间。站点文件不含密钥，仅保存在内网。
CONTEXT=$(python3 -c 'import sys, yaml; print(yaml.safe_load(open(sys.argv[1]))["context"])' "$site")
NS=$(python3 -c 'import sys, yaml; print(yaml.safe_load(open(sys.argv[1]))["namespace"])' "$site")
python3 production/deploy.py check --site "$site"
python3 production/deploy.py render --site "$site" > "$HOME/ares-review.yaml"
python3 production/deploy.py cors --site "$site" > "$HOME/ares-archives-cors.json"
```

`check` 使用随机值调用真实 Helm，校验镜像、Secret 引用、端口、Service 与 Pod 选择器、Sentinel、共享工件桶、应用入口及隔离策略。`render` 仅输出审阅稿，省略 Secret 和 Helm hooks，不能直接 apply。审阅稿仍含内网地址及业务模板绑定，应在内网保存。上述步骤均不访问集群。在线子命令会拒绝示例地址。

## 二、上线前准备

- 建议 K8s 1.30+，需要支持 `topologySpreadConstraints.minDomains` 和 `nodeTaintsPolicy: Honor`、`policy/v1` PDB、NetworkPolicy 和 IPv4。准备至少两台可调度的 amd64 控制面节点，标签 `cube.tencent.com/cube-control=true`。应用同样需要至少两台可用的 amd64 节点及滚动更新余量。计算副本分布时排除 Pod 无法容忍其污点的节点，避免新增副本一直等待调度。TemplateCenter 每副本默认用 50 GiB 临时 PVC，须有默认 StorageClass，升级时留出第三份空间。构建走非特权 layer-stream。
- 预建专属命名空间和内网拉取 Secret。只授予发布者该空间内所需权限，包括读取指定 Secret 和管理 Helm release、执行升级 hook 所需的 Role、RoleBinding 和 Job。限制 Pod 创建、标签修改及端口转发权限。启用 Secret 静态加密和审计脱敏。预先核对集群不存在额外放行策略，NetworkPolicy 多条规则会合并。
- 预先指定平台支持的私有 `lbClass` 和 `lbAnnotations`。要求 LB 直达 Pod、保留客户端源 IP、执行 `loadBalancerSourceRanges`，并支持 `externalTrafficPolicy=Local` 和关闭业务 NodePort。某些平台仍会分配 healthCheckNodePort，须在安全组仅允许健康检查源。内网类和注解取决于具体厂商，脚本无法证明 LB 是否私有。上线前从 LB 控制台及被拒绝来源双向核实。更换 LB 类需要独立迁移 Service。
- `computeCidrs` 填独立计算节点经 SNAT 后的真实源地址，`podCidrs` 填集群 Pod 地址，使用互不重叠的 RFC1918 网段。Master 8089 和 Ops 3010 的 LB 仅放行两类地址，Pod 入口进一步限制到计算节点和 Cube 控制面。计算节点防火墙仅向 Master 放行 9999、Ops 放行 8890、Proxy 放行 20000–29999。必须按真实路由和源地址核对。若计算节点 SNAT 统一为集群节点 IP，需先解决网络隔离，不能把全内网加入白名单。
- CubeAPI 3000、CubeProxy 80 仅允许业务网关访问。Master 单独访问 Proxy 8082 以失效路由缓存。TemplateCenter 仅接受 Master。WebUI 禁止普通 Pod 入站，运维经授权的 `kubectl port-forward` 访问。Cube 控制面到 PG、Redis、计算节点及网关到 Cube 使用上游协议，需隔离管理网络、启用受信传输通道。未开启集群 CoreDNS 修改或 Proxy Ingress。
- 选择支持 NGINX 注解、WebSocket Upgrade、上游 TLS 验证的内网 Ingress Controller。匹配 `ingressClass`、`ingressNamespace` 及 `ingressLabels`。网站对外 HTTPS，后端再次建立 TLS，使用网站域名做 SNI 校验。读写超时均为 3600 秒，关闭请求和响应缓冲。代理链的空闲超时与上传限制也需匹配。Ingress 将请求发送到 `ac-gateway:4318` 的任一就绪副本。副本经 CubeProxy 直连目标沙盒，无需会话粘滞或网关间转发。WebSocket 断线后客户端需重新连接。
- 沙盒路由统一采用路径寻址：默认沙盒挂载在 `/`，非默认沙盒统一挂载在 `/w/{sandbox_id}/`（门户控制面通过 `?sandbox_id=` 选择目标）。不依赖通配符子域名 DNS 或跨子域 Cookie。
- PostgreSQL 15 预建两个逻辑库，业务库 `aresclaw` 归 `aresclaw` 所有，控制库 `aresclaw_cube` 归 `cube` 所有。使用稳定的读写主地址，预留连接，确认备份可恢复。Cube 自行迁移控制库，业务库通过 [001_init.sql](../sql/migrations/001_init.sql) 一次初始化全部核心表。详见 [SQL 说明](../sql/README.md)。
- S3 预建四个独立桶并启用路径寻址。计算节点也要能访问 S3 和 `resticHost`。确认桶访问策略、证书链及备份恢复可用，验证 Ops、Master 所用镜像对内网 CA 的信任。
- 确认构建时的 `REGISTRY`、`GATEWAY_TAG` 与本站点的 `registry`、`gatewayTag` 一致，标签不可复用。确认镜像包含 `dist/index.js` 和 `dist/backup-proxy/index.js`。生产清单启用 DSH 插件模式，模型配置由插件维护。按现场配置 `allowOut` 的 DNS、镜像源及插件所需出站目标。程序自动加入 `resticHost:443`；当 `s3Presign: true`（默认）时自动加入预签名地址所在的 S3 入口（未指定 `s3PresignEndpoint` 时使用 `s3Endpoint`），设为 `s3Presign: false` 时关闭直传且不放行沙盒出向 S3。
- 对接华为 OceanStor Pacific 8.2 等对象存储前，在已执行 `npm ci` 的同版本源码根目录运行 `node --import tsx scripts/verify-s3-compat.ts`，探测 S3 条件写、Flexible Checksums 与预签名支持情况，再按推荐结果在站点配置中设置 `s3Compat`（`standard` 或 `basic`）、`s3Checksums`、`s3ConditionalPut` 和 `s3Presign`。

### 门户通过预签名 URL 直传 S3

`s3Endpoint` 映射为服务端 `S3_ENDPOINT`。当 `s3Presign: false` 时，网关设置 `ARES_S3_PRESIGN=0` 并跳过客户端直传；开启直传时，如果浏览器不能直连 `s3Endpoint`，填写可从用户网络访问、指向同一归档桶的 `s3PresignEndpoint`。仅网关接收 `ARES_S3_PRESIGN_ENDPOINT`，省略或留空时默认使用 `S3_ENDPOINT`。两个地址都填 HTTPS 源地址，不含桶名、路径、凭据或查询。转发层保留签名的 Host、路径、查询和请求头，放行 OPTIONS 预检，避免把带签名的 URL 写入访问日志。

`cors` 仅生成 S3 API 格式的 JSON。由桶管理员核对后将规则合并到 `buckets.archives`，保留原有业务规则。生成规则仅允许门户源 `https://<publicHost>` 的 GET、PUT，以及 Content-Type、If-Match、If-None-Match、x-amz-checksum-sha256、x-amz-meta-filename 和 x-amz-meta-sha256 六个请求头。Content-Length 由浏览器根据文件生成。不要为 restic、工件和 Ops 桶添加此规则。核对门户 CSP 的 connect-src 包含预签名源，在浏览器验证门户可上传、下载，其他来源预检不获准。

### Redis Sentinel

Cube Master、TemplateCenter（含读写配置）、Ops、Proxy（含注册表）和网关共用一个主节点组，默认使用 DB 0。按站点选择一种部署方式。

- **外部接入**。保留 `redisMode: external` 或省略该项。填写实际的 `redisMaster` 和至少三个不同的 `sentinels` 地址。发布脚本只配置客户端，不创建 Redis 资源。
- **集群内自建**。按下面的配置修改站点文件。准备三台可调度的 amd64 节点、支持动态供应 RWO 卷的存储类，以及发布者对该命名空间 StatefulSet 和 Redis Pod 的管理与检查权限。镜像使用内网仓库中的 `redis:7-alpine`。

```yaml
redisMode: managed
redisMaster: mymaster
sentinels: []
redisStorageClass: ""  # 留空使用默认存储类
redisStorageSize: 2Gi  # 每个 Pod 的容量，按实际数据量和 AOF 重写余量调整
```

[自建清单](redis_ha.py)将一主两从和三个哨兵分配到三个节点，每个 Pod 各运行一个 Redis 和一个 Sentinel，仲裁数为 2。每个数据卷保存 AOF 和哨兵状态。无头服务 `ac-redis-ha` 提供三个完整的 Pod DNS 地址，Redis 使用 6379，Sentinel 使用 26379。默认要求至少一个健康从节点才能写入。复制是异步的，切换期间可能出现短暂写入失败或丢失尚未复制的写入。

首次安装运行下文的 `control`、`apps`、`status`。自建模式下 `control` 先创建 Redis 并核对主从和仲裁，再发布 Cube。`status` 再次检查三个哨兵是否指向同一主库，以及两个从库是否已连接。自建数据服务独立于 Cube 的 Helm release，回退 Helm 不会回退数据卷。

已有业务切换数据源时先暂停写入、备份并同步原库，核对键、过期时间和复制状态，再切换全部客户端。部署脚本不搬迁数据，也不删除旧集群或 PVC。保留原数据源和配置直至验收完成。更换主节点组名、存储类或密码需单独安排迁移或协调重启，避免新旧配置混用。

## 三、敏感配置

由企业凭据系统预置。键名区分大小写，文本值去掉文件末尾换行。Secret 更新后递增站点 `configRevision` 并执行 `apps`。涉及 Cube 的改动先执行 `control`，再执行 `apps`。不要将 Secret 原文放在命令行、git、配置样例或工单里。

| 对象 | 键与用途 |
| --- | --- |
| Secret `ac-cube-input` | 两种模式均需 `postgres-password`、`s3-access-key` 和 `s3-secret-key`。外部模式另需 `redis-password` 和 `sentinel-password`。S3 只授工件和 Ops 两个桶 |
| Secret `ac-gateway-redis` | 自建模式必须预置 `password` 和 `sentinel-password` 两个独立强密码，Redis、Cube 与网关从这里取值。外部模式下供网关使用，按外部服务的认证要求提供 |
| Secret `cube-api-key` | `key` 由 CubeAPI 和网关引用 |
| Secret `ac-pg-migrator` | `password` 为业务表所有者 aresclaw 的密码，迁移 Job 使用 |
| Secret `ac-gateway-db`、`ac-restic-db` | 各自的 `url` 为 PostgreSQL URI，主机和端口与站点一致，路径 `/aresclaw?sslmode=verify-full`。密码需 URL 编码。网关需要读写业务表并读取 `ac_schema_migrations`，启动时只核对版本和字段，建表由迁移 Job 负责。代理使用独立受限角色 |
| Secret `ac-gateway-state` | `key` 为三副本共用的随机 32 字节，64 位十六进制，保留原值并备份。已有加密状态时严禁临时重建 |
| Secret `ac-web-users` | `accounts` 沿用现有 ARES_ACCOUNTS 格式和账号，使用 scrypt 校验值。当启用 `oauth: true` 且配置了 `oauthUserClaim` 时该 Secret 变为可选 |
| Secret `ac-web-oauth` | `oauth: true` 时需要 `issuer`、`client-id`、`client-secret`，以及静态 `users`（配置 `oauthUserClaim` 后变为可选），可选 `scope` 含 openid。回调路径 `/_ac/oauth/callback`。网关优先匹配静态 `users`，未命中且设置 `oauthUserClaim` 时按已验签 ID Token 声明动态映射企业账号，并在建立 DSH 登录态时把 access_token 作为 `w3-sso` Cookie 交给插件 |
| Secret `ac-admin-token` | `token` 映射为 `ARES_ADMIN_TOKEN`，用于保护 `/_ac/admin/*` 与 `/_ac/metrics`。在站点配置设 `adminToken: true` 时发布前强制检查该 Secret 存在 |
| Secret `ac-archives`、`ac-restic-store` | 各自的 `access-key`、`secret-key`。网关仅访问 archives 桶 `aresclaw/v1/`（Web 会话文件直传），代理仅访问 restic 桶 `restic/v1/`，仅可删除 `users/*/sandboxes/*/locks/*`。离线 GC 使用另配身份 |
| Secret `ac-restic-signing` | `key` 为另一个独立随机 32 字节，64 位十六进制，由网关和代理共享 |
| Secret `ac-restic-repository` | `password` 是网关、GC 和导出工具共用的备份主密钥。单独备份，代理及来宾均不持有主密钥 |
| TLS Secret `ac-web-tls`、`ac-restic-tls` | `tls.crt` 和 `tls.key` 分别匹配 publicHost、resticHost，提供完整证书链 |
| Secret `ac-web-upstream-ca` | `ca.crt` 用于 Ingress 校验网关证书，按控制器要求配置验证链。如控制器要求提供客户端证书，另备对应 tls.crt 和 tls.key |
| ConfigMap `caConfigMap` | 内网 CA 时指定现有对象，键 `ca.crt`，仅存受信 CA 合集。供 Node、PG 迁移、TemplateCenter、Master、Ops 使用。留空时迁移单独使用 ConfigMap `ac-pg-ca` 的 `ca.crt`。计算机和沙盒镜像也需信任实际 CA |

跨副本 OAuth 使用 HTTPS、共享的 `ARES_STATE_KEY` 与服务端 `ac_web_sessions` 会话表（浏览器仅保存 64-hex 随机 `sid` Cookie，OAuth 令牌加密保存在服务端并原地刷新，登录有效期默认 8 小时）。

当前 Chart 的控制库、Sentinel 和 S3 工件配置需要明文值。发布端通过标准输入交给 Helm，保留上游 Secret 模板与自动生成的内部令牌。**Helm release 历史 Secret 也包含这些值**。严格限制读取权限，不要输出 helm get values、helm get manifest 或启用 shell 调试。网关和代理通过 Secret 引用取值，线上凭据不会写进离线预览稿。

## 四、首次部署与核查

先完成上述前提并准备空业务库。以下操作会实际写入所选内网集群，外置数据和内网节点不由脚本创建。

```bash
python3 production/deploy.py migrate --site "$site"
python3 production/deploy.py control --site "$site"
```

首次部署时，`migrate` 负责初始化业务库。Job 通过 psql 检查库名和 PostgreSQL 15 版本，在一个事务中执行 `001_init.sql`、登记版本并核对字段。首版只登记 `001_init`，无需额外执行增量 SQL。可按 [SQL 说明](../sql/README.md) 核对结果。完成后由 DBA 向已建代理角色授予所需权限，示例角色名为 `ac_restic`。

```sql
GRANT CONNECT ON DATABASE aresclaw TO ac_restic;
GRANT USAGE ON SCHEMA public TO ac_restic;
GRANT SELECT (sandbox_id, owner_sub, lease_epoch, repo_initialized, backup_enabled, last_snapshot_id, last_sync_revision),
      UPDATE (repo_initialized, last_snapshot_id, last_synced_at, oversized_skipped_count, last_sync_revision, updated_at)
ON public.sandboxes TO ac_restic;
```

`control` 先应用网络隔离和 PDB，再调用 Helm upgrade --install --atomic。release 为 `ac`。原版 Chart 处理 Master、Ops、API、TemplateCenter、Proxy、WebUI 各两副本，CLI 保持单副本。后处理器补 LB 限源、禁止业务 NodePort、限制权限和节点分布，不修改原版 Chart。管理口仅作内网用途。通过站点配置对应的 context 和 namespace 查询入口。

```bash
kubectl --context "$CONTEXT" -n "$NS" get svc ac-cube-master ac-cube-ops
kubectl --context "$CONTEXT" -n "$NS" port-forward svc/ac-cube-webui 12088:12088
```

首次登录先按 Cube 运维要求修改初始密码。发布网关前完成以下检查。

1. 按 [计算节点](../compute/README.md) 将实际 Master、Ops 地址和端口填入节点 `prod.env`，确认心跳、时间同步、池配额和防火墙。
2. 按 [模板说明](../template/README.md) 构建生产镜像并注册到对应节点。`interactiveTemplate` 默认对应 `dsh-interactive`，标准受管模板 `dsh-standard` 需要额外构建和注册，与开发者模板共用交互节点。来宾系统必须信任 `resticHost` 的证书。
3. 在业务库 [登记模板编码](../sql/README.md)。迁移不会创建 `standard`、`developer` 行。示例站点将 `businessTemplateCode` 设为 `standard`，发布前需登记并启用该编码，核实指向的 Cube 镜像可用。若只注册了研发模板，改为已登记的 `developer`，按需设置 `accountTemplates` 后重新执行渲染检查。网关启动时检查显式配置的站点默认编码，镜像可用性由上线验收验证。
4. 将 `publicHost` 指向内网 Ingress。为备份代理准备内网 DNS，取得私有 LB 地址后绑定 `resticHost`。在代理可达前不要开放需要备份的业务流量。

```bash
python3 production/deploy.py apps --site "$site"
python3 production/deploy.py status --site "$site"
```

`apps` 先发布独立代理两副本，再发布网关三副本，等待就绪后应用 Ingress。代理 443 转 HTTPS 8443，只接收计算节点源地址。网关不挂共享 RWO 卷，Pod 本地目录为临时空间。

CubeSandbox WebUI 的沙箱列表和详情显示 `创建人 alice · 上游沙盒 数据分析`，已有别名保留在末尾。创建人取当前绑定的 AresClaw 账号，名称与门户一致。首次启用需更新网关镜像，依次执行 `control` 和 `apps`。无需重建沙箱或修改模板。

`control` 提前创建网关 Service 供 WebUI 解析。仅 WebUI 可访问集群内的 `ac-gateway:4319`。该端口只转发两种读取请求，沿用运维人员的 CubeOps 授权，并按返回的实例 ID 批量查询当前绑定。未分配、已解绑或查询失败时保留原显示。网关尚未就绪时 WebUI 直接读取 CubeOps。生产 Ingress 仍只转发到 4318。

网关和代理进入终止状态时，`preStop` 等待 10 秒，进程仍能处理 Ingress 或私有 LB 尚未摘除的流量。随后 Kubernetes 发送 SIGTERM。总宽限期 130 秒包含这 10 秒，网关会通知 WebSocket 客户端重连（1012），代理等待在途请求完成。`status` 核对两个应用的摘流配置。首次启用时旧 Pod 尚无此钩子，需在下一轮更新验证效果。发布前实测入口摘除时间，超过 10 秒时应结合平台的连接排空配置调整，不能仅凭 Pod 就绪判断流量已切换。

需要定期清理备份时单独部署 [GC CronJob](../backup-proxy/gc-cronjob.yaml)。按现场填写镜像、S3 和 CA，准备独立的 `ac-restic-gc` Secret，含 `database-url`、`access-key`、`secret-key`，复用 `ac-restic-repository` 的备份主密钥。默认仅预览。确认保留策略和恢复演练后再启用清理。

`status` 等待滚动发布结束，再只读核对副本、镜像、PDB 和网络策略。它还核对网关与备份代理的配置版本、启动命令、容器端口及清单声明的环境变量，检查 Service 端口映射、LB 分配与限源、Ingress 主机、后端路由和 TLS 引用。检查只比对 Secret 引用，不读取凭据内容。仍需从实际访问路径验证连通性和备份恢复。

网关的健康、就绪和指标端点分别为 `/_ac/health`、`/_ac/ready` 和 `/_ac/metrics`（配置 `ARES_ADMIN_TOKEN` 时需携带管理员 Bearer 令牌）。日志级别由站点 `logLevel`（映射 `ARES_LOG_LEVEL`）控制。计算节点通过 `https://<resticHost>/healthz` 访问备份代理的健康端点。开启治理接口与指标保护请设置 `adminToken: true` 并预置 `ac-admin-token`。

若出现 `SANDBOX_ALLOCATION_UNCONFIRMED`，网关无法确认新实例已删除，也无法确认其 ID 已写入数据库。请立即按日志中的 `sandboxId` 和 `cubeSandboxId` 对照 Cube 现状与数据库绑定。已记录 ID 的实例由网关持续对账。若 ID 未写入，原恢复期限内会阻止其他网关重复创建，期限届满后仍可能有未回收的实例。仅在确认没有有效绑定且实例不再使用后处理残留。

## 五、升级与回退

旧站点可保留 `businessTemplateCode: ""`，部署脚本原样传递空字符串。未单独绑定的默认沙盒优先使用已登记的 `standard`，仅在业务模板表为空时使用 `interactiveTemplate`。若只登记了 `developer`，请显式配置该编码。新站点推荐使用示例的显式绑定，以便在网关启动时发现配置错误。

1. 保存上一版 Git 提交、镜像标签、站点配置、模板 ID、Helm revision、Secret 版本和两库恢复点。先在预发核对数据兼容性和非空桶读写。迁移只追加版本。发布前先执行 `check` 和 `render`。
2. 存在新增迁移时先执行 `migrate`。控制面有变动才运行 `control`。应用升级更新不可变标签。每次更新应用或递增 `configRevision` 后均须执行 `apps`，再用 `status` 核对网关和备份代理的版本及 S3 配置。旧清单未显式声明 S3 开关时，先执行一次 `apps` 补齐默认值。模板按池切换别名，保留上一版 ID。更换共享状态密钥或备份主密钥需要专项数据迁移，不能当作普通配置滚动。
3. 应用异常时使用上一版已核对的脚本和站点配置重新运行 `apps`，同步恢复模板别名及兼容 Secret。若控制面升级失败，Helm atomic 会尝试撤回。必要时先查 `helm history ac --kube-context "$CONTEXT" -n "$NS"`，再按已知兼容 revision 执行 `helm rollback ac "$REVISION" --kube-context "$CONTEXT" -n "$NS" --wait --timeout 15m`。只回滚此生产方案生成的历史版本。
4. 网络策略、PDB、业务资源由脚本独立管理。使用旧版生产配置恢复这些清单，并重新执行 `status` 和真实业务检查。Helm 回退不还原数据库、桶或外部 Secret。自有表已发生不兼容变动时先停写，按 DBA 演练方案恢复一致数据，再恢复流量。不要删库、删桶或重建状态密钥。

### 直传对象用量

网关需要对网关存储前缀下的 `users/` 拥有 S3 分页列举权限。账号汇总按账号前缀查询已上传的直传对象。管理端集群概览和沙盒列表共用每个网关副本的完整统计结果，缓存 30 秒。只签发上传链接不计入用量，Restic 仓库体积也不在该指标内。列举失败时查询报错，避免将不完整结果显示为零。

每个网关副本为列举请求单独保留连接池，同一对象存储地址最多并发 8 个连接。连接空闲超时为 10 秒，分页和重试会延长整个统计过程。下载链接所需的对象查询使用独立连接。

## 沙盒故障恢复验收

用独立测试账号和沙盒演练，先[核对存量恢复点](../sql/README.md#核对历史沙盒的恢复点)。管理面直接终止会跳过网关的最终备份，日常回收应走网关。检查入口的上游响应超时能否覆盖实际冷启动和下载时间。

1. 在启用工作区和会话备份的模板上启动测试沙盒。记录原入口、业务 ID、Cube 实例 ID、DSH 会话 ID，写入已知内容的文件。手动同步并确认快照 ID、时间及跳过的文件数。
2. 在 Cube 管理面仅终止该测试实例。确认实例详情返回 404 后，访问原网址。另做一轮，在后台清理绑定后让已打开的页面重连。两轮都应沿用原登录和业务 ID，Cube ID 应改变，原会话可查、文件内容一致，且仅有一条未结束的运行记录。核对写请求没有自动重放。
3. 在独立计算节点上模拟短时失联，节点状态未知期间不得创建第二台实例。恢复链路后验证仍可访问原实例。主动暂停、主动销毁和无恢复点的情况也应单独验证，不能因页面轮询自动创建空沙盒。
4. 永久故障演练需有另一台可用计算节点。先确认故障主机已断电或完成隔离，防止两台实例同时写入。由 Cube 运维人员清理旧实例并核实详情返回 404，再检查原入口能否在健康节点恢复，核对最近一次已提交快照中的数据。仅注入 HTTP 错误无法验收跨节点切换。不要直接修改数据库绑定或清空 Redis。

## Redis 故障切换验收

仅在获准演练的环境执行。先运行 `status`，记录原主、三个网关 Pod 的 UID 和各组件的连接状态。用专用测试账号正常登录，创建沙盒和 DSH 会话，记录沙盒 ID、会话 ID，写入测试文件。不要记录登录 Cookie 或连接密码。

自建模式可用下列命令发起一次计划切主。外部模式按已有服务的运维流程执行。

```bash
kubectl --context "$CONTEXT" -n "$NS" exec ac-redis-ha-0 -c sentinel -- sh -ec '
  export REDISCLI_AUTH="$SENTINEL_PASSWORD"
  redis-cli -p 26379 SENTINEL CKQUORUM "$MASTER" | grep -q "^OK "
  redis-cli -p 26379 SENTINEL FAILOVER "$MASTER"'
```

1. 在切换前、中、后用同一登录访问门户状态和 DSH 会话，记录请求错误与耗时。切换后继续原会话、核对文件内容和会话 ID。
2. 重新执行 `status`，核对三个哨兵一致、新主与原主不同、原主已重新加入复制。确认网关和 Cube 在新主建立连接，网关 Pod 未重启。
3. 在门户触发活动上报，核对新主的 `ares:active:<sandbox_id>` 时间戳已更新。网关可回查 PostgreSQL，仅 HTTP 就绪不足以证明 Redis 已恢复。最后用新建测试沙盒核对 Cube 的调度与路由，收回测试资源。
