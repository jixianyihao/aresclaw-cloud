# 现场检查工具

在安装了依赖的源码根目录运行 `node --import tsx deploy/intranet/acceptance/run.mjs`。无参数时只列出可用操作。脚本依赖源码目录下的 `sdk/` 和 `src/`。部署包中从 `source/aresclaw-cloud/` 执行。

**工具会操作指定账号的默认沙盒。** 网关返回的 `sandbox_id` 必须与该账号名一致。带 `--isolated` 的命令可能产生模型费用、写入数据或销毁实例，只能对已授权的隔离环境执行。脚本不会创建账号，也不会自动清空历史归档。

| 操作 | 前提和影响 |
| --- | --- |
| `chat`、`long`、`reconnect` | 使用 `AC_CHECK_ORIGIN`、`AC_CHECK_ACCOUNT` 和 `AC_CHECK_COOKIE` 访问网关。可同时提供 `AC_CHECK_PROVIDER` 和 `AC_CHECK_MODEL`。`reconnect` 需要操作员配合发布 |
| `cycle`、`outage`、`failed-restore` | 要求无活跃连接，`AC_CHECK_DISPOSABLE` 必须等于该账号。会操作实例和恢复点。各场景所需 PG 只读连接、SDK 令牌与交互步骤见 [recovery.mjs](recovery.mjs) |
| `fence` | `AC_CHECK_ORIGIN` 指向备份代理，`AC_CHECK_CURRENT` 和 `AC_CHECK_STALE` 指向同一隔离仓库的不同写入代次 |
| `load` | 需要 `AC_CHECK_TOKEN`、`AC_CHECK_PG` 和首字预算 `AC_CHECK_FIRST_SECONDS`。并发数是 `--isolated` 后的第三个参数，范围 1 至 200 |

`chat` 和 `reconnect` 可通过 `AC_CHECK_PG` 提供业务库只读连接，核对两次对话期间 `sandboxes.cube_sandbox_id` 是否相同。未提供时只检查原沙盒和原会话，`sameInstance` 返回 `null`。

`cycle` 和 `outage` 需要可写个人配置、已启用备份的默认沙盒和两台能调度相同模板的计算节点。`cycle` 还需允许修改沙盒策略。重建前后 `sandbox_id` 应保持不变，`cube_sandbox_id` 应变化。标准受管镜像的 `profiles/` 受保护，不能直接套用这两个流程。

参数和执行条件以 [run.mjs](run.mjs) 为准。节点连通性工具见 [probe.mjs](probe.mjs)，恢复点和文件导出见[备份运维](../backup-proxy/README.md)。
