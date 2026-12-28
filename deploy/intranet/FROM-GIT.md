# 从 Git 在内网构建

本页适用于内网可以拉取外部源码、依赖和镜像，构建结果只向内网发布的场景。只编译网关时执行第 1 节即可。准备完整环境时，按下表选择后续步骤。

| 目标 | 构建后继续 |
| --- | --- |
| 单节点开发 | [安装说明](START-HERE.md)。使用 `site.env`、`k8s/deploy.py` 和普通 DSH 模板 |
| 生产多副本 | [生产部署](production/README.md)。使用 `production/deploy.py` 和独立站点 YAML。构建与模板注册脚本仍从 `site.env` 读镜像和集群信息 |

## 1　拉取源码并检查

以下命令在 Linux x86_64 glibc、Bash、Node 24 的环境运行。可在用户级 npm 配置中指定内网源。仓库包含网关和部署脚本，DSH 是 `template/package-lock.json` 锁定的 npm 依赖。推荐保留外部仓库为只读上游，以下远端命令用于全新克隆。

```bash
git clone -b codex/enterprise-gateway --single-branch https://github.com/jixianyihao/aresclaw-cloud.git
cd aresclaw-cloud
git remote rename origin upstream
git remote set-url --push upstream DISABLED
npm ci --no-audit --no-fund
npm run typecheck
npm test
npm run build
```

用 `git remote add origin <内网仓库地址>` 绑定内网项目，之后显式向 origin 提交，外部更新仅用 `git fetch upstream` 获取。保留 Git 主机的访问控制。外部仓库不接收企业插件、内网变量、凭据和用户数据。

## 2　准备独立部署目录

在仓库根目录操作。需有 Python 3.9+ 和 PyYAML、curl、GNU tar、Git、Docker BuildKit、kubectl。下文用的 `kit` 是本机工作目录。已有工作目录升级时，保留 `site.env`、CA 和自定义插件文件，按改动同步相应脚本即可。

```bash
set -euo pipefail
repo=$PWD
kit=$(mktemp -d "$HOME/aresclaw-build.XXXXXXXX")
echo "$kit"
cp -a deploy/intranet/. "$kit/"
cd "$kit"
mkdir -p assets cube
ln -s "$repo" source/aresclaw-cloud
python3 -c 'import yaml'
cp site.env.example site.env
```

下载与项目匹配的构建工具和上游制品。若已有同版本镜像源或内部缓存，把对应归档放在 `assets/` 下并执行相同校验。计算节点安装包也可以从 [官方发布页](https://github.com/TencentCloud/CubeSandbox/releases/tag/v0.9.1-rc1) 取回。

```bash
curl -fL --retry 3 https://get.helm.sh/helm-v3.19.0-linux-amd64.tar.gz -o assets/helm-linux-amd64.tar.gz
curl -fL --retry 3 https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.gz -o assets/node-v24.22.3-linux-x64.tar.gz
release=cube-sandbox-one-click-v0.9.1-rc1-amd64.tar.gz
curl -fL --retry 3 "https://github.com/TencentCloud/CubeSandbox/releases/download/v0.9.1-rc1/$release" -o "assets/$release"
sha256sum -c - <<'SUMS'
a7f81ce08007091b86d8bd696eb4d86b8d0f2e1b9f6c714be62f82f96a594496  assets/helm-linux-amd64.tar.gz
061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2  assets/node-v24.22.3-linux-x64.tar.gz
0cc1202777929b7130ec8fb0bf282d6e0e34774b26c34fdfd2ebb2c055b5b0f5  assets/cube-sandbox-one-click-v0.9.1-rc1-amd64.tar.gz
SUMS
git clone --depth 1 --branch v0.9.1-rc1 https://github.com/TencentCloud/CubeSandbox.git cube/upstream
cp -a cube/upstream/deploy/kubernetes/chart cube/chart
python3 k8s/deploy.py check --site site.env.example
```

## 3　准备内网 npm 缓存并构建

从 `kit` 目录执行。先用内网 npm 源填充依赖缓存，`make-cache.mjs` 按 Linux x64 glibc 和锁文件中的 SHA-512 提取归档。缺少包时可从其他已填充的缓存补齐。仅在允许访问公网 npm 时才为 `make-cache.mjs` 追加 `--download`。详见 [离线重建](source/README.md)。

```bash
mkdir -p tools
tar -xzf assets/node-v24.22.3-linux-x64.tar.gz -C tools --strip-components=1
npm ci --prefix "$repo/template" --ignore-scripts --no-audit --no-fund
tools/bin/node source/make-cache.mjs "$repo" assets/npm-linux-x64.tgz "$(npm config get cache)"
bash source/rebuild.sh "$repo" all
```

后续只改网关时在 `kit` 目录执行 `bash source/rebuild.sh source/aresclaw-cloud gateway`。根目录或 `template/` 的锁文件变化后都需重新生成缓存，避免旧版离线归档缺少依赖。单节点开发按 [安装说明第 1 节](START-HERE.md) 编辑 `site.env` 并完成预检。生产环境先为 `site.env` 填写 `REGISTRY`、`GATEWAY_TAG`、`DSH_IMAGE_TAG`、`CONTEXT` 和 `NS`，与生产站点 YAML 核对。按 [插件说明](template/README.md) 编辑构建目录下的 overlay 或指定已有模板。

## 4　在线拉取基础镜像，推送至内网

先核对 `REGISTRY` 为内网主机和项目。以下命令替代离线镜像导入，按 [锁定的镜像摘要](images/inventory.json) 取 13 个 amd64 镜像。模板中心使用的只读凭据和 K8s 的拉取 Secret 分别配置。

```bash
source ./site.env
docker login "$(cut -d/ -f1 <<< "$REGISTRY")"
python3 - "$REGISTRY" <<'PY'
import json, pathlib, subprocess, sys
root = pathlib.Path("images")
tags = dict(line.split() for line in (root/"tags.txt").read_text().splitlines() if line)
for image in json.loads((root/"inventory.json").read_text()):
    src = image["source"].rsplit(":", 1)[0] + "@" + image["linux_amd64"]
    dst = sys.argv[1] + "/" + tags[image["tarball"]]
    subprocess.run(["docker", "pull", "--platform=linux/amd64", src], check=True)
    subprocess.run(["docker", "tag", src, dst], check=True)
    subprocess.run(["docker", "push", dst], check=True)
PY
egress=cube-sandbox-cn.tencentcloudcr.com/cube-sandbox/cube-egress:v0.9.1-rc1
docker pull --platform=linux/amd64 "$egress"
docker save -o assets/cube-egress.tar "$egress"
bash gateway/build.sh
```

`gateway/build.sh` 会直接把应用镜像推送到 `REGISTRY`。镜像含网关和 Restic 代理两个入口。计算节点另需 `assets/cube-egress.tar`。

- **单节点开发**　执行 `bash template/build.sh`，再按 [安装说明第 3 节](START-HERE.md) 安装控制面。已提供兼容模板时跳过模板构建和注册。
- **生产多副本**　按 [模板说明](template/README.md) 准备工具镜像、CA 和插件，构建 `--production`，需要只读受管镜像时再构建 `--standard`。按 [生产部署](production/README.md) 安装并验证，避免在生产命名空间执行开发脚本。
