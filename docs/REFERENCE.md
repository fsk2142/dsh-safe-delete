# 参数与参考（REFERENCE）

## 1. 配置项

| 配置键 | 默认值 | 说明 |
|---|---|---|
| `stateDir` | `""` | 审计日志目录，空串表示 `~/.dsh/.dsh-safe-delete` |
| `confirmFileCount` | `5000` | 单次删除条目数超过此值时确认；`0` 表示关闭（volatile） |
| `confirmBytes` | `2147483648` | 单次删除总大小超过此值时确认（2 GB）；`0` 表示关闭（volatile） |
| `blockShellDeletes` | `true` | 是否拦截裸 shell / run_code / terminal_send 删除命令 |
| `blockProtectedWrites` | `true` | 是否拦截对启动关键文件的写入 |

## 2. 模型工具

- `safe_delete`：单路径、多路径或模式匹配移入系统回收站。
  - 参数：`path`、`paths`、`root`、`match`、`olderThan`、`exclude`、`preview`、`reason`、`force`
- `safe_delete_status`：查看系统回收站可用性、策略风险、熔断器与阈值配置。
- `safe_delete_check`：只读环境与保护边界自检。
- `safe_delete_journal`：读取最近的删除与拦截审计日志。

## 3. 斜杠命令（`/safe-delete`）

- `/safe-delete <路径> [--preview]`
- `/safe-delete config [项 [值]]`
- `/safe-delete status`

## 4. CLI 命令（`dsh-safe-delete`）

- `delete <path> [--preview]`
- `status`
- `check`
- `journal [n]`
