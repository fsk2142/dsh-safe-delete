import { appendAudit, appendAuditBatch, readAudit } from "../audit.js";
import { c as moveManyToSafeZone, d as restoreFromSafeZone, o as listSafeZoneDetailed, s as listSafeZoneUnordered } from "./store.js";
import { i as requestCleanup, n as readCleanupJob } from "./cleanup.js";
import { describeTarget, measureTreeBounded } from "../describe.js";
import { assessQuota, canRecycle, recycleManyToSystemBin } from "../recycle.js";
import { approvalFailureText, approveGate, approveRecycleRisk, boundReason, captureTargetSnapshot, decideGate, deletePath, describeMoved, describePreview, describeRecycled, hardRefusal, humanBytes, normalizeDestination, permanentRiskOf, verifyExecutionTarget, verifyTargetIdentity, verifyTargetSnapshot } from "../delete-core.js";
import { safeZoneBytes } from "../prune.js";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
//#region src/match.ts
/**
* 在目录树里按模式 / 时间 / 排除条件挑出待删项。
*
* ## 为什么单独成模块
*
* `safe_delete` 原本只接受字面路径。清生成物时用户真正要说的是「把 `.tmp` 里
* 7 天前的 `*.log` 删掉，但保留 `latest/`」—— 让模型枚举出几百条路径再传，
* 既慢（见 `moveManyToSafeZone` 的注释）又容易漏。
*
* 这个模块只做**挑选**，不碰删除。挑选结果是路径数组，之后仍走 `deletePath`
* 的完整判定 —— 保护区、安全区自检、阈值确认全都照常。
*
* ## 三条安全约束
*
* 1. **`root` 本身不进结果** —— 只挑它内部的项。误写 `root: C:\Work` 时，
*    后果是「挑出很多文件」而不是「整个 C:\Work 没了」。
* 2. **不跟随符号链接** —— 避免环，也避免删到链接指向的外部文件。
* 3. **枚举上限** —— 超过 `MAX_ENUMERATE` 就停，并在结果里标记 `truncated`，
*    防止在 `node_modules` 这种树里卡死。
*
* @module dsh-safe-delete/match
*/
/** 一次最多枚举多少个条目。与 `describe` 的上限一致。 */
const MAX_ENUMERATE = 2e5;
/**
* 把 glob 片段转成正则。
*
* 只支持必要的几个语法：`**`、`*`、`?`、`{a,b}`。刻意不支持 `[...]` 字符类 ——
* Windows 路径里 `[` `]` 是合法文件名字符，支持它反而会误伤。
*
* @param glob glob 模式。
* @returns 正则（未加锚点）。
*/
function globToRegExp(glob) {
	glob = glob.replace(/\*{2,}/g, "**").replace(/(?:\*\*[\\/])+\*\*(?=$|[\\/])/g, "**");
	let out = "";
	let i = 0;
	while (i < glob.length) {
		const c = glob[i];
		if (c === "*") {
			let starEnd = i + 1;
			while (glob[starEnd] === "*") starEnd += 1;
			if (starEnd - i >= 2) {
				const after = glob[starEnd];
				if (after === "/" || after === "\\") {
					let next = starEnd + 1;
					while (glob[next] === "*" && glob[next + 1] === "*") {
						const separator = glob[next + 2];
						if (separator !== "/" && separator !== "\\") break;
						next += 3;
					}
					out += "(?:.*[\\\\/])?";
					i = next;
					continue;
				}
				out += ".*";
				i = starEnd;
				continue;
			}
			out += "[^\\\\/]*";
			i += 1;
			continue;
		}
		if (c === "?") {
			out += "[^\\\\/]";
			i += 1;
			continue;
		}
		if (c === "{") {
			const end = glob.indexOf("}", i);
			if (end > i) {
				const choices = glob.slice(i + 1, end).split(",");
				out += `(?:${choices.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`;
				i = end + 1;
				continue;
			}
		}
		out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		i += 1;
	}
	return new RegExp(`^${out}$`, process.platform === "win32" ? "i" : "");
}
/**
* 在目录树里挑出符合条件的条目。
*
* @param opts 挑选条件。
* @returns 命中路径与统计。
*/
function matchInTree(opts) {
	const root = path.resolve(opts.root);
	const now = opts.now ?? Date.now();
	const cutoff = opts.olderThanMs === void 0 ? void 0 : now - opts.olderThanMs;
	const includePattern = opts.pattern === void 0 || opts.pattern === "" ? "" : process.platform === "win32" ? opts.pattern.replace(/\\/g, "/") : opts.pattern;
	const includeRe = includePattern === "" ? null : globToRegExp(includePattern);
	const excludeRes = (opts.exclude ?? []).map((pattern) => {
		const directoryOnly = /[\\/]$/.test(pattern);
		return {
			matcher: globToRegExp(pattern.replace(/\\/g, "/").replace(/\/+$/, "")),
			directoryOnly
		};
	});
	const readdir = opts.readdirSync ?? readdirSync;
	const lstat = opts.lstatSync ?? lstatSync;
	const hits = [];
	let scanned = 0;
	let truncated = false;
	/**
	* 相对 root 的路径，统一用 `/` 分隔，便于与 glob 模式比较。
	*
	* @param abs 绝对路径。
	* @returns 相对路径。
	*/
	const relOf = (abs) => path.relative(root, abs).split(path.sep).join("/");
	/**
	* 递归遍历。
	*
	* @param dir 当前目录。
	* @returns 无需返回值；结果累加到闭包变量。
	*/
	const walk = (dir) => {
		if (truncated) return;
		let names;
		try {
			names = readdir(dir);
		} catch {
			return;
		}
		for (const name of names) {
			scanned += 1;
			if (scanned > MAX_ENUMERATE) {
				truncated = true;
				return;
			}
			const full = path.join(dir, name);
			let st;
			try {
				st = lstat(full);
			} catch {
				continue;
			}
			const rel = relOf(full);
			if (excludeRes.some(({ matcher, directoryOnly }) => directoryOnly ? st.isDirectory() && matcher.test(rel) : matcher.test(rel) || matcher.test(`${rel}/`))) continue;
			if (st.isDirectory()) {
				walk(full);
				continue;
			}
			if (st.isSymbolicLink()) continue;
			if (includeRe !== null && !includeRe.test(rel)) continue;
			if (cutoff !== void 0 && st.mtimeMs >= cutoff) continue;
			hits.push(full);
		}
	};
	walk(root);
	return {
		paths: hits,
		truncated,
		scanned
	};
}
/**
* 把时长写法解析成毫秒。
*
* 支持 `30m` / `6h` / `7d`（也接受裸数字，按天解释 —— 与配置里的 `retentionDays`
* 一致，避免"写了 7 结果被当成 7 毫秒"）。
*
* @param text 时长文本。
* @returns 毫秒；无法解析时 undefined。
*/
function parseDuration(text) {
	const m = /^(\d+(?:\.\d+)?)\s*([mhd]?)$/i.exec(text.trim());
	if (m === null) return void 0;
	const amount = Number(m[1]);
	if (!Number.isFinite(amount) || amount < 0) return void 0;
	const unit = (m[2] ?? "").toLowerCase();
	return Math.round(amount * (unit === "m" ? 6e4 : unit === "h" ? 36e5 : 864e5));
}
//#endregion
//#region src/tools.ts
/**
* 工具定义：`safe_delete`、四个安全区管理工具，以及审计流水。
*
* 这里刻意**手写 JSON Schema 子集**而不 import `defineTool` —— 以 `link:` 裸装的
* bundle 没有自带 node_modules，import `@deepseek-ai/*` 会在 DSH 启动时解析失败。
*
* `safe_delete` 是整个插件里唯一会移动用户数据的入口。它的执行顺序就是它的
* 正确性：先证明目标存在且不是禁区，再描述，再（必要时）问人，最后才移动。
*/
/**
* 单次自动清理最多处理多少条过期条目。
*
* ## 这个数字的依据（实测，不是估的）
*
* 清理跑在**独立子进程**里，每批聚合成一个目录后一次回收。实测单轮吞吐
* （当年的表，批大小是 500 —— 见下方"历史基准"）：
*
* | 条数 | 耗时 | ms/条 | 回收调用 |
* |---|---|---|---|
* | 200 | 218 ms | 1.09 | 1 次 |
* | 1000 | 1399 ms | 1.40 | 2 次 |
* | 3000 | 2370 ms | 0.79 | 6 次 |
*
* `tests/worker-throughput.test.ts` 每次运行都会打印这组数字。
*
* ## 为什么是 3000（现行契约）
*
* **每批的条数上限由 `src/cleanup-run.ts` 的 `BATCH_SIZE` 决定（现在是 3000）**，
* 不是这里写的 500 —— 500 是当年的实测基准，保留它是因为那张表就是按 500 测的。
* 两个数字不是同一层：这里是"一轮最多处理多少条"，那里是"一批最多聚合多少条"。
*
* ## 为什么不设 200（初值）
*
* 初值 200 是 2026-10-30 事故应急时凭感觉设的 —— 当时清理还在主进程里同步跑，
* 每条一次系统回收站调用（1049 ms），必须限得很死。
*
* 现在两个前提都变了：清理在子进程（不占宿主事件循环）、回收按批聚合。
* 200 的结果是积压恢复极慢：
*
* ```
* 28,724 条积压 ÷ 200 条/小时 = 6 天
* ```
*
* ## 取 3000 的理由
*
* 实测 3000 条约 2.4 秒 —— 子进程里跑完这段时间完全不影响宿主响应。
* 积压 28,724 条从 6 天降到约 10 轮（按小时调度）。
*
* 不再往上调是因为：一次处理更多会让单轮窗口变长，万一子进程在某轮中途被杀，
* 需要恢复的批次更多（虽然有 manifest，但恢复要时间）。3000 是"快"与"单轮影响面小"
* 的折中。
*/
const MAX_PRUNE_PER_RUN = 3e3;
/** 参数 spec → JSON Schema 子集。 */
function toJsonSchema(spec) {
	const properties = {};
	const required = [];
	for (const [key, meta] of Object.entries(spec)) {
		const prop = { type: meta.type };
		if (meta.description !== void 0) prop.description = meta.description;
		if (meta.enum !== void 0) prop.enum = meta.enum;
		if (meta.items !== void 0) prop.items = meta.items;
		properties[key] = prop;
		if (meta.required === true) required.push(key);
	}
	return {
		type: "object",
		properties,
		required,
		additionalProperties: false
	};
}
/** 输出 schema：所有工具统一返回 ok/text/error。 */
const OUTPUT_SCHEMA = {
	type: "object",
	properties: {
		ok: { type: "boolean" },
		text: { type: "string" },
		error: { type: "string" }
	},
	required: ["ok", "text"],
	additionalProperties: false
};
/** 构造一个工具，统一异常转换（绝不把异常抛进工具管线）。 */
/**
* 把调用方传的 `limit` / `n` 夹到合法区间。
*
* ## 为什么单独抽出来
*
* 原来两处（`safe_zone_list` 与 `safe_zone_journal`）各写了一遍
* `Math.min(200, Math.max(1, Number(x) || 20))`。重复的公式迟早会漂移，
* 而这两个数字（默认 20、上限 200）本身就是有含义的约定。
*
* ## 显式取整
*
* `Number(x)` 可能是小数（`limit: 1.5`），而 `slice(-1.5)` 会走
* `ToIntegerOrInfinity` 隐式截断成 `-1`。结果碰巧合理，但那是运气 ——
* 换个消费方式（比如 `Array.from({ length: limit })`）就会出错。
*
* 边界语义：
*   - 非数字 / 缺失 / 0 → 20（默认）
*   - 负数 → 1（用户要看东西，给一条比给零条有用）
*   - 超过 200 → 200（上限，避免把几万条路径塞进模型上下文）
*
* @param raw 调用方传的值。
* @returns 1..200 之间的整数。
*/
function clampLimit(raw) {
	const n = Number(raw);
	if (!Number.isFinite(n) || n === 0) return 20;
	return Math.min(200, Math.max(1, Math.floor(n)));
}
function makeTool(spec) {
	return {
		name: spec.name,
		get description() {
			return typeof spec.description === "function" ? spec.description() : spec.description;
		},
		parameters: toJsonSchema(spec.parameters),
		output: {
			schema: OUTPUT_SCHEMA,
			render: (_args, value) => [{
				type: "text",
				text: value.text !== "" ? value.text : value.error ?? "(empty)"
			}]
		},
		async execute(args, context) {
			if (spec.beforeExecute !== void 0) try {
				await spec.beforeExecute();
			} catch {}
			try {
				return await spec.execute(args, context);
			} catch (error) {
				return {
					ok: false,
					text: "",
					error: `[dsh-safe-delete] ${error instanceof Error ? error.message : String(error)}`
				};
			}
		}
	};
}
/** 解析“值或 getter”依赖；每次调用都读取最新值。 */
function valueOf(value) {
	return typeof value === "function" ? value() : value;
}
/** 描述单次删除的确认阈值。 */
function describeThresholds(deps) {
	const count = valueOf(deps.confirmFileCount) ?? 0;
	const bytes = valueOf(deps.confirmBytes) ?? 0;
	if (count <= 0 && bytes <= 0) return "disabled";
	const parts = [];
	if (count > 0) parts.push(`${count} entries`);
	if (bytes > 0) parts.push(humanBytes(bytes));
	return parts.join(" or ");
}
/**
* 把工具参数统一成「待删除路径列表」。
*
* 三种输入形态，**互斥**：
*
* | 形态 | 参数 | 用途 |
* |---|---|---|
* | 单个 | `path` | 一个字面路径（可以是目录） |
* | 多个 | `paths` | 若干字面路径 |
* | 模式 | `root` (+ `match` / `olderThan` / `exclude`) | 在目录树里挑 |
*
* 为什么不做「两者都给就合并」：那会让调用方以为可以随便混用，实际行为取决于
* 顺序，是模糊语义。明确互斥，出错时给出清楚的提示，比"聪明地合并"更可靠。
*
* ## 模式形态**不做枚举**
*
* 这个函数被 `pre-execute` 钩子在**每次工具调用前**调用。如果在这里扫盘，
* 一次 `root: <node_modules>, match: **\/*.json` 要 529 ms —— 而钩子对所有
* 工具调用都跑，等于让整个 DSH 变慢。
*
* 所以模式形态只返回 `root` 本身，让钩子做**保守的路径分类判定**（纯字符串
* 运算，0 ms）。真正的枚举发生在工具执行体里（`resolveMatchedTargets`），
* 那时已经确定用户就是要执行这次删除。
*
* @param args 工具原始参数。
* @returns 路径列表，或一条错误信息。
*/
function normaliseDeleteTargets(args) {
	const single = typeof args.path === "string" && args.path.trim() !== "" ? args.path.trim() : void 0;
	const list = Array.isArray(args.paths) ? args.paths.filter((p) => typeof p === "string" && p.trim() !== "").map((p) => p.trim()) : void 0;
	if (Array.isArray(args.paths) && list !== void 0 && list.length !== args.paths.length) return { error: "`paths` entries must be non-empty strings" };
	const root = typeof args.root === "string" && args.root.trim() !== "" ? args.root.trim() : void 0;
	const pattern = typeof args.match === "string" && args.match.trim() !== "" ? args.match.trim() : void 0;
	const olderThanRaw = typeof args.olderThan === "string" && args.olderThan.trim() !== "" ? args.olderThan.trim() : void 0;
	if (args.exclude !== void 0 && !Array.isArray(args.exclude)) return { error: "`exclude` must be an array of glob strings, e.g. [\"keep/**\"]" };
	const excludeRaw = Array.isArray(args.exclude) ? args.exclude.filter((p) => typeof p === "string" && p.trim() !== "").map((p) => p.trim()) : [];
	if (Array.isArray(args.exclude) && excludeRaw.length !== args.exclude.length) return { error: "`exclude` entries must be non-empty glob strings" };
	const usesPatternForm = root !== void 0 || pattern !== void 0 || olderThanRaw !== void 0 || excludeRaw.length > 0;
	if (single !== void 0 && list !== void 0 && list.length > 0) return { error: "pass either `path` (one item) or `paths` (several), not both" };
	if ((single !== void 0 || list !== void 0 && list.length > 0) && usesPatternForm) return { error: "`root`/`match`/`olderThan`/`exclude` cannot be combined with `path` or `paths`" };
	if (usesPatternForm) {
		if (root === void 0) return { error: "`match`/`olderThan`/`exclude` need `root` (the directory to search in)" };
		if (olderThanRaw !== void 0 && parseDuration(olderThanRaw) === void 0) return { error: `cannot parse \`olderThan\` "${olderThanRaw}"; use forms like 30m, 6h, 7d` };
		return { paths: [root] };
	}
	if (single !== void 0) return { paths: [single] };
	if (list !== void 0 && list.length > 0) return { paths: [...new Set(list)] };
	return { error: "pass `path` (one item), `paths` (an array), or `root` with `match`" };
}
/**
* 把模式形态展开成真正要删的路径列表。
*
* **只在工具执行体里调用** —— 会真的扫盘（`node_modules` 量级约 500 ms）。
*
* @param args 工具原始参数。
* @returns 命中路径；空数组表示没有匹配。
*/
function resolveMatchedTargets(args) {
	const root = typeof args.root === "string" ? args.root.trim() : "";
	const pattern = typeof args.match === "string" && args.match.trim() !== "" ? args.match.trim() : void 0;
	const olderThanRaw = typeof args.olderThan === "string" && args.olderThan.trim() !== "" ? args.olderThan.trim() : void 0;
	const exclude = Array.isArray(args.exclude) ? args.exclude.filter((p) => typeof p === "string" && p.trim() !== "").map((p) => p.trim()) : [];
	const olderThanMs = olderThanRaw === void 0 ? void 0 : parseDuration(olderThanRaw);
	const r = matchInTree({
		root,
		...pattern === void 0 ? {} : { pattern },
		...olderThanMs === void 0 ? {} : { olderThanMs },
		...exclude.length === 0 ? {} : { exclude }
	});
	return {
		paths: r.paths,
		scanned: r.scanned,
		truncated: r.truncated
	};
}
/**
* 批量删除：**一次审批覆盖整批**，逐条执行，汇总结果。
*
* ## 为什么合并审批
*
* 每删除一个文件弹一次确认，删 20 个就要点 20 次 —— 用户会开始无脑点"允许"，
* 确认就失去了意义。合并成一次、并在文案里写清"共 N 项、合计 X 字节、其中哪些
* 需要你确认"，人才能真正判断。
*
* ## 逐条执行而不是打包
*
* 每条独立走 `deletePath`，所以：单条失败不影响其他条；每条都有自己的审计记录；
* 单条的保护区/安全区自检照常生效。批量的意义是省调用次数与确认次数，不是绕过检查。
*
* @param paths 待删除路径。
* @param base 公共请求参数（preview / reason）。
* @param ctx 删除上下文；审批调用会被替换成"合并版"。
* @returns 工具结果。
*/
async function deleteMany(paths, base, ctx) {
	const plans = [];
	const immediatelyRejected = [];
	for (const target of paths) {
		const resolved = path.resolve(target);
		const refusal = hardRefusal(resolved, ctx.stateDir);
		if (refusal !== void 0) {
			immediatelyRejected.push({
				target: resolved,
				error: refusal
			});
			continue;
		}
		let targetExists = false;
		try {
			lstatSync(resolved);
			targetExists = true;
		} catch {}
		if (!targetExists) {
			immediatelyRejected.push({
				target: resolved,
				error: "not found"
			});
			continue;
		}
		const description = describeTarget(resolved, normalizeDestination(ctx.destination) === "recycle-bin" ? { stats: false } : {});
		const gateCtx = normalizeDestination(ctx.destination) === "recycle-bin" ? {
			...ctx,
			confirmFileCount: 0,
			confirmBytes: 0
		} : ctx;
		plans.push({
			target: resolved,
			description,
			gate: decideGate(resolved, description, gateCtx)
		});
	}
	if (ctx.executionSnapshot !== void 0 && !ctx.executionSnapshot.pattern) for (const plan of plans) {
		const expected = ctx.executionSnapshot.targets.find((entry) => entry.target === plan.target);
		if (expected === void 0) return {
			ok: false,
			text: "",
			error: `target "${plan.target}" was not covered by the approval`
		};
		const changed = verifyTargetSnapshot(expected, plan.target, plan.description);
		if (changed !== void 0) return {
			ok: false,
			text: "",
			error: changed
		};
	}
	if (base.preview === true) {
		const lines = [`PREVIEW (nothing moved): ${plans.length} item(s)`];
		let totalBytes = 0;
		for (const plan of plans) {
			totalBytes += plan.description.bytes;
			const size = plan.description.isDirectory ? `dir, ${plan.description.fileCount} entries, ${humanBytes(plan.description.bytes)}` : `file, ${humanBytes(plan.description.bytes)}`;
			const needs = plan.gate.needsApproval ? ` — needs your OK (${plan.gate.reasons.join("; ")})` : "";
			lines.push(`  ${plan.target}  [${size}]${needs}`);
		}
		if (immediatelyRejected.length > 0) {
			lines.push("", `Skipped (${immediatelyRejected.length}):`);
			for (const item of immediatelyRejected) lines.push(`  ${item.target} — ${item.error}`);
		}
		const needing = plans.filter((p) => p.gate.needsApproval).length;
		lines.push("", `total: ${humanBytes(totalBytes)}${needing > 0 ? `; ${needing} item(s) would need one confirmation` : ""}`);
		return {
			ok: true,
			text: lines.join("\n")
		};
	}
	const allBytes = plans.reduce((sum, p) => sum + p.description.bytes, 0);
	const allFiles = plans.reduce((sum, p) => sum + p.description.fileCount, 0);
	const aggregateRecycleMode = normalizeDestination(ctx.destination) === "recycle-bin";
	const aggregateFileLimit = aggregateRecycleMode ? 0 : ctx.confirmFileCount;
	const aggregateByteLimit = aggregateRecycleMode ? 0 : ctx.confirmBytes;
	const aggregateReasons = [];
	if (aggregateFileLimit > 0 && allFiles > aggregateFileLimit) aggregateReasons.push(`the batch totals ${allFiles} entries, exceeding the limit of ${aggregateFileLimit}`);
	if (aggregateByteLimit > 0 && allBytes > aggregateByteLimit) aggregateReasons.push(`the batch totals ${allBytes} bytes, exceeding the limit of ${aggregateByteLimit}`);
	const needing = plans.filter((p) => p.gate.needsApproval);
	const needsAggregateApproval = aggregateReasons.length > 0 && plans.length > 0;
	if (needing.length > 0 || needsAggregateApproval) {
		needing.reduce((sum, p) => sum + p.description.bytes, 0);
		needing.reduce((sum, p) => sum + p.description.fileCount, 0);
		const reasons = [...new Set(needing.flatMap((p) => p.gate.reasons).concat(aggregateReasons))];
		const listed = plans.length > needing.length ? plans : needing;
		const sample = listed.slice(0, 5).map((p) => p.target);
		const more = listed.length > sample.length ? `\n  …and ${listed.length - sample.length} more` : "";
		const recycleCard = normalizeDestination(ctx.destination) === "recycle-bin";
		const totalText = plans.some((p) => p.description.statsOmitted === true) ? "" : ` Total ${allFiles} entries, ${humanBytes(allBytes)}.`;
		const outcomeText = recycleCard ? "Approving covers the whole batch. Everything goes into the system recycle bin — restore from there; the safe zone will not track these." : `Approving covers the whole batch. Everything goes into the safe zone and can be restored with safe_zone_restore for ${ctx.retentionDays} day(s).`;
		const text = `Delete ${listed.length} item(s) in one batch?${totalText}\nWhy this needs your OK: ${reasons.join("; ")}.\nItems:\n  ${sample.join("\n  ")}${more}\n\n` + outcomeText;
		const outcome = await approveGate(ctx, text);
		if (outcome !== "allowed-once") return {
			ok: false,
			text: "",
			error: `batch delete of ${listed.length} item(s) was not approved (${outcome}); nothing was moved. Ask the user how they want to proceed.`
		};
	}
	const moved = [];
	let movedBytes = 0;
	const failed = [...immediatelyRejected];
	const immediatelyRejectedCount = immediatelyRejected.length;
	const boundedReason = boundReason(base.reason);
	if (normalizeDestination(ctx.destination) === "recycle-bin" && plans.length > 0) {
		const policy = permanentRiskOf(ctx);
		if ((policy?.status ?? (policy?.risky === true ? "risky" : "safe")) !== "safe") {
			const outcome = await approveRecycleRisk(ctx, `This delete will PERMANENTLY remove ${plans.length} item(s) — the recycle bin is not in effect.\n\nReason: ${policy?.reason ?? "the system is configured to delete permanently"}\n\nApprove only if you accept that the data cannot be recovered.`);
			if (outcome !== "allowed-once") return {
				ok: false,
				text: "",
				error: approvalFailureText(outcome, `${plans.length} item(s)`, ctx.executionSnapshot !== void 0)
			};
		}
		const sharedMeasure = ctx.makeMeasureBounded?.() ?? ((t, limitBytes) => measureTreeBounded(t, limitBytes));
		const atRisk = plans.map((p) => {
			const isDir = p.description.isDirectory === true;
			return {
				plan: p,
				quota: assessQuota(p.description.bytes, {
					...isDir ? { sizeIsLowerBound: true } : {},
					...isDir ? { measureBounded: (limitBytes) => sharedMeasure(p.target, limitBytes) } : {}
				})
			};
		}).filter((entry) => entry.quota.status !== "within");
		if (atRisk.length > 0) {
			const sample = atRisk.slice(0, 3).map((entry) => entry.plan.target);
			const rest = atRisk.length > sample.length ? ` (+${atRisk.length - sample.length} more)` : "";
			const reasons = [...new Set(atRisk.map((e) => e.quota.status === "within" ? "" : e.quota.reason))];
			const outcome = await approveRecycleRisk(ctx, `This delete may PERMANENTLY remove ${atRisk.length} item(s) — the recycle bin's capacity could not rule it out.\n\nItems: ${sample.join(", ")}${rest}\n\nWhy: ${reasons.join("; ")}\n\nApprove only if you accept that they cannot be recovered.`);
			if (outcome !== "allowed-once") return {
				ok: false,
				text: "",
				error: approvalFailureText(outcome, `${atRisk.length} item(s) at quota risk`, ctx.executionSnapshot !== void 0)
			};
		}
		const recycle = ctx.recycler ?? recycleManyToSystemBin;
		for (const plan of plans) {
			const changed = verifyExecutionTarget(ctx, plan.target, plan.description);
			if (changed !== void 0) return {
				ok: false,
				text: "",
				error: changed
			};
		}
		const fallbackSnapshots = /* @__PURE__ */ new Map();
		for (const plan of plans) {
			const snapshot = captureTargetSnapshot(plan.target, plan.description);
			if (snapshot === void 0) return {
				ok: false,
				text: "",
				error: `could not capture the identity of "${plan.target}" before recycle-bin fallback; nothing was moved.`
			};
			fallbackSnapshots.set(plan.target, snapshot);
		}
		const outcome = await recycle(plans.map((p) => p.target));
		const failedPaths = new Set(outcome.failedPaths ?? []);
		const succeededPaths = new Set(outcome.succeededPaths ?? []);
		const ambiguousFailure = outcome.failedPaths === void 0 && (outcome.failed?.length ?? 0) > 0;
		const recycledPlans = plans.filter((p) => succeededPaths.has(p.target));
		const resolvedBySummary = outcome.ok === true && succeededPaths.size === 0 && !ambiguousFailure;
		const notAttempted = outcome.ok === false && outcome.notAttempted === true;
		const recycledFromSummary = resolvedBySummary ? plans.filter((p) => !failedPaths.has(p.target)) : recycledPlans;
		const unknownPlans = resolvedBySummary || notAttempted ? [] : ambiguousFailure ? plans.filter((p) => !succeededPaths.has(p.target)) : plans.filter((p) => !failedPaths.has(p.target) && !succeededPaths.has(p.target));
		const remainingPlans = notAttempted ? plans : plans.filter((p) => failedPaths.has(p.target));
		for (const plan of remainingPlans) {
			const expected = fallbackSnapshots.get(plan.target);
			if (expected === void 0) return {
				ok: false,
				text: "",
				error: `missing local identity snapshot for "${plan.target}"; refusing safe-zone fallback.`
			};
			const changed = verifyTargetSnapshot(expected, plan.target, plan.description);
			if (changed !== void 0) return {
				ok: false,
				text: "",
				error: changed
			};
		}
		if (recycledFromSummary.length > 0 || unknownPlans.length > 0 || notAttempted) {
			const auditRecords = recycledFromSummary.map((p) => ({
				event: "delete",
				target: p.target,
				tool: "safe_delete",
				detail: `destination=recycle-bin cls=${p.gate.classification}`
			}));
			for (const p of unknownPlans) auditRecords.push({
				event: "delete",
				target: p.target,
				tool: "safe_delete",
				detail: "destination=recycle-bin outcome=UNKNOWN (the shell did not report this path)"
			});
			if (failedPaths.size > 0) auditRecords.push({
				event: "delete",
				target: `${failedPaths.size} item(s)`,
				tool: "safe_delete",
				detail: `destination=recycle-bin failed: ${(outcome.ok === true ? outcome.failed ?? [] : []).slice(0, 3).join("; ") || "see per-path records"}`
			});
			appendAuditBatch(ctx.stateDir, auditRecords);
			const shownSuccess = recycledFromSummary.slice(0, 3);
			const lines = shownSuccess.map((p) => `${p.target}  →  system recycle bin`);
			if (recycledFromSummary.length > shownSuccess.length) lines.push(`  …and ${recycledFromSummary.length - shownSuccess.length} more`);
			if (notAttempted && outcome.ok === false && typeof outcome.reason === "string" && outcome.reason !== "") lines.unshift(`NOT ATTEMPTED — nothing was deleted and nothing is at risk: ${outcome.reason}`, `All ${plans.length} item(s) are still at their original paths.`);
			if (unknownPlans.length > 0) {
				lines.push("", `Outcome UNKNOWN (${unknownPlans.length}) — check the recycle bin before retrying:`);
				for (const p of unknownPlans.slice(0, 10)) lines.push(`  ${p.target}`);
				if (unknownPlans.length > 10) lines.push(`  …and ${unknownPlans.length - 10} more`);
			}
			if (failedPaths.size > 0) {
				lines.push("", `Not recycled (${failedPaths.size}):`);
				const shownFailed = [...failedPaths].slice(0, 10);
				for (const p of shownFailed) lines.push(`  ${p}`);
				if (failedPaths.size > shownFailed.length) lines.push(`  …and ${failedPaths.size - shownFailed.length} more`);
				const reasons = outcome.failed ?? [];
				if (reasons.length > 0) {
					lines.push("  Reasons:");
					for (const line of reasons.slice(0, 5)) lines.push(`    ${line}`);
				}
			}
			if (remainingPlans.length > 0) lines.push("", `Falling back to the safe zone for ${remainingPlans.length} item(s).`);
			if (failed.length > 0) {
				lines.push("", `Skipped (${failed.length}):`);
				for (const item of failed.slice(0, 10)) lines.push(`  ${item.target} — ${item.error}`);
				if (failed.length > 10) lines.push(`  …and ${failed.length - 10} more`);
			}
			lines.push("", `Moved ${recycledFromSummary.length} item(s) to the system recycle bin. Restore them from the recycle bin itself — this deletion is not tracked in the safe zone.`);
			if (remainingPlans.length === 0 && unknownPlans.length === 0) return {
				ok: true,
				text: lines.join("\n")
			};
			const fallback = await moveManyToSafeZone(ctx.stateDir, remainingPlans.map((p) => p.target), {
				retentionDays: ctx.retentionDays,
				now: ctx.now(),
				...ctx.crossVolumeCopy === true ? { crossVolumeCopy: true } : {},
				...boundedReason === void 0 ? {} : { reason: boundedReason }
			});
			const fallbackAudit = [];
			let fallbackMoved = 0;
			for (const item of fallback) if (item.entry !== void 0) {
				fallbackMoved += 1;
				fallbackAudit.push({
					event: "delete",
					target: item.path,
					tool: "safe_delete",
					detail: `id=${item.entry.id} batch (fell back from recycle-bin)`
				});
			} else failed.push({
				target: item.path,
				error: item.error ?? "unknown error"
			});
			appendAuditBatch(ctx.stateDir, fallbackAudit);
			if (fallbackMoved > 0) lines.push("", `Fell back to the safe zone: ${fallbackMoved} item(s) moved there and can be restored with safe_zone_restore.`);
			if (notAttempted && outcome.ok === false && typeof outcome.reason === "string" && outcome.reason !== "") lines.push("", `Recycle bin was not attempted (${outcome.reason}); ${fallbackMoved} of ${plans.length} item(s) were moved into the safe zone instead.`);
			const fallbackFailures = failed.slice(immediatelyRejectedCount);
			if (fallbackFailures.length > 0) {
				lines.push("", `Still not handled (${fallbackFailures.length}):`);
				for (const item of fallbackFailures.slice(0, 10)) lines.push(`  ${item.target} — ${item.error}`);
			}
			if (ctx.afterMove !== void 0) await ctx.afterMove();
			return {
				ok: unknownPlans.length === 0 && failed.length === 0,
				text: lines.join("\n")
			};
		}
		appendAuditBatch(ctx.stateDir, [{
			event: "delete",
			target: `${plans.length} item(s)`,
			tool: "safe_delete",
			detail: `destination=recycle-bin fell back to safe zone: ${outcome.ok ? "partial report" : outcome.reason}`
		}]);
	}
	for (const plan of plans) {
		const changed = verifyExecutionTarget(ctx, plan.target, plan.description);
		if (changed !== void 0) return {
			ok: false,
			text: "",
			error: changed
		};
	}
	const batch = await moveManyToSafeZone(ctx.stateDir, plans.map((p) => p.target), {
		retentionDays: ctx.retentionDays,
		now: ctx.now(),
		...ctx.crossVolumeCopy === true ? { crossVolumeCopy: true } : {},
		...boundedReason === void 0 ? {} : { reason: boundedReason }
	});
	const auditRecords = [];
	for (const item of batch) if (item.entry !== void 0) {
		moved.push(`${item.path}  →  id ${item.entry.id}`);
		movedBytes += item.entry.bytes;
		auditRecords.push({
			event: "delete",
			target: item.path,
			tool: "safe_delete",
			detail: `id=${item.entry.id} batch`
		});
	} else failed.push({
		target: item.path,
		error: item.error ?? "unknown error"
	});
	appendAuditBatch(ctx.stateDir, auditRecords);
	if (ctx.afterMove !== void 0) await ctx.afterMove();
	const lines = [`Deleted ${moved.length} of ${paths.length} item(s) into the safe zone (${humanBytes(movedBytes)}).`];
	if (moved.length <= 5) lines.push(...moved.map((m) => `  ${m}`));
	else lines.push(...moved.slice(0, 3).map((m) => `  ${m}`), `  …and ${moved.length - 3} more`);
	if (failed.length > 0) {
		lines.push("", `Failed (${failed.length}) — these were NOT moved:`);
		lines.push(...failed.map((f) => `  ${f.target} — ${f.error}`));
	}
	lines.push("", `Restorable with safe_zone_restore for ${ctx.retentionDays} day(s).`);
	return {
		ok: failed.length === 0,
		text: lines.join("\n")
	};
}
/** 创建全部工具。 */
function createTools(deps) {
	const now = deps.now ?? (() => Date.now());
	/** 已消费的审批快照；同一执行对象不能重复授权第二次删除。 */
	const consumedSnapshots = /* @__PURE__ */ new WeakSet();
	/** 上次真正跑清理的时间；`null` 表示本进程还没跑过。 */
	let lastPruneAt = null;
	/**
	* 按间隔触发自动清理 —— **只投递请求，不执行**。
	*
	* ## 为什么不能在这里 await 清理
	*
	* 这个函数挂在 6 个工具的 `beforeExecute` 上。2026-10-30 的事故就是它：
	* 它 `await pruneNow()`，后者同步调用系统回收站，28724 条要 8.4 小时，
	* 事件循环被占住，宿主连会话历史都加载不出来。
	*
	* 现在它只做两件事：
	*   1. 判断是否到间隔（读一个小 JSON，或直接按进程内计时器跳过）；
	*   2. 派生一个**独立子进程**去真正清理（`spawn`，几毫秒返回）。
	*
	* 主进程完全不等待清理结果 —— UI 响应与清理耗时彻底解耦。
	*/
	const AUTO_PRUNE_INTERVAL_MS = 36e5;
	const pruneIfDue = async () => {
		if (valueOf(deps.autoPrune) === false) return;
		const at = now();
		if (lastPruneAt !== null && at - lastPruneAt < AUTO_PRUNE_INTERVAL_MS) return;
		lastPruneAt = at;
		try {
			await requestCleanup({
				stateDir: deps.stateDir,
				limit: MAX_PRUNE_PER_RUN,
				minIntervalMs: AUTO_PRUNE_INTERVAL_MS,
				mode: "expired"
			});
		} catch {}
	};
	return [
		makeTool({
			name: "safe_delete",
			description: () => (normalizeDestination(valueOf(deps.destination)) === "recycle-bin" ? "Delete files/directories through DSH's sanctioned delete path. This deployment is configured to hand them to the system recycle bin, which keeps their original location — restore from the recycle bin itself; the safe zone does not track them. " : "Move files/directories into the safe zone (restorable via safe_zone_restore). This is the ONLY sanctioned way to delete in DSH; raw shell deletes are blocked. ") + "Pass `paths` to delete several in one call — one approval covers the batch. To clear generated output, prefer `root` + `match` (e.g. root a `.tmp` dir, match `**/*.log`) over enumerating files yourself: one call, one approval, and it stays O(n). Dangerous paths (home dir, plugin sources, profile manifests, node_modules) need user approval; ordinary workspace files move silently. Use `preview: true` to see what would move without moving it.",
			parameters: {
				path: {
					type: "string",
					description: "One absolute path (file or directory). Mutually exclusive with `paths` and `root`."
				},
				paths: {
					type: "array",
					items: { type: "string" },
					description: "Several absolute paths in one call. Mutually exclusive with `path` and `root`."
				},
				root: {
					type: "string",
					description: "Directory to search in. Required by match/olderThan/exclude. The root itself is never deleted, only matched items inside it."
				},
				match: {
					type: "string",
					description: "Glob relative to `root`: `**` any depth, `*` one level, `?` one char, `{a,b}` alternatives. Omit to match every file."
				},
				olderThan: {
					type: "string",
					description: "Only items modified longer ago than this: 30m, 6h, 7d. A bare number means days."
				},
				exclude: {
					type: "array",
					items: { type: "string" },
					description: "Glob patterns relative to `root` to skip, e.g. `keep/**`. Exclude wins over match."
				},
				preview: {
					type: "boolean",
					description: "Describe only; change nothing."
				},
				reason: {
					type: "string",
					description: "Why this is deleted (recorded in audit)."
				},
				force: {
					type: "boolean",
					description: "Ignored; a model-set flag is never user approval."
				}
			},
			beforeExecute: pruneIfDue,
			async execute(args, context) {
				const targets = normaliseDeleteTargets(args);
				if (targets.error !== void 0) return {
					ok: false,
					text: "",
					error: targets.error
				};
				const executionSnapshot = deps.executionSnapshot?.(context);
				if (deps.executionSnapshot !== void 0 && executionSnapshot === void 0 && args.preview !== true) return {
					ok: false,
					text: "",
					error: "missing approval snapshot for this safe_delete call; nothing was moved. Retry the call."
				};
				if (executionSnapshot !== void 0 && args.preview !== true) {
					if (consumedSnapshots.has(executionSnapshot)) return {
						ok: false,
						text: "",
						error: "this approval snapshot was already consumed; each safe_delete execution requires a fresh snapshot."
					};
					consumedSnapshots.add(executionSnapshot);
					if (executionSnapshot.exclude !== void 0) executionSnapshot.exclude = Object.freeze([...executionSnapshot.exclude]);
				}
				const currentRetentionDays = valueOf(deps.retentionDays) ?? 1;
				const currentConfirmFileCount = valueOf(deps.confirmFileCount) ?? 0;
				const currentConfirmBytes = valueOf(deps.confirmBytes) ?? 0;
				const currentCrossVolumeCopy = valueOf(deps.crossVolumeCopy) === true;
				const currentDestination = executionSnapshot?.destination ?? valueOf(deps.destination);
				if (executionSnapshot !== void 0 && args.preview !== true) {
					if (executionSnapshot.retentionDays !== currentRetentionDays || executionSnapshot.confirmFileCount !== currentConfirmFileCount || executionSnapshot.confirmBytes !== currentConfirmBytes || executionSnapshot.crossVolumeCopy !== currentCrossVolumeCopy) return {
						ok: false,
						text: "",
						error: "the approval configuration changed after the hook ran (retention/threshold/cross-volume); nothing was moved. Retry the call so the new configuration can be approved."
					};
				}
				const usesPatternForm = typeof args.root === "string" && args.root.trim() !== "";
				let resolvedPaths = targets.paths;
				let effectiveSnapshot = executionSnapshot;
				if (usesPatternForm) {
					const rootPath = path.resolve(args.root);
					if (executionSnapshot?.pattern === true && executionSnapshot.root === void 0) return {
						ok: false,
						text: "",
						error: "the pattern approval snapshot is missing the root identity; refusing to enumerate without a fail-closed boundary."
					};
					if (executionSnapshot?.root !== void 0) {
						const rootChanged = verifyTargetIdentity(executionSnapshot.root, rootPath);
						if (rootChanged !== void 0) return {
							ok: false,
							text: "",
							error: rootChanged
						};
					}
					if (executionSnapshot !== void 0) {
						const expectedMatch = executionSnapshot.match ?? "";
						const expectedOlder = executionSnapshot.olderThan ?? "";
						const actualMatch = typeof args.match === "string" ? args.match.trim() : "";
						const actualOlder = typeof args.olderThan === "string" ? args.olderThan.trim() : "";
						const expectedExclude = executionSnapshot.exclude ?? [];
						const actualExclude = Array.isArray(args.exclude) ? args.exclude.filter((value) => typeof value === "string").map((value) => value.trim()) : [];
						const excludeChanged = expectedExclude.length !== actualExclude.length || expectedExclude.some((value, index) => value !== actualExclude[index]);
						if (expectedMatch !== actualMatch || expectedOlder !== actualOlder || excludeChanged) return {
							ok: false,
							text: "",
							error: "pattern selectors (match/olderThan/exclude) differ from the approved snapshot; refusing to enumerate a different deletion set."
						};
					}
					const matched = resolveMatchedTargets(args);
					if (matched.paths.length === 0) {
						const bits = [];
						if (typeof args.match === "string") bits.push(`pattern "${args.match}"`);
						if (typeof args.olderThan === "string") bits.push(`older than ${args.olderThan}`);
						const excl = Array.isArray(args.exclude) && args.exclude.length > 0 ? ` (excluded ${args.exclude.length})` : "";
						return {
							ok: false,
							text: "",
							error: `no files matched in ${args.root}` + (bits.length > 0 ? ` for ${bits.join(" and ")}` : "") + excl + `; scanned ${matched.scanned} entries`
						};
					}
					if (matched.truncated) return {
						ok: false,
						text: "",
						error: `matched too many entries (stopped after ${matched.scanned}); narrow the pattern or use a deeper root to keep the batch reviewable`
					};
					resolvedPaths = matched.paths;
					if (executionSnapshot !== void 0) {
						const enumerated = matched.paths.map((target) => captureTargetSnapshot(target)).filter((target) => target !== void 0);
						effectiveSnapshot = {
							...executionSnapshot,
							pattern: false,
							targets: enumerated
						};
					}
				}
				const deleteCtx = {
					stateDir: deps.stateDir,
					env: deps.env,
					retentionDays: currentRetentionDays,
					confirmFileCount: currentConfirmFileCount,
					confirmBytes: currentConfirmBytes,
					...currentCrossVolumeCopy ? { crossVolumeCopy: true } : {},
					destination: currentDestination,
					...deps.recyclerMany === void 0 ? {} : { recycler: deps.recyclerMany },
					...deps.permanentDeleteRisk === void 0 ? {} : { permanentDeleteRisk: deps.permanentDeleteRisk },
					...deps.makeMeasureBounded === void 0 ? {} : { makeMeasureBounded: deps.makeMeasureBounded },
					requestApproval: deps.requestApproval,
					...effectiveSnapshot === void 0 ? {} : { executionSnapshot: effectiveSnapshot },
					now,
					afterMove: async () => {
						try {
							await requestCleanup({
								stateDir: deps.stateDir,
								limit: MAX_PRUNE_PER_RUN,
								minIntervalMs: AUTO_PRUNE_INTERVAL_MS,
								mode: "expired"
							});
						} catch {}
						return [];
					}
				};
				const base = {
					preview: args.preview === true,
					...typeof args.reason === "string" ? { reason: args.reason } : {}
				};
				if (resolvedPaths.length === 1) {
					const result = await deletePath({
						...base,
						path: resolvedPaths[0]
					}, deleteCtx);
					if (!result.ok) return {
						ok: false,
						text: "",
						error: result.error
					};
					if (result.kind === "preview") return {
						ok: true,
						text: describePreview(result, currentRetentionDays, normalizeDestination(currentDestination))
					};
					if (result.kind === "recycled") return {
						ok: true,
						text: describeRecycled(result)
					};
					return {
						ok: true,
						text: describeMoved(result, currentRetentionDays)
					};
				}
				return deleteMany(resolvedPaths, base, deleteCtx);
			}
		}),
		makeTool({
			name: "safe_zone_list",
			description: "List what is currently in the safe zone, newest last, with ids you can pass to safe_zone_restore.",
			parameters: { limit: {
				type: "integer",
				description: "Max entries to show (default 20)."
			} },
			beforeExecute: pruneIfDue,
			async execute(args) {
				const { entries, corrupt } = await listSafeZoneDetailed(deps.stateDir);
				if (corrupt !== void 0) return {
					ok: false,
					text: "",
					error: `the safe zone index is corrupt and cannot be read: ${corrupt}\nEntries may still exist on disk under items/. Nothing has been deleted. Repair or move aside index.json, then retry. Deletions are refused while the index is unreadable.`
				};
				if (entries.length === 0) return {
					ok: true,
					text: "safe zone is empty"
				};
				const limit = clampLimit(args.limit);
				const shown = entries.slice(-limit);
				const lines = shown.map((e) => `${e.id}  ${e.isDirectory ? "[dir] " : "[file]"}  ${humanBytes(e.bytes)}  ${new Date(e.expiresAt).toISOString().slice(5, 10)}  ${e.originalPath}`);
				return {
					ok: true,
					text: `${entries.length} entr${entries.length === 1 ? "y" : "ies"} in the safe zone (${humanBytes(safeZoneBytes(entries))}):\n` + lines.join("\n") + (entries.length > shown.length ? limit >= 200 ? `\n… ${entries.length - shown.length} older entr(ies) not shown; this view is capped at 200 — restore or clear entries to shorten the list rather than paging further` : `\n… ${entries.length - shown.length} older entr(ies) not shown; pass a larger limit (max 200)` : "")
				};
			}
		}),
		makeTool({
			name: "safe_zone_restore",
			description: "Restore an item from the safe zone back to where it was deleted from. If that path is occupied, it restores next to it with a .restored-<timestamp> suffix instead of overwriting.",
			parameters: { id: {
				type: "string",
				required: true,
				description: "Safe-zone id (from safe_delete or safe_zone_list)."
			} },
			beforeExecute: pruneIfDue,
			async execute(args) {
				const id = String(args.id ?? "");
				if (id === "") return {
					ok: false,
					text: "",
					error: "id is required"
				};
				const { restoredTo } = await restoreFromSafeZone(deps.stateDir, id);
				appendAudit(deps.stateDir, {
					event: "restore",
					target: restoredTo,
					tool: "safe_zone_restore",
					detail: `id=${id}`
				});
				return {
					ok: true,
					text: `restored to: ${restoredTo}`
				};
			}
		}),
		makeTool({
			name: "safe_zone_status",
			description: "Show the safe zone state: entry count, total size, retention window, and background cleanup progress.",
			parameters: {},
			beforeExecute: pruneIfDue,
			async execute() {
				const { entries, corrupt } = await listSafeZoneUnordered(deps.stateDir);
				const total = safeZoneBytes(entries);
				let next = entries[0];
				for (const e of entries) if (next === void 0 || e.movedAt < next.movedAt) next = e;
				const job = readCleanupJob(deps.stateDir);
				return {
					ok: true,
					text: [
						`dir: ${deps.stateDir}`,
						...corrupt === void 0 ? [`entries: ${entries.length}  size: ${humanBytes(total)}`] : [`entries: UNKNOWN — index corrupt (${corrupt})`, "entries may still exist on disk under items/; nothing was deleted"],
						`retention: ${valueOf(deps.retentionDays) ?? 1}d (time-only, no capacity cap)`,
						`auto prune: ${valueOf(deps.autoPrune) === false ? "off (manual only)" : "on"}`,
						job === null ? "cleanup: never run" : `cleanup: ${job.outcome}${job.outcome === "running" ? ` (pid ${job.pid ?? "?"})` : ""}${job.recycled > 0 ? `, recycled ${job.recycled}` : ""}${job.skipped > 0 ? `, skipped ${job.skipped}` : ""}${job.lastError === void 0 ? "" : `, last error: ${job.lastError}`}${job.blockedReason === void 0 ? "" : `, blocked: ${job.blockedReason}`}`,
						`prune to: ${canRecycle() ? "system recycle bin (restorable)" : `NOT SUPPORTED on ${process.platform} — entries stay put`}`,
						`confirm over: ${describeThresholds(deps)}`,
						next !== void 0 ? `oldest expires in ${Math.max(0, Math.round((next.expiresAt - now()) / 864e5))}d` : "safe zone is empty"
					].join("\n")
				};
			}
		}),
		makeTool({
			name: "safe_zone_check",
			description: "Read-only health check of the composition under $DSH_HOME: profile package.json parseable, cordis.patch.yml readable, row ids not duplicated across layers (duplicates break the next boot). Writes nothing.",
			parameters: {},
			beforeExecute: pruneIfDue,
			async execute() {
				const text = checkComposition(deps.env);
				return {
					ok: text.includes("[FAIL]") ? false : true,
					text
				};
			}
		}),
		makeTool({
			name: "safe_zone_journal",
			description: "Tail the audit trail: every blocked shell delete, blocked write to a boot-critical file, approval ask, deletion, restore and prune, newest first. Use it to answer \"what happened\" rather than \"what is in the safe zone now\".",
			parameters: { n: {
				type: "integer",
				description: "Number of records to show (default 20, max 200)."
			} },
			beforeExecute: pruneIfDue,
			async execute(args) {
				const limit = clampLimit(args.n);
				const records = readAudit(deps.stateDir, limit);
				if (records.length === 0) return {
					ok: true,
					text: "journal is empty"
				};
				return {
					ok: true,
					text: records.map((r) => {
						const parts = [r.at.slice(0, 19).replace("T", " "), r.event];
						if (r.tool !== void 0) parts.push(`tool=${r.tool}`);
						if (r.target !== void 0) parts.push(r.target);
						if (r.detail !== void 0) parts.push(`(${r.detail})`);
						return parts.join("  ");
					}).join("\n")
				};
			}
		})
	];
}
/**
* 只读体检：不写任何文件、不建快照。
*
* 检查项：profile 的 `package.json` 可解析、`cordis.patch.yml` 可读且非空、
* 行 id 不跨层重复。
*/
function checkComposition(env) {
	const dshHome = env.dshHome ?? path.join(env.home, ".dsh");
	const profilesRoot = path.join(dshHome, "profiles");
	const lines = [];
	let failed = false;
	const profileDirs = [];
	try {
		for (const name of readdirSync(profilesRoot)) {
			const dir = path.join(profilesRoot, name);
			if (existsSync(path.join(dir, "package.json"))) profileDirs.push(dir);
		}
	} catch {}
	const rowIdsByFile = /* @__PURE__ */ new Map();
	for (const dir of profileDirs) {
		const manifest = path.join(dir, "package.json");
		try {
			JSON.parse(readFileSync(manifest, "utf8"));
			lines.push(`[ok] ${manifest}`);
		} catch (error) {
			failed = true;
			lines.push(`[FAIL] ${manifest} — ${error instanceof Error ? error.message : String(error)}`);
		}
		const patch = path.join(dir, "cordis.patch.yml");
		if (existsSync(patch)) try {
			const text = readFileSync(patch, "utf8");
			if (text.trim() === "") {
				failed = true;
				lines.push(`[FAIL] ${patch} — empty patch file`);
			} else {
				lines.push(`[ok] ${patch}`);
				const ids = /* @__PURE__ */ new Map();
				const duplicatesInFile = [];
				let line = 0;
				for (const raw of text.split(/\r?\n/)) {
					line += 1;
					const match = /^\s*-\s+id:\s*(\S+)/.exec(raw);
					if (match === null) continue;
					const id = match[1];
					const previous = ids.get(id);
					if (previous !== void 0) {
						duplicatesInFile.push(`${id}（${previous} 与 ${patch}:${line}）`);
						continue;
					}
					ids.set(id, `${patch}:${line}`);
				}
				if (duplicatesInFile.length > 0) {
					failed = true;
					lines.push(`[FAIL] ${patch} — duplicate row id(s) in the same patch:`);
					for (const d of duplicatesInFile) lines.push(`       ${d}`);
				}
				rowIdsByFile.set(patch, ids);
			}
		} catch (error) {
			failed = true;
			lines.push(`[FAIL] ${patch} — ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const seen = /* @__PURE__ */ new Map();
	for (const [, ids] of rowIdsByFile) for (const [id, where] of ids) {
		const previous = seen.get(id);
		if (previous !== void 0) {
			failed = true;
			lines.push(`[FAIL] duplicate row id "${id}": ${previous} and ${where}`);
		} else seen.set(id, where);
	}
	if (profileDirs.length === 0) lines.push("no profiles found to check");
	lines.unshift(`safe_zone_check: ${failed ? "FAIL" : "PASS"}`);
	lines.push(failed ? "Fix the FAIL items before restarting dsh." : "Composition looks safe to restart.");
	return lines.join("\n");
}
//#endregion
export { resolveMatchedTargets as i, createTools as n, normaliseDeleteTargets as r, checkComposition as t };
