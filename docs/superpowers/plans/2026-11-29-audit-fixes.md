# dsh-safe-delete v2.3.8 审计修复实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 复核并修复用户列出的 v2.3.8 审计清单中的真实缺陷，保持 `docs/BOUNDARIES.md` 已声明的设计取舍不变。

**Architecture:** 按五个独立领域并行实施，`src/index.ts` 的跨域接线由主代理统一集成；每个领域先写能复现的回归测试，再改实现，最后做全量门禁与独立代码审查。

**Tech Stack:** TypeScript、Node.js 22+、React、Vitest、PowerShell/`reg.exe`、Windows 回收站。

**Spec:** 用户本轮提供的五节审计清单（会话输入）；`docs/BOUNDARIES.md` 为已知边界权威。

## Global Constraints

- 不改动 2.0 清理锁“不自动接管”的公开边界；修复必须与该边界一致。
- 只覆盖 DSH 工具管线，不声称覆盖 IDE、资源管理器或其他插件的直接文件操作。
- `never` 下 `unverifiable` 普通命令继续放行；已识别但目标不可解析的删除仍拒绝。
- 所有行为修复先补回归测试并确认红灯；不得只改实现或用放宽断言掩盖问题。
- 不更新版本号、tag 或 GitHub Release。
- 不运行 `sync-install.mjs`，不修改 desktop profile 安装副本。
- 最终只做一次提交、一次推送；推送目标为 `main`，推送前完成全量 gate 与独立审查。
- 不拆分重构 `command.ts` / `client/index.tsx`，除非修复本身无法在小范围内完成。

## Review Focus

- shell/PowerShell 的注释、引号、包装器、重定向与命令替换不能让已识别删除降级成 `unverifiable`。
- 任一入口（模型工具、斜杠命令、CLI）在回收站策略未知时都必须 fail-closed。
- 路径分级与写保护必须覆盖 Windows 长路径/ADS/尾点、大小写、链接与自定义安全区父子关系。
- 存储与清理在权限失败、瞬时 EBUSY、大文件、崩溃残留和并发探针下不能返回假成功。
- 配置热更新、并发保存、清理确认定时器与错误提示不能出现状态分裂或误导文案。

---

### Task 1: 命令解析与路径分级

**Files:**
- Modify: `src/command.ts`
- Modify: `src/classify.ts`
- Test: `tests/command*.test.ts`、`tests/classify*.test.ts`、`tests/hook*.test.ts` 中相关文件

**Acceptance:**
- [ ] bash/pwsh 不把 URL、UNC、`/*...*/` 后的删除命令当注释吃掉。
- [ ] `provenHarmless` 不因 `.delete(...)` 短路整个代码段；补 `exec`/`spawn`/`execFile` 等执行接口。
- [ ] 引号外重定向、`cp`/`copy`、`sort -o`、`find -exec`、项目自定义 pytest/unittest 不再误判只读。
- [ ] 包装器支持 `-NoProfile -Command`、`bash -l -c`、环境变量前缀；PowerShell `-ec`/`-en` 纳入不透明执行。
- [ ] 分级规范化覆盖 `\\?\`、尾点/尾空格、ADS、Windows 大小写与 APFS 大小写。
- [ ] 自定义安全区父子关系、推导后的 `dshHome` 祖先、写目标 realpath、分级异常 fail-closed 有回归测试。

### Task 2: 删除核心、批量工具与三入口

**Files:**
- Modify: `src/delete-core.ts`
- Modify: `src/tools.ts`
- Modify: `src/commands.ts`
- Modify: `bin/dsh-safe-delete.mjs`
- Test: `tests/delete*.test.ts`、`tests/batch*.test.ts`、`tests/cli*.test.ts`、`tests/command-adapter*.test.ts`

**Acceptance:**
- [ ] `permanentDeleteRisk === undefined` 按 unknown 处理；斜杠命令与 CLI 接入真实风险检测。
- [ ] CLI 使用 `makeMeasureBounded` 工厂；`--state-dir` 在分派前统一剥离且不劫持位置参数；拒绝提示不再指向无审批通道的死胡同。
- [ ] 斜杠命令剥离路径外层引号。
- [ ] `deleteMany` 审批文案、回落前身份复核、跳过项去重、成功字节统计正确。
- [ ] 目录测量受时间预算约束、去除重复 readdir、硬链接按 `dev:ino` 去重。
- [ ] 跨卷判断优先使用 `lstat.dev`，POSIX 不再恒为同卷。
- [ ] glob 连续 `**` 无 ReDoS；`keep/**` 能剪枝；`latest/` 语义正确。
- [ ] 模式快照在 root 缺失时 fail-closed；快照一次性消费；冻结 `match`/`olderThan`/`exclude`。

### Task 3: 存储、锁、回收站与后台清理

**Files:**
- Modify: `src/store.ts`
- Modify: `src/index-lock.ts`
- Modify: `src/recycle.ts`
- Modify: `src/cleanup-run.ts`
- Modify: `src/cleanup-worker.ts`
- Modify: `src/batch-manifest.ts`
- Modify: `src/audit.ts`
- Test: `tests/store*.test.ts`、`tests/recycle*.test.ts`、`tests/cleanup*.test.ts`、`tests/audit*.test.ts`

**Acceptance:**
- [ ] 重 I/O 不长期占据索引锁；锁释放 EBUSY 有限退避；清理锁不采用非原子覆写接管。
- [ ] `isUnder`/`isStrictlyUnder` 正确处理根路径尾分隔符。
- [ ] 大文件跨卷/非硬链接还原改为流式或分块，保留权限与时间戳。
- [ ] 批量安全区 ID 碰撞有重试。
- [ ] 永久删除策略覆盖 HKCU/HKLM；`reg.exe` 有超时；配额 NaN 按 unknown。
- [ ] PowerShell 路径参数不直接拼单引号；大结果不依赖 8 MB stdout。
- [ ] 悬空链接用 `lstat` 判断；`canRecycle` 与平台能力一致。
- [ ] 批次状态进入 `recycling`；空 `missing` 批次可回收；worker 保留 `blockedReason` 与真实 `startedAt`。
- [ ] 审计日志有大小上限/轮转与统一脱敏，回灌 LLM 前不泄露原始错误或敏感路径。

### Task 4: 客户端设置页与国际化

**Files:**
- Modify: `src/client/index.tsx`
- Modify: `src/settings-guide.ts`
- Modify: `locale/en.json`、`locale/zh.json`
- Test: `tests/client*.test.ts`、`tests/form-metrics.test.ts`、`tests/bytes-minimum-sd22.test.ts`

**Acceptance:**
- [ ] 保存期间新改字段不会被旧 `submittedDrafts` 误报为已保存。
- [ ] `setFieldUnit` 同步 `valuesRef.current`。
- [ ] 清理确认定时器可取消，连续点击不串状态。
- [ ] 生产 bundle 不暴露 `__*ForTest` setter；槽位有 ErrorBoundary；键盘焦点可见。
- [ ] `/safe-delete config` 英文可用；移除 `milliseconds`/`percent` 死代码。
- [ ] 上限与下限错误提示区分。
- [ ] `form-metrics` 改为行为/结构契约，不再依赖易漂移的中文源码锚点。

### Task 5: 门禁、发版/同步脚本与工程化

**Files:**
- Modify: `scripts/find-dead-code.mjs`
- Modify: `scripts/gate.mjs`
- Modify: `scripts/release.mjs`
- Modify: `scripts/sync-install.mjs`
- Modify: `package.json`、`pnpm-lock.yaml`
- Create: `.github/workflows/ci.yml`
- Test: `tests/release*.test.ts`、`tests/sync-install*.test.ts`、`tests/dead-code*.test.ts`

**Acceptance:**
- [ ] dead-code 扫描 `.ts`/`.tsx`，发现死代码时非零退出。
- [ ] `tsx` 成为显式 devDependency，门禁不依赖联网 `npx`。
- [ ] release 检查干净工作区与 main 分支；gate 失败回滚版本；只推目标 tag。
- [ ] sync-install 在 import 前校验构建产物；Windows 路径比较大小写不敏感；嵌套空目录清理完整。
- [ ] React peer/dev 版本对齐；Node engine 与类型依赖对齐。
- [ ] CI 在 Windows/Linux 运行门禁，并校验 `lib/` 与 `src/` 构建一致性。

### Task 6: 跨域集成与最终验证

**Files:**
- Modify: `src/index.ts`
- Modify: `src/types.ts`（仅 Task 2/3 需要的新接口）
- Test: `tests/volatile-config-wiring.test.ts`、`tests/pattern*.test.ts`、`tests/wiring-approval.test.ts`

**Acceptance:**
- [ ] `createTools` 的 volatile 配置改为 getter，钩子与执行体读取同一实时值。
- [ ] 写保护 realpath 与分级异常 fail-closed 接入 `onPreExecute`。
- [ ] 清理锁修复与 `BOUNDARIES.md` 第 3 节一致。
- [ ] 全量 `pnpm gate` 通过；独立 reviewer 无 Critical/Important 遗留。
- [ ] 最终一次提交并推送 `main`；不安装本地、不打 tag/release。
