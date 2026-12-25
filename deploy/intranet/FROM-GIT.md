# 从 Git 在内网构建

**Final v1.2 生产环境**沿用本文的源码、依赖、镜像导入和网关构建步骤。第 4 节最后的普通模板构建和单节点部署只用于开发。生产环境改用[生产模板](template/README.md)、[双池计算节点](compute/README.md)和[生产部署说明](production/README.md)，部署后按[八项验收](acceptance/README.md)检查。不要在同一命名空间先后应用两套部署清单。

适用于能拉外网、只向内网发布的开发环境。只编译网关时执行第一节即可。全新部署还需要准备 CubeSandbox、镜像仓库和计算节点。企业 DSH 插件由内网团队维护。

## 1　拉取源码并检查

以下命令在 Linux x86_64 glibc、Bash、Node 24 的环境运行。可在用户级 npm 配置中指定内网源。仓库包含网关和部署脚本，DSH 是 `template/package-lock.json` 锁定的 npm 依赖。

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

用 `git remote add origin <内网仓库地址>` 绑定内网项目，之后向 origin 提交，外部更新仅用 `git fetch upstream` 获取。保留 Git 主机的访问控制。外部仓库不接收企业插件、内网变量、凭据和用户数据。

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

## 3　构建网关和 DSH

从 `kit` 目录执行。复用本机 npm 缓存，`--download` 表示允许从锁文件中的 npm 官方源补缺。若只走内网 npm，先在源码目录执行 `npm ci --prefix template --ignore-scripts` 补充缓存，去掉 `--download`，按缺包清单补齐。离线缓存按 Linux x64 glibc 筛选并逐项核验 SHA512。

```bash
mkdir -p tools
tar -xzf assets/node-v24.22.3-linux-x64.tar.gz -C tools --strip-components=1
tools/bin/node source/make-cache.mjs "$repo" assets/npm-linux-x64.tgz "$(npm config get cache)" --download
bash source/rebuild.sh "$repo" all
```

后续只改网关时在 `kit` 目录执行 `bash source/rebuild.sh source/aresclaw-cloud gateway`。锁文件变化后需重新生成缓存。按 [安装说明第 1 节](START-HERE.md) 编辑 `site.env` 并完成预检，跳过重复的复制和离线包校验。按 [插件说明](template/README.md) 编辑构建目录下的 overlay 或指定已有模板。

## 4　在线拉取基础镜像，推送至内网

先核对 `REGISTRY` 为内网主机和项目。以下命令替代离线镜像导入，按 [锁定的镜像摘要](images/inventory.json) 取 13 个 amd64 镜像。模板中心使用的只读凭据和 K8s 的拉取 Secret 分别配置。

```bash
source ./site.env
python3 k8s/deploy.py check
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
bash template/build.sh
```

用已有兼容模板时跳过最后一行和模板注册。从 [安装说明第 3 节](START-HERE.md) 继续部署。后续仅更新网关时，换一个 `GATEWAY_TAG`，重新构建、推送网关并执行 `python3 k8s/deploy.py gateway`。
