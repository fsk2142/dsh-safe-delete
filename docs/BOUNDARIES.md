# 保护边界与设计取舍（BOUNDARIES）

## 保护范围

- 仅保护经由 DSH 工具管线发起的删除与写入：`safe_delete`、`/safe-delete`、`bash` / `pwsh` / `run_code` / `terminal_send` 及常见文件写入工具。
- 其他插件直接调用 `fs.rm`、IDE 或资源管理器手动删除不在本插件拦截范围内。

## 回收站边界

- 所有删除统一送入操作系统回收站（Windows `SHFileOperationW`、macOS Finder、Linux `gio trash` / `trash-put`）。
- 回收站的可恢复性仍受操作系统策略（如 Windows `NukeOnDelete`、组策略、回收站配额 `MaxCapacity` 与网络盘/文件系统特性）约束。
- 本插件在删除前进行三态检测（`safe` / `risky` / `unknown` 与 `within` / `over` / `unknown`）：存在风险或状态未知时要求人工确认；回收站执行失败或熔断时直接拒绝并保留原文件，绝不降级为永久删除。
