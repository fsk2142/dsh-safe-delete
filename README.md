# dsh-safe-delete

DeepSeek Harness（DSH）的**可撤销删除保护层**（纯系统回收站架构）：

- 拦截裸 shell（`bash` / `pwsh` / `run_code` / `terminal_send`）中的破坏性删除命令，引导改用 `safe_delete`；
- 拦截对 DSH 启动关键文件（profile 清单、`cordis.patch.yml`、lockfile、`node_modules`）的写入与删除；
- 所有删除统一移入**系统回收站**（Windows `SHFileOperationW` / macOS Finder / Linux `gio trash`），不再维护插件内安全区；
- 回收站不可用、熔断或系统策略存在永久删除风险时安全拦截，绝不降级为永久删除。

## 常用方式

- 模型工具：`safe_delete`、`safe_delete_status`、`safe_delete_check`、`safe_delete_journal`
- 斜杠命令：`/safe-delete <路径> [--preview]`、`/safe-delete status`、`/safe-delete config [项 [值]]`
- CLI：`dsh-safe-delete delete <path> [--preview]`、`status`、`check`、`journal [n]`

完整参数说明见 [`docs/REFERENCE.md`](docs/REFERENCE.md)，保护边界见 [`docs/BOUNDARIES.md`](docs/BOUNDARIES.md)。

## 架构说明

- **所有删除统一进入操作系统回收站**，插件内不保留副本，也不提供 `list` / `restore` / `prune` 一类的自建安全区命令。
- **旧安全区数据不会被静默丢弃**：若 `~/.dsh/.dsh-safe-delete/items/` 中仍有历史条目，插件**不会**自动删除它们，并在启动日志、`safe_delete_status`、`/safe-delete status` 与 `dsh-safe-delete status` 中明确提示目录路径与数量，方便手动取回或清理。
