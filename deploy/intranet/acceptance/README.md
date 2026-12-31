# 现场检查工具

节点连通性工具为 [probe.mjs](probe.mjs)，从部署目录运行 `node acceptance/probe.mjs net 角色 fixture.json`。`envd` 子命令仅适用于 UID/GID 1000 的普通用户，不适用于当前 root 模板。

以下涉及账号、会话和恢复的验收命令需要同版本的源码和依赖，请在已执行 `npm ci` 的源码根目录运行 `node --import tsx deploy/intranet/acceptance/run.mjs`。无参数时只列出可用操作。

新建沙盒后，在 DSH 终端执行 `id -un`、`id -u`、`id -g`、`echo "$HOME"` 和 `pwd -P`，应依次得到 `root`、`0`、`0`、`/root` 和 `/root/workspace`。

**工具会操作指定账号的默认沙盒。** 网关返回的 `sandbox_id` 必须与该账号名一致。带 `--isolated` 的命令可能产生模型费用、写入数据或销毁实例，只能对已授权的隔离环境执行。脚本不会创建账号，也不会自动清空历史备份。

| 操作 | 前提和影响 |
| --- | --- |
| `chat`、`long`、`reconnect` | 使用 `AC_CHECK_ORIGIN`、`AC_CHECK_ACCOUNT` 和 `AC_CHECK_COOKIE` 访问网关。可同时提供 `AC_CHECK_PROVIDER` 和 `AC_CHECK_MODEL`。`reconnect` 需要操作员配合滚动发布 |
| `cycle`、`outage`、`failed-restore` | 要求无活跃连接，`AC_CHECK_DISPOSABLE` 必须等于该账号。写入后与异机重建后均用 DSH 的 `workspaceFiles/read` 核对文件内容、完整字节数及文件末尾，并核验会话列表。`failed-restore` 要求网关就绪、`lease_epoch` 推进且本次唯一新增运行记录为 `restore-failed`。该记录须已结束，实例 ID 必须已从 Cube 清单消失。详见源码中的 `recovery.mjs` |
| `fence` | `AC_CHECK_ORIGIN` 指向备份代理，`AC_CHECK_CURRENT` 和 `AC_CHECK_STALE` 指向同一隔离仓库的不同写入代次 |

`chat` 和 `reconnect` 可通过 `AC_CHECK_PG` 提供业务库只读连接，核对两次对话期间 `sandboxes.cube_sandbox_id` 是否相同。未提供时只检查原沙盒和原会话，`sameInstance` 返回 `null`。

`cycle` 和 `outage` 需要启用工作区与会话备份的默认沙盒以及两台能调度相同模板的计算节点。重建前后 `sandbox_id` 应保持不变，`cube_sandbox_id` 与宿主机应变化。`cycle` 显式调用唤醒接口。`outage` 在运维确认节点已隔离、旧实例已清除后只访问一次原首页，不跟随跳转，也不补调唤醒接口。输入最初故障时间，`outageToReadSeconds` 包含人工隔离和确认的等待时间。参见[故障恢复验收](../production/README.md#沙盒故障恢复验收)。

### 滚动更新验收

使用隔离账号和已带摘流配置的旧副本。网站流量经正常 Ingress，来宾备份经私有 LB。直接对滚动中的应用运行 `kubectl port-forward` 会绑定单个 Pod，不能用来判断 Service 切换是否正常。

1. 在代理滚动期间首次唤起启用备份的沙盒，核对 `repo_initialized`，写文件并同步。记录请求与新旧 Pod 的时间，确认有交叠。
2. 用 `reconnect` 和 `AC_CHECK_PG` 验证网关滚动。检查重连后同一虚机、同一会话仍能对话，文件可读写。不要重放未确认完成的用户指令。
3. 确认快照已提交后回收测试实例，再在代理滚动期间重建。核对新虚机 ID、原会话 ID、历史消息和文件摘要，追加内容并检查新快照。若 `session/list` 尚未返回标题，按原会话 ID 调用 `session/projections` 核对。备份会排除可重建的标题缓存。单计算节点可以验证同机重建，跨节点恢复另跑 `cycle`。

`failed-restore` 需要更新包含 `guest/ac-backupd` 的来宾模板。只有 Restic 恢复命令返回非零退出码且来宾明确回报该阶段，网关才会在清理完成后记录 `restore-failed`。旧模板、配置缺失或请求未到达来宾均无法通过此项验收。

参数和执行条件以源码中的 `run.mjs` 为准。恢复点和文件导出见[备份运维](../backup-proxy/README.md)。
