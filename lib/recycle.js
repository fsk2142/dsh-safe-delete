import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawnSync } from "node:child_process";
//#region src/recycle.ts
/**
* 把安全区里过期的条目移入**系统回收站**，而不是永久删除。
*
* ## 为什么需要这一层
*
* 安全区和系统回收站是**两道**防线，不该合并：
*
* | 层 | 谁触发 | 谁能挽回 |
* |---|---|---|
* | 安全区 | 删除那一刻（自动） | 保留期内用 `safe_zone_restore` |
* | 系统回收站 | 保留期结束（自动） | 用户手动清空之前都能还原 |
* | 永久删除 | 用户清空回收站（手动） | 没有了 |
*
* 如果安全区过期时直接 `rmSync`，就等于把「自动」这一步升级成了最终删除 ——
* 用户对这两步的心理预期完全不同：清理回收站是他主动做的决定，而安全区的
* 定时清理是无人值守的。
*
* ## 失败时的行为
*
* **绝不静默降级成永久删除。** 移入回收站失败时：
*   - 返回失败原因；
*   - 调用方应把该条目留在安全区（而不是删掉）；
*   - 由 `safe_zone_status` 报告「清理被跳过」，让人自己决定。
*
* 宁可占着磁盘，也不能在用户不知情的情况下永久抹掉数据。
*/
/** 用 lstat 判断路径项本身是否存在；悬空链接也算存在。 */
function entryExists(absPath) {
	try {
		return lstatSync(absPath, { throwIfNoEntry: false }) !== void 0;
	} catch {
		return false;
	}
}
/** PowerShell 单引号字面量转义；临时路径可能包含单引号。 */
function quotePowerShellLiteral(value) {
	return `'${value.replace(/'/g, "''")}'`;
}
/**
* 判断当前平台是否支持**单条目**移入回收站。
*
* Windows/macOS/Linux 的单条目实现均可用；批量 `recycleManyToSystemBin`
* 目前只在 Windows 实现，调用方不能把这个结果当成批量能力。
*
* @returns 单条目回收受支持时返回 `true`。
*/
function canRecycle() {
	return process.platform === "win32" || process.platform === "darwin" || process.platform === "linux";
}
/** 调用外部命令的统一超时（毫秒）。 */
const COMMAND_TIMEOUT_MS = 2e4;
/** 注册表查询超时（毫秒）。策略读取不能无限期阻塞删除链路。 */
const REG_COMMAND_TIMEOUT_MS = 5e3;
/**
* 连续失败多少次后熔断。
*
* 为什么需要：`moveToSystemRecycleBin` 是**同步阻塞**调用（`execFileSync`），
* 而且跑在索引串行队列里。如果系统 shell 出了毛病（COM 损坏、超大文件触发
* 系统确认对话框），每个条目都可能耗掉 20 秒，一次清理 N 个条目就会卡 N×20 秒，
* 期间所有并发的安全区操作都在排队。
*
* 连续 3 次失败基本可以断定是环境问题而不是偶发，此时熔断：剩下的条目直接
* 判定为「跳过」，让调用方带着「回收站不可用」的结果立刻返回，而不是逐个等超时。
*/
const FAILURE_BREAKER_THRESHOLD = 3;
/**
* 跳闸之后多久允许**一次**试探。
*
* ## 为什么必须有它（2026-11-18 用户事故）
*
* 旧实现跳闸后**永久跳闸**：归零只在成功分支里，而跳闸时根本走不到那里 ——
* 于是唯一的出路是重启 DSH。用户的形态正是这样：前一天几条 .log 被占用
* （`SHFileOperation` 返回 32）让熔断跳闸，第二天所有回收站删除都返回
* "recycle bin unavailable after 3 consecutive failures. Restart DSH to retry."
*
* 用户看到的是「显式 paths 也删不动」，而真正的原因跟审批策略毫无关系。
*
* 半开（half-open）是标准做法：冷却期内全部短路（保护宿主不被 20s 超时拖住），
* 冷却结束后放行**一次**试探。成功就复位，失败就重新开始冷却。
*
* 30 秒的取法：够长，不至于让一个真坏掉的 shell 被反复调用；够短，
* 用户不用重启就能自己恢复。
*/
const FAILURE_BREAKER_COOLDOWN_MS = 3e4;
/** 当前连续失败次数（进程内）。成功一次就归零。 */
let consecutiveFailures = 0;
/** 最近一次跳闸（或试探失败）的时刻；`0` 表示从未跳闸。 */
let trippedAt = 0;
/** 半开探针是否已被某个异步回收调用占用。 */
let probeInFlight = false;
/**
* 尝试开始一次回收调用。
*
* 冷却期内全部拒绝；半开窗口内只有第一个调用能拿到探针，其余立即短路。
* 未跳闸时不需要探针，因为并发是正常行为。
*/
function tryBeginRecycleProbe(now = Date.now()) {
	if (recycleIsTripped(now)) return false;
	if (consecutiveFailures < FAILURE_BREAKER_THRESHOLD) return true;
	if (probeInFlight) return false;
	probeInFlight = true;
	return true;
}
/** 释放半开探针；成功/失败记录负责复位或重新跳闸。 */
function endRecycleProbe() {
	probeInFlight = false;
}
/**
* 回收站是否已被熔断（冷却期内）。
*
* ## 半开（2026-11-18）
*
* 冷却期结束后返回 `false` —— 放行一次试探。试探成功就复位，失败则
* `recordRecycleFailure` 重新记录跳闸时刻，冷却重新开始。
*
* @param now 判定时刻（测试注入）。
* @returns 冷却期内返回 `true`。
*/
function recycleIsTripped(now = Date.now()) {
	if (consecutiveFailures < FAILURE_BREAKER_THRESHOLD) return false;
	if (trippedAt === 0) return true;
	return now - trippedAt < FAILURE_BREAKER_COOLDOWN_MS;
}
/**
* 熔断冷却窗口（毫秒）。
*
* @returns 冷却时长。
*/
function recycleBreakerCooldownMs() {
	return FAILURE_BREAKER_COOLDOWN_MS;
}
/**
* 重置熔断状态（测试用，或用户在状态命令里主动重试时）。
*/
function resetRecycleBreaker() {
	consecutiveFailures = 0;
	trippedAt = 0;
	probeInFlight = false;
}
/**
* 当前连续失败次数（测试与状态展示用）。
*
* @returns 连续失败计数。
*/
function recycleFailureCount() {
	return consecutiveFailures;
}
/**
* 熔断阈值（测试用，避免在测试里硬编码 3）。
*
* @returns 连续失败达到多少会跳闸。
*/
function recycleBreakerThreshold() {
	return FAILURE_BREAKER_THRESHOLD;
}
/**
* 记录一次失败的回收尝试。
*
* 抽成函数是为了让**跳闸路径本身**可以被测试直接驱动：真实失败需要 shell 出问题，
* 测试无法可靠制造那种环境。生产代码也走这里，所以测的不是影子逻辑。
*
* ## 每次失败都刷新跳闸时刻（2026-11-18 半开）
*
* 让试探失败也重新开始冷却 —— 否则半开退化成"每 30 秒猛打一批"。
*
* @returns 记录之后的连续失败次数。
*/
function recordRecycleFailure(now = Date.now()) {
	consecutiveFailures += 1;
	if (consecutiveFailures >= FAILURE_BREAKER_THRESHOLD) trippedAt = now;
	return consecutiveFailures;
}
/**
* 记录一次成功：把计数与跳闸时刻一起归零。
*
* ## 为什么成功必须复位（2026-11-18）
*
* 旧实现只在 `moveToSystemRecycleBin` 的 `ok` 分支里写 `consecutiveFailures = 0`，
* 而批量路径（`recycleManyToSystemBin`）的成功分支写的是同一个变量 —— 两处
* 各写一次，任何一处漏掉都会让熔断粘住。现在收敛成一个函数。
*/
function recordRecycleSuccess() {
	consecutiveFailures = 0;
	trippedAt = 0;
}
/**
* 把一个路径移入系统回收站。
*
* @param absPath 要移入的绝对路径（文件或目录）。
* @returns 结果；失败时带原因，调用方**不可**据此永久删除。
*/
function moveToSystemRecycleBin(absPath) {
	if (recycleIsTripped()) return {
		ok: false,
		reason: `recycle bin unavailable after ${consecutiveFailures} consecutive failures; retrying automatically in ${Math.ceil(recycleBreakerCooldownMs() / 1e3)}s, or restart DSH to retry immediately. Nothing was permanently deleted.`
	};
	if (!entryExists(absPath)) return {
		ok: false,
		reason: `path does not exist: ${absPath}`
	};
	const outcome = attemptRecycle(absPath);
	if (outcome.ok) recordRecycleSuccess();
	else recordRecycleFailure();
	return outcome;
}
/**
* 真正尝试一次回收（不含熔断判定）。
*
* @param absPath 绝对路径。
* @returns 结果。
*/
function attemptRecycle(absPath) {
	try {
		if (process.platform === "win32") return recycleOnWindows(absPath);
		if (process.platform === "darwin") return recycleOnMac(absPath);
		if (process.platform === "linux") return recycleOnLinux(absPath);
		return {
			ok: false,
			reason: `unsupported platform: ${process.platform}`,
			unsupported: true
		};
	} catch (error) {
		return {
			ok: false,
			reason: error instanceof Error ? error.message : String(error)
		};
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
function recycleOnWindows(absPath) {
	const script = [
		"$ErrorActionPreference = 'Stop'",
		"$target = $env:DSD_RECYCLE_TARGET",
		"if ($null -eq (Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue)) { Write-Error \"not found\"; exit 2 }",
		`Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class DshShFileOpSingle { [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct SHFILEOPSTRUCTW { public IntPtr hwnd; public uint wFunc; [MarshalAs(UnmanagedType.LPWStr)] public string pFrom; [MarshalAs(UnmanagedType.LPWStr)] public string pTo; public ushort fFlags; [MarshalAs(UnmanagedType.Bool)] public bool fAnyOperationsAborted; public IntPtr hNameMappings; [MarshalAs(UnmanagedType.LPWStr)] public string lpszProgressTitle; } [DllImport("shell32.dll", CharSet = CharSet.Unicode, EntryPoint = "SHFileOperationW")] public static extern int SHFileOperationW(ref SHFILEOPSTRUCTW lp); }'`,
		"$op = New-Object DshShFileOpSingle+SHFILEOPSTRUCTW",
		"$op.wFunc = 3",
		"$op.pFrom = $target + [char]0 + [char]0",
		"$op.pTo = $null",
		"$op.fFlags = 0x0040 -bor 0x0010 -bor 0x0004 -bor 0x0400",
		"$rc = [DshShFileOpSingle]::SHFileOperationW([ref]$op)",
		"if ($rc -ne 0) { Write-Error \"SHFileOperation returned $rc\"; exit 3 }",
		"if ($op.fAnyOperationsAborted) { Write-Error \"aborted by the shell\"; exit 4 }",
		"exit 0"
	].join("; ");
	try {
		execFileSync("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			script
		], {
			timeout: COMMAND_TIMEOUT_MS,
			stdio: [
				"ignore",
				"pipe",
				"pipe"
			],
			windowsHide: true,
			env: {
				...process.env,
				DSD_RECYCLE_TARGET: absPath
			}
		});
	} catch (error) {
		return {
			ok: false,
			reason: `SHFileOperation delete failed: ${error instanceof Error ? error.message : String(error)}`
		};
	}
	waitForGone(absPath, 3e3);
	if (entryExists(absPath)) return {
		ok: false,
		reason: "SHFileOperation returned success but the path still exists"
	};
	return { ok: true };
}
function recycleOnMac(absPath) {
	const script = [
		"on run argv",
		"  set targetPath to item 1 of argv",
		"  tell application \"Finder\" to delete POSIX file targetPath",
		"end run"
	].join("\n");
	try {
		execFileSync("osascript", [
			"-e",
			script,
			"--",
			absPath
		], {
			timeout: COMMAND_TIMEOUT_MS,
			stdio: [
				"ignore",
				"pipe",
				"pipe"
			]
		});
	} catch (error) {
		return {
			ok: false,
			reason: `Finder delete failed: ${error instanceof Error ? error.message : String(error)}`
		};
	}
	waitForGone(absPath, 3e3);
	return entryExists(absPath) ? {
		ok: false,
		reason: "Finder returned but the path still exists"
	} : { ok: true };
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
function recycleOnLinux(absPath) {
	const attempts = [["gio", ["trash", absPath]], ["trash-put", [absPath]]];
	let lastReason = "no trash command available (tried gio, trash-put)";
	for (const [command, args] of attempts) try {
		execFileSync(command, args, {
			timeout: COMMAND_TIMEOUT_MS,
			stdio: [
				"ignore",
				"pipe",
				"pipe"
			]
		});
		waitForGone(absPath, 3e3);
		if (!entryExists(absPath)) return { ok: true };
		lastReason = `${command} returned but the path still exists`;
	} catch (error) {
		lastReason = `${command} failed: ${error instanceof Error ? error.message : String(error)}`;
	}
	return {
		ok: false,
		reason: lastReason
	};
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
function waitForGone(absPath, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!entryExists(absPath)) return;
		const buffer = new SharedArrayBuffer(4);
		Atomics.wait(new Int32Array(buffer), 0, 0, 100);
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
function buildRecycleManyScript() {
	const csType = [
		"using System;",
		"using System.Runtime.InteropServices;",
		"public static class DshShFileOp {",
		"  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
		"  public struct SHFILEOPSTRUCTW {",
		"    public IntPtr hwnd;",
		"    public uint wFunc;",
		"    [MarshalAs(UnmanagedType.LPWStr)] public string pFrom;",
		"    [MarshalAs(UnmanagedType.LPWStr)] public string pTo;",
		"    public ushort fFlags;",
		"    [MarshalAs(UnmanagedType.Bool)] public bool fAnyOperationsAborted;",
		"    public IntPtr hNameMappings;",
		"    [MarshalAs(UnmanagedType.LPWStr)] public string lpszProgressTitle;",
		"  }",
		"  [DllImport(\"shell32.dll\", CharSet = CharSet.Unicode, EntryPoint = \"SHFileOperationW\")]",
		"  public static extern int SHFileOperationW(ref SHFILEOPSTRUCTW lp);",
		"}"
	].join("\n");
	return [
		"$ErrorActionPreference = 'Stop'",
		"function Write-DsdResult($ok, $fail, $moved, $errors) {",
		"  $json = [pscustomobject]@{ ok = $ok; fail = $fail; moved = @($moved); errors = @($errors) } | ConvertTo-Json -Compress -Depth 4",
		"  [System.IO.File]::WriteAllText($resultPath, $json, [System.Text.UTF8Encoding]::new($false))",
		"}",
		"$targets = @(Get-Content -LiteralPath $listPath -Encoding UTF8 | Where-Object { $_ -ne '' })",
		"if ($targets.Count -eq 0) { Write-DsdResult 0 0 @() @(); exit 0 }",
		"function Test-DsdPresent($p) {",
		"  if ([System.IO.File]::Exists($p) -or [System.IO.Directory]::Exists($p)) { return $true }",
		"  return $null -ne (Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue)",
		"}",
		"$present = [System.Collections.Generic.List[string]]::new()",
		"$missing = [System.Collections.Generic.List[string]]::new()",
		"foreach ($t in $targets) {",
		"  if (Test-DsdPresent $t) { $present.Add($t) }",
		"  else { $missing.Add($t) }",
		"}",
		"$errors = [System.Collections.Generic.List[object]]::new()",
		"foreach ($m in $missing) { $errors.Add([pscustomobject]@{ path = $m; message = \"not found\" }) }",
		"if ($present.Count -eq 0) {",
		"  Write-DsdResult 0 $missing.Count @() $errors.ToArray()",
		"  exit 0",
		"}",
		"$cs = @'\n$CS_BODY_PLACEHOLDER\n'@",
		"Add-Type -TypeDefinition $cs",
		"$moved = [System.Collections.Generic.List[string]]::new()",
		"$op = New-Object DshShFileOp+SHFILEOPSTRUCTW",
		"$op.wFunc = 3",
		"$op.pFrom = ($present -join [char]0) + [char]0 + [char]0",
		"$op.pTo = $null",
		"$op.fFlags = 0x0040 -bor 0x0010 -bor 0x0004 -bor 0x0400",
		"$rc = [DshShFileOp]::SHFileOperationW([ref]$op)",
		"$aborted = $op.fAnyOperationsAborted",
		"$rcText = if ($rc -eq 0) { \"operation aborted by the shell\" } else { \"SHFileOperation returned \" + $rc }",
		"foreach ($p in $present) {",
		"  if (Test-DsdPresent $p) {",
		"    $errors.Add([pscustomobject]@{ path = $p; message = $rcText })",
		"  } else { $moved.Add($p) }",
		"}",
		"Write-DsdResult $moved.Count $errors.Count $moved.ToArray() $errors.ToArray()"
	].join("\n").replace("$CS_BODY_PLACEHOLDER", csType);
}
/**
* 解析批量脚本的输出。
*
* 找不到可解析的 JSON 对象时按**失败**处理：脚本崩溃不该被当成成功。
*
* @param stdout 脚本标准输出。
* @returns 成功数、失败数与逐条路径（结构化，不需要再解析字符串）。
*/
function parseRecycleManyOutput(stdout) {
	const trimmed = stdout.trim();
	if (trimmed === "") return {
		ok: 0,
		fail: 1,
		errors: ["the recycle script produced no output"],
		failedPaths: [],
		succeededPaths: [],
		inconsistent: false
	};
	let parsed;
	for (const candidate of [trimmed, ...trimmed.split(/\r?\n/).reverse()]) try {
		parsed = JSON.parse(candidate);
		break;
	} catch {}
	if (parsed === null || typeof parsed !== "object") return {
		ok: 0,
		fail: 1,
		errors: ["could not parse the recycle script output"],
		failedPaths: [],
		succeededPaths: [],
		inconsistent: false
	};
	const record = parsed;
	const ok = typeof record.ok === "number" && Number.isFinite(record.ok) ? record.ok : 0;
	const rawErrors = Array.isArray(record.errors) ? record.errors : [];
	const failedPaths = [];
	const messages = [];
	for (const entry of rawErrors) {
		if (entry === null || typeof entry !== "object") continue;
		const e = entry;
		const p = typeof e.path === "string" ? e.path : "";
		const m = typeof e.message === "string" ? e.message : "unknown error";
		if (p !== "") failedPaths.push(p);
		messages.push(p === "" ? m : `${p} : ${m}`);
	}
	const succeededPaths = Array.isArray(record.moved) ? record.moved.filter((p) => typeof p === "string" && p !== "") : [];
	const declaredFail = typeof record.fail === "number" && Number.isFinite(record.fail) ? record.fail : 0;
	return {
		ok,
		fail: Math.max(declaredFail, rawErrors.length),
		errors: messages,
		failedPaths,
		succeededPaths,
		inconsistent: Array.isArray(record.moved) && succeededPaths.length !== ok
	};
}
/**
* 把多个真实路径一次性交给系统回收站。
*
* @param absPaths 真实绝对路径（不聚合、不改名）。
* @returns 结果；`recycled` 为真正送进回收站的条数。
*/
async function recycleManyToSystemBin(absPaths) {
	if (absPaths.length === 0) return {
		ok: true,
		recycled: 0
	};
	if (process.platform !== "win32") return {
		ok: false,
		recycled: 0,
		reason: `recycle-bin destination is only implemented on win32 (current: ${process.platform})`,
		unsupported: true,
		notAttempted: true
	};
	if (!tryBeginRecycleProbe()) return {
		ok: false,
		recycled: 0,
		notAttempted: true,
		skippedByBreaker: true,
		reason: `recycle bin unavailable after ${consecutiveFailures} consecutive failures; retrying automatically in ${Math.ceil(recycleBreakerCooldownMs() / 1e3)}s, or restart DSH to retry immediately. Nothing was deleted.`
	};
	let listDir;
	try {
		listDir = mkdtempSync(path.join(tmpdir(), "dsd-recycle-"));
	} catch (error) {
		endRecycleProbe();
		return {
			ok: false,
			recycled: 0,
			reason: `could not create the path list: ${error instanceof Error ? error.message : String(error)}`
		};
	}
	const listPath = path.join(listDir, "paths.txt");
	const resultPath = path.join(listDir, "result.json");
	try {
		writeFileSync(listPath, absPaths.join("\n"), "utf8");
		const script = buildRecycleManyScript();
		const timeout = Math.max(COMMAND_TIMEOUT_MS, 5e3 + 400 * absPaths.length);
		await new Promise((resolve, reject) => {
			execFile("powershell.exe", [
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $listPath = ${quotePowerShellLiteral(listPath)}; $resultPath = ${quotePowerShellLiteral(resultPath)}; ${script}`
			], {
				timeout,
				windowsHide: true,
				maxBuffer: 65536
			}, (error) => {
				if (error !== null) reject(error);
				else resolve();
			});
		});
		const parsed = parseRecycleManyOutput(readFileSync(resultPath, "utf8"));
		if (parsed.inconsistent) {
			recordRecycleFailure();
			return {
				ok: false,
				recycled: 0,
				reason: `the recycle script reported ${parsed.ok} moved item(s) but listed ${parsed.succeededPaths.length}; its report is inconsistent, so nothing is treated as recycled`,
				succeededPaths: parsed.succeededPaths,
				failedPaths: parsed.failedPaths
			};
		}
		if (parsed.ok > 0) {
			recordRecycleSuccess();
			if (parsed.fail === 0) return {
				ok: true,
				recycled: parsed.ok,
				succeededPaths: parsed.succeededPaths
			};
			return {
				ok: true,
				recycled: parsed.ok,
				failed: parsed.errors,
				failedPaths: parsed.failedPaths,
				succeededPaths: parsed.succeededPaths
			};
		}
		recordRecycleFailure();
		const detail = parsed.errors.length > 0 ? `: ${parsed.errors.slice(0, 3).join("; ")}` : "";
		return {
			ok: false,
			recycled: 0,
			reason: `${parsed.fail} item(s) could not be recycled${detail}`,
			...parsed.succeededPaths.length === 0 ? {} : { succeededPaths: parsed.succeededPaths },
			...parsed.failedPaths.length === 0 ? {} : { failedPaths: parsed.failedPaths }
		};
	} catch (error) {
		recordRecycleFailure();
		return {
			ok: false,
			recycled: 0,
			reason: `SendToRecycleBin failed: ${error instanceof Error ? error.message : String(error)}`
		};
	} finally {
		endRecycleProbe();
		try {
			rmSync(listDir, {
				recursive: true,
				force: true
			});
		} catch {}
	}
}
/**
* 把任意返回值收敛成 `RegistryReadResult`。**这一层是运行时的兜底。**
*
* ## 为什么类型收窄还不够（2026-11-05 自检）
*
* 上一版直接 `raw.kind`。类型上 `RegistryReader` 已经不允许 `undefined`，但运行时
* 仍然会有：JS 调用方、旧版本注入的适配器、`as any`、以及任何我没预料到的写法。
* 一旦漏进来，`detectPermanentDeleteRisk()` 就抛 `TypeError`。
*
* 而它是在 `apply()` 里**同步**调用的，`apply()` 没有 try/catch：
*
* ```text
* apply() 抛错 → pre-execute 钩子没注册 → 所有删除都没有拦截
* ```
*
* 一个保护性检查的崩溃会让保护**完全消失**。所以这里宁可把不认识的返回值
* 判成 `unknown`（= 问人），也绝不抛错。类型层防"写错"，运行时层防"加载崩"。
*
* @param result 读取函数的原始返回值。
* @returns 规范化后的结果；无法识别时是 `error`（= unknown）。
*/
function coerceRegistryRead(result) {
	if (typeof result === "string") return {
		kind: "value",
		value: result
	};
	if (result !== null && typeof result === "object") {
		const kind = result.kind;
		if (kind === "missing") return { kind: "missing" };
		if (kind === "value") {
			const value = result.value;
			if (typeof value === "string") return {
				kind: "value",
				value
			};
			return {
				kind: "error",
				reason: "the registry reader returned a \"value\" result without a string value"
			};
		}
		if (kind === "error") {
			const reason = result.reason;
			return {
				kind: "error",
				reason: typeof reason === "string" ? reason : "the registry read failed without a reason"
			};
		}
	}
	return {
		kind: "error",
		reason: `the registry reader returned an unrecognised result (${result === null ? "null" : typeof result})`
	};
}
/**
* 默认的 `reg` 执行器。
*
* 编码用 `utf8`：`reg.exe` 的错误消息来自 MUI 资源，中文系统上是 GBK。
* 按 utf8 解会得到乱码 —— 但**同样的字节得到同样的乱码**，而下面判断的是
* 「两条消息是否相同」，所以乱码不影响结论。刻意不做编码探测：那会让这个
* 零依赖的插件去猜系统代码页。
*
* @param key 注册表键。
* @param name 值名；省略表示查询整个键。
* @returns 退出码与输出，不抛异常。
*/
function runRegQuery(key, name) {
	const result = spawnSync("reg", name === void 0 ? ["query", key] : [
		"query",
		key,
		"/v",
		name
	], {
		encoding: "utf8",
		windowsHide: true,
		timeout: REG_COMMAND_TIMEOUT_MS
	});
	const status = result.status ?? null;
	if (result.error !== void 0 && result.error !== null) return {
		status,
		spawnError: result.error.message
	};
	return {
		status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? ""
	};
}
/** 控制探针用的键：任何 Windows 账户下都必然可读。 */
const PROBE_KEY = "HKCU\\Software";
/** 必然不存在的值名 —— 用来取本机"找不到"这一条消息的原文。 */
const PROBE_VALUE = "__dsh_safe_delete_probe__";
/**
* 把一条 `reg` 消息规范成可比较的形态。
*
* 只做与语言无关的规整（去首尾空白、压缩内部空白、小写）——
* **不比对任何具体文本**，否则换一种系统语言就静默失效。
*
* @param text 原文。
* @returns 规范后的文本。
*/
function normaliseMessage(text) {
	return (text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}
/**
* 从 `reg query` 的输出里取出某个值的最后一段。
*
* 输出形如：
*
* ```text
* HKEY_CURRENT_USER\...\Explorer
*     NoRecycleFiles    REG_DWORD    0x1
* ```
*
* ## 必须按"值名整列相等"匹配（第三轮复审 R01）
*
* 旧实现用 `line.includes(name)` —— `NoRecycleFilesBackup` 也会命中，
* 于是备份值的 `0x1` 会被当成主策略值。这里比较第一列是否**整串相等**。
*
* 值的类型列（`REG_DWORD` / `REG_SZ`）之后才是数据；`REG_SZ` 可能含空格，
* 所以取类型列之后的**全部**内容，而不是最后一个 token。
*
* @param stdout 输出。
* @param name 值名。
* @returns 数据；没找到返回 `undefined`。
*/
function parseValueLine(stdout, name) {
	for (const raw of stdout.split(/\r?\n/)) {
		const line = raw.trim();
		if (line === "" || line.startsWith("HKEY_")) continue;
		const parts = line.split(/\s+/);
		if (parts[0] !== name) continue;
		const typeAt = parts.findIndex((p) => p.startsWith("REG_"));
		if (typeAt < 0 || typeAt + 1 >= parts.length) continue;
		return parts.slice(typeAt + 1).join(" ");
	}
}
/**
* 造一个三态注册表读取器。
*
* ## 判据：同语言的控制探针（第三轮复审 R01）
*
* "值不存在"与"访问被拒绝"的**消息不同**，而两台机器只是语言不同。
* 所以这里不比对绝对文本，而是比对**相对差异**：
*
* 1. 正值控制 `reg query HKCU\Software` 必须成功 —— 否则这台机器上
*    `reg` 本身就不可信，一切结论都得是 `unknown`；
* 2. 负值控制 `reg query HKCU\Software /v <不存在的值>` 取得本机
*    "找不到"这条消息；
* 3. 目标查询的消息与负值控制**逐字相同** → 确认不存在；否则 → 读失败。
*
* 控制探针只在失败路径跑，正常路径没有额外成本；负值控制的结果会被记住。
*
* @param run `reg` 执行器（测试注入）。
* @returns 读取器。
*/
function createRegReader(run = runRegQuery) {
	/** `undefined` = 还没探过；`null` = 探针本身不可信。 */
	let notFoundMessage;
	const probeNotFound = () => {
		if (notFoundMessage !== void 0) return notFoundMessage;
		notFoundMessage = null;
		const positive = run(PROBE_KEY);
		if (positive.spawnError !== void 0 || positive.status !== 0) return notFoundMessage;
		const negative = run(PROBE_KEY, PROBE_VALUE);
		if (negative.spawnError !== void 0 || negative.status === 0) return notFoundMessage;
		const text = normaliseMessage(negative.stderr);
		if (text === "") return notFoundMessage;
		notFoundMessage = text;
		return notFoundMessage;
	};
	return (key, name) => {
		const outcome = run(key, name);
		if (outcome.spawnError !== void 0) return {
			kind: "error",
			reason: `could not run reg.exe (${outcome.spawnError})`
		};
		if (outcome.status === 0) {
			const value = parseValueLine(outcome.stdout ?? "", name);
			return value === void 0 ? {
				kind: "error",
				reason: `reg query ${key} succeeded but its output had no "${name}" value`
			} : {
				kind: "value",
				value
			};
		}
		const notFound = probeNotFound();
		const message = normaliseMessage(outcome.stderr);
		if (notFound !== null && message !== "" && message === notFound) return { kind: "missing" };
		return {
			kind: "error",
			reason: `could not read ${key} /v ${name}: whether Windows will delete permanently is unknown` + (message === "" ? " (reg printed no error message)" : ` — ${notFound === null ? "the reference probe could not run" : message.slice(0, 120)}`)
		};
	};
}
/**
* 每卷的 `NukeOnDelete` 检查（2026-11-05 第四轮自检）。
*
* ## 为什么必须有这一条
*
* 判「删除会被永久执行」原来只看**全局**开关
* `Policies\Explorer\NoRecycleFiles`。但 Windows 还有一条**按卷**的开关，
* 就在插件为了读配额已经访问的那个键下面：
*
* ```text
* HKCU\...\Explorer\BitBucket\Volume\{GUID}
*     MaxCapacity    REG_DWORD    0x...   ← 配额，读了
*     NukeOnDelete   REG_DWORD    0x1     ← 永久删除，从来没读
* ```
*
* `NukeOnDelete = 1` 表示该卷**不使用回收站**：删除直接永久执行。它比
* `NoRecycleFiles` 更隐蔽 —— 全局策略没动，只把某个卷设成清空就行。
*
* 前几轮复审漏掉这条，是因为 R01/R02 修的是**读取失败**的处理；这一条是
* **压根没读**。失败形态一样（静默放行），根因不同。
*
* ## 判据与方向
*
* - 任一卷 `NukeOnDelete = 1` → **risky**；
* - 全部卷都读到且为 0（或该值不存在，即默认 0）→ 这一条确认安全；
* - 列不出卷 / 某个卷读失败 / 值解析不了 → **unknown**。
*
* 「任一卷为 1 就 risky」是刻意的保守：钩子层拿不到可靠的目标-卷映射
* （盘符到卷 GUID 还要额外查询），所以按最坏情况问人。误报的代价是
* 多一次点击；漏报的代价是不可恢复的数据丢失。
*
* @param read 注册表读取器。
* @param listKeys 列卷函数。
* @returns 三态判定；`safe` 表示这一项确认无风险。
*/
function detectPerVolumeNukeRisk(read, listKeys) {
	let keys;
	try {
		keys = listKeys();
	} catch (error) {
		return {
			status: "unknown",
			risky: false,
			reason: `could not list the recycle-bin volumes (${error instanceof Error ? error.message : String(error)}); whether any volume bypasses the recycle bin is unknown`
		};
	}
	if (keys.length === 0) return {
		status: "unknown",
		risky: false,
		reason: "the registry lists no recycle-bin volume, so whether any volume bypasses the recycle bin is unknown"
	};
	const disablers = [];
	for (const key of keys) {
		let result;
		try {
			result = coerceRegistryRead(read(key, "NukeOnDelete"));
		} catch (error) {
			return {
				status: "unknown",
				risky: false,
				reason: `could not read NukeOnDelete for volume ${key} (${error instanceof Error ? error.message : String(error)}); whether it bypasses the recycle bin is unknown`
			};
		}
		if (result.kind === "missing") continue;
		if (result.kind === "error") return {
			status: "unknown",
			risky: false,
			reason: `could not read NukeOnDelete for volume ${key} (${result.reason}); whether it bypasses the recycle bin is unknown`
		};
		const value = result.value.trim().toLowerCase();
		if (value === "1" || value === "0x1" || value === "true") {
			disablers.push(key);
			continue;
		}
		if (value === "0" || value === "0x0" || value === "false") continue;
		return {
			status: "unknown",
			risky: false,
			reason: `volume ${key} has an unrecognised NukeOnDelete value ("${value.slice(0, 40)}"); whether it bypasses the recycle bin is unknown`
		};
	}
	if (disablers.length > 0) return {
		status: "risky",
		risky: true,
		reason: `the NukeOnDelete policy is enabled for ${disablers.length} volume(s) (${disablers.slice(0, 3).join(", ")}${disablers.length > 3 ? ` +${disablers.length - 3} more` : ""}): deletes on those volumes bypass the recycle bin and are permanently deleted`
	};
	return {
		status: "safe",
		risky: false
	};
}
/**
* 检测「删除会被系统永久执行」的策略。
*
* ## 两个独立的开关（2026-11-05 第四轮自检）
*
* 有两处会让删除绕过回收站，必须都查：
*
* | 开关 | 范围 | 键 |
* |---|---|---|
* | `NoRecycleFiles` | 全局 | `Policies\Explorer` |
* | `NukeOnDelete` | **每卷** | `BitBucket\Volume\{GUID}` |
*
* 只看全局那一条会漏掉"全局正常、只有系统盘被设成清空"的配置 —— 而那正是
* 想彻底删干净的人会设的。
*
* ## 读失败 ≠ 确认安全（2026-11-05 第二轮复审 R02）
*
* 旧实现 catch 之后返回 `{ risky: false }` 并在注释里写「不能因为一次读注册表
* 失败就拦住所有删除」。那条件本身没错，错在**结论**：读失败说明的是「不知道」，
* 不是「没有这条策略」。把未知当安全，等于在受限账户 / 策略被拦 / 非标准卷上
* 静默关掉这层保护。
*
* 现在分三态。`unknown` 的处置交给调用方：
* 回收站模式下 ask，`never` 下拒绝（见 `decideHookRisk` 与 `deletePath`）。
*
* @param options.platform 平台（测试注入，默认 `process.platform`）。
* @param options.readRegistry 注册表读取替身。
* @param options.listVolumeKeys 列卷替身（与 `assessQuota` 同名同义）。
* @returns 三态判定。`status === 'risky'` 时调用方必须先问人。
*/
function detectPermanentDeleteRisk(options = {}) {
	if ((options.platform ?? process.platform) !== "win32") return {
		status: "safe",
		risky: false
	};
	const read = options.readRegistry ?? createRegReader();
	const globalPolicies = [readGlobalRecyclePolicy(read, "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer", "HKCU"), readGlobalRecyclePolicy(read, "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer", "HKLM")];
	const risky = globalPolicies.find((policy) => policy.status === "risky");
	if (risky !== void 0) return risky;
	const unknownReasons = globalPolicies.filter((policy) => policy.status === "unknown").map((policy) => policy.reason);
	if (unknownReasons.length > 0) return {
		status: "unknown",
		risky: false,
		reason: unknownReasons.join("; ")
	};
	return detectPerVolumeNukeRisk(read, options.listVolumeKeys ?? listBitBucketVolumeKeys);
}
/**
* 读取一个 hive 上的全局 NoRecycleFiles 策略。
*
* 两个 hive 都是全局策略来源；任一读失败都不能被另一个 hive 的安全值掩盖。
*/
function readGlobalRecyclePolicy(read, key, hive) {
	let raw;
	try {
		raw = coerceRegistryRead(read(key, "NoRecycleFiles"));
	} catch (error) {
		return {
			status: "unknown",
			risky: false,
			reason: `could not read the ${hive} NoRecycleFiles policy (${error instanceof Error ? error.message : String(error)}); whether Windows will delete permanently is unknown`
		};
	}
	if (raw.kind === "error") return {
		status: "unknown",
		risky: false,
		reason: `${hive}: ${raw.reason}`
	};
	if (raw.kind === "missing") return {
		status: "safe",
		risky: false
	};
	const value = raw.value.trim().toLowerCase();
	if (value === "1" || value === "0x1" || value === "true") return {
		status: "risky",
		risky: true,
		reason: `the ${hive} NoRecycleFiles policy is enabled: Windows will permanently delete instead of using the recycle bin`
	};
	if (value === "0" || value === "0x0" || value === "false") return {
		status: "safe",
		risky: false
	};
	return {
		status: "unknown",
		risky: false,
		reason: `the ${hive} NoRecycleFiles policy has an unrecognised value ("${value.slice(0, 40)}"); whether Windows will delete permanently is unknown`
	};
}
/** 永久删除风险结论的缓存有效期。 */
const PERMANENT_RISK_CACHE_TTL_MS = 6e4;
/**
* 造一个惰性、带 TTL 的永久删除风险读取器。
*
* ## 为什么不再在 apply 时同步读（2026-11-25 复审）
*
* 默认部署走安全区，根本不使用回收站策略；旧实现仍在启动时同步跑两次
* `reg.exe`，本机实测 221–314ms。策略还会在运行期被组策略修改，因此
* 既不能启动时白读，也不能永久缓存第一次结论。
*
* 现在：第一次回收站决策才读，60 秒内复用，过期重读。读取抛错时保守
* 返回 `unknown`，与 `detectPermanentDeleteRisk` 的三态契约一致。
*/
function createPermanentDeleteRiskProvider(options = {}) {
	const detect = options.detect ?? detectPermanentDeleteRisk;
	const now = options.now ?? Date.now;
	const ttlMs = options.ttlMs ?? PERMANENT_RISK_CACHE_TTL_MS;
	let cached;
	let cachedAt = 0;
	return () => {
		if (cached !== void 0 && now() - cachedAt < ttlMs) return cached;
		try {
			cached = detect();
		} catch (error) {
			cached = {
				status: "unknown",
				risky: false,
				reason: `could not read the recycle-bin policy (${error instanceof Error ? error.message : String(error)})`
			};
		}
		cachedAt = now();
		return cached;
	};
}
/**
* 配额结论的缓存有效期（2026-11-10 复审 D14）。
*
* 上面那段"运行期不会变"说的是**同一瞬间**多次判定要复用 —— 它不该
* 扩展成"整个进程生命周期都信这个值"。用户可以在 DSH 运行期间改回收站
* 容量（组策略推送、磁盘管理、cleanmgr 设置），而插件不会热重载。
*
* 60 秒的取法：既能把 `deleteMany` 那种「每个文件判一次」的密集判定
* 压到几次读，又不会让一个旧结论在长任务里一直生效。
*/
const QUOTA_CACHE_TTL_MS = 6e4;
let quotaCacheReader;
let quotaCacheLister;
let quotaLimitCache;
/** 缓存写入时刻，用于 TTL 判定。 */
let quotaCacheAt = 0;
/**
* 清空配额缓存。
*
* 测试用它做隔离；**生产路径也应该在"高风险删除前"调用它** —— 用户在
* DSH 运行期间改了回收站容量之后，下一次删除不能还按旧结论走。
*/
function resetQuotaCache() {
	quotaLimitCache = void 0;
	quotaCacheAt = 0;
	quotaCacheReader = void 0;
	quotaCacheLister = void 0;
}
/**
* 读一次「本机最小的回收站每卷上限」。
*
* 任意一卷读失败 → 整体 `unknown`。少一个卷的数据，就没有全局上界。
*
* @param readCapacity 单个卷的读取函数。
* @param listKeys 列卷函数。
* @returns 三态结论（已缓存，函数标识不同即视为不同来源）。
*/
function quotaLimitBytes(readCapacity, listKeys) {
	if (Date.now() - quotaCacheAt < QUOTA_CACHE_TTL_MS && quotaCacheReader === readCapacity && quotaCacheLister === listKeys && quotaLimitCache !== void 0) return quotaLimitCache;
	const remember = (limit) => {
		quotaCacheReader = readCapacity;
		quotaCacheLister = listKeys;
		quotaLimitCache = limit;
		quotaCacheAt = Date.now();
		return limit;
	};
	let keys;
	try {
		keys = listKeys();
	} catch {
		return remember({
			kind: "unknown",
			reason: "the list of recycle-bin volumes could not be read from the registry"
		});
	}
	if (keys.length === 0) return remember({
		kind: "unknown",
		reason: "the registry lists no recycle-bin volume, so no per-volume limit can be established"
	});
	let smallestMb;
	for (const key of keys) {
		let mb;
		try {
			mb = readCapacity(key);
		} catch {
			mb = void 0;
		}
		if (mb === void 0 || !Number.isFinite(mb) || mb <= 0) return remember({
			kind: "unknown",
			reason: `the recycle-bin limit of volume ${key} could not be read, so no safe bound covers every volume`
		});
		if (smallestMb === void 0 || mb < smallestMb) smallestMb = mb;
	}
	return remember({
		kind: "known",
		bytes: (smallestMb ?? 0) * 1024 * 1024
	});
}
/**
* 评估一个目标相对回收站上限的风险。
*
* ## `sizeIsLowerBound`（R01）
*
* 回收站模式跳过目录的递归统计，只量顶层（`shallowBytes`）。那是一个**下界**：
* 嵌套深处的 20 GB 文件不会体现在里面。所以：
*
* - 下界已经超过上限 → 确定 over（实际只会更大）；
* - 下界没超、但真实大小未知 → **unknown**，按风险处理；
* - 只有能确认完整大小（单文件、或安全区模式的递归统计）才给 within。
*
* 这条把「目录只量顶层」从**静默漏检**变成**显式不确定**：前者不会有人发现，
* 后者会走审批。
*
* @param sizeBytes 已知大小（字节）。
* @param options.sizeIsLowerBound 该大小只是下界（目录内容未完整统计）。
* @param options.platform 平台（测试注入）。
* @param options.readCapacityMb 卷容量读取替身。
* @param options.listVolumeKeys 列卷替身。
* @returns 三态判定。
*/
function assessQuota(sizeBytes, options = {}) {
	const platform = options.platform ?? process.platform;
	if (!Number.isFinite(sizeBytes) || sizeBytes < 0) return {
		status: "unknown",
		reason: "the target size is not a non-negative finite number, so recycle-bin quota risk cannot be verified"
	};
	if (platform !== "win32") return { status: "within" };
	const limit = quotaLimitBytes(options.readCapacityMb ?? readCapacityViaReg, options.listVolumeKeys ?? listBitBucketVolumeKeys);
	if (limit.kind === "unknown") return {
		status: "unknown",
		reason: `${limit.reason}: whether this item exceeds it cannot be verified`
	};
	const limitBytes = limit.bytes;
	if (sizeBytes > limitBytes) return {
		status: "over",
		reason: `the file is larger than the recycle bin's per-volume limit (${Math.round(limitBytes / 1048576)} MB): Windows will delete it permanently instead of recycling it`
	};
	if (options.sizeIsLowerBound === true) {
		const measure = options.measureBounded;
		if (measure !== void 0) {
			const measured = measure(limitBytes);
			if (measured.kind === "over") return {
				status: "over",
				reason: `the directory is already larger than the recycle bin's per-volume limit (${Math.round(limitBytes / 1048576)} MB): Windows will delete its contents permanently instead of recycling them`
			};
			if (measured.kind === "exact") {
				if (measured.bytes > limitBytes) return {
					status: "over",
					reason: `the directory is ${Math.round(measured.bytes / 1048576)} MB, larger than the recycle bin's per-volume limit (${Math.round(limitBytes / 1048576)} MB): Windows will delete its contents permanently instead of recycling them`
				};
				return { status: "within" };
			}
			return {
				status: "unknown",
				reason: `${measured.reason}: whether this item exceeds it cannot be verified`
			};
		}
		return {
			status: "unknown",
			reason: `only ${Math.round(sizeBytes / 1048576)} MB could be measured at the top level (recursive stats are skipped in recycle-bin mode), while the limit is ${Math.round(limitBytes / 1048576)} MB: a file nested deeper may exceed it and be deleted permanently`
		};
	}
	return { status: "within" };
}
/**
* 兼容包装：超过上限**或无法判定**时返回一句说明，确定没超时返回 `undefined`。
*
* 调用方若需要区分「超了」与「不知道」（措辞、审计），用 `assessQuota`。
*
* @param sizeBytes 目标大小。
* @param options 注入点（测试用）。
* @returns 风险说明；确定没风险时 `undefined`。
*/
function detectQuotaRisk(sizeBytes, options = {}) {
	const assessment = assessQuota(sizeBytes, options);
	return assessment.status === "within" ? void 0 : assessment.reason;
}
/** 列出 BitBucket 下的卷键（形如 `{GUID}` 或卷名）。 */
function listBitBucketVolumeKeys() {
	const root = "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume";
	try {
		return execFileSync("reg", ["query", root], {
			encoding: "utf8",
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			windowsHide: true,
			timeout: REG_COMMAND_TIMEOUT_MS
		}).split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith(`${root}\\`));
	} catch {
		return [];
	}
}
/** 读一个卷键的 `MaxCapacity`（MB）。 */
function readCapacityViaReg(volumeKey) {
	try {
		const line = execFileSync("reg", [
			"query",
			volumeKey,
			"/v",
			"MaxCapacity"
		], {
			encoding: "utf8",
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			windowsHide: true,
			timeout: REG_COMMAND_TIMEOUT_MS
		}).split(/\r?\n/).find((l) => l.includes("MaxCapacity"));
		if (line === void 0) return void 0;
		const parts = line.trim().split(/\s+/);
		const raw = parts[parts.length - 1] ?? "";
		const value = raw.startsWith("0x") ? Number.parseInt(raw, 16) : Number(raw);
		return Number.isFinite(value) ? value : void 0;
	} catch {
		return;
	}
}
//#endregion
export { assessQuota, buildRecycleManyScript, canRecycle, createPermanentDeleteRiskProvider, createRegReader, detectPermanentDeleteRisk, detectQuotaRisk, endRecycleProbe, moveToSystemRecycleBin, parseRecycleManyOutput, recordRecycleFailure, recordRecycleSuccess, recycleBreakerCooldownMs, recycleBreakerThreshold, recycleFailureCount, recycleIsTripped, recycleManyToSystemBin, resetQuotaCache, resetRecycleBreaker, tryBeginRecycleProbe };
