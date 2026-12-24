# 离线开发与重建

从解压包根目录执行。`source/aresclaw-cloud/` 是交付源码快照，包括 [接口目录](aresclaw-cloud/docs/api/index.html) 和 [架构方案](aresclaw-cloud/docs/final-architecture-plan.md)。原仓库的 HANDOFF、WSL 清单和本地模型示例保留作历史参考。内网部署以 [V2 安装说明](../START-HERE.md) 和包根 `site.env` 为准。

## 取回完整开发分支

```bash
git clone -b intranet/development source/history/aresclaw.bundle source/dev
git -C source/dev status --short
git -C source/dev log -1 --oneline
```

`intranet/development` 是独立封包快照，保留 `codex/enterprise-gateway` 历史。克隆后的 origin 指向本地 bundle。后续使用内网 Git 时将 origin 换为内网仓库地址。不要提交 site.env、账号绑定文件、Secret 或插件密钥。

## 从源码重建网关和 DSH

管理机使用 Linux x86_64 glibc、GNU tar 和 Bash。预留数 GiB 可执行临时空间。无须预装 Node 或接入 npm。脚本用自带 Node 24 和离线依赖缓存，在临时目录按 lockfile 运行 npm ci。测试会在本机回环地址临时监听。构建完成后在包根更新本地归档，不发布到仓库。

```bash
bash source/rebuild.sh source/dev all
```

只改网关时将 `all` 换成 `gateway`，执行类型检查、编译和测试，生成 `gateway/app.tgz` 和 `assets/gateway-deps.tgz`。只更新模板依赖时用 `template`，生成 `assets/dsh-linux-amd64.tgz`。仅调整插件文件时可直接按 [模板说明](../template/README.md) 构建。重建后调整镜像标签，按 [网关说明](../gateway/README.md) 或模板说明发布。

部署脚本也在开发分支的 `deploy/intranet/`。改脚本时先把内网定制的 overlay 同步到开发目录再编辑。以下命令会覆盖包根同名脚本和 overlay，执行前先核对差异并备份。包根 `k8s/deploy.py` 读取 `source/aresclaw-cloud/deploy/cubesandbox/` 下的基础 YAML，因此若修改基础清单也要同步。

```bash
cp -a source/dev/deploy/intranet/. ./
cp -a source/dev/deploy/cubesandbox/. source/aresclaw-cloud/deploy/cubesandbox/
python3 k8s/deploy.py check
```

## 变更依赖与更新接口目录

锁文件不变时沿用原缓存。变更后从内网 npm 源补齐依赖，并保留标准 npm tarball URL 和 SHA512 的锁文件。用随包 Node 解压后的 `bin/node` 执行 `source/make-cache.mjs source/dev new-cache.tgz /path/to/npm-cache`，可追加多个已经有包的 npm 缓存根目录（包含 `_cacache`）。默认只读本机缓存，缺包会列出。脚本按锁文件筛选 Linux x64 glibc 依赖和校验内容。私有 URL 或自研包需按内网规则调整该工具或独立放入 overlay。备份原 `assets/npm-linux-x64.tgz` 后替换并重新离线验证。

`scripts/refresh-gateway-api.py` 在开发仓库根目录更新现有 API 导出，修改路由时需同步维护导出逻辑。归档校验值对应首次解压的文件，定制后请另行留存版本及校验值。

`source/CubeSandbox-0.9.1-rc1.tar.gz` 供排查上游实现。安装直接使用配套镜像和计算节点安装器。未打包上游全部 Go、Rust 构建工具链与依赖。
