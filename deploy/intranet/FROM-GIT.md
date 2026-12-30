# 内网部署入口

在 Linux x86_64 构建机拉取指定 Git 版本，编译并推送到内网镜像仓库。Kubernetes 承载网关、备份代理和 CubeSandbox 控制面，独立的 Linux KVM 节点运行沙盒。

## 1　检出发布版本

构建机需要 Bash、Git、Node.js 24、npm、Python 3.9+、PyYAML、curl、GNU coreutils、tar、Docker BuildKit 和 kubectl。使用已配置的内网 npm 源，确保能取得两个锁文件中的依赖。以下为首次拉取示例，已有内网 Git 镜像时替换仓库地址。每次发布使用干净的工作树，记录提交号和对应的镜像标签。

```bash
set -euo pipefail
git clone --branch codex/enterprise-gateway --single-branch https://github.com/jixianyihao/aresclaw-cloud.git
cd aresclaw-cloud
git rev-parse HEAD
python3 -c 'import yaml'
cd deploy/intranet
cp site.env.example site.env
```

下文均从仓库内的 `deploy/intranet/` 执行。填好 [site.env](site.env.example)，只写非敏感的单行 `KEY=value`。生产环境对齐 [站点 YAML](production/site.example.yaml) 的 `context`、`namespace`、`registry` 和 `gatewayTag`。为每次构建分配新标签。站点配置、凭据、CA 和企业插件保留在内网。

## 2　准备控制面依赖

从批准的上游或内网镜像源取得 Helm 3.19.0 和 CubeSandbox v0.9.1-rc1。已准备同版本依赖时直接校验。只更新应用镜像时可跳到第 4 节。

```bash
mkdir -p assets cube
curl -fL --retry 3 https://get.helm.sh/helm-v3.19.0-linux-amd64.tar.gz -o assets/helm-linux-amd64.tar.gz
echo 'a7f81ce08007091b86d8bd696eb4d86b8d0f2e1b9f6c714be62f82f96a594496  assets/helm-linux-amd64.tar.gz' | sha256sum -c -
git clone --depth 1 --branch v0.9.1-rc1 https://github.com/TencentCloud/CubeSandbox.git cube/upstream
cp -a cube/upstream/deploy/kubernetes/chart cube/chart
python3 production/deploy.py check --site production/site.example.yaml
```

示例配置只用于本地渲染。发布前还需用实际站点配置检查。计算节点的安装器、主机要求和预检见[计算节点说明](compute/README.md)。

## 3　同步基础镜像

确认 `REGISTRY` 指向有推送权限的内网项目。首次部署或[镜像清单](images/inventory.json)更新时，从能访问源仓库的构建机执行。已由内网平台同步相同摘要时可跳过。K8s 拉取 Secret 和模板中心的只读凭据单独配置。

```bash
source ./site.env
docker login "${REGISTRY%%/*}"
python3 images/sync.py "$REGISTRY"
```

## 4　编译并发布应用镜像

```bash
bash gateway/build.sh
```

[网关脚本](gateway/build.sh) 在仓库根目录运行 `npm ci`、类型检查、编译和测试，随后把网关、Restic 代理、生产依赖和同一提交的 SQL 放入镜像。构建成功后推送 `$REGISTRY/aresclaw-gateway:$GATEWAY_TAG`。更新与回退见[网关说明](gateway/README.md)。

首次自建生产模板时，按[模板说明](template/README.md)准备 `DSH_TOOLS_IMAGE`、内网根 CA 和插件，再执行下列命令。脚本按仓库的 `template/package-lock.json` 安装 DSH。标准版复用同标签的生产镜像。已有兼容模板时可跳过对应的构建和注册。

```bash
bash template/build.sh --production
# 使用 standard 业务模板时执行
bash template/build.sh --standard
```

## 5　部署与验收

- **生产环境**　按[生产部署](production/README.md)检查真实站点配置，准备 PostgreSQL、Redis Sentinel 和 S3，执行[业务库迁移](sql/README.md)，发布控制面、计算节点、模板及应用。最后执行[验收](acceptance/README.md)。
- **单节点开发**　使用单独命名空间，`DSH_TOOLS_IMAGE` 留空。按[单节点开发说明](START-HERE.md)构建基础模板并部署。
