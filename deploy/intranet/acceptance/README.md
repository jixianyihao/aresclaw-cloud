# 现场检查工具

在安装了依赖的源码根目录运行 `node --import tsx deploy/intranet/acceptance/run.mjs`。无参数时只列出可用操作。脚本仅依赖源码目录下的 `src/`。部署包中从 `source/aresclaw-cloud/` 执行。

**工具会操作指定账号的默认沙盒。** 网关返回的 `sandbox_id` 必须与该账号名一致。带 `--isolated` 的命令可能产生模型费用、写入数据或销毁实例，只能对已授权的隔离环境执行。脚本不会创建账号，也不会自动清空历史备份。

| 操作 | 前提和影响 |
| --- | --- |
| `chat`、`long`、`reconnect` | 使用 `AC_CHECK_ORIGIN`、`AC_CHECK_ACCOUNT` 和 `AC_CHECK_COOKIE` 访问网关。可同时提供 `AC_CHECK_PROVIDER` 和 `AC_CHECK_MODEL`。`reconnect` 需要操作员配合滚动发布 |
| `cycle`、`outage`、`failed-restore` | 要求无活跃连接，`AC_CHECK_DISPOSABLE` 必须等于该账号。全程使用 Web 网关与 DSH 原生 RPC 写入文件与会话、确认 Restic 快照、在异机重建后核对文件内容与会话列表。`failed-restore` 要求网关就绪（`/_ac/ready` 为 200）、确认实际进入恢复并推进 `lease_epoch`，且验证失败实例已清理。详见 [recovery.mjs](recovery.mjs) |
| `fence` | `AC_CHECK_ORIGIN` 指向备份代理，`AC_CHECK_CURRENT` 和 `AC_CHECK_STALE` 指向同一隔离仓库的不同写入代次 |

`chat` 和 `reconnect` 可通过 `AC_CHECK_PG` 提供业务库只读连接，核对两次对话期间 `sandboxes.cube_sandbox_id` 是否相同。未提供时只检查原沙盒和原会话，`sameInstance` 返回 `null`。

`cycle` 和 `outage` 需要启用备份的默认沙盒以及两台能调度相同模板的计算节点。重建前后 `sandbox_id` 应保持不变，`cube_sandbox_id` 与宿主机应变化。

参数和执行条件以 [run.mjs](run.mjs) 为准。节点连通性工具见 [probe.mjs](probe.mjs)，恢复点和文件导出见[备份运维](../backup-proxy/README.md)。
