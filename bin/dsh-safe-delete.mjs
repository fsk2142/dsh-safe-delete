#!/usr/bin/env node
/**
 * dsh-safe-delete 的独立命令行。
 *
 * 存在的理由：**取回被删的东西不能依赖 DSH 正在运行**。如果插件没加载、DSH 打不开、
 * 或者你根本在终端里，`undo` 仍然必须能用。
 *
 * 命令：
 *   list                列出安全区内容
 *   undo <id>           把某条取回原位（原位被占用时落到 .restored-<时间戳>）
 *   prune [--dry-run]   把过期条目移入系统回收站；--dry-run 只报告不动手
 *   prune --permanent --yes   永久删除（不可恢复，需两个开关）
 *   check               只读体检（不写任何文件）
 *   status              安全区概况
 *   journal [n]         审计流水（拦截 / 删除 / 取回 / 清理），最新在前
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const USAGE = `dsh-safe-delete — move deletions into a recoverable safe zone

Usage:
  dsh-safe-delete delete <path> [--preview]   Move a file or directory into the safe zone
  dsh-safe-delete list                 List what is in the safe zone
  dsh-safe-delete undo <id>            Restore one entry to where it came from
  dsh-safe-delete prune [--dry-run]    Move expired entries to the recycle bin
dsh-safe-delete prune --permanent --yes   Erase them irrecoverably
  dsh-safe-delete status               Show safe-zone size, retention and capacity
  dsh-safe-delete check                Read-only composition health check
  dsh-safe-delete journal [n]          Audit trail, newest first

Notes:
  delete refuses anything that needs interactive approval: a terminal has no
  approval channel. Use the DSH safe_delete tool with an approval policy that
  allows asking, or change the relevant configuration, then retry.

Environment:
  DSH_HOME   DSH home directory (default: ~/.dsh)
`

/** 解析 DSH_HOME。 */
function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (fromEnv !== undefined && fromEnv !== '') return path.resolve(fromEnv)
  return path.join(os.homedir(), '.dsh')
}

/** 显式安全区覆盖；在子命令分派前统一剥离，避免选项值被当成位置参数。 */
let stateDirOverride

/**
 * 从 argv 剥离全局 `--state-dir` 选项。
 *
 * 支持 `--state-dir value` 与 `--state-dir=value`，且允许出现在子命令前后。
 * 返回值才是子命令真正应该看到的参数：例如
 * `delete --state-dir C:\\zone target` 不能被解析成删除 `C:\\zone`。
 *
 * @param argv 原始参数。
 * @returns 剥离后的参数；格式错误时抛出可操作的错误。
 */
function parseGlobalArgs(argv) {
  const rest = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--state-dir') {
      const value = argv[i + 1]
      if (typeof value !== 'string' || value === '' || value.startsWith('--')) {
        throw new Error('--state-dir requires a non-empty path value')
      }
      stateDirOverride = path.resolve(value)
      i += 1
      continue
    }
    if (arg.startsWith('--state-dir=')) {
      const value = arg.slice('--state-dir='.length)
      if (value === '') throw new Error('--state-dir requires a non-empty path value')
      stateDirOverride = path.resolve(value)
      continue
    }
    rest.push(arg)
  }
  return rest
}

/**
 * 状态目录（安全区）。
 *
 * ## 优先级（2026-11-01 审查 SD-13）
 *
 * 1. `--state-dir <路径>` 显式覆盖 —— 救援时最可靠，不依赖配置能否读到；
 * 2. 插件配置里的 `stateDir`；
 * 3. `<DSH_HOME>/.dsh-safe-delete`。
 *
 * @returns 安全区绝对路径。
 */
function stateDir() {
  if (stateDirOverride !== undefined) return stateDirOverride

  try {
    const configured = readConfigDefaults().stateDir
    if (typeof configured === 'string' && configured !== '') return path.resolve(configured)
  } catch {
    /* 读配置失败就退回默认 —— 下面会明确打印用的是哪个目录 */
  }

  return path.join(dshHome(), '.dsh-safe-delete')
}

/**
 * 去掉 YAML 值的行尾注释，**尊重引号**。
 *
 * ## 为什么不能简单 `.replace(/#.*$/, '')`（2026-11-02 定版终审 RV-08 残留）
 *
 * 上一版对未加引号的值直接截 `#` 之后的内容。而合法写法可能同时有引号和注释：
 *
 * ```
 * stateDir: 'C:/.../zone#one' # local safe zone
 * ```
 *
 * 直接截断会把引号内的 `#one` 一起吃掉，得到 `'C:/.../zone` —— 引号不配对，
 * CLI 指向错误的安全区目录，正好毁掉救援通道。
 *
 * ## 规则
 *
 * 扫描一遍，记录引号状态：
 *   - 引号**外**的 `#` 是注释起点（YAML 要求前面有空白或行首）；
 *   - 引号**内**的 `#` 是数据。
 *
 * @param {string} text 原始值文本。
 * @returns {string} 去掉行尾注释后的文本。
 */
function stripTrailingComment(text) {
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '#') {
      // YAML：`#` 前面是空白或行首才算注释。
      const prev = i === 0 ? ' ' : text[i - 1]
      if (i === 0 || /\s/.test(prev)) return text.slice(0, i)
    }
  }
  return text
}

/**
 * 读本插件的配置；读不到就退回内置默认值，并**明确标注**。
 *
 * 为什么必须标注：终端里没有 settings 服务。如果 `status` 直接打印
 * `retention: 7 days`，用户会理所当然地以为那是当前配置 —— 而它可能早被改成 30 天。
 * 宁可说明「这是默认值」，也不要给一个看起来确定的错数。
 *
 * 配置真实存放位置：`<DSH_HOME>/profiles/<profile>/cordis.patch.yml` 里
 * 本插件那一行的 `config:`。
 *
 * @returns `{ retentionDays, confirmFileCount, confirmBytes, crossVolumeCopy, source, note }`
 */
function readConfigDefaults() {
  const fallback = {
    // 保留期默认 1 天：安全区只是短暂缓冲，到期交给系统回收站。
    retentionDays: 1,
    confirmFileCount: 5000,
    confirmBytes: 2 * 1024 ** 3,
    crossVolumeCopy: false,
    /*
     * 删除去向的缺省是**安全区** —— 与 schema 一致。
     *
     * 这个字段此前压根没读：用户把设置改成 `recycle-bin` 之后，CLI 仍然把
     * 文件塞进安全区（`deletePath` 的 `destination` 可选，缺省 `safe-zone`）。
     * 两个选项里有一个不起作用，等于只做了一个。
     */
    deleteDestination: 'safe-zone',
    source: 'default',
    note: 'built-in defaults — DSH settings not read (run /safe-delete config inside DSH for live values)',
  }
  try {
    const profile = process.env.DSH_PROFILE
    if (profile === undefined || profile === '') return fallback
    // 存放位置已在宿主上核实（2026-10-22）：`app-boot` 的 `PROFILE_PATCH_FILENAME`
    // 就是 `cordis.patch.yml`，用户层配置由 `loadOverlayPatches(binName, patchPath)`
    // 从这里读；实测真实 profile 里 `dsh-context` / `better-sidebar` 都带 `config:` 块。
    // 若将来宿主改了落盘位置，这里会读不到并**明确标注退回默认值**，不会给错数。
    const patchFile = path.join(dshHome(), 'profiles', profile, 'cordis.patch.yml')
    if (!fs.existsSync(patchFile)) return fallback

    // 只做一次轻量文本扫描：不引入 YAML 依赖，配置行是扁平的 `key: value`。
    const text = fs.readFileSync(patchFile, 'utf8')
    const block = extractPluginBlock(text, 'dsh-safe-delete')
    if (block === null) return fallback

    const pick = (key, fallbackValue) => {
      const m = new RegExp(`^\\s+${key}:\\s*(.+?)\\s*$`, 'm').exec(block)
      if (m === null) return fallbackValue
      const raw = m[1].replace(/#.*$/, '').trim()
      const n = Number(raw)
      return Number.isFinite(n) ? n : fallbackValue
    }
    const pickFlag = (key, fallbackValue) => {
      const m = new RegExp(`^\\s+${key}:\\s*(.+?)\\s*$`, 'm').exec(block)
      if (m === null) return fallbackValue
      const raw = m[1].replace(/#.*$/, '').trim().toLowerCase()
      if (raw === 'true' || raw === 'on' || raw === 'yes') return true
      if (raw === 'false' || raw === 'off' || raw === 'no') return false
      return fallbackValue
    }
    /**
     * 读一个**字符串**配置项（2026-11-01 审查 SD-13）。
     *
     * 为什么不复用 `pick`：那个只接受数字，`stateDir` 是路径字符串。
     * 去掉行尾注释与包裹的引号，其余原样保留 —— 路径里的空格、反斜杠
     * 都不能动。
     *
     * @param key 配置键。
     * @param fallbackValue 缺省值。
     * @returns 配置值或缺省值。
     */
    const pickString = (key, fallbackValue) => {
      const m = new RegExp(`^\\s+${key}:\\s*(.+?)\\s*$`, 'm').exec(block)
      if (m === null) return fallbackValue
      /*
       * ## 注释剥离必须在**引号语境之后**（2026-11-01 定版复核第 8 项）
       *
       * 第一版先 `.replace(/#.*$/, '')` 再判断引号。于是：
       *
       * ```
       * stateDir: 'C:/.../zone#one'
       *   → 截断成 'C:/.../zone'      ← 结尾引号一起被删
       *   → 引号判断不成立（没有闭合引号）
       *   → path.resolve 拿到带前导引号的错误目录
       * ```
       *
       * 实测：用假 DSH_HOME/profile 真实 spawn CLI，`status` 指向
       * `'C:/.../zone` 而不是 `C:/.../zone#one` —— CLI 又指错了目录，
       * 正是 SD-13 修好的那个救援通道。
       *
       * 现在：先看原文是否被引号包裹；是就取引号内的内容（`#` 在引号里是
       * 普通字符），否则才剥注释。这与 YAML 的引用语义一致。
       */
      const rawValue = m[1].trim()
      /*
       * ## 引号值 + 行尾注释（2026-11-02 定版终审 RV-08 残留）
       *
       * 上一版只看"整段是否被引号包裹"。于是这个合法写法失败：
       *
       * ```
       * stateDir: 'C:/.../zone#one' # local safe zone
       * ```
       *
       * 它以 `'` 开头但以 `zone` 结尾（不是引号），`quoted` 判为 false，
       * 于是走"剥注释"分支 —— 连**引号内的** `#one` 一起截掉，
       * 又回到错误目录。
       *
       * 正确做法：先扫描一遍，**引号外的** `#` 才是注释起点；引号内的
       * `#` 是数据。剥完注释后再判断剩下的是否为引号值。
       */
      let raw = stripTrailingComment(rawValue).trim()

      const quoted =
        (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) ||
        (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2)
      if (quoted) raw = raw.slice(1, -1)

      return raw === '' ? fallbackValue : raw
    }

    return {
      retentionDays: pick('retentionDays', fallback.retentionDays),
      confirmFileCount: pick('confirmFileCount', fallback.confirmFileCount),
      confirmBytes: pick('confirmBytes', fallback.confirmBytes),
      crossVolumeCopy: pickFlag('crossVolumeCopy', fallback.crossVolumeCopy),
      /*
       * `stateDir` 必须读出来（2026-11-01 审查 SD-13）。
       *
       * 第一版只读四个数字/布尔项，`stateDir` 用固定默认值。于是用户在插件
       * 里改了安全区位置后：
       *
       * ```
       * CLI list/undo  → 看默认安全区（空的）→ "没有可恢复的条目"
       * CLI delete     → 往默认安全区写 → 与插件用的那个完全不是一处
       * ```
       *
       * DSH 起不来时 CLI 是唯一能救数据的东西。它指向错误目录等于救援通道失效。
       */
      stateDir: pickString('stateDir', undefined),
      deleteDestination: pickString('deleteDestination', fallback.deleteDestination),
      source: 'file',
      note: `read from ${patchFile}`,
    }
  } catch {
    return fallback
  }
}

/**
 * 构造 CLI 与删除核心共用的执行上下文。
 *
 * 风险检测与有界测量都从生产模块取默认实现；参数注入只用于隔离测试，
 * 正式 CLI 不会绕过系统策略检测，也不会复用跨调用的测量截止时间。
 */
export async function createCliDeleteContext(options) {
  const { createSharedMeasure } = await import('../lib/describe.js')
  const { detectPermanentDeleteRisk } = await import('../lib/recycle.js')
  if (typeof detectPermanentDeleteRisk !== 'function') {
    throw new Error('lib/recycle.js does not export detectPermanentDeleteRisk; rebuild dsh-safe-delete')
  }
  const cfg = options.config
  const home = options.home ?? os.homedir()
  const workdir = options.workdir ?? process.cwd()
  const dshRoot = options.dshHome ?? dshHome()
  const detectRisk = options.detectRisk ?? detectPermanentDeleteRisk
  const makeMeasure = options.makeMeasure ?? createSharedMeasure
  return {
    stateDir: options.stateDir,
    env: {
      home,
      workdir,
      dshHome: dshRoot,
      safeZoneDir: options.stateDir,
    },
    retentionDays: cfg.retentionDays,
    confirmFileCount: cfg.confirmFileCount,
    confirmBytes: cfg.confirmBytes,
    crossVolumeCopy: cfg.crossVolumeCopy,
    destination: cfg.deleteDestination,
    permanentDeleteRisk: () => detectRisk(),
    makeMeasureBounded: () => makeMeasure(),
    // 终端没有 DSH 的工具审批通道：需要确认时一律拒绝。
    requestApproval: async () => 'rejected',
    now: options.now ?? (() => Date.now()),
  }
}

/**
 * 从 patch 文本里切出某个插件的行（含它的 config 缩进块）。
 *
 * @param text patch 文件全文。
 * @param name 插件包名。
 * @returns 该行的文本片段；找不到时 `null`。
 */
function extractPluginBlock(text, name) {
  const lines = text.split(/\r?\n/)

  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  /*
   * 支持两种形态（2026-11-01 审查 SD-13 时补第二种）：
   *
   * 1. 列表项：
   *    ```yaml
   *    plugins:
   *      - id: dsh-safe-delete
   *        config:
   *          retentionDays: 1
   *    ```
   * 2. 映射键：
   *    ```yaml
   *    plugins:
   *      dsh-safe-delete:
   *        config:
   *          retentionDays: 1
   *    ```
   *
   * 第一版只认第一种。用第二种写法配了 `stateDir` 的用户，CLI 读不到，
   * 于是回到默认安全区 —— 正是 SD-13 要修的那种"指错地方"。
   */
  const listStart = lines.findIndex((line) => new RegExp(`^\\s*-\\s*id:\\s*${escaped}\\s*$`).test(line))
  if (listStart !== -1) {
    const out = [lines[listStart]]
    for (let i = listStart + 1; i < lines.length; i += 1) {
      if (/^\s*-\s*id:/.test(lines[i])) break
      out.push(lines[i])
    }
    return out.join('\n')
  }

  const keyStart = lines.findIndex((line) => new RegExp(`^\\s+${escaped}:\\s*$`).test(line))
  if (keyStart !== -1) {
    const baseIndent = (lines[keyStart].match(/^\s*/) ?? [''])[0].length
    const out = [lines[keyStart]]
    for (let i = keyStart + 1; i < lines.length; i += 1) {
      const line = lines[i]
      if (line.trim() === '') {
        out.push(line)
        continue
      }
      const indent = (line.match(/^\s*/) ?? [''])[0].length
      // 缩进回到同级或更浅 → 这个插件的块结束了。
      if (indent <= baseIndent) break
      out.push(line)
    }
    return out.join('\n')
  }

  return null
}

function humanBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(1)} ${units[index]}`
}

async function main(argv) {
  const [command, ...rest] = parseGlobalArgs(argv)

  // 按需加载：插件入口带着 cordis 接线，一个只跑 `undo` 的命令行不该拉它进来。
  // 构建产物缺失时给出可操作的提示，而不是一个 ESM 解析栈。
  const store = await import('../lib/store.js').catch(() => undefined)
  const missingBuild = () => {
    process.stderr.write('lib/ is missing — run `pnpm build` first\n')
    return 1
  }

  switch (command) {
    case undefined:
    case '-h':
    case '--help':
    case 'help': {
      process.stdout.write(USAGE)
      return 0
    }

    case 'list': {
      if (store === undefined) return missingBuild()
      const listed = await store.listSafeZoneDetailed(stateDir())
      if (listed.corrupt !== undefined) {
        process.stderr.write(`error: ${listed.corrupt}\n`)
        return 1
      }
      const entries = listed.entries
      if (entries.length === 0) {
        process.stdout.write('safe zone is empty\n')
        return 0
      }
      for (const entry of entries) {
        const expires = new Date(entry.expiresAt).toISOString().slice(0, 10)
        process.stdout.write(
          `${entry.id}  ${entry.isDirectory ? '[dir] ' : '[file]'}  ${humanBytes(entry.bytes)}  ` +
            `expires ${expires}  ${entry.originalPath}\n`,
        )
      }
      return 0
    }

    case 'undo': {
      const id = rest[0]
      if (id === undefined) {
        process.stderr.write('usage: dsh-safe-delete undo <id>\n')
        return 2
      }
      if (store === undefined) return missingBuild()
      const dir = stateDir()
      const { restoredTo } = await store.restoreFromSafeZone(dir, id)
      try {
        const { appendAudit } = await import('../lib/audit.js')
        appendAudit(dir, { event: 'restore', target: restoredTo, tool: 'cli', detail: `id=${id}` })
      } catch {
        /* 审计失败不阻断已完成的取回 */
      }
      process.stdout.write(`restored to: ${restoredTo}\n`)
      return 0
    }

    case 'prune': {
      if (store === undefined) return missingBuild()
      const dryRun = rest.includes('--dry-run')
      /*
       * 永久删除必须**两个开关同时给**：`--permanent` 与 `--yes`。
       *
       * 一个够不够？不够。删掉的东西不可恢复，多敲一个 `--yes` 是让人在按下
       * 回车前再想一秒 —— 2026-10-30 我正是"顺手"永久删了 1086 MB 才加的门。
       */
      const permanent = rest.includes('--permanent')
      const alsoYes = rest.includes('--yes')
      const listed = await store.listSafeZoneDetailed(stateDir())
      if (listed.corrupt !== undefined) {
        process.stderr.write(`error: ${listed.corrupt}\n`)
        return 1
      }
      const entries = listed.entries
      const { selectForPrune, safeZoneBytes } = await import('../lib/prune.js')
      const cfg = readConfigDefaults()
      if (cfg.source !== 'file') process.stdout.write(`(${cfg.note})\n`)
      // 只按保留期挑选：没有容量层了。
      const selected = selectForPrune(entries, { now: Date.now() })
      if (selected.length === 0) {
        process.stdout.write('nothing to prune (no entry has passed its retention window)\n')
        return 0
      }
      const totalSelectedBytes = safeZoneBytes(selected)
      if (dryRun) {
        for (const entry of selected) {
          process.stdout.write(
            `would ${permanent ? 'PERMANENTLY DELETE' : 'move to recycle bin'} ${entry.id}  ${humanBytes(entry.bytes)}  ${entry.originalPath}\n`,
          )
        }
        process.stdout.write(
          `total: ${selected.length} entr(ies), ${humanBytes(totalSelectedBytes)} (dry run — nothing changed)\n`,
        )
        return 0
      }

      if (permanent && !alsoYes) {
        process.stderr.write(
          'refusing: `--permanent` erases data irrecoverably; add `--yes` to confirm you really want that.\n' +
            'Without `--permanent` the entries are moved to the system recycle bin instead.\n',
        )
        return 2
      }

      /*
       * 分批调用回收，而不是逐条。
       *
       * ## 为什么改（2026-10-30 复审 P2-02）
       *
       * 原来这里 `for (const entry of selected) destroyEntry(...)` ——
       * 每条一次系统回收站调用（约 1 秒），1000 条要 17 分钟。
       *
       * 而回收站是**按目录树**工作的：把 N 条先聚合进一个目录、再一次送进去，
       * 实测 50 条从 52 秒降到 1.1 秒。worker 里已经实现了这套逻辑
       * （`pruneNowForWorker`），CLI 复用它。
       *
       * ## 永久删除不走这条路
       *
       * `--permanent` 要求的是逐条永久抹除、且要进审计；批量聚合是为了
       * "一次性交给回收站"，语义不同，不能混。
       */
      if (permanent) {
        let moved = 0
        let failed = 0
        let movedBytes = 0
        for (const entry of selected) {
          const result = await store.destroyEntry(stateDir(), entry.id, {
            permanent: { reason: 'cli: prune --permanent --yes', confirmedByUser: true },
          })
          if (result.ok) {
            moved += 1
            movedBytes += entry.bytes
            try {
              const { appendAudit } = await import('../lib/audit.js')
              appendAudit(stateDir(), {
                event: 'prune',
                target: entry.originalPath,
                tool: 'cli',
                detail: `id=${entry.id} permanent=true`,
              })
            } catch {
              /* 审计失败不阻断输出 */
            }
            process.stdout.write(`erased ${entry.id}  ${humanBytes(entry.bytes)}  ${entry.originalPath}\n`)
          } else {
            failed += 1
            process.stderr.write(`skipped ${entry.id} (${entry.originalPath}): ${result.reason}\n`)
          }
        }
        process.stdout.write(
          `total: ${moved} entr(ies) permanently deleted, ${humanBytes(movedBytes)}\n`,
        )
        if (failed > 0) {
          process.stdout.write(`${failed} entr(ies) could not be erased and remain in the safe zone.\n`)
          return 1
        }
        return 0
      }

      // 批量回收：先抢 cleanup.lock 防止与后台 cleanup-worker 并发竞争。
      const { pruneNowForWorker, tryAcquireLock, releaseCleanupLock } = await import('../lib/cleanup-run.js')
      const dir = stateDir()
      const ownerToken = `cli-${process.pid}-${Date.now()}`
      let staleReason
      const acquired = tryAcquireLock(dir, 10 * 60 * 1000, ownerToken, (reason) => {
        staleReason = reason
      })
      if (!acquired) {
        const message =
          staleReason !== undefined
            ? `refusing: cleanup cannot start (${staleReason}).\n`
            : 'refusing: another cleanup is already running (cleanup.lock is held).\n'
        process.stderr.write(message)
        return 1
      }
      const before = selected.length
      const beforeBytes = safeZoneBytes(selected)

      let lockReleased = false
      const releaseOnce = () => {
        if (lockReleased) return
        lockReleased = true
        releaseCleanupLock(dir, ownerToken)
      }
      const onSigInt = () => {
        releaseOnce()
        process.exit(130)
      }
      const onSigTerm = () => {
        releaseOnce()
        process.exit(143)
      }
      process.once('exit', releaseOnce)
      process.once('SIGINT', onSigInt)
      process.once('SIGTERM', onSigTerm)

      process.stdout.write(`recycling ${before} entr(ies), ${humanBytes(beforeBytes)} in batches...\n`)
      const t0 = Date.now()
      let result
      try {
        result = await pruneNowForWorker(dir, before)
      } finally {
        releaseOnce()
        process.removeListener('exit', releaseOnce)
        process.removeListener('SIGINT', onSigInt)
        process.removeListener('SIGTERM', onSigTerm)
      }
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1)

      process.stdout.write(
        `total: ${result.recycled} of ${before} entr(ies) moved to the recycle bin in ${elapsed}s\n`,
      )
      if (result.blockedReason !== undefined) {
        process.stderr.write(`blocked: ${result.blockedReason}\n`)
      }
      if (result.skipped > 0) {
        process.stdout.write(
          `${result.skipped} entr(ies) left in the safe zone because the recycle bin was unavailable.\n`,
        )
        return 1
      }
      return 0
    }

    case 'status': {
      if (store === undefined) return missingBuild()
      const listed = await store.listSafeZoneDetailed(stateDir())
      if (listed.corrupt !== undefined) {
        process.stderr.write(`error: ${listed.corrupt}\n`)
        return 1
      }
      const entries = listed.entries
      const total = entries.reduce((sum, e) => sum + e.bytes, 0)
      const cfg = readConfigDefaults()
      const suffix = cfg.source === 'file' ? '' : `  (${cfg.note})`
      process.stdout.write(
        [
          `state dir: ${stateDir()}`,
          `entries: ${entries.length}`,
          `total size: ${humanBytes(total)}`,
          `retention: ${cfg.retentionDays} day(s), then moved to the system recycle bin${suffix}`,
          entries.length > 0 ? `oldest expires: ${new Date(entries[0].expiresAt).toISOString()}` : 'safe zone is empty',
        ].join('\n') + '\n',
      )
      return 0
    }

    case 'check': {
      const { checkComposition } = await import('../lib/tools.js')
      process.stdout.write(
        `${checkComposition({ home: os.homedir(), workdir: process.cwd(), dshHome: dshHome() })}\n`,
      )
      return 0
    }

    case 'delete': {
      // 与插件里的斜杠命令走**同一个核心**（lib/delete-core.js），
      // 所以禁区判定、阈值确认、移入安全区的行为完全一致。
      const target = rest.find((arg) => !arg.startsWith('--'))
      const preview = rest.includes('--preview')
      if (target === undefined) {
        process.stderr.write('usage: dsh-safe-delete delete <path> [--preview]\n')
        return 2
      }
      const { deletePath, describeMoved, describePreview, describeRecycled } = await import('../lib/delete-core.js')
      const cfg = readConfigDefaults()
      if (cfg.source !== 'file') process.stdout.write(`(${cfg.note})\n`)
      const result = await deletePath(
        { path: target, preview },
        await createCliDeleteContext({ stateDir: stateDir(), config: cfg }),
      )
      if (!result.ok) {
        process.stderr.write(`${result.error}\n`)
        // 需要审批时给出可行的下一步，而不是只说「不行」。
        if (result.error.includes('needs approval') || result.error.includes('rejected')) {
          process.stderr.write(
            'This path needs approval, but the CLI has no approval channel. ' +
              'Use the DSH safe_delete tool with an approval policy that allows asking, ' +
              'or change the relevant configuration, then retry.\n',
          )
        }
        return 1
      }
      /*
       * 用**实际配置**的保留期，不写死。
       *
       * 这里原来硬编码 7，而默认保留期是 1 天 —— CLI 会向用户承诺"7 天内可
       * 恢复"，实际第二天就进回收站了。用户可见的错误承诺，必须修。
       */
      process.stdout.write(
        `${
          result.kind === 'preview'
            ? describePreview(result, cfg.retentionDays, cfg.deleteDestination === 'recycle-bin' ? 'recycle-bin' : 'safe-zone')
            : result.kind === 'recycled'
              ? describeRecycled(result)
              : describeMoved(result, cfg.retentionDays)
        }\n`,
      )
      return 0
    }

    case 'journal': {
      const { readAudit } = await import('../lib/audit.js')
      const limit = Math.min(200, Math.max(1, Number(rest[0]) || 20))
      const records = readAudit(stateDir(), limit)
      if (records.length === 0) {
        process.stdout.write('journal is empty\n')
        return 0
      }
      for (const r of records) {
        const when = r.at.slice(0, 19).replace('T', ' ')
        const parts = [when, r.event]
        if (r.tool !== undefined) parts.push(`tool=${r.tool}`)
        if (r.target !== undefined) parts.push(r.target)
        if (r.detail !== undefined) parts.push(`(${r.detail})`)
        process.stdout.write(`${parts.join('  ')}\n`)
      }
      return 0
    }

    default: {
      process.stderr.write(`unknown command: ${command}\n\n${USAGE}`)
      return 2
    }
  }
}

/** 解析真实路径；失败时退回绝对路径，Windows 再统一大小写。 */
function canonicalPath(value) {
  let resolved
  try {
    resolved = fs.realpathSync(value)
  } catch {
    resolved = path.resolve(value)
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))

if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      process.stderr.write(`[dsh-safe-delete] ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = error instanceof Error && error.message.includes('--state-dir') ? 2 : 1
    },
  )
}
