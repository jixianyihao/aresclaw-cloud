# 从已有源码重建

以下命令从部署目录根运行。先确认 `assets/node-v24.22.3-linux-x64.tar.gz` 与 `assets/npm-linux-x64.tgz` 可用。管理机使用 Linux x86_64 glibc、GNU tar、Bash，预留数 GiB 可执行临时空间。测试需要本机回环端口。

## 选择源码

[从 Git 构建](../FROM-GIT.md) 时，`source/aresclaw-cloud` 指向工作仓库。离线包提供该目录时可直接使用其源码快照。

```bash
src=source/aresclaw-cloud
test -s "$src/tsconfig.json"
```

如果包内还提供 Git bundle，先检查包含的分支，再克隆到独立可写目录。以下示例适用于包含 `intranet/development` 的 bundle。克隆后的 origin 指向本地文件，按需换成内网仓库地址。

```bash
git bundle list-heads source/history/aresclaw.bundle
git clone -b intranet/development source/history/aresclaw.bundle source/dev
src=source/dev
git -C "$src" log -1 --oneline
```

## 重建交付物

```bash
bash source/rebuild.sh "$src" all
```

[重建脚本](rebuild.sh) 将源码复制到临时目录，使用归档中的 Node、npm 和缓存执行 `npm ci --offline`。按目标完成后替换部署目录中的对应文件，不推送镜像。

| 目标 | 执行内容 | 输出 |
| --- | --- | --- |
| `gateway` | 网关、SDK 类型检查，编译、测试、生产依赖安装 | `gateway/app.tgz`、`assets/gateway-deps.tgz` |
| `template` | 安装 DSH 生产依赖并读取版本 | `assets/dsh-linux-amd64.tgz` |
| `all` | 以上两项 | 三份归档 |

- 发布应用镜像见 [网关维护](../gateway/README.md)。更新 DSH、来宾备份助手或插件见 [模板构建](../template/README.md)。只重建网关不会更新现有沙盒内的 `ac-backupd`。
- `source/rebuild.sh` 不更新部署脚本、`site.env`、CA 或 `template/overlay/`。升级时核对 `$src/deploy/intranet/` 与部署目录的差异，保留现场定制。开发安装器另从 `source/aresclaw-cloud/deploy/cubesandbox/` 读取基础清单。若用 `source/dev` 开发，保持两处脚本及清单版本一致。

## 更新 npm 缓存

**根目录或 `template/` 任一锁文件变更，都要重新生成 `npm-linux-x64.tgz`。旧包的校验通过只说明归档本身完整，不能保证包含新版本所需的依赖。**

先在内网 npm 环境执行项目和 `template/` 的 `npm ci`，再从一个或多个 npm 缓存根目录（含 `_cacache`）生成新归档。若 `tools/bin/node` 尚未解压，先按 [从 Git 构建第 3 节](../FROM-GIT.md) 准备。

```bash
tools/bin/node source/make-cache.mjs "$src" assets/npm-next.tgz "$(npm config get cache)"
sha256sum assets/npm-next.tgz
```

工具要求输出文件尚不存在，并校验锁定的 npm 官方 tarball URL 与 SHA-512。内网镜像可通过内容摘要复用缓存。若锁文件使用私有 URL，需适配下载规则或通过 overlay 引入自有包。保留旧归档，确认新归档可用后再将其作为 `assets/npm-linux-x64.tgz` 重建。现场自定义内容及其校验记录只保存在内网。
