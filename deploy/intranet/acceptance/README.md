# 现场检查工具

在安装了依赖的源码根目录运行 `node --import tsx deploy/intranet/acceptance/run.mjs`。无参数时只列出可用操作。脚本仅依赖源码目录下的 `src/`。部署包中从 `source/aresclaw-cloud/` 执行。

**工具会操作指定账号的默认沙盒。** 网关返回的 `sandbox_id` 必须与该账号名一致。带 `--isolated` 的命令可能产生模型费用、写入数据或销毁实例，只能对已授权的隔离环境执行。脚本不会创建账号，也不会自动清空历史备份。

| 操作 | 前提和影响 |
| --- | --- |
| `chat`、`long`、`reconnect` | 使用 `AC_CHECK_ORIGIN`、`AC_CHECK_ACCOUNT` 和 `AC_CHECK_COOKIE` 访问网关。可同时提供 `AC_CHECK_PROVIDER` 和 `AC_CHECK_MODEL`。`reconnect` 需要操作员配合滚动发布 |
| `cycle`、`outage`、`failed-restore` | 要求无活跃连接，`AC_CHECK_DISPOSABLE` 必须等于该账号。写入后与异机重建后均用 DSH 的 `workspaceFiles/read` 核对文件内容、完整字节数及文件末尾，并核验会话列表。`failed-restore` 要求网关就绪、`lease_epoch` 推进且本次唯一新增运行记录为 `restore-failed`。该记录须已结束，实例 ID 必须已从 Cube 清单消失。详见 [recovery.mjs](recovery.mjs) |
| `fence` | `AC_CHECK_ORIGIN` 指向备份代理，`AC_CHECK_CURRENT` 和 `AC_CHECK_STALE` 指向同一隔离仓库的不同写入代次 |

`chat` 和 `reconnect` 可通过 `AC_CHECK_PG` 提供业务库只读连接，核对两次对话期间 `sandboxes.cube_sandbox_id` 是否相同。未提供时只检查原沙盒和原会话，`sameInstance` 返回 `null`。

`cycle` 和 `outage` 需要启用备份的默认沙盒以及两台能调度相同模板的计算节点。重建前后 `sandbox_id` 应保持不变，`cube_sandbox_id` 与宿主机应变化。

`failed-restore` 需要更新包含 `guest/ac-backupd` 的来宾模板。只有 Restic 恢复命令返回非零退出码且来宾明确回报该阶段，网关才会在清理完成后记录 `restore-failed`。旧模板、配置缺失或请求未到达来宾均无法通过此项验收。

参数和执行条件以 [run.mjs](run.mjs) 为准。节点连通性工具见 [probe.mjs](probe.mjs)，恢复点和文件导出见[备份运维](../backup-proxy/README.md)。
