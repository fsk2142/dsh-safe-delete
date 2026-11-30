import { describeTarget } from "../describe.js";
import { moveToSystemRecycleBin } from "../recycle.js";
import { closeSync, cpSync, existsSync, fchmodSync, fstatSync, futimesSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path, { join } from "node:path";
//#region src/classify.ts
/**
* 把绝对路径分成三级：`free` / `confirm` / `protected`。
*
* 纯函数，不碰文件系统。分级决定两件事：要不要弹审批卡，以及是否允许走安全删除。
*
* 两条必须守住的正确性约束（都在测试里钉死）：
*   1. 判定前先规范化 —— `C:\Work\..\Users\alice\...` 必须被认成家目录下的路径，
*      否则保护规则可以被写法绕开。
*   2. 包含关系必须按分隔符边界判断 —— `C:\Users\alice2` 不在 `C:\Users\alice` 内。
*/
/** profile 目录下受保护的清单文件名。 */
const PROTECTED_PROFILE_FILES = [
	"package.json",
	"cordis.patch.yml",
	"cordis.yml",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml"
];
/** 受保护的 home 级文件名。 */
const PROTECTED_HOME_FILES = ["cordis.patch.yml", "settings.yaml"];
/** 路径是否使用 Windows 语法（驱动器、UNC、NT 扩展前缀或 Win32 设备命名空间）。 */
function isWindowsPathSyntax(p) {
	return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("\\??\\") || /^\/\/[?.]\//.test(p);
}
/**
* 是否为无法安全映射到普通盘符或 UNC 的 Windows 设备/卷命名空间路径
* （例如 \\?\Volume{...}、\\?\GLOBALROOT\...、\Device\...、//?/Volume{...}）。
* 这类路径可能指向任意受保护目录或状态目录，必须 fail-closed。
*/
function isWindowsDeviceNamespace(p) {
	const normalized = p.replace(/\//g, "\\");
	if (/^\\device\\/i.test(normalized)) return true;
	const prefixMatch = /^(?:\\\\[?.]|\\\?\?)\\(.*)$/.exec(normalized);
	if (prefixMatch === null) return false;
	const rest = prefixMatch[1] ?? "";
	if (/^[A-Za-z]:(?:\\|$)/.test(rest)) return false;
	if (/^unc\\/i.test(rest)) return false;
	return true;
}
/** 去掉 Windows 扩展/设备前缀；扩展 UNC 转回普通 UNC。 */
function stripWindowsPrefix(p) {
	const lead = p.replace(/^\/\//, "\\\\").replace(/^(\\\\[?.])\//, "$1\\");
	if (lead.slice(0, 8).toLowerCase() === "\\\\?\\unc\\") return `\\\\${lead.slice(8)}`;
	if (lead.slice(0, 8).toLowerCase() === "\\\\.\\unc\\") return `\\\\${lead.slice(8)}`;
	if (lead.startsWith("\\\\?\\") || lead.startsWith("\\\\.\\") || lead.startsWith("\\??\\")) return lead.slice(4);
	return p;
}
/** Windows 会忽略每个路径段末尾的点和空格。 */
function trimWindowsSegments(p) {
	return p.replace(/[ .]+(?=[\\/]|$)/g, "").replace(/[\\/]{2,}/g, (match) => match.startsWith("\\\\") ? "\\\\" : path.win32.sep);
}
/** ADS 属于其基础文件；分级时必须保护 `file:stream` 与 `file::$DATA` 的 `file`。 */
function stripNtfsAds(p) {
	const root = path.win32.parse(p).root;
	const rest = p.slice(root.length);
	const colon = rest.indexOf(":");
	return colon === -1 ? p : root + rest.slice(0, colon);
}
/** 按路径形态选择 path API，避免在 Linux 上误用 Windows 分隔符（或反之）。 */
function pathApiFor(p) {
	return process.platform === "win32" || isWindowsPathSyntax(p) ? path.win32 : path.posix;
}
/** 用与给定路径一致的语法拼接子路径。 */
function joinLike(parent, child) {
	return pathApiFor(parent).join(parent, child);
}
/**
* 路径规范化 + Windows/APFS 风格的大小写归一。
*
* 这是"两个路径是否指同一位置"的唯一正确实现。`store.ts` 与
* `delete-core.ts` 都需要它（2026-11-01 审查 SD-06：它们此前各自用
* 区分大小写的 `startsWith`，在 Windows 上能被大写路径绕过）。
*
* @param p 任意路径。
* @returns 规范化后的绝对路径（Windows 与默认 APFS 语义下统一小写）。
*/
function normalize(p) {
	const windowsSyntax = process.platform === "win32" || isWindowsPathSyntax(p);
	const input = windowsSyntax ? stripWindowsPrefix(p) : p;
	let resolved = pathApiFor(input).resolve(input);
	if (windowsSyntax) resolved = trimWindowsSegments(resolved);
	return windowsSyntax || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}
/**
* `child` 是否在 `parent` 之内（含相等）。
*
* 按分隔符边界判断，避免 `C:\Users\alice2` 被误认为在 `C:\Users\alice` 下。
*/
function isUnder$1(child, parent) {
	const c = normalize(child);
	const p = normalize(parent);
	if (c === p) return true;
	const prefix = /[\\/]$/.test(p) ? p : p + (p.includes("\\") ? "\\" : "/");
	return c.startsWith(prefix);
}
/**
* 路径中是否含名为 `node_modules` 的目录段。
*/
function hasNodeModulesSegment(p) {
	return normalize(p).split(/[\\/]/).includes("node_modules");
}
const CLASSIFICATION_RANK = {
	free: 0,
	confirm: 1,
	protected: 2
};
/** 取两个路径分级中更严格的一档（protected > confirm > free）。 */
function strictestClassification(a, b) {
	return CLASSIFICATION_RANK[a] >= CLASSIFICATION_RANK[b] ? a : b;
}
/**
* 同步解析目标**父目录**的真实路径并拼回末段名，不跟随叶节点自身 symlink。
*
* 删除一个指向受保护文件的叶节点 symlink 只会取消链接本身；但通过指向受保护目录的
* 父目录 symlink（如 `alias-dsh/settings.yaml`）删除子项会真正删掉受保护目标。
* 遇到不存在的祖先时向上回溯；其它错误静默回退为 `resolve` 结果。
*/
function resolveParentRealpathSync(target, realpathFn = realpathSync) {
	if (isWindowsDeviceNamespace(target)) return void 0;
	const api = pathApiFor(target);
	const resolved = api.resolve(target);
	const parent = api.dirname(resolved);
	if (parent === resolved) return resolved;
	const base = api.basename(resolved);
	let current = parent;
	const missing = [];
	while (true) try {
		const real = realpathFn(current);
		return missing.length === 0 ? api.join(real, base) : api.join(real, ...missing, base);
	} catch (error) {
		const code = error.code;
		if (code !== "ENOENT" && code !== "ENOTDIR") return void 0;
		const nextParent = api.dirname(current);
		if (nextParent === current) return resolved;
		missing.unshift(api.basename(current));
		current = nextParent;
	}
}
/**
* 同步解析路径自身（或最近已存在祖先）的真实路径，用于目录根与状态目录比较。
* 遇到非 ENOENT/ENOTDIR 错误时返回 undefined（fail-closed）。
*/
function resolveExistingRealpathSync(target, realpathFn = realpathSync) {
	if (isWindowsDeviceNamespace(target)) return void 0;
	const api = pathApiFor(target);
	let current = api.resolve(target);
	const missing = [];
	while (true) try {
		const real = realpathFn(current);
		return missing.length === 0 ? real : api.join(real, ...missing);
	} catch (error) {
		const code = error.code;
		if (code !== "ENOENT" && code !== "ENOTDIR") return void 0;
		const nextParent = api.dirname(current);
		if (nextParent === current) return api.resolve(target);
		missing.unshift(api.basename(current));
		current = nextParent;
	}
}
/**
* 判断一个路径的分级。
*
* @param absPath 待判定路径（会被规范化）。
* @param env 分类事实。
*/
function classifyPath(absPath, env) {
	if (isWindowsDeviceNamespace(absPath)) return "protected";
	const target = normalize(process.platform === "win32" || isWindowsPathSyntax(absPath) ? stripNtfsAds(stripWindowsPrefix(absPath)) : absPath);
	const home = normalize(env.home);
	const dshHome = normalize(env.dshHome ?? joinLike(env.home, ".dsh"));
	const safeZone = normalize(env.safeZoneDir ?? joinLike(env.dshHome ?? joinLike(env.home, ".dsh"), ".dsh-safe-delete"));
	if (isUnder$1(target, safeZone) || isUnder$1(safeZone, target)) return "protected";
	if (env.installDir !== void 0 && env.installDir !== "") {
		if (isUnder$1(target, env.installDir)) return "protected";
		if (isUnder$1(env.installDir, target)) return "protected";
	}
	if (isUnder$1(dshHome, target)) return "protected";
	if (hasNodeModulesSegment(target)) return "protected";
	if (isUnder$1(target, normalize(env.tmpdir ?? os.tmpdir()))) return "free";
	if (isUnder$1(target, joinLike(dshHome, "profiles"))) {
		const api = pathApiFor(target);
		const base = api.basename(target);
		const parent = api.basename(api.dirname(target));
		if (PROTECTED_PROFILE_FILES.includes(base)) return "protected";
		if (parent === "profiles") return "confirm";
	}
	if (isUnder$1(target, dshHome)) {
		const base = pathApiFor(target).basename(target);
		if (PROTECTED_HOME_FILES.includes(base)) return "protected";
		return "confirm";
	}
	if (isUnder$1(target, home)) return "confirm";
	return "free";
}
/**
* 该分级是否需要在界面里获得用户授权。
*
* 用户已明确：只有危险路径弹卡，普通工作区文件直接进安全区不打扰。
*/
function requiresApproval(classification) {
	return classification === "confirm" || classification === "protected";
}
//#endregion
//#region src/index-lock.ts
/**
* 跨进程索引锁 —— 让主进程和清理 worker 不再互相覆盖索引。
*
* ## 问题（2026-10-30 复审 P1-03）
*
* `store.ts` 里的 `indexQueue` 只是一条 **Promise 链**，只能串行化**同一进程内**
* 的操作。而清理现在跑在独立子进程里：
*
* ```
* 主进程  ── 读索引 [] ──┐
* worker  ── 读索引 [] ──┤  两者都读到空
* 主进程  ── 写 [A] ─────┤
* worker  ── 写 [B] ─────┘  主进程的 A 被覆盖掉
* ```
*
* 隔离实验证实了这个交错：最终索引只剩 `[B]`，A 的更新丢失。
*
* ## 做法：文件锁 + 进程内队列
*
* - **进程内**仍用 Promise 链（快，无系统调用）；
* - **跨进程**用 `<stateDir>/index.lock`，`wx` 独占创建；
* - 拿不到锁就短暂重试（几毫秒级退避），而不是无限等待；
* - 过期且持有者已死 → 明确失败并给人工恢复办法，**不自动接管**。
*
* 锁只在**读-改-写**期间持有，几毫秒；不做长任务持有。
*
* ## 为什么不用操作系统级锁
*
* Node 没有跨平台的 `flock`。Unix 有 `fcntl`，Windows 走 `LockFileEx`，
* 都要原生模块 —— 而本插件的硬约束是零运行时依赖。
* 「`wx` 创建 + pid + 过期」是这个约束下最接近正确的做法，且已有测试覆盖。
*
* @module dsh-safe-delete/index-lock
*/
/** 锁文件名。 */
const LOCK_FILE = "index.lock";
/** 锁多久算过期（毫秒）。索引操作只该占几毫秒，这里给足余量。 */
const STALE_MS = 3e4;
/** 拿锁的最长等待（毫秒）。超时就让调用方失败，而不是无限等。 */
const ACQUIRE_TIMEOUT_MS = 1e4;
/** 每次重试的退避（毫秒）。 */
const RETRY_MS = 5;
/** 释放锁的最大尝试次数与初始退避（毫秒）。 */
const RELEASE_ATTEMPTS = 5;
const RELEASE_BACKOFF_MS = 10;
/** job 已成功完成，但锁释放失败；调用方不得据此回滚已提交的数据。 */
var IndexLockReleaseError = class extends Error {
	code = "INDEX_LOCK_RELEASE_AFTER_COMMIT";
	constructor(file, cause) {
		super(`the index operation was committed but the index lock at ${file} could not be released: ${cause instanceof Error ? cause.message : String(cause)}. Do not roll back the committed data. Make sure no index writer is running, delete the lock file, and retry.`);
		this.name = "IndexLockReleaseError";
	}
};
/** 判断错误是否表示“已提交但锁未释放”。 */
function isIndexLockReleaseError(error) {
	return error instanceof IndexLockReleaseError || error !== null && typeof error === "object" && error.code === "INDEX_LOCK_RELEASE_AFTER_COMMIT";
}
/**
* 进程是否还活着。
*
* @param pid 进程 id。
* @returns 活着返回 true。
*/
function isAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
/**
* 读锁文件。
*
* @param stateDir 安全区目录。
* @returns 持有者信息；不存在或损坏时 null。
*/
function readHolder(stateDir) {
	const file = join(stateDir, LOCK_FILE);
	if (!existsSync(file)) return null;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (typeof parsed.pid !== "number" || typeof parsed.at !== "number") return null;
		return {
			pid: parsed.pid,
			at: parsed.at,
			token: String(parsed.token ?? "")
		};
	} catch {
		return null;
	}
}
/**
* 尝试拿到锁（不等待）。
*
* ## 必须区分 EEXIST 与其他错误
*
* `wx` 在**锁已存在**时抛 `EEXIST` —— 那才是"被别人占用"。
* 而**父目录不存在**时抛 `ENOENT`，那是环境问题，不是争用。
*
* 第一版把任何写入失败都当作"被占用"，于是安全区目录还没创建时
* `moveToSafeZone` 会空等到 10 秒超时。实测：单次删除卡 3 秒以上、
* 5 个并发全部失败。
*
* @param stateDir 安全区目录。
* @param token 本次的 owner token。
* @param onStale 检测到"过期但持有者已死"时收到原因说明（本轮**不接管**）。
* @returns 拿到返回 true。
*/
function tryOnce(stateDir, token, onStale) {
	try {
		mkdirSync(stateDir, { recursive: true });
	} catch {}
	const file = join(stateDir, LOCK_FILE);
	const payload = JSON.stringify({
		pid: process.pid,
		at: Date.now(),
		token
	});
	try {
		writeFileSync(file, payload, { flag: "wx" });
		return true;
	} catch (error) {
		if (error.code !== "EEXIST") throw new Error(`cannot create the index lock at ${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const holder = readHolder(stateDir);
	if (holder === null) return false;
	const age = Date.now() - holder.at;
	const alive = isAlive(holder.pid);
	if (age > STALE_MS && !alive) {
		onStale?.(`the index lock is held by a process that is no longer running (pid ${String(holder.pid)}, ${Math.round(age / 1e3)}s old). Automatic takeover is disabled because it cannot be proven safe: a taker can move a live lock away, leaving the path empty for a third process, and index updates are then lost. To clear it, make sure no DSH process is running, then delete ${file} and retry.`);
		return false;
	}
	return false;
}
/**
* 释放锁（只释放自己持有的）。
*
* @param stateDir 安全区目录。
* @param token 拿锁时用的 token。
*/
function release(stateDir, token) {
	const file = join(stateDir, LOCK_FILE);
	let lastError;
	for (let attempt = 0; attempt < RELEASE_ATTEMPTS; attempt += 1) {
		const holder = readHolder(stateDir);
		if (holder === null || holder.token !== token) return;
		try {
			rmSync(file, { force: true });
			return;
		} catch (error) {
			lastError = error;
			const code = error.code;
			if (code !== "EBUSY" && code !== "EPERM") break;
			if (attempt + 1 < RELEASE_ATTEMPTS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RELEASE_BACKOFF_MS * 2 ** attempt);
		}
	}
	throw new IndexLockReleaseError(file, lastError);
}
/**
* 在跨进程锁内执行一段索引操作。
*
* ## 语义
*
* - 拿到锁 → 执行 `job` → 释放锁；
* - `job` 抛错也一定释放；
* - 超时拿不到锁 → 抛错（让调用方明确失败，而不是静默丢更新）。
*
* @param stateDir 安全区目录。
* @param job 要执行的操作。
* @returns `job` 的结果。
*/
async function withIndexLock(stateDir, job) {
	const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	const deadline = Date.now() + ACQUIRE_TIMEOUT_MS;
	let staleReason;
	for (;;) {
		if (tryOnce(stateDir, token, (reason) => {
			staleReason = reason;
		})) break;
		if (Date.now() >= deadline) {
			const holder = readHolder(stateDir);
			throw new Error(staleReason ?? `cannot acquire the index lock under ${stateDir} after ${ACQUIRE_TIMEOUT_MS} ms` + (holder === null ? "" : `; held by pid ${holder.pid}`) + ". Another process is writing the index. Retry shortly — nothing was changed.");
		}
		await new Promise((r) => setTimeout(r, RETRY_MS));
	}
	let result;
	try {
		result = await job();
	} catch (error) {
		try {
			release(stateDir, token);
		} catch {}
		throw error;
	}
	release(stateDir, token);
	return result;
}
//#endregion
//#region src/store.ts
/**
* 安全区：被删除内容的暂存处，也是本插件唯一会移动用户数据的地方。
*
* 布局：
*   <stateDir>/items/<id>/   被移入的内容
*   <stateDir>/index.json    条目索引
*
* 两条硬约束：
*   1. **移入用 rename**（同卷 O(1)，不复制、不占额外空间）。跨卷时 `rename`
*      抛 `EXDEV`；在 `crossVolumeCopy` 为假（默认）时明确拒绝，绝不静默降级为
*      「复制后删源」那种看起来成功、实则多一份拷贝的行为。
*   2. **唯一允许递归删除的地方是 `destroyEntry`**，且只针对安全区内部路径。
*      除此之外本文件不删任何用户数据。
*/
const INDEX_FILE = "index.json";
const ITEMS_DIR = "items";
/** 保留天数的硬边界。与表单、斜杠命令的取值范围保持一致。 */
const RETENTION_MIN_DAYS = 1;
const RETENTION_MAX_DAYS = 365;
/** 大文件复制回退的单块上限；峰值内存不随文件大小增长。 */
const COPY_CHUNK_BYTES = 1048576;
/** source/entry claim 的等待上限与陈旧判据。 */
const CLAIM_TIMEOUT_MS = 1e4;
const CLAIM_STALE_MS = 3e4;
const CLAIM_RETRY_MS = 10;
/** 进程是否仍活着。 */
function claimOwnerAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
/** 读取 claim；损坏内容无法证明归属，按占用处理。 */
function readStoreClaim(file) {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (!Number.isFinite(parsed.pid) || !Number.isFinite(parsed.at) || typeof parsed.token !== "string") return null;
		return {
			pid: parsed.pid,
			at: parsed.at,
			token: parsed.token
		};
	} catch {
		return null;
	}
}
/**
* 获取一把存储操作 claim（source 或 entry）。
*
* 与 index.lock 分开：重 I/O 不占索引锁，但同一源/条目仍须互斥。只在确认
* 陈旧 owner 已死亡后按 token 校验恢复；活 owner 永不接管。
*/
function storeClaimPath(stateDir, kind, key) {
	const digest = createHash("sha256").update(key).digest("hex");
	return path.join(stateDir, ".claims", `${kind}-${digest}.lock`);
}
/** 获取单个 claim，返回 file/token 供调用方在 finally 释放。 */
async function acquireStoreClaim(stateDir, kind, key) {
	const file = storeClaimPath(stateDir, kind, key);
	const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	const deadline = Date.now() + CLAIM_TIMEOUT_MS;
	for (;;) {
		try {
			writeFileSync(file, JSON.stringify({
				pid: process.pid,
				at: Date.now(),
				token
			}), {
				encoding: "utf8",
				flag: "wx"
			});
			return {
				file,
				token
			};
		} catch (error) {
			if (error.code !== "EEXIST") throw new Error(`cannot create ${kind} claim at ${file}: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (Date.now() >= deadline) {
			const holder = readStoreClaim(file);
			if (holder === null || Date.now() - holder.at <= CLAIM_STALE_MS || claimOwnerAlive(holder.pid)) throw new Error(`the ${kind} is busy under another live operation (claim ${file}); retry after it finishes`);
			const current = readStoreClaim(file);
			if (current?.token !== holder.token || claimOwnerAlive(current.pid)) throw new Error(`the ${kind} claim changed while waiting (${file}); retry after it finishes`);
			try {
				unlinkSync(file);
			} catch (removeError) {
				throw new Error(`cannot recover stale ${kind} claim ${file}: ${String(removeError)}`);
			}
			continue;
		}
		await new Promise((resolve) => setTimeout(resolve, CLAIM_RETRY_MS));
	}
}
/** 只释放仍属于本 token 的 claim。 */
function releaseStoreClaim(claim) {
	try {
		if (readStoreClaim(claim.file)?.token === claim.token) unlinkSync(claim.file);
	} catch {}
}
/** 按稳定顺序获取多个 claim，避免交叉批量互相死锁。 */
async function withStoreClaims(stateDir, kind, keys, job) {
	mkdirSync(path.join(stateDir, ".claims"), { recursive: true });
	const acquired = [];
	try {
		for (const key of [...new Set(keys)].sort()) acquired.push(await acquireStoreClaim(stateDir, kind, key));
		return await job();
	} finally {
		for (const claim of acquired.reverse()) releaseStoreClaim(claim);
	}
}
/** 单个 source/entry 操作的 claim 包装。 */
async function withStoreClaim(stateDir, kind, key, job) {
	return withStoreClaims(stateDir, kind, [key], job);
}
/**
* @internal 非阻塞获取条目级 claim；供后台清理在搬运 items/<id> 到 batches/ 之前使用。
*
* 与 `acquireStoreClaim` 保持同一协议：遇到 EEXIST 且旧 holder 超过 `CLAIM_STALE_MS`
* 且所属进程已死亡时，二次核对 token 后回收旧 claim 并重试一次；区分活占用 (`busy`) 与
* I/O 错误 (`error`)。
*/
function tryAcquireEntryClaim(stateDir, id) {
	try {
		mkdirSync(path.join(stateDir, ".claims"), { recursive: true });
	} catch (error) {
		return {
			status: "error",
			reason: `cannot create claims directory: ${error instanceof Error ? error.message : String(error)}`
		};
	}
	const file = storeClaimPath(stateDir, "entry", id);
	const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	const payload = JSON.stringify({
		pid: process.pid,
		at: Date.now(),
		token
	});
	for (let attempt = 0; attempt < 2; attempt += 1) try {
		writeFileSync(file, payload, {
			encoding: "utf8",
			flag: "wx"
		});
		return {
			status: "acquired",
			release: () => releaseStoreClaim({
				file,
				token
			})
		};
	} catch (error) {
		if (error.code !== "EEXIST") return {
			status: "error",
			reason: `cannot create entry claim at ${file}: ${error instanceof Error ? error.message : String(error)}`
		};
		if (attempt > 0) return { status: "busy" };
		const holder = readStoreClaim(file);
		if (holder === null || Date.now() - holder.at <= CLAIM_STALE_MS || claimOwnerAlive(holder.pid)) return { status: "busy" };
		const current = readStoreClaim(file);
		if (current?.token !== holder.token || claimOwnerAlive(current.pid)) return { status: "busy" };
		try {
			unlinkSync(file);
		} catch (removeError) {
			if (removeError.code === "ENOENT") continue;
			return {
				status: "error",
				reason: `cannot recover stale entry claim ${file}: ${removeError instanceof Error ? removeError.message : String(removeError)}`
			};
		}
	}
	return { status: "busy" };
}
/**
* @internal 清理崩溃 worker 残留的死 owner 条目 claim（供 recoverResidualBatches 使用）。
* 只在确认 holder 所属进程已死亡且 token 匹配时删除，绝不触碰活跃操作持有的 claim。
*/
function releaseDeadEntryClaim(stateDir, id) {
	const file = storeClaimPath(stateDir, "entry", id);
	const holder = readStoreClaim(file);
	if (holder === null || claimOwnerAlive(holder.pid)) return;
	const current = readStoreClaim(file);
	if (current?.token !== holder.token || claimOwnerAlive(current.pid)) return;
	try {
		unlinkSync(file);
	} catch {}
}
/**
* 把保留天数收进安全区间。
*
* ## 为什么在消费处也要钳
*
* 表单（`client/index.tsx`）和斜杠命令（`settings-guide.ts`）都限制 1–365 天，
* 但**配置文件可以手改**。上游的校验不是数据完整性的最后一道关口。
*
* 不钳的后果有两级，都不是「保留更久」那么轻：
*
* 1. **`retentionDays: 0` 或负数** → `expiresAt` 落在过去 → 条目刚删进去就被判定
*    过期，下一轮清理直接进回收站。用户以为有保留期，实际没有。
* 2. **极大值** → `Date.now() + 1e8 * 86400000` 超出 Date 可表示范围，得到
*    `Invalid Date`。而 `expiresAt <= now` 对 `NaN` 恒为 false，于是该条目
*    **永远不会被清理**，且不报任何错。
*
* 两种情况都是静默的。所以钳制放在真正写 `expiresAt` 的地方，而不是只放在入口。
*
* @param days 上游给的天数（可能非法）。
* @returns 落在 `[1, 365]` 内的整数天数。
*/
function clampRetentionDays(days) {
	if (!Number.isFinite(days)) return RETENTION_MIN_DAYS;
	const whole = Math.round(days);
	if (whole < RETENTION_MIN_DAYS) return RETENTION_MIN_DAYS;
	if (whole > RETENTION_MAX_DAYS) return RETENTION_MAX_DAYS;
	return whole;
}
/** 索引路径。 */
function indexPath(stateDir) {
	return path.join(stateDir, INDEX_FILE);
}
/** 条目内容目录。 */
function entryDir(stateDir, id) {
	return path.join(stateDir, ITEMS_DIR, id);
}
/**
* 把内容搬回原处、再收掉刚建的 `items/<id>` 目录。
*
* ## 为什么需要它
*
* `moveToSafeZone` 的顺序是：建目录 → 移动内容（rename）→ 写索引。**第三步失败**
* 时，前两步已经成功：内容真的被移进了 `items/<id>/`，而索引里没有记录指向它。
*
* 此时如果只 `rmdir`（空目录才行）就会失败，目录连同**用户的数据**一起变成孤儿：
* 清理逻辑只遍历索引，所以它既不会被自动清理，也不会出现在 `safe_zone_list` 里
* —— 用户以为文件还在安全区，其实已经"失联"了。
*
* 实测踩到过：一次清理后留下 3 个孤儿目录，`safe_zone_status` 报 87 条而磁盘上
* 有 90 个目录。
*
* ## 正确的补救顺序
*
* 1. 先把内容**搬回原路径**（`renameSync` 回去），让用户的数据回到原位；
* 2. 再删掉现在（应当）已空的 `items/<id>`；
* 3. 任何一步失败都**只记录不抛**——不能覆盖原始的索引错误。
*
* 关键取舍：**宁可不删目录，也不能删掉里面的数据**。所以只有确认搬回成功（或
* 目录本来就空）才 `rmdir`；如果搬不回去，目录留着 —— 至少数据还在盘上，
* 用户手动也能捞出来。
*
* @param entryRoot 条目目录。
* @param dest 内容实际落点（`entryRoot/<basename>`）。
* @param target 原始路径。
*/
function rollbackEntry(entryRoot, dest, target) {
	try {
		if (lstatSync(dest, { throwIfNoEntry: false }) !== void 0 && lstatSync(target, { throwIfNoEntry: false }) === void 0) renameSync(dest, target);
	} catch {}
	try {
		rmdirSync(entryRoot);
	} catch {}
}
/**
* 索引写操作的串行队列（进程内）+ 跨进程文件锁。
*
* ## 为什么需要
*
* `moveToSafeZone` / `destroyEntry` / `restoreFromSafeZone` 都是
* 「读索引 → 改 → 写回」。DSH 的并发工具调用可达 50，两个并发的删除会读到同一份
* 旧数组，后写者把它整个覆盖回去 —— 前一条从索引里消失，但内容还留在
* `items/<id>/` 盘上。后果是**列表看不见、清理永远轮不到**（prune 只扫索引），
* 属于静默的磁盘泄漏。
*
* ## 为什么光有 Promise 链不够（2026-10-30 复审 P1-03）
*
* 这条 Promise 链只能串行化**同一进程内**的操作。清理现在跑在独立子进程里，
* 于是出现真正的跨进程交错：
*
* ```
* 主进程  ── 读索引 [] ──┐
* worker  ── 读索引 [] ──┤  两者都读到空
* 主进程  ── 写 [A] ─────┤
* worker  ── 写 [B] ─────┘  主进程的 A 被覆盖，从索引消失
* ```
*
* ## 两级保护，但**不能嵌套**
*
* - **进程内**：Promise 链，零系统调用，覆盖 DSH 的 50 路并发；
* - **跨进程**：`index.lock` 文件锁（见 `index-lock.ts`），覆盖 worker 与主进程。
*
* 关键是这两级**不能嵌套**。第一版把 `withIndexLock` 写在了 `serialized` 的
* 占位里、让队列回调自己去抢锁，于是链条上第二个操作开始执行时、第一个
* 还持有文件锁 —— 它等自己，永远等不到。实测「并发 5 次 moveToSafeZone」
* 全部超时失败。
*
* 现在的顺序是：**先在本地队列排队，轮到自己时才抢文件锁**。这样任何一刻
* 只有一个本进程的请求在等锁，不会自等。
*/
let indexQueue = Promise.resolve();
/**
* 把一次索引操作排进队列，再在跨进程锁内执行。
*
* ## 顺序为什么是"先排队、后抢锁"
*
* 同一进程的并发请求先在 `indexQueue` 上排队，**轮到它时**才去抢文件锁。
* 这样任何一刻只有一个本进程的请求在等锁，不会出现"链上一个持有锁、
* 链上另一个已经进了锁函数在等"的自等 —— 第一版正是那样写的，
* 实测「并发 5 次 moveToSafeZone」全部超时失败。
*
* @param stateDir 安全区根目录。
* @param job 要串行执行的操作。
* @returns 该操作的结果。
*/
function serialized(stateDir, job) {
	const run = indexQueue.then(() => withIndexLock(stateDir, job), () => withIndexLock(stateDir, job));
	indexQueue = run.then(() => void 0, () => void 0);
	return run;
}
/**
* 读索引，区分三种状态。
*
* ## 为什么不能"坏了就当空"
*
* 早期实现里解析失败直接 `return []`，后果是灾难性的：
*
*   1. 用户的安全区里有 100 个条目，索引因为断电/杀进程/同步软件写坏了；
*   2. 用户再删一个文件 → `moveToSafeZone` 拿到的 `entries` 是 `[]`；
*   3. `entries.push(newEntry)` 然后 `writeIndex` —— **原索引被整个覆盖**；
*   4. 那 100 个条目的内容还在 `items/` 里，但索引没了：
*      列表看不到、恢复拿不回来、定期清理也不会再处理它们。
*
* 也就是说"索引坏"这个本来只影响可读性的故障，被放大成了"永久丢失可恢复性"。
* 对这个插件的核心承诺来说，这是最不能接受的方向。
*
* 所以：**只有"文件确实不存在"才允许当作空索引**。其余一律 fail-closed，
* 让调用方拒绝这次操作，把损坏的原文件留在原地等人处理。
*
* @param stateDir 安全区根目录。
* @returns 三态读取结果。
*/
async function readIndex(stateDir) {
	const file = indexPath(stateDir);
	if (!existsSync(file)) return { kind: "missing" };
	let raw;
	try {
		raw = readFileSync(file, "utf8");
	} catch (error) {
		return {
			kind: "corrupt",
			reason: `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`
		};
	}
	if (raw.trim() === "") return {
		kind: "corrupt",
		reason: `index file is empty: ${file}`
	};
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return {
			kind: "corrupt",
			reason: `index file is not valid JSON (${error instanceof Error ? error.message : String(error)})`
		};
	}
	if (!Array.isArray(parsed)) return {
		kind: "corrupt",
		reason: `index file is not a JSON array: ${file}`
	};
	const entries = [];
	const seen = /* @__PURE__ */ new Set();
	for (const item of parsed) {
		const e = item;
		if (e === null || e === void 0 || typeof e !== "object" || Array.isArray(e)) return {
			kind: "corrupt",
			reason: `index entry is not an object: ${JSON.stringify(item)?.slice(0, 120) ?? String(item)}`
		};
		if (typeof e.id !== "string" || e.id === "" || typeof e.originalPath !== "string") return {
			kind: "corrupt",
			reason: `index entry missing id/originalPath: ${JSON.stringify(item).slice(0, 120)}`
		};
		if (!isValidEntryId(e.id)) return {
			kind: "corrupt",
			reason: `index entry has an illegal id: ${JSON.stringify(e.id)}`
		};
		if (seen.has(e.id)) return {
			kind: "corrupt",
			reason: `duplicate id in index: ${e.id}`
		};
		if (!Number.isFinite(e.movedAt) || !Number.isFinite(e.expiresAt)) return {
			kind: "corrupt",
			reason: `index entry has a non-finite timestamp: ${JSON.stringify({
				id: e.id,
				movedAt: e.movedAt,
				expiresAt: e.expiresAt
			})}`
		};
		if (!Number.isFinite(e.bytes) || e.bytes < 0) return {
			kind: "corrupt",
			reason: `index entry has an invalid bytes value: ${JSON.stringify(e.bytes)}`
		};
		if (!Number.isFinite(e.fileCount) || e.fileCount < 0) return {
			kind: "corrupt",
			reason: `index entry has an invalid fileCount value: ${JSON.stringify(e.fileCount)}`
		};
		seen.add(e.id);
		entries.push(item);
	}
	return {
		kind: "ok",
		entries
	};
}
/**
* 读索引并保证"可安全写入"：不存在时给空数组，损坏时**抛错**。
*
* 所有"要写索引"的路径都走这个；纯读路径（列表、状态）用 `readIndexForRead`。
*
* @param stateDir 安全区根目录。
* @returns 索引条目（不存在时为空数组）。
*/
async function readIndexForWrite(stateDir) {
	const read = await readIndex(stateDir);
	if (read.kind === "corrupt") throw new Error(`refusing to modify the safe zone: its index is corrupt and rewriting it would lose the existing entries. Reason: ${read.reason}. The file has been left untouched — repair or move it away, then retry.`);
	return read.kind === "missing" ? [] : read.entries;
}
/**
* 读索引用于**只读**展示：损坏时返回空数组并在 reason 里说明。
*
* 为什么读路径可以宽容：看列表不该因为索引坏了就整个报错。但必须让调用方
* 能把"真的空"和"读不出来"区分开，所以一并返回原因。
*
* @param stateDir 安全区根目录。
* @returns 条目与（可能的）损坏原因。
*/
async function readIndexForRead(stateDir) {
	const read = await readIndex(stateDir);
	if (read.kind === "corrupt") return {
		entries: [],
		corrupt: read.reason
	};
	return { entries: read.kind === "missing" ? [] : read.entries };
}
/**
* 原子写索引：先写临时文件再 rename，避免中途崩溃留下半个 JSON。
*/
async function writeIndex(stateDir, entries) {
	mkdirSync(stateDir, { recursive: true });
	const file = indexPath(stateDir);
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
	renameSync(tmp, file);
}
/**
* 按谓词过滤索引并写回，**过滤的是锁内重读到的最新索引**。
*
* ## 为什么不接受调用方的快照
*
* 第一版签名是 `writeIndexFiltered(stateDir, current, keep)` —— 写调用方传入的
* 快照。那会引入一个「丢失更新」竞态：
*
*   ```
*   1. pruneNow 读快照 [A,B,C]        ← 不在锁内
*   2. 逐条处理内容（回收站调用可达秒级）
*      ← 窗口期：并发 moveToSafeZone 写入了 D
*   3. 持锁写回 snapshot.filter(...)  ← D 被整个覆盖掉
*   ```
*
* 结果：D 的内容留在 `items/` 里、索引里没有记录 —— 列表、还原、清理全都看不见
* 它。实测复现：3 条过期 + 1 条并发移入 → prune 后索引 0 条、磁盘 4 个目录，
* **4 个孤儿**。
*
* 旧的逐条 `destroyEntry` 实现每条都在锁内重读索引、只按 id 删自己，天然没有
* 这个窗口 —— 批量重构把那条安全性丢了。
*
* ## 现在的做法
*
* 在串行块内 `readIndex()` 拿**当前**索引，再按谓词过滤。谓词是「这些 id 该消失」，
* 对任何时刻的索引都成立，所以不受交错影响。代价是多一次读（5000 条约 7 ms），
* 换来的是不可能丢更新。
*
* @param stateDir 安全区根目录。
* @param keep 保留谓词；返回 false 的条目会被移除。对**最新**索引求值。
*/
async function writeIndexFiltered(stateDir, keep) {
	return serialized(stateDir, async () => {
		await writeIndex(stateDir, (await readIndexForWrite(stateDir)).filter(keep));
	});
}
/** 生成一个可读且不冲突的 id。 */
function makeId(now) {
	const d = new Date(now);
	const pad = (n, width = 2) => String(n).padStart(width, "0");
	return `${`${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`}-${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}`;
}
/**
* 合法条目 ID 的形态。
*
* ## 为什么是白名单而不是黑名单（2026-10-30 复审 SD-N01，P0）
*
* 第一版拒绝 `/`、`\`、`..`、NUL —— 看起来够了，**但漏掉了单个 `.`**。
* 而 `path.join(dir, '.')` 会被规范化成 `dir` 本身，于是 `id: '.'` 的条目
* 指向了整个 `items/` 根目录。
*
* 黑名单天生会漏：`.`、`..`、`...`、Windows 保留名（`CON`/`NUL`/`AUX`）、
* 尾随空格与点（Windows 会静默去掉）、大小写变体、Unicode 归一化……
* 与其枚举"不允许什么"，不如只接受"我们自己会生成什么"。
*
* ## 形态
*
* `makeId()` 生成 `${YYYYMMDD}-${HHMMSS}-${base36}`，例如
* `20261030-120000-abcdef`。
*
* 后缀允许 4–16 位、含 `-` 和 `_`，以兼容：
*   - 手工构造的测试 ID（`20261022-000000-testid`）；
*   - 早期版本可能用过的稍长后缀。
*
* 这些都是**字母数字**，不含路径分隔符、点、空格 —— 所以即使放宽长度，
* `.`、`..`、`/`、`\` 仍然进不来。白名单守住的是**字符集**，长度只是实用范围。
*/
const ENTRY_ID = /^\d{8}-\d{6}-[a-z0-9][a-z0-9_-]{2,30}$/i;
/**
* 校验条目 ID 是否合法。
*
* 除了正则，还额外拒绝 Windows 保留名与尾随空格/点 —— 正则已经挡住了它们，
* 这里是第二道防线：即使正则将来被放宽，这些形态仍然进不来。
*
* @param id 待校验的 ID。
* @returns 合法返回 true。
*/
function isValidEntryId(id) {
	if (!ENTRY_ID.test(id)) return false;
	if (/[\s/\\]/.test(id)) return false;
	return true;
}
/**
* `child` 是否在 `parent` **之内**（**不含** `parent` 本身）。
*
* ## 为什么排除"等于自己"（2026-10-30 复审 SD-N01，P0）
*
* 第一版 `if (c === p) return true`。那在"检查某路径是否在目录树内"的场景
* 里是合理的，但**在删除判定里是灾难**：
*
* `destroyEntry` 用它确认"要销毁的目录在 items/ 之下"。当 `id` 恰好让
* `entryDir` 等于 `items/` 本身时（`id='.'`），这个 `true` 就放行了
* "把整个 items/ 当作一个条目删掉"。
*
* 判定"可以删除这个子项"时，**父目录本身永远不是合法的子项**。
* 确实需要"包含自己"的判断（例如列目录）应当用另一个函数，不要共用。
*
* @param child 子路径。
* @param parent 父路径。
* @returns 严格在内部返回 true；相等或在外返回 false。
*/
function isStrictlyUnder(child, parent) {
	const c = normalize(child);
	const p = normalize(parent);
	if (c === p) return false;
	const prefix = p.endsWith(path.sep) ? p : p + path.sep;
	return c.startsWith(prefix);
}
/**
* `child` 是否在 `parent` 之内（**含** `parent` 本身）。
*
* 只用于"列目录 / 定位"这类只读场景。**删除判定必须用 `isStrictlyUnder`。**
*
* @param child 子路径。
* @param parent 父路径。
* @returns 在内部或相等返回 true。
*/
function isUnder(child, parent) {
	const c = normalize(child);
	const p = normalize(parent);
	if (c === p) return true;
	const prefix = p.endsWith(path.sep) ? p : p + path.sep;
	return c.startsWith(prefix);
}
/**
* 把内容搬进安全区并返回索引条目，**但不写索引**。
*
* 抽出来的目的：批量删除时一批只写一次索引。逐条写时每一条都要重写整个
* `index.json`（删第 N 条时文件已有 N-1 条），总成本 O(N²) —— 1000 个文件
* 实测在数秒级（4–6 秒，随索引大小与磁盘而异）。合并后同一批只要约 0.4 秒。
*
* ## 调用方的责任
*
* 拿到返回值后**必须**把它并进索引（`moveToSafeZone` 或 `moveManyToSafeZone`
* 都会做）。如果调用方忘了，就会出现「磁盘上有内容、索引里没记录」的孤儿 ——
* 清理逻辑只遍历索引，那些目录永远清不掉。
*
* @param stateDir 安全区根目录。
* @param absPath 要移入的路径。
* @param opts 保留期与跨卷策略。
* @returns 索引条目。
*/
async function stageInto(stateDir, absPath, opts) {
	const target = path.resolve(absPath);
	if (isUnder(stateDir, target) || isUnder(target, stateDir)) throw new Error(`refusing to move the safe zone itself (${target}) into the safe zone`);
	const now = opts.now ?? Date.now();
	const description = opts.description ?? describeTarget(target);
	if (!description.exists) throw new Error(`not found: ${target}`);
	const id = makeId(now);
	const entryRoot = entryDir(stateDir, id);
	const dest = path.join(entryRoot, path.basename(target));
	mkdirSync(path.dirname(entryRoot), { recursive: true });
	try {
		mkdirSync(entryRoot);
	} catch (error) {
		if (error.code === "EEXIST") {
			const collision = /* @__PURE__ */ new Error(`duplicate entry id: ${id} — refusing to overwrite an existing entry`);
			collision.code = "ENTRY_ID_COLLISION";
			throw collision;
		}
		throw error;
	}
	let crossVolume = false;
	try {
		renameSync(target, dest);
	} catch (error) {
		if (error.code !== "EXDEV") {
			rollbackEntry(entryRoot, dest, target);
			throw error;
		}
		if (opts.crossVolumeCopy !== true) {
			rollbackEntry(entryRoot, dest, target);
			throw new Error(`cannot move "${target}" into the safe zone: they are on different volumes. Move the safe zone to the same volume, or enable crossVolumeCopy to copy instead.`);
		}
		crossVolume = true;
		try {
			cpSync(target, dest, {
				recursive: true,
				preserveTimestamps: true
			});
		} catch (error) {
			try {
				rmSync(entryRoot, {
					recursive: true,
					force: true
				});
			} catch {}
			throw error;
		}
	}
	return {
		id,
		originalPath: target,
		movedAt: now,
		expiresAt: now + clampRetentionDays(opts.retentionDays) * 24 * 60 * 60 * 1e3,
		bytes: description.bytes,
		fileCount: description.fileCount,
		isDirectory: description.isDirectory,
		crossVolume,
		...opts.reason !== void 0 && opts.reason !== "" ? { reason: opts.reason } : {}
	};
}
/** 回滚一个已暂存但未能写入索引的条目。 */
function rollbackStagedEntry(stateDir, entry) {
	const root = entryDir(stateDir, entry.id);
	if (entry.crossVolume) {
		try {
			rmSync(root, {
				recursive: true,
				force: true
			});
		} catch {}
		return;
	}
	rollbackEntry(root, path.join(root, path.basename(entry.originalPath)), entry.originalPath);
}
/**
* 只在短暂的索引锁内提交已暂存条目。
*
* 重读最新索引，避免锁外准备期间覆盖其他进程的新增/删除；写入失败则把本批
* 内容原路回滚。跨卷源文件由调用方在提交成功后删除。
*/
async function commitStagedEntries(stateDir, staged) {
	if (staged.length === 0) return;
	try {
		await serialized(stateDir, async () => {
			const fresh = await readIndexForWrite(stateDir);
			const ids = new Set(fresh.map((entry) => entry.id));
			const collision = staged.find((entry) => ids.has(entry.id));
			if (collision !== void 0) throw new Error(`safe-zone entry id ${collision.id} appeared in the index while staging`);
			fresh.push(...staged);
			await writeIndex(stateDir, fresh);
		});
	} catch (error) {
		if (!isIndexLockReleaseError(error)) for (const entry of staged) rollbackStagedEntry(stateDir, entry);
		throw error;
	}
}
/** 以有界重试分配唯一 id；单条与批量入口共用同一套碰撞语义。 */
async function stageWithRetry(stateDir, absPath, opts) {
	let lastError;
	for (let attempt = 0; attempt < 5; attempt += 1) try {
		return await stageInto(stateDir, absPath, opts);
	} catch (error) {
		if (error.code !== "ENTRY_ID_COLLISION") throw error;
		lastError = error;
	}
	throw new Error(`could not allocate a unique safe-zone id after 5 attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}
/**
* 把一个路径移入安全区。
*
* @param stateDir 安全区根目录。
* @param absPath 要移入的绝对路径。
* @param opts 保留期与跨卷策略。
* @returns 新条目。
*/
async function moveToSafeZone(stateDir, absPath, opts) {
	const target = path.resolve(absPath);
	return withStoreClaim(stateDir, "source", normalize(target), async () => {
		await readIndexForWrite(stateDir);
		const entry = await stageWithRetry(stateDir, target, opts);
		await commitStagedEntries(stateDir, [entry]);
		if (entry.crossVolume) rmSync(entry.originalPath, {
			recursive: true,
			force: true
		});
		return entry;
	});
}
/**
* 批量移入：所有成功项**只在最后写一次索引**。
*
* ## 为什么
*
* `moveToSafeZone` 每调用一次就重写整个 `index.json`。删 1000 个文件时索引会
* 从 0 涨到 1000 条，累计重写量是 O(N²)，实测在数秒级（4–6 秒）。这里改成一次。
*
* ## 失败语义没变
*
* - 单条失败只影响那一条，其余照常；
* - 有失败时仍然把**成功的那些**写进索引（否则它们的磁盘内容就成了孤儿）；
* - 一条都没成功就不写索引（避免无意义的空写）。
*
* ## 与 `moveToSafeZone` 的关系
*
* 两者共用 `stageInto`，所以分级判定、回滚、跨卷策略完全一致 —— 这里只是把
* 「写索引」这一步提到了循环外面。
*
* @param stateDir 安全区根目录。
* @param absPaths 要移入的路径列表。
* @param opts 保留期与跨卷策略。
* @returns 每条的结果（成功带条目，失败带原因）。
*/
async function moveManyToSafeZone(stateDir, absPaths, opts) {
	const targets = absPaths.map((item) => path.resolve(item));
	return withStoreClaims(stateDir, "source", targets.map(normalize), async () => {
		await readIndexForWrite(stateDir);
		const results = [];
		const staged = [];
		for (let index = 0; index < targets.length; index += 1) {
			const target = targets[index];
			try {
				const entry = await stageWithRetry(stateDir, target, opts);
				staged.push(entry);
				results.push({
					path: absPaths[index],
					entry
				});
			} catch (error) {
				results.push({
					path: absPaths[index],
					error: error instanceof Error ? error.message : String(error)
				});
			}
		}
		await commitStagedEntries(stateDir, staged);
		for (const entry of staged) if (entry.crossVolume) rmSync(entry.originalPath, {
			recursive: true,
			force: true
		});
		return results;
	});
}
/** 列出安全区条目（按移入时间升序）。 */
async function listSafeZone(stateDir) {
	const { entries } = await readIndexForRead(stateDir);
	return [...entries].sort((a, b) => a.movedAt - b.movedAt);
}
/**
* 列出条目，并把索引损坏的原因一并带出。
*
* 工具侧用这个：`safe_zone_list` 应当告诉用户"索引读不出来"，而不是
* 显示一个空列表让人以为安全区是空的。
*
* @param stateDir 安全区根目录。
* @returns 条目与（可能的）损坏原因。
*/
async function listSafeZoneDetailed(stateDir) {
	const { entries, corrupt } = await readIndexForRead(stateDir);
	const sorted = [...entries].sort((a, b) => a.movedAt - b.movedAt);
	return corrupt === void 0 ? { entries: sorted } : {
		entries: sorted,
		corrupt
	};
}
/**
* 列出条目，**但不排序**。
*
* ## 什么时候用
*
* 调用方只需要计数、求和、或扫描求最值时 —— 排序是白花的钱。
*
* 2026-10-30 复审 P2-05 实测（3 万条索引）：解析 575 ms、排序 324 ms。
* 解析不可避免（索引是 JSON 数组），排序可以省。
*
* **不要把它用在需要"最早一条在最前"的地方** —— 那正是排序的意义，
* 传给 `safe_zone_list` 会让输出顺序变得不可预测。
*
* @param stateDir 安全区根目录。
* @returns 条目（索引原序）与（可能的）损坏原因。
*/
async function listSafeZoneUnordered(stateDir) {
	const { entries, corrupt } = await readIndexForRead(stateDir);
	return corrupt === void 0 ? { entries } : {
		entries,
		corrupt
	};
}
/**
* 通过已持有的目标 fd 分块复制文件，并保留权限与时间戳。
*
* 源 fd 只在复制期间打开；任何读写或元数据错误都会上抛，调用方因此不会
* 删除安全区里的完整源。固定块大小避免大文件还原把整个文件读进内存。
*/
/** 关闭 fd；只有“已经关闭”的 EBADF 可忽略，其它错误必须传播。 */
function closeFileDescriptor(fd) {
	try {
		closeSync(fd);
	} catch (error) {
		if (error.code !== "EBADF") throw error;
	}
}
function copyFileChunked(source, destinationFd) {
	const sourceFd = openSync(source, "r");
	try {
		const sourceStat = fstatSync(sourceFd);
		const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
		let offset = 0;
		for (;;) {
			const read = readSync(sourceFd, buffer, 0, buffer.length, offset);
			if (read === 0) break;
			let written = 0;
			while (written < read) {
				const count = writeSync(destinationFd, buffer, written, read - written, offset + written);
				if (count <= 0) throw new Error(`short write while restoring ${source}: ${offset + written} bytes copied, then no progress`);
				written += count;
			}
			offset += read;
		}
		futimesSync(destinationFd, sourceStat.atime, sourceStat.mtime);
		fchmodSync(destinationFd, sourceStat.mode & 4095);
	} finally {
		closeFileDescriptor(sourceFd);
	}
}
/**
* 把一个目录的内容以 **no-overwrite** 语义搬进已存在的目标目录。
*
* ## 为什么不用 `cpSync` / `renameSync`
*
* - `cpSync(src, dst, {recursive:true})` 在目标已有同名文件时**直接覆盖**
*   （`force` 默认 true）。隔离实验证实竞争者的内容被我们的覆盖。
*   它没有可靠的 no-overwrite 选项。
* - `renameSync` 在 POSIX 上能覆盖空目录、Windows 上拒绝非空目录 ——
*   行为不一致，且"先 rmdir 释放再 rename"会开一个窗口。
*
* ## 现在的做法
*
* 逐项递归，每个节点都用**原子 no-replace** 原语：
*   - 目录：`mkdirSync`（EEXIST 即冲突）；
*   - 文件：`linkSync`（EEXIST 即冲突），不可用时回退到 `open(wx)` + 写入。
*
* 遇到任何冲突就整体放弃（抛 `claim-polluted`），由调用方换下一个候选。
* **已经搬进去的部分留在原地** —— 它们是我们自己的内容，且都在一个
* 由我们独占创建的空目录里，不会与用户数据混淆。
*
* ## 为什么源只在全部成功后删除
*
* 中途失败时源仍完整。已复制的那部分只是同一份数据的副本 ——
* 不删源是保守且正确的。
*
* ## 链接必须原样重建，绝不进入（2026-11-01 第二轮审查 RV-01）
*
* 第一版用 `statSync(from).isDirectory()` 判类型。`stat` **跟随链接**，于是：
*
* ```
* pkg/
*   inside.txt
*   linkdir -> C:\external      ← junction
* ```
*
* `linkdir` 被当成普通目录 → `mkdirSync(to)` 建出**真目录** → 递归把
* `C:\external` 的内容**搬进来**。实测后果：
*
* - 恢复后的 `linkdir` 从 junction 变成普通目录（链接语义丢失）；
* - `external/outside-sub` 整棵**从外部原位置消失**，内容出现在恢复结果下。
*
* 这不是"多复制一份" —— 它改动了**用户目录树之外**的东西。
*
* 现在：先用 `lstatSync` 判是否链接，是链接就 `readlinkSync` 拿目标、
* 用 `symlinkSync` 原样重建（`junction` 类型在 Windows 上保留），
* **不进入目标**。断链/循环链接也照样重建 —— 链接本来就可能是断的，
* 重建它比"跟随进去"安全得多。
*
* @param source 源目录。
* @param target 已由我们 `mkdir` 创建的空目标目录。
* @param keepSource 保留源（递归层传 true；顶层提交时用默认 false）。
*/
function mergeDirectoryNoOverwrite(source, target, keepSource = false) {
	let names;
	try {
		names = readdirSync(source);
	} catch (error) {
		throw new Error(`cannot read the directory being restored: ${error instanceof Error ? error.message : String(error)}`);
	}
	for (const name of names) {
		const from = path.join(source, name);
		const to = path.join(target, name);
		let lst;
		try {
			lst = lstatSync(from);
		} catch (error) {
			throw new Error(`cannot lstat ${from} while restoring: ${String(error)}`);
		}
		if (lst.isSymbolicLink()) {
			let linkTarget;
			try {
				linkTarget = readlinkSync(from);
			} catch (error) {
				throw new Error(`cannot read the link ${from} while restoring: ${String(error)}`);
			}
			const linkKind = (() => {
				if (process.platform !== "win32") return "file";
				try {
					return statSync(from).isDirectory() ? "junction" : "file";
				} catch {
					return "junction";
				}
			})();
			try {
				symlinkSync(linkTarget, to, linkKind);
				continue;
			} catch (error) {
				const code = error.code;
				if (code === "EEXIST") throw new Error("claim-polluted");
				if (process.platform === "win32" && (code === "EPERM" || code === "EINVAL")) {
					const fallback = linkKind === "junction" ? "file" : "junction";
					try {
						symlinkSync(linkTarget, to, fallback);
						continue;
					} catch (retryError) {
						if (retryError.code === "EEXIST") throw new Error("claim-polluted");
						throw new Error(`cannot recreate the link ${to} (tried ${linkKind} and ${fallback}): ${String(retryError)}`);
					}
				}
				throw new Error(`cannot recreate the link ${to}: ${String(error)}`);
			}
		}
		let isDirectory;
		try {
			isDirectory = lst.isDirectory();
		} catch {
			throw new Error(`cannot stat ${from} while restoring`);
		}
		if (isDirectory) {
			try {
				mkdirSync(to);
			} catch (error) {
				if (error.code === "EEXIST") throw new Error("claim-polluted");
				throw error;
			}
			mergeDirectoryNoOverwrite(from, to, true);
			continue;
		}
		try {
			linkSync(from, to);
			continue;
		} catch (error) {
			const code = error.code;
			if (code === "EEXIST") throw new Error("claim-polluted");
			if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS") throw error;
		}
		let fd;
		try {
			fd = openSync(to, "wx");
		} catch (error) {
			if (error.code === "EEXIST") throw new Error("claim-polluted");
			throw error;
		}
		try {
			copyFileChunked(from, fd);
		} finally {
			closeFileDescriptor(fd);
		}
	}
	if (!keepSource) rmSync(source, {
		recursive: true,
		force: true
	});
}
/**
* 判断重建一个链接该用什么类型。
*
* ## Windows 的类型陷阱（本轮实测）
*
* - `'junction'`：**不要求**目标存在 → 断链只能用它重建；
* - `'file'`：要求目标存在，否则 `EPERM`。
*
* 所以：能 `stat` 到 → 按目标是目录还是文件选；`stat` 失败（断链）→ junction。
*
* POSIX 上类型参数无意义，统一返回 `'file'`（Node 只在 Windows 解释它）。
*
* @param linkPath 链接本身（`stat` 会跟随到目标）。
* @returns 传给 `symlinkSync` 的类型。
*/
function linkTypeOf(linkPath) {
	if (process.platform !== "win32") return "file";
	try {
		return statSync(linkPath).isDirectory() ? "junction" : "file";
	} catch {
		return "junction";
	}
}
/**
* 把"顶层就是链接"的内容以 no-replace 方式放回原位置。
*
* 与 `placeNoReplace` 的区别：那个处理文件/目录的搬移；链接既不能用
* `linkSync`（硬链接改变语义），也不该跨卷复制目标内容。所以单独一条路径。
*
* @param desired 期望落点。
* @param source 安全区里的源链接。
* @param linkTarget 原链接的目标（原样写回）。
* @param stamp 候选后缀用的时间戳。
* @returns 实际落点。
*/
function placeLinkNoReplace(desired, source, linkTarget, stamp) {
	let lastError;
	for (let i = 0; i < 100; i += 1) {
		const candidate = restoreCandidate(desired, i, stamp);
		try {
			mkdirSync(path.dirname(candidate), { recursive: true });
		} catch (error) {
			lastError = error;
			continue;
		}
		const primary = linkTypeOf(source);
		try {
			symlinkSync(linkTarget, candidate, primary);
		} catch (error) {
			const code = error.code;
			if (code === "EEXIST") continue;
			if (code === "EPERM" || code === "EINVAL") {
				const alt = primary === "junction" ? "file" : "junction";
				try {
					symlinkSync(linkTarget, candidate, alt);
				} catch (retryError) {
					if (retryError.code === "EEXIST") continue;
					throw new Error(`cannot recreate the link ${candidate}: ${String(retryError)}`);
				}
			} else throw new Error(`cannot recreate the link ${candidate}: ${String(error)}`);
		}
		try {
			rmSync(source, { force: true });
		} catch {}
		return candidate;
	}
	throw new Error(`cannot restore the link ${desired}: no free candidate path among 100 attempts` + (lastError === void 0 ? "" : `; last error: ${String(lastError)}`));
}
/**
* 生成候选还原路径。
*
* 第 0 个是用户期望的原路径，之后依次是 `.restored-<时间戳>` 兄弟名。
*
* @param desired 期望路径。
* @param i 序号。
* @param stamp 时间戳（同一轮尝试内固定）。
* @returns 候选路径。
*/
function restoreCandidate(desired, i, stamp) {
	if (i === 0) return desired;
	return `${desired}.restored-${stamp}${i === 1 ? "" : `-${i - 1}`}`;
}
/**
* 把内容放到一个**保证不覆盖**的目标路径。
*
* ## 为什么彻底放弃"占位目录"（2026-10-30 复审 SD-01）
*
* 之前的三段式是：
*
* ```
* mkdirSync(destination)                  ← 占位
* renameSync(source, destination/payload) ← 内容进占位内部
* rmSync(destination, {recursive:true})   ← **递归删掉占位**
* renameSync(temp, destination)           ← 换出
* ```
*
* 第三行有两个独立缺陷，都用隔离实验复现过：
*
* 1. **它删掉别人写进占位目录的东西**。目录一旦出现在用户眼前，用户就可能
*    往里拖文件；`rmSync(recursive)` 会一并删除。
* 2. **删完到换出之间目标路径是空的**。竞态方恰好在这时创建同名项，
*    就会被最后一次 rename 覆盖（POSIX）或让恢复失败（Windows）。
*
* 失败路径更糟：内容已离开 `items/<id>`、停在 `.dsh-tmp-*`，而恢复扫描
* 只查 `items/<id>` —— 唯一副本找不回来。
*
* ## 现在的做法：平台原语做原子 no-replace
*
* - **文件**：`linkSync`（EEXIST 即冲突）+ `unlinkSync` 源；
* - **目录**：`mkdirSync` 抢位 → `rmdirSync` 收掉**空**目录 → `renameSync`。
*   `rmdir` 只能删空目录，若占位期间有人写入它会失败，我们就换候选名 ——
*   绝不递归删别人的内容。
*
* 内容先落到目标**同级**的唯一 staging 名，它不占用任何候选路径，所以每次
* 尝试都是干净的。任何一步失败都不删内容：它要么还在 staging（错误信息给出
* 确切位置），要么已经在候选路径上。
*
* @param stateDir 安全区目录（用于在内容缺失时诊断它是否在批次里）。
* @param id 条目 id（用于 staging 命名）。
* @param source 内容路径。
* @param desired 期望还原到的路径。
* @param onClaimed 测试钩子：在"已用 mkdir 抢到候选路径、尚未收掉它"的
*   **窗口内**调用。生产代码不传。存在的理由见下方目录落位处的注释 ——
*   那是唯一无法用外部时序复现的窗口，没有钩子就只能靠人工审阅来保证。
* @returns 实际使用的路径。
*/
function placeNoReplace(stateDir, id, source, desired, onClaimed) {
	mkdirSync(path.dirname(desired), { recursive: true });
	const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
	let isDir;
	let sourceIsLink = false;
	let sourceLinkTarget = "";
	try {
		const sourceStat = lstatSync(source);
		sourceIsLink = sourceStat.isSymbolicLink();
		if (sourceIsLink) sourceLinkTarget = readlinkSync(source);
		isDir = sourceIsLink ? false : sourceStat.isDirectory();
	} catch {
		throw contentMissingError(stateDir, id);
	}
	if (sourceIsLink) return placeLinkNoReplace(desired, source, sourceLinkTarget, stamp);
	/**
	* 抢一个候选落点。
	*
	* ## 只对**目录**做"抢占"（2026-10-30 复审 SD-N02，P0）
	*
	* 文件路径**不建占位**。第一版对文件先 `open(wx)` 建空壳、再 `rmSync` 删掉、
	* 然后 `linkSync`。中间那一步 `rmSync` 是致命的：
	*
	* ```
	* open(wx)  创建空占位            ← 路径已存在，别人也可以往里写
	* （并发方写入自己的内容）
	* rmSync(candidate)               ← 删掉了并发方的数据
	* linkSync(source, candidate)
	* ```
	*
	* `open(wx)` 只保证"创建时不存在"，**不保证之后内容仍归我们**。
	* 隔离实验证实：并发写入的字节被丢弃。
	*
	* 所以文件改为**直接 link**（原子 no-replace，没有"先建后删"），
	* 目录仍用 `mkdir` 抢占（目录无法用 link，且 `rmdir` 只删空目录，安全）。
	*
	* @param candidate 候选路径。
	* @returns 抢到返回 true（文件路径永远返回 false，由 `fill` 直接尝试）。
	*/
	const claim = (candidate) => {
		if (!isDir) return true;
		try {
			mkdirSync(candidate);
			return true;
		} catch (error) {
			if (error.code === "EEXIST") return false;
			throw error;
		}
	};
	/**
	* 把内容放进候选落点。
	*
	* ## 文件：直接 link，**没有"先建占位再删"**
	*
	* `linkSync(source, candidate)` 在目标已存在时原子返回 `EEXIST`，
	* 成功时两者指向同一 inode，然后 `unlink(source)` 收尾。全程没有
	* "路径短暂由我们持有、随后被 rmSync 释放"的步骤 ——
	* 那一步正是 SD-N02 的缺陷来源。
	*
	* ## 硬链接不可用：`open(wx)` **保持句柄打开**，通过句柄写入
	*
	* 跨卷（`EXDEV`）、不支持硬链接的文件系统（`EPERM`/`ENOTSUP`）回退到复制。
	* 关键是**不关闭 fd 再按路径操作** —— 那会重新暴露"路径可被别人替换"的窗口。
	* 我们通过自己持有的 fd 写入，写入完成才关闭。
	*
	* @param candidate 候选路径。
	* @returns 成功返回；失败抛 `claim-polluted`（换候选）或其他错误。
	*/
	const fill = (candidate) => {
		if (isDir) try {
			mergeDirectoryNoOverwrite(source, candidate);
			return;
		} catch (error) {
			if (error instanceof Error && error.message === "claim-polluted") throw error;
			throw error;
		}
		let linked = false;
		try {
			linkSync(source, candidate);
			linked = true;
		} catch (error) {
			const code = error.code;
			if (code === "EEXIST") throw new Error("claim-polluted");
			if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS") throw error;
		}
		if (linked) {
			try {
				rmSync(source, { force: true });
			} catch {}
			return;
		}
		let fd;
		try {
			fd = openSync(candidate, "wx");
		} catch (openError) {
			if (openError.code === "EEXIST") throw new Error("claim-polluted");
			throw openError;
		}
		try {
			copyFileChunked(source, fd);
			closeFileDescriptor(fd);
		} catch (writeError) {
			closeFileDescriptor(fd);
			throw writeError;
		}
		rmSync(source, { force: true });
	};
	for (let i = 0; i < 100; i += 1) {
		const candidate = restoreCandidate(desired, i, stamp);
		if (!claim(candidate)) continue;
		if (isDir) onClaimed?.(candidate);
		try {
			fill(candidate);
			return candidate;
		} catch (error) {
			if (error instanceof Error && error.message === "claim-polluted") continue;
			throw error;
		}
	}
	throw new Error(`cannot find a free restore path for ${desired}: 100 candidates are all taken. Nothing was moved — the entry is still intact in the safe zone, so you can move the existing files away and restore again, or restore to a different path.`);
}
/**
* 当 `items/<id>` 里找不到内容时，查它是不是正被清理搬到别处去了。
*
* ## 为什么需要（2026-10-30 复审 SD-05.2）
*
* worker 把条目从 `items/<id>` 搬进 `batches/<batchId>/items/<id>` 的那一步
* **不持索引锁**（只有写索引时才拿锁）。而 restore 在锁内也可能跑到这里。
*
* 于是有一个真实的交错：
*
* ```
* restore  读索引 → 找到条目 → 去找 items/<id>   ← 文件刚被搬走
* worker   把 items/<id> 搬进 batches/...          ← 就在这一刻
* restore  报 "no content on disk"                 ← 用户以为数据丢了
* ```
*
* 内容其实完好地躺在批次目录里。报"磁盘上没有内容"是**误导**：用户会以为
* 丢了，于是去做更糟的事（清空回收站、重装）。
*
* 这里查一遍批次目录，命中就把确切位置和原因告诉调用方。
*
* @param stateDir 安全区目录。
* @param id 条目 id。
* @returns 内容所在位置与说明；找不到时 null。
*/
function locateInBatches(stateDir, id) {
	const root = path.join(stateDir, "batches");
	let batchIds;
	try {
		batchIds = readdirSync(root);
	} catch {
		return null;
	}
	for (const batchId of batchIds) {
		const candidate = path.join(root, batchId, "items", id);
		if (existsSync(candidate)) return {
			path: candidate,
			batchId
		};
	}
	return null;
}
/**
* 生成"找不到内容"的错误 —— 如果内容正躺在批次目录里，说清楚。
*
* @param stateDir 安全区目录。
* @param id 条目 id。
* @returns 错误对象。
*/
function contentMissingError(stateDir, id) {
	const inBatch = locateInBatches(stateDir, id);
	if (inBatch !== null) return /* @__PURE__ */ new Error(`safe-zone entry ${id} is being cleaned up right now: its content has already been moved into batch ${inBatch.batchId} (${inBatch.path}). The cleanup runs in a separate process, so this can happen while you restore. Nothing is lost — wait for the cleanup to finish, or if it already returned to the safe zone, restore again. Do NOT delete the batches directory.`);
	return /* @__PURE__ */ new Error(`safe-zone entry ${id} has no content on disk. It may have been emptied by hand; check items/ and batches/ before assuming the data is gone.`);
}
/**
* 从安全区还原一条。
*
* 原路径已被占用时还原到同级 `.restored-<时间戳>` 兄弟 —— **绝不覆盖**现有的
* 文件。冲突判定用平台原语（文件 `linkSync` 的 EEXIST、目录 `mkdirSync` 的
* EEXIST），不用「存在性检查 + rename」—— 见 `placeNoReplace` 的注释。
*/
async function restoreFromSafeZone(stateDir, id, onClaimed) {
	return withStoreClaim(stateDir, "entry", id, async () => {
		const entry = (await readIndexForWrite(stateDir)).find((e) => e.id === id);
		if (entry === void 0) throw new Error(`unknown safe-zone id: ${id}`);
		const source = resolveStoredContent(stateDir, id);
		if (source === null) throw contentMissingError(stateDir, id);
		const destination = placeNoReplace(stateDir, id, source, entry.originalPath, onClaimed);
		await serialized(stateDir, async () => {
			await writeIndex(stateDir, (await readIndexForWrite(stateDir)).filter((e) => e.id !== id));
		});
		try {
			rmSync(entryDir(stateDir, id), {
				recursive: true,
				force: true
			});
		} catch {}
		return { restoredTo: destination };
	});
}
/**
* 找出某条目实际存放内容的位置。
*
* 兼容两种布局：`items/<id>/<basename>`（当前）与 `items/<id>` 本身（早期版本）。
*
* @returns 内容路径；条目为空或缺失时返回 `null`。
*/
function resolveStoredContent(stateDir, id) {
	const root = entryDir(stateDir, id);
	if (!existsSync(root)) return null;
	let names;
	try {
		names = readdirSync(root);
	} catch {
		return null;
	}
	if (names.length === 0) return null;
	if (names.length === 1) return path.join(root, names[0]);
	return root;
}
/**
* 销毁一条：**优先移入系统回收站**，只有明确要求时才永久抹掉。
*
* ## 为什么不是直接 rmSync
*
* 安全区和系统回收站是两道防线：
*
*   删除 → 安全区（保留期内 `safe_zone_restore` 可取回）
*        → 到期 → 系统回收站（用户清空之前都能还原）
*        → 用户手动清空回收站 → 才真正消失
*
* 如果这里直接 `rmSync`，就把「自动过期」升级成了最终删除 —— 而安全区的定时
* 清理是**无人值守**的，不该替用户做这个决定。
*
* ## 失败时不删除
*
* 移入回收站失败（权限、系统组件缺失、路径被占用）时，条目**留在安全区**并把
* 原因返回给调用方，由 `safe_zone_status` 报告。宁可占磁盘，也不能静默永久删除。
*
* @param stateDir 安全区根目录。
* @param id 条目 id。
* @param options 见 `DestroyOptions`。省略 `permanent` 时**走系统回收站**。
* @returns 结果；失败时附带原因，条目未被删除。
*/
async function destroyEntry(stateDir, id, options = {}) {
	return withStoreClaim(stateDir, "entry", id, async () => {
		if ((await readIndexForWrite(stateDir)).find((e) => e.id === id) === void 0) throw new Error(`unknown safe-zone id: ${id}`);
		const dir = entryDir(stateDir, id);
		const itemsRoot = path.join(stateDir, ITEMS_DIR);
		if (!isStrictlyUnder(dir, itemsRoot)) throw new Error(`refusing to destroy ${JSON.stringify(id)}: it resolves to ${dir}, which is not a single entry directory under ${itemsRoot}`);
		if (!isValidEntryId(id)) throw new Error(`refusing to destroy an entry with an illegal id: ${JSON.stringify(id)}`);
		const commitRemoval = async () => {
			await serialized(stateDir, async () => {
				await writeIndex(stateDir, (await readIndexForWrite(stateDir)).filter((e) => e.id !== id));
			});
		};
		if (!existsSync(dir)) {
			if (hasPendingBatchEntry(stateDir, id)) return {
				ok: false,
				reason: `entry "${id}" is still present in a pending cleanup batch under batches/; recover residual batches first`
			};
			await commitRemoval();
			return {
				ok: true,
				via: "permanent"
			};
		}
		const permanent = options.permanent;
		if (permanent !== void 0) {
			if (permanent.confirmedByUser !== true) throw new Error("permanent deletion requires `confirmedByUser: true` — only pass it when the user explicitly asked for permanent deletion, not merely to free space");
			if (typeof permanent.reason !== "string" || permanent.reason.trim() === "") throw new Error("permanent deletion requires a non-empty `reason` (it is recorded in the audit log)");
		}
		let via = "permanent";
		if (permanent === void 0) {
			const recycler = options.recycler ?? moveToSystemRecycleBin;
			let outcome;
			try {
				outcome = await recycler(dir);
			} catch (error) {
				outcome = {
					ok: false,
					reason: error instanceof Error ? error.message : String(error)
				};
			}
			if (!outcome.ok) return {
				ok: false,
				reason: outcome.reason
			};
			via = "recycle";
		} else rmSync(dir, {
			recursive: true,
			force: true
		});
		await commitRemoval();
		return {
			ok: true,
			via
		};
	});
}
/**
* 检查条目是否仍停留在未恢复的 `batches/<batchId>/items/<id>` 中。
* 回收失败且回滚目标被占用时，内容会暂留批次目录；此时绝不能让 `destroyEntry`
* 误判为“磁盘已空”而删除索引。读目录失败时 fail-closed 返回 true。
*/
function hasPendingBatchEntry(stateDir, id) {
	const batchesRoot = path.join(stateDir, "batches");
	if (!existsSync(batchesRoot)) return false;
	try {
		for (const batchId of readdirSync(batchesRoot)) if (existsSync(path.join(batchesRoot, batchId, ITEMS_DIR, id))) return true;
		return false;
	} catch {
		return true;
	}
}
/** 安全区是否为空（含磁盘上无残留条目）。 */
async function isEmptySafeZone(stateDir) {
	const { entries } = await readIndexForRead(stateDir);
	if (entries.length > 0) return false;
	const items = path.join(stateDir, ITEMS_DIR);
	if (!existsSync(items)) return true;
	try {
		return readdirSync(items).length === 0;
	} catch {
		return true;
	}
}
//#endregion
export { requiresApproval as _, listSafeZone as a, strictestClassification as b, moveManyToSafeZone as c, restoreFromSafeZone as d, tryAcquireEntryClaim as f, normalize as g, isWindowsDeviceNamespace as h, isValidEntryId as i, moveToSafeZone as l, classifyPath as m, isEmptySafeZone as n, listSafeZoneDetailed as o, writeIndexFiltered as p, isStrictlyUnder as r, listSafeZoneUnordered as s, destroyEntry as t, releaseDeadEntryClaim as u, resolveExistingRealpathSync as v, resolveParentRealpathSync as y };
