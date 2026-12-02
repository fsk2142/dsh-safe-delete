/**
 * 跨平台系统回收站驱动（Windows SHFileOperationW、macOS Finder、Linux gio/trash-put）。
 */
import { execFile, execFileSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  endRecycleProbe,
  recordRecycleFailure,
  recordRecycleSuccess,
  recycleBreakerCooldownMs,
  recycleFailureCount,
  recycleIsTripped,
  tryBeginRecycleProbe,
} from './breaker'

export type RecycleOutcome =
  | { ok: true }
  | { ok: false; reason: string; unsupported?: boolean }

/**
 * 批量移入回收站的结果。
 *
 * 与单条版本的区别是带 `recycled` 计数：一批里可能部分成功，调用方要能
 * 说清「几个进去了、几个没进去」，而不是笼统报失败。
 */
export type RecycleManyOutcome =
  | {
      ok: true
      recycled: number
      /** 部分失败时的逐条错误（成功的不受影响）。 */
      failed?: string[]
      /**
       * 失败条目的**原始路径**。
       *
       * 与 `failed` 分开：后者是给人看的描述，这里是给调用方做**精确比对**的。
       * 曾经让调用方从 `failed` 里 `split(' : ')[0]` 反推路径 —— 那是在用
       * 字符串拼结构化数据，路径里一旦含分隔符就会截断。
       */
      failedPaths?: string[]
      /**
       * 确实已移入回收站的原始路径。
       *
       * ## 为什么必须单独给（2026-11-05 复审 A05）
       *
       * 只知道「哪些失败了」不够：`SHFileOperationW` 允许**部分完成**
       * （返回非零或 `fAnyOperationsAborted` 时，前面几条可能已经移走）。
       * 调用方拿到 `ok:false` 就整批回落到安全区，于是已经进回收站的路径
       * 会报 "not found"，用户看到「回落安全区」而实际一部分在回收站。
       *
       * 有了这份清单，调用方可以对**每条**路径说清去向。
       */
      succeededPaths?: string[]
    }
  | {
      ok: false
      reason: string
      recycled: number
      unsupported?: boolean
      /**
       * 这次调用**根本没有碰 shell**（熔断短路 / 平台不支持）。
       *
       * ## 为什么必须与 UNKNOWN 分开（2026-11-18 用户事故）
       *
       * 「shell 跑过了、但没回报这条路径的去向」是真 unknown：文件可能在
       * 回收站里，也可能还在原地。而「熔断短路」是**确定没做** —— 一个字节
       * 都没动过。把后者也叫 unknown，用户就会去查容量、权限、junction，
       * 全是无关的地方。
       */
      notAttempted?: boolean
      /** 具体是因为熔断短路（不是平台不支持）。 */
      skippedByBreaker?: boolean
      /** 即使总体上失败，也可能有个别条目真的移走了 —— 逐条给出来。 */
      succeededPaths?: string[]
      failedPaths?: string[]
      /** 逐条失败原因（人类可读，只用于展示）。 */
      failed?: string[]
    }

/**
 * 可替换的回收站实现。
 *
 * 为什么允许注入：真实实现要起 PowerShell / osascript 子进程，一次几百毫秒到几秒。
 * 测试里跑真实回收站既慢又会污染系统回收站，所以 `store` 接受一个替身。
 * 生产路径永远用 `moveToSystemRecycleBin`。
 */
export type Recycler = (absPath: string) => RecycleOutcome

/** 用 lstat 判断路径项本身是否存在；悬空链接也算存在。 */
function entryExists(absPath: string): boolean {
  try {
    return lstatSync(absPath, { throwIfNoEntry: false }) !== undefined
  } catch {
    return false
  }
}

/** PowerShell 单引号字面量转义；临时路径可能包含单引号。 */
function quotePowerShellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/**
 * 判断当前平台是否支持**单条目**移入回收站。
 *
 * Windows/macOS/Linux 的单条目实现均可用；批量 `recycleManyToSystemBin`
 * 目前只在 Windows 实现，调用方不能把这个结果当成批量能力。
 *
 * @returns 单条目回收受支持时返回 `true`。
 */
export function canRecycle(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux'
}

/** 调用外部命令的统一超时（毫秒）。 */
const COMMAND_TIMEOUT_MS = 20_000

/** 注册表查询超时（毫秒）。策略读取不能无限期阻塞删除链路。 */


export function moveToSystemRecycleBin(absPath: string): RecycleOutcome {
  // 熔断：连续失败已达阈值时立刻返回，不再逐个等超时。
  if (recycleIsTripped()) {
    return {
      ok: false,
      reason:
        `recycle bin unavailable after ${recycleFailureCount()} consecutive failures; ` +
        `retrying automatically in ${Math.ceil(recycleBreakerCooldownMs() / 1000)}s, ` +
        'or restart DSH to retry immediately. Nothing was permanently deleted.',
    }
  }

  if (!entryExists(absPath)) {
    // 路径本来就不在不算「失败」，不该触发熔断。
    return { ok: false, reason: `path does not exist: ${absPath}` }
  }

  const outcome = attemptRecycle(absPath)
  if (outcome.ok) {
    recordRecycleSuccess()
  } else {
    // 走同一个计数入口，保证测试驱动的路径与生产路径是同一份逻辑。
    recordRecycleFailure()
  }
  return outcome
}

/**
 * 真正尝试一次回收（不含熔断判定）。
 *
 * @param absPath 绝对路径。
 * @returns 结果。
 */
function attemptRecycle(absPath: string): RecycleOutcome {
  try {
    if (process.platform === 'win32') return recycleOnWindows(absPath)
    if (process.platform === 'darwin') return recycleOnMac(absPath)
    if (process.platform === 'linux') return recycleOnLinux(absPath)
    return { ok: false, reason: `unsupported platform: ${process.platform}`, unsupported: true }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Windows：把路径移入回收站，用 `SHFileOperationW`。
 *
 * ## 为什么不用 `Remove-Item`
 *
 * 那个是永久删除（或进回收站，取决于文件大小与配置），行为不确定。
 *
 * ## 为什么从 `Shell.Application` 的 `delete` 动词换过来（2026-11-04 实测）
 *
 * `InvokeVerb('delete')` 等于替用户点了右键删除，shell 照常绘制进度 UI，
 * 而且每次都新建 COM 对象 + `ParseName` 往返（单文件实测 1187 ms → 49 ms）。
 *
 * @param absPath 绝对路径。
 * @returns 结果。
 */
function recycleOnWindows(absPath: string): RecycleOutcome {
  /*
   * ## 为什么从 InvokeVerb 换成 SHFileOperation（2026-11-04 实测）
   *
   * 用户报告：清掉 34,480 个过期条目时，Windows 弹出了「正在准备回收」窗口。
   * 那**不是**批量路径（已改 SHFileOperation），而是这里的单路径 ——
   * cleanup 把整批聚合成一个目录，再对这个目录调本函数，而它用的是
   * \`Shell.Application\` 的 \`InvokeVerb('delete')\`：那等于替用户点了右键删除，
   * shell 于是照常显示进度 UI。
   *
   * 复现（本机，20,000 个文件的目录）：
   *
   * \`\`\`
   * ⚠ 弹窗: [pwsh] 已发现 16,221 个项目(15.8 KB)...
   * \`\`\`
   *
   * 与用户截图里的标题完全一致。
   *
   * \`SHFileOperationW\` + \`FOF_ALLOWUNDO | FOF_SILENT | FOF_NOERRORUI\` 不显示 UI，
   * 且**快得多**（实测单文件 1187ms → 49ms，约 24 倍）。那 1187ms 主要是
   * 每次新建 \`Shell.Application\` COM 对象 + \`ParseName\` 往返的开销。
   *
   * \`FOF_ALLOWUNDO\` 是**承重标志**：没有它 \`SHFileOperation\` 是永久删除。
   */
  const csType = 'using System; using System.Runtime.InteropServices; public static class DshShFileOpSingle { [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct SHFILEOPSTRUCTW { public IntPtr hwnd; public uint wFunc; [MarshalAs(UnmanagedType.LPWStr)] public string pFrom; [MarshalAs(UnmanagedType.LPWStr)] public string pTo; public ushort fFlags; [MarshalAs(UnmanagedType.Bool)] public bool fAnyOperationsAborted; public IntPtr hNameMappings; [MarshalAs(UnmanagedType.LPWStr)] public string lpszProgressTitle; } [DllImport("shell32.dll", CharSet = CharSet.Unicode, EntryPoint = "SHFileOperationW")] public static extern int SHFileOperationW(ref SHFILEOPSTRUCTW lp); }'

  const script = [
    "$ErrorActionPreference = 'Stop'",
    /* 路径经环境变量传入：避免空格、$、引号进脚本文本。 */
    '$target = $env:DSD_RECYCLE_TARGET',
    'if ($null -eq (Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue)) { Write-Error "not found"; exit 2 }',
    `Add-Type -TypeDefinition '${csType}'`,
    '$op = New-Object DshShFileOpSingle+SHFILEOPSTRUCTW',
    '$op.wFunc = 3',
    '$op.pFrom = $target + [char]0 + [char]0',
    '$op.pTo = $null',
    '$op.fFlags = 0x0040 -bor 0x0010 -bor 0x0004 -bor 0x0400',
    '$rc = [DshShFileOpSingle]::SHFileOperationW([ref]$op)',
    'if ($rc -ne 0) { Write-Error "SHFileOperation returned $rc"; exit 3 }',
    'if ($op.fAnyOperationsAborted) { Write-Error "aborted by the shell"; exit 4 }',
    'exit 0',
  ].join('; ')

  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: COMMAND_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, DSD_RECYCLE_TARGET: absPath },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `SHFileOperation delete failed: ${message}` }
  }

  /*
   * 与旧的 InvokeVerb 不同，SHFileOperation 是**同步**的：返回 0 时路径已挪走。
   * 仍给小段宽限，覆盖同卷/跨卷的收尾差异。
   */
  waitForGone(absPath, 3000)
  if (entryExists(absPath)) {
    return { ok: false, reason: 'SHFileOperation returned success but the path still exists' }
  }
  return { ok: true }
}

function recycleOnMac(absPath: string): RecycleOutcome {
  /*
   * ## 为什么路径走 argv 而不是插值进脚本（2026-11-04 自检）
   *
   * 旧实现把路径拼进 AppleScript 源码：
   *
   * ```applescript
   * tell application "Finder" to delete POSIX file "<path>"
   * ```
   *
   * 只转义了反斜杠和双引号。路径含**换行 / 回车 / U+2028** 时，
   * AppleScript 的字符串字面量直接变非法 —— osascript 报语法错，删除失败。
   * 不是"删错地方"，而是「一个文件永远删不掉，还看不懂为什么」。
   *
   * 这是典型的「把数据插值进代码」。改法是让数据走 argv：
   * `osascript -e 'on run argv' -e '...' -e 'end run' -- <path>`。
   * 路径完全不进脚本正文，任何字符都安全。
   *
   * 对照：Linux 分支一直是对的（`execFileSync(command, [args])`），
   * 只有这里用了字符串插值。
   */
  const script = [
    'on run argv',
    '  set targetPath to item 1 of argv',
    '  tell application "Finder" to delete POSIX file targetPath',
    'end run',
  ].join('\n')

  try {
    execFileSync('osascript', ['-e', script, '--', absPath], {
      timeout: COMMAND_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    return { ok: false, reason: `Finder delete failed: ${error instanceof Error ? error.message : String(error)}` }
  }
  waitForGone(absPath, 3000)
  return entryExists(absPath) ? { ok: false, reason: 'Finder returned but the path still exists' } : { ok: true }
}
/**
 * Linux：优先 `gio trash`（GNOME/现代发行版都有），退回 `trash-put`。
 *
 * 路径走 argv —— 与 macOS 分支的旧实现相反，这里从来没有把路径
 * 拼进 shell 字符串。
 *
 * @param absPath 绝对路径。
 * @returns 结果。
 */
function recycleOnLinux(absPath: string): RecycleOutcome {
  const attempts: Array<[string, string[]]> = [
    ['gio', ['trash', absPath]],
    ['trash-put', [absPath]],
  ]

  let lastReason = 'no trash command available (tried gio, trash-put)'
  for (const [command, args] of attempts) {
    try {
      execFileSync(command, args, { timeout: COMMAND_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] })
      waitForGone(absPath, 3000)
      if (!entryExists(absPath)) return { ok: true }
      lastReason = `${command} returned but the path still exists`
    } catch (error) {
      lastReason = `${command} failed: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  return { ok: false, reason: lastReason }
}

/**
 * 等待路径消失，最多等 `timeoutMs`。
 *
 * 为什么需要：系统回收站调用是异步的（Shell 把请求投递给资源管理器），
 * 命令返回时文件往往还在原处。立刻判定会得到假失败。
 *
 * @param absPath 路径。
 * @param timeoutMs 最长等待。
 */
function waitForGone(absPath: string, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!entryExists(absPath)) return
    // 同步短睡：这个函数在 async 上下文里被调用，但等待本身很短（最多 3 秒）。
    const buffer = new SharedArrayBuffer(4)
    Atomics.wait(new Int32Array(buffer), 0, 0, 100)
  }
}

/**
 * 生成「一次处理多个路径」的 PowerShell 脚本。
 *
 * ## 为什么不聚合进一个暂存目录（2026-11-04 实测否决）
 *
 * 把 N 个目标 rename 进 `recycle-batch/<id>/items/` 再交给回收站，回收站里
 * 只会出现**一个叫 `items` 的文件夹**，原位置记录为那个内部路径 —— 用户点还原，
 * 文件回到他从没选过的地方，而那里还可能被清理任务删掉。
 *
 * 直接对**真实路径**逐条调用，回收站就按原样记录原位置，还原回到删除的地方。
 *
 * ## 为什么一个进程
 *
 * 每条一次 `powershell.exe` 是 200–500ms 的进程启动开销；实测一个进程内循环
 * 处理 21 个条目共 3.4 秒（约 162ms/项）。1000 个文件因此是分钟级而不是小时级。
 *
 * @param absPaths 真实绝对路径。
 * @returns PowerShell 脚本正文。
 */
export function buildRecycleManyScript(): string {
  /*
   * ## 为什么用 SHFileOperation 而不是 FileSystem.DeleteDirectory
   *
   * 2026-11-04 实测：\`Microsoft.VisualBasic.FileIO.FileSystem.DeleteDirectory\`
   * 在**交互式桌面会话**里删大目录时会弹出 Windows 的「正在准备回收…」进度
   * 窗口（用户报告：34,480 个项目的窗口盖在前台）。\`windowsHide: true\` 管不了它 ——
   * 那个窗口由 shell 绘制，不是控制台窗口。
   *
   * \`SHFileOperationW\` + \`FOF_ALLOWUNDO\` 是同一套底层能力的旧版 API，但它接受
   * **一次传多个路径**，且 \`FOF_SILENT | FOF_NOERRORUI\` 能真正压掉 UI。
   *
   * 实测对照（本机，Windows，同卷）：
   *
   * | 方式 | 20,000 个文件 | 弹窗 |
   * |---|---|---|
   * | DeleteDirectory | 4.9s | **会** |
   * | SHFileOperation | 3.8s | 不会 |
   *
   * 且多路径一次调用可用：3 个目录一次送进回收站，原位置各自保留。
   */
  const csType = [
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class DshShFileOp {',
    '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
    '  public struct SHFILEOPSTRUCTW {',
    '    public IntPtr hwnd;',
    '    public uint wFunc;',
    '    [MarshalAs(UnmanagedType.LPWStr)] public string pFrom;',
    '    [MarshalAs(UnmanagedType.LPWStr)] public string pTo;',
    '    public ushort fFlags;',
    '    [MarshalAs(UnmanagedType.Bool)] public bool fAnyOperationsAborted;',
    '    public IntPtr hNameMappings;',
    '    [MarshalAs(UnmanagedType.LPWStr)] public string lpszProgressTitle;',
    '  }',
    '  [DllImport("shell32.dll", CharSet = CharSet.Unicode, EntryPoint = "SHFileOperationW")]',
    '  public static extern int SHFileOperationW(ref SHFILEOPSTRUCTW lp);',
    '}',
  ].join('\n')

  return [
    "$ErrorActionPreference = 'Stop'",
    /* 结果写文件而非 stdout：大结果集不受子进程 maxBuffer 限制。 */
    'function Write-DsdResult($ok, $fail, $moved, $errors) {',
    '  $json = [pscustomobject]@{ ok = $ok; fail = $fail; moved = @($moved); errors = @($errors) } | ConvertTo-Json -Compress -Depth 4',
    '  [System.IO.File]::WriteAllText($resultPath, $json, [System.Text.UTF8Encoding]::new($false))',
    '}',
    /* 路径从文件读：命令行长度与路径数无关（审查 Critical-2）。 */
    "$targets = @(Get-Content -LiteralPath $listPath -Encoding UTF8 | Where-Object { $_ -ne '' })",
    /*
     * 空清单是**正常情况**（没有可删的），必须输出合法 JSON 且 fail=0。
     * 这里曾经漏改，还留着旧的 `OK=0 FAIL=0` 文本 —— parser 改成只认 JSON 后，
     * 空清单会被判成「解析失败」，一次本来无事发生的清理被记成 1 个失败。
     */
    'if ($targets.Count -eq 0) { Write-DsdResult 0 0 @() @(); exit 0 }',
    /* 快速路径仍用 IO Exists；只在它判不存在时用 Get-Item 识别悬空链接。 */
    'function Test-DsdPresent($p) {',
    '  if ([System.IO.File]::Exists($p) -or [System.IO.Directory]::Exists($p)) { return $true }',
    '  return $null -ne (Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue)',
    '}',
    /*
     * 一次遍历分拣「存在」与「不存在」：原实现跑了两遍 Where-Object，
     * 每遍都对同一路径做一次文件系统往返。
     *
     * 用 [IO.File]/[IO.Directory]::Exists 而不是 Test-Path —— 后者走 PowerShell
     * 的 provider 层，实测 500 次 70ms vs 21ms。
     */
    /*
     * 用 `List[string]` 而不是 `@()` 累积。
     *
     * `$p += $x` 每次都重建数组（O(n²)），`List.Add` 是 O(1)。
     *
     * 实测（含 PowerShell 启动，3 次中位数）：
     *
     * | 规模 | `@()` 累积 | `List[string]` |
     * |---|---|---|
     * | 1 | 289ms | 269ms |
     * | 500 | 312ms | 293ms |
     * | 2000 | 419ms | 354ms |
     */
    '$present = [System.Collections.Generic.List[string]]::new()',
    '$missing = [System.Collections.Generic.List[string]]::new()',
    'foreach ($t in $targets) {',
    '  if (Test-DsdPresent $t) { $present.Add($t) }',
    '  else { $missing.Add($t) }',
    '}',
    /*
     * 错误**收集**到数组，最后一次输出 JSON —— 不再逐行拼 `ERR: ` 文本。
     *
     * 理由见 parseRecycleManyOutput：调用方曾经用 `split(' : ')[0]` 从文本行
     * 里取路径，路径含 ` : ` 时会截断，导致删除失败被记成成功。
     * 路径作为 JSON 字段值传递，就不存在这个解析问题。
     */
    '$errors = [System.Collections.Generic.List[object]]::new()',
    'foreach ($m in $missing) { $errors.Add([pscustomobject]@{ path = $m; message = "not found" }) }',
    'if ($present.Count -eq 0) {',
    '  Write-DsdResult 0 $missing.Count @() $errors.ToArray()',
    '  exit 0',
    '}',
    /* 类型定义用单引号 here-string 交给 Add-Type。 */
    "$cs = @'\n" + '$CS_BODY_PLACEHOLDER' + '\n' + "'@",
    'Add-Type -TypeDefinition $cs',
    /*
     * ## 每条路径的去向必须**逐条复核**（2026-11-05 复审 A05）
     *
     * `SHFileOperationW` 允许**部分完成**：返回非零或 `fAnyOperationsAborted`
     * 为真时，前面几条可能已经移走了。旧脚本在这种情况下把 `$present` 全体记成
     * 失败，于是调用方整批回落到安全区，已经进回收站的那些报 "not found" ——
     * 用户看到「回落安全区」，实际一部分在回收站。
     *
     * 现在：无论 rc / aborted 如何，都按**每条路径是否还在原处**分类。
     * 已经消失的记为 moved，仍在的记为失败并附上 rc。这样去处是可追溯的。
     */
    '$moved = [System.Collections.Generic.List[string]]::new()',
    '$op = New-Object DshShFileOp+SHFILEOPSTRUCTW',
    '$op.wFunc = 3',
    '$op.pFrom = ($present -join [char]0) + [char]0 + [char]0',
    '$op.pTo = $null',
    /*
     * FOF_ALLOWUNDO(0x40) 让删除走回收站；没有它 SHFileOperation 是**永久删除**。
     * FOF_NOCONFIRMATION(0x10) 不问；FOF_SILENT(0x04) 与 FOF_NOERRORUI(0x400) 压掉 UI。
     */
    '$op.fFlags = 0x0040 -bor 0x0010 -bor 0x0004 -bor 0x0400',
    '$rc = [DshShFileOp]::SHFileOperationW([ref]$op)',
    '$aborted = $op.fAnyOperationsAborted',
    '$rcText = if ($rc -eq 0) { "operation aborted by the shell" } else { "SHFileOperation returned " + $rc }',
    /*
     * 逐条复核。给消失一点宽限：SHFileOperationW 是同步的，但同卷/跨卷的
     * 收尾可能有毫秒级延迟。
     *
     * ## `moved` 只说明「原路径不在了」，不是「回收站里有它」
     *
     * 这个区分必须写下来（2026-11-05 第二轮复审第 5.4 条）：插件从未读取
     * 回收站的 `$I`/`$R` 条目去确认可恢复性。原路径消失只证明**它离开了
     * 原位置**；是否真的进了回收站、能不能还原，取决于系统策略、配额与
     * 文件系统（见 README「第 2 层的边界」）。所以输出里说的是
     * "moved to the recycle bin"，而不是"已确认可恢复"。
     */
    'foreach ($p in $present) {',
    '  if (Test-DsdPresent $p) {',
    '    $errors.Add([pscustomobject]@{ path = $p; message = $rcText })',
    '  } else { $moved.Add($p) }',
    '}',
    'Write-DsdResult $moved.Count $errors.Count $moved.ToArray() $errors.ToArray()',
  ]
    .join('\n')
    .replace('$CS_BODY_PLACEHOLDER', csType)
}

/**
 * 解析批量脚本的输出。
 *
 * 找不到可解析的 JSON 对象时按**失败**处理：脚本崩溃不该被当成成功。
 *
 * @param stdout 脚本标准输出。
 * @returns 成功数、失败数与逐条路径（结构化，不需要再解析字符串）。
 */
export function parseRecycleManyOutput(stdout: string): {
  ok: number
  fail: number
  errors: string[]
  /** 失败条目的**原始路径**（供调用方精确比对，不需要再解析字符串）。 */
  failedPaths: string[]
  /** 确实已移走的**原始路径**（部分成功时用来区分去向）。 */
  succeededPaths: string[]
  /**
   * 汇总数字与逐条清单对不上时为 `true`。
   *
   * 典型形态：脚本声称 `ok=5`，却只给出 1 条 `moved`、0 条错误。那说明脚本
   * 或协议坏了，调用方不能假装成功 —— 一个"看起来成功"的错误计数会写进审计。
   */
  inconsistent: boolean
} {
  /*
   * ## 为什么用 JSON 而不是文本行（2026-11-04 自检）
   *
   * 旧实现输出 `ERR: <path> : <message>`，调用方用 `split(' : ')[0]` 取路径。
   * 路径里只要含 ` : `（合法字符，Windows 允许），解析就截断：
   *
   * ```
   * 错误行: "C:\temp\a : b\x.txt : not found"
   * 提取:   "C:\temp\a"          ← 截断
   * ```
   *
   * 后果：该路径不在失败集合里 → 被算成成功 → 写进审计。一个真实的删除
   * 失败被记录成"已删除"，而审计最不该骗人。
   *
   * 现在脚本直接输出 JSON：路径是字段值，不参与任何字符串切分。
   */
  const trimmed = stdout.trim()
  if (trimmed === '') {
    return {
      ok: 0,
      fail: 1,
      errors: ['the recycle script produced no output'],
      failedPaths: [],
      succeededPaths: [],
      inconsistent: false,
    }
  }

  /* 脚本可能先输出别的行，找第一段可解析的 JSON。 */
  let parsed: unknown
  for (const candidate of [trimmed, ...trimmed.split(/\r?\n/).reverse()]) {
    try {
      parsed = JSON.parse(candidate)
      break
    } catch {
      /* 继续尝试 */
    }
  }

  if (parsed === null || typeof parsed !== 'object') {
    return {
      ok: 0,
      fail: 1,
      errors: ['could not parse the recycle script output'],
      failedPaths: [],
      succeededPaths: [],
      inconsistent: false,
    }
  }

  const record = parsed as { ok?: unknown; fail?: unknown; errors?: unknown; moved?: unknown }
  const ok = typeof record.ok === 'number' && Number.isFinite(record.ok) ? record.ok : 0
  const rawErrors = Array.isArray(record.errors) ? record.errors : []

  const failedPaths: string[] = []
  const messages: string[] = []
  for (const entry of rawErrors) {
    if (entry === null || typeof entry !== 'object') continue
    const e = entry as { path?: unknown; message?: unknown }
    const p = typeof e.path === 'string' ? e.path : ''
    const m = typeof e.message === 'string' ? e.message : 'unknown error'
    if (p !== '') failedPaths.push(p)
    messages.push(p === '' ? m : `${p} : ${m}`)
  }

  /*
   * `moved` 是脚本**逐条复核**之后的结论（路径是否真的从原处消失了）。
   * 老版本的脚本没有这个字段 —— 那时退化为空清单，调用方按「全部失败」处理，
   * 也就是保守方向。
   */
  const succeededPaths = Array.isArray(record.moved)
    ? record.moved.filter((p): p is string => typeof p === 'string' && p !== '')
    : []

  const declaredFail = typeof record.fail === 'number' && Number.isFinite(record.fail) ? record.fail : 0
  /*
   * 取声明值与实际错误条目的较大者：脚本说 fail=0 却给了错误明细时，
   * 不能因为汇总行把失败当成成功。
   */
  const fail = Math.max(declaredFail, rawErrors.length)

  /*
   * 计数守恒：`ok` 必须等于逐条成功清单的长度（脚本给了清单时）。
   * 对不上说明协议坏了 —— 让调用方知道，而不是替它圆场。
   */
  const inconsistent = Array.isArray(record.moved) && succeededPaths.length !== ok

  return { ok, fail, errors: messages, failedPaths, succeededPaths, inconsistent }
}

/**
 * 把多个真实路径一次性交给系统回收站。
 *
 * @param absPaths 真实绝对路径（不聚合、不改名）。
 * @returns 结果；`recycled` 为真正送进回收站的条数。
 */
export async function recycleManyToSystemBin(absPaths: readonly string[]): Promise<RecycleManyOutcome> {
  if (absPaths.length === 0) return { ok: true, recycled: 0 }

  if (process.platform !== 'win32') {
    return {
      ok: false,
      recycled: 0,
      reason: `recycle-bin destination is only implemented on win32 (current: ${process.platform})`,
      unsupported: true,
      notAttempted: true,
    }
  }

  if (!tryBeginRecycleProbe()) {
    return {
      ok: false,
      recycled: 0,
      /*
       * 短路：**一个字节都没动**。标成 notAttempted，让调用方别把它当成
       * 「shell 没回报去向」那种真正的 unknown。
       */
      notAttempted: true,
      skippedByBreaker: true,
      reason:
        `recycle bin unavailable after ${recycleFailureCount()} consecutive failures; ` +
        `retrying automatically in ${Math.ceil(recycleBreakerCooldownMs() / 1000)}s, ` +
        'or restart DSH to retry immediately. Nothing was deleted.',
    }
  }

  /*
   * 路径写进临时文件，脚本从文件读 —— 命令行长度与路径数无关。
   *
   * 用 `mkdtempSync` 拿一个独占目录，避免并发两次删除时互相覆盖路径清单。
   */
  let listDir: string
  try {
    listDir = mkdtempSync(path.join(tmpdir(), 'dsd-recycle-'))
  } catch (error) {
    // 探针已占用：这条早退路径必须自己释放，否则半开窗口永远闭不上。
    endRecycleProbe()
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, recycled: 0, reason: `could not create the path list: ${message}` }
  }
  const listPath = path.join(listDir, 'paths.txt')
  const resultPath = path.join(listDir, 'result.json')

  try {
    writeFileSync(listPath, absPaths.join('\n'), 'utf8')
    const script = buildRecycleManyScript()
    /*
     * 超时按条目数放大：一个进程处理 N 条，每条约 160ms，留一倍余量。
     */
    const timeout = Math.max(COMMAND_TIMEOUT_MS, 5_000 + 400 * absPaths.length)

    /*
     * ## 异步执行，不阻塞宿主（2026-11-04 审查 Critical-3）
     *
     * `execFileSync` 会把 DSH 宿主进程整个卡住：1 万条按 162ms/项 ≈ 27 分钟，
     * 期间模型和界面都动不了。这正是 2026-10-30 那起事故的形态。
     *
     * 用回调版包成 Promise：宿主事件循环照常转，只让这次删除自己等。
     */
    await new Promise<void>((resolve, reject) => {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          // 两个临时路径都作为 PowerShell 单引号字面量注入，含单引号也不会破裂。
          `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ` +
            `$listPath = ${quotePowerShellLiteral(listPath)}; ` +
            `$resultPath = ${quotePowerShellLiteral(resultPath)}; ${script}`,
        ],
        // 结果走文件；子进程输出缓冲区只用于容纳诊断文本。
        { timeout, windowsHide: true, maxBuffer: 64 * 1024 },
        (error) => {
          if (error !== null) reject(error)
          else resolve()
        },
      )
    })

    const parsed = parseRecycleManyOutput(readFileSync(resultPath, 'utf8'))
    /*
     * ## 部分成功也照实报告（2026-11-04 审查 Important-7）
     *
     * 上一版把 `fail > 0` 当整体失败，调用方于是回落到安全区并把**全部**路径
     * 再处理一遍 —— 已经进回收站的那些会报 "not found"，用户看到的是
     * 「删除 1 条」而实际 99 条已在回收站里。
     *
     * 现在：只要有成功的就按成功返回，末位附上失败明细，让调用方只处理
     * 真正没做成的那些。
     *
     * ## 计数对不上时不能报成功（2026-11-05 复审 A05）
     *
     * 脚本声称移走了 N 条、逐条清单却不是 N 条 —— 协议坏了。那种"看起来成功"
     * 的计数会写进审计，而审计最不该骗人。此时按失败处理（保守方向），
     * 并把**逐条清单**交给调用方，让它只对确定还在原处的条目回落安全区。
     */
    if (parsed.inconsistent) {
      recordRecycleFailure()
      return {
        ok: false,
        recycled: 0,
        reason:
          `the recycle script reported ${parsed.ok} moved item(s) but listed ${parsed.succeededPaths.length}; ` +
          'its report is inconsistent, so nothing is treated as recycled',
        succeededPaths: parsed.succeededPaths,
        failedPaths: parsed.failedPaths,
      }
    }

    if (parsed.ok > 0) {
      recordRecycleSuccess()
      if (parsed.fail === 0) {
        return { ok: true, recycled: parsed.ok, succeededPaths: parsed.succeededPaths }
      }
      return {
        ok: true,
        recycled: parsed.ok,
        failed: parsed.errors,
        failedPaths: parsed.failedPaths,
        succeededPaths: parsed.succeededPaths,
      }
    }

    recordRecycleFailure()
    const detail = parsed.errors.length > 0 ? `: ${parsed.errors.slice(0, 3).join('; ')}` : ''
    return {
      ok: false,
      recycled: 0,
      reason: `${parsed.fail} item(s) could not be recycled${detail}`,
      /*
       * 即使 `ok=false`，也可能有个别条目真的移走了（脚本的逐条复核会告诉我们）。
       * 不交出去的话，调用方会把它们再次交给安全区，然后对着 "not found" 报错。
       */
      ...(parsed.succeededPaths.length === 0 ? {} : { succeededPaths: parsed.succeededPaths }),
      ...(parsed.failedPaths.length === 0 ? {} : { failedPaths: parsed.failedPaths }),
    }
  } catch (error) {
    recordRecycleFailure()
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, recycled: 0, reason: `SendToRecycleBin failed: ${message}` }
  } finally {
    endRecycleProbe()
    try {
      rmSync(listDir, { recursive: true, force: true })
    } catch {
      /* 清理临时目录失败不影响结果 */
    }
  }
}

/**
 * 「删除会被系统永久执行」的三种状态。
 *
 * ## 为什么不是一个布尔（2026-11-05 第二轮复审 R02）
 *
 * 旧实现只有一个 `risky: boolean`，于是把三种不同的情况压成了两种：
 *
 * | 事实 | 旧值 | 正确语义 |
 * |---|---|---|
 * | 读到策略，值为 1 | risky | **risky** |
 * | 读到策略，值为 0 / 未设置 | safe | **safe** |
 * | 读注册表抛错 / 值解析不了 | safe | **unknown** ← 错的 |
 *
 * `risky: false` 的下游动作是「不问，直接进回收站」。把「无法确认」也报成
 * false，等于保护性检查**只是停止保护** —— 不抛错、不打日志，正是本插件
 * 反复被咬的那种静默失效。
 */
