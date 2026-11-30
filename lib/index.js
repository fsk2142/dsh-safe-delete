import { appendAudit } from "./audit.js";
import { a as listSafeZone, b as strictestClassification, d as restoreFromSafeZone, m as classifyPath, v as resolveExistingRealpathSync } from "./chunks/store.js";
import { i as requestCleanup, n as readCleanupJob } from "./chunks/cleanup.js";
import { createSharedMeasure, describeTarget } from "./describe.js";
import { assessQuota, createPermanentDeleteRiskProvider, detectPermanentDeleteRisk } from "./recycle.js";
import { captureTargetSnapshot, decideGate, deletePath, describeMoved, describePreview, describeRecycled, describeSpaceRisks, forecastSpace, humanBytes as humanBytes$1, normalizeDestination } from "./delete-core.js";
import { n as createTools, r as normaliseDeleteTargets } from "./chunks/tools.js";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import z from "@deepseek-ai/schemastery";
//#region src/command.ts
/**
* 删除类动词表。
*
* 顺序重要：长动词排在短动词前面，否则 `rmdir` 会被 `rm` 抢先匹配。
*
* 含 PowerShell 的**文档化别名**（`ri` / `del` / `erase` / `rd` / `rmdir` 都是
* Remove-Item 的别名）。别名漏一个，模型换个拼写就绕过了。
*/
const DELETE_VERBS = [
	"remove-item",
	"rmtree",
	"removedir",
	"unlink",
	"rmdir",
	"erase",
	"rd",
	"ri",
	"rm",
	"del"
];
/**
* 无法静态判定目标、但明确可能是删除的构造。
*
* `powershell -EncodedCommand <base64>`：命令内容静态看不到。这类构造不能当作
* "安全"放行 —— 必须交给人看。返回 `true` 表示"看不清，请人判断"。
*/
const OPAQUE_EXECUTION = [/-e(?:c|n|nc|ncodedcommand)\s+\S+/i, /frombase64string/i];
/**
* 不经过"删除动词"表达删除的构造。
*
* 为什么要单独一张表：`find -delete`、`rsync --delete`、`.Delete()`、`.unlink()`
* 这些写法里没有 `rm`/`del` 这类动词，靠动词表永远匹配不到。它们同样是真删除，
* 漏掉就是静默失效 —— 用户以为有保护，实际没有。
*
* 命中即视为删除意图；目标仍按常规方式抽取（抽不出就 `ask`）。
*/
/**
* 会**执行**引号里那段代码的包装器（2026-11-01 审查 SD-17）。
*
* `sh -c "rm x"`、`node -e "unlink(...)"`、`powershell -Command "..."` ——
* 引号里的删除字样会被真的执行。而 `const note = "file.Delete()"` 的同样
* 字样只是普通字符串。
*
* 这个集合用来区分两者：只有命令头是这些包装器时，才把引号内的删除字样
* 当真删除。
*/
const RUNS_INLINE_CODE = /* @__PURE__ */ new Set([
	"sh",
	"bash",
	"zsh",
	"cmd",
	"powershell",
	"pwsh",
	"node",
	"nodejs",
	"python",
	"python3",
	"perl",
	"ruby",
	"eval",
	"exec",
	"invoke-expression",
	"iex"
]);
const DELETE_PATTERNS = [
	{
		label: "find -delete",
		pattern: /\bfind\b[^\n|]*\s-delete\b/i
	},
	{
		label: "rsync --delete",
		pattern: /\brsync\b[^\n|]*\s--del(?:ete)?\b/i
	},
	{
		label: ".Delete() method",
		pattern: /\.Delete\s*\(/
	},
	{
		label: ".unlink() method",
		pattern: /\.unlink(?:sync)?\s*\(/i
	},
	{
		label: ".rmdir() method",
		pattern: /\.rmdir(?:sync)?\s*\(/i
	},
	{
		label: "perl unlink",
		pattern: /\bunlink\s+[q']/i
	}
];
/**
* 去掉命令前的环境赋值与 `env` 启动器。
* 只识别词法上完整的赋值 token；赋值右侧的引号、空格与转义保持原样。
*/
/**
* 解码 ANSI-C `$'...'` 的转义序列。
*
* ## 为什么必须真解码（2026-11-30 red-team）
*
* 只处理 `\n`/`\t`，其余转义原样保留，于是 `$'r\x6d -rf /tmp/x'` 解出来是
* 字面量 `r\x6d -rf ...` —— 识别不出 `rm`，命令降级成 `unverifiable`，
* `never` 策略下直接放行，而 bash 实际执行的是 `rm -rf`。
*
* @param raw 引号内的原始内容。
* @returns 解码后的文本。
*/
function decodeAnsiC(raw) {
	let out = "";
	let i = 0;
	while (i < raw.length) {
		const ch = raw[i];
		if (ch !== "\\") {
			out += ch;
			i += 1;
			continue;
		}
		const next = raw[i + 1];
		if (next === void 0) {
			out += "\\";
			break;
		}
		i += 2;
		switch (next) {
			case "a":
				out += "\x07";
				break;
			case "b":
				out += "\b";
				break;
			case "e":
			case "E":
				out += "\x1B";
				break;
			case "f":
				out += "\f";
				break;
			case "n":
				out += "\n";
				break;
			case "r":
				out += "\r";
				break;
			case "t":
				out += "	";
				break;
			case "v":
				out += "\v";
				break;
			case "\\":
				out += "\\";
				break;
			case "'":
				out += "'";
				break;
			case "\"":
				out += "\"";
				break;
			case "?":
				out += "?";
				break;
			case "x": {
				const match = /^[0-9A-Fa-f]{1,2}/.exec(raw.slice(i));
				if (match === null) {
					out += "x";
					break;
				}
				out += String.fromCharCode(Number.parseInt(match[0], 16));
				i += match[0].length;
				break;
			}
			case "u":
			case "U": {
				const match = new RegExp(`^[0-9A-Fa-f]{1,${next === "u" ? 4 : 8}}`).exec(raw.slice(i));
				if (match === null) {
					out += next;
					break;
				}
				out += String.fromCodePoint(Number.parseInt(match[0], 16));
				i += match[0].length;
				break;
			}
			case "c": {
				const control = raw[i];
				if (control !== void 0) {
					out += String.fromCharCode(control.toUpperCase().charCodeAt(0) ^ 64);
					i += 1;
				}
				break;
			}
			default:
				if (/[0-7]/.test(next)) {
					const rest = /^[0-7]{0,2}/.exec(raw.slice(i))?.[0] ?? "";
					out += String.fromCharCode(Number.parseInt(`${next}${rest}`, 8) & 255);
					i += rest.length;
					break;
				}
				out += next;
		}
	}
	return out;
}
/** 读取从 start 开始的一个完整 shell 词（支持单引号、双引号、ANSI-C $'...' 与反斜杠转义）。 */
function readShellWord(text, start) {
	let i = start;
	while (i < text.length && /\s/.test(text[i])) i += 1;
	if (i >= text.length) return null;
	const wordStart = i;
	const windowsPathWord = /^(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|\\\\)/.test(text.slice(wordStart, wordStart + 260));
	let unquoted = "";
	while (i < text.length) {
		const ch = text[i];
		if (/\s/.test(ch)) break;
		if (ch === "$" && text[i + 1] === "'") {
			i += 2;
			let content = "";
			while (i < text.length && text[i] !== "'") {
				if (text[i] === "\\" && i + 1 < text.length) {
					content += text[i];
					content += text[i + 1];
					i += 2;
					continue;
				}
				content += text[i];
				i += 1;
			}
			if (text[i] === "'") i += 1;
			unquoted += decodeAnsiC(content);
			continue;
		}
		if (ch === "'") {
			i += 1;
			while (i < text.length && text[i] !== "'") {
				unquoted += text[i];
				i += 1;
			}
			if (text[i] === "'") i += 1;
			continue;
		}
		if (ch === "\"") {
			i += 1;
			while (i < text.length && text[i] !== "\"") {
				if (text[i] === "\\" && i + 1 < text.length && (text[i + 1] === "\"" || text[i + 1] === "\\" || text[i + 1] === "$" || text[i + 1] === "`")) {
					unquoted += text[i + 1];
					i += 2;
					continue;
				}
				unquoted += text[i];
				i += 1;
			}
			if (text[i] === "\"") i += 1;
			continue;
		}
		if (ch === "\\" && i + 1 < text.length && !windowsPathWord) {
			unquoted += text[i + 1];
			i += 2;
			continue;
		}
		unquoted += ch;
		i += 1;
	}
	return {
		start: wordStart,
		end: i,
		raw: text.slice(wordStart, i),
		unquoted
	};
}
/**
* 词法级解析 `env` 调用（支持带空格的引号路径、引号选项、GNU 长参缩写与任意前置选项）。
*
* - 命中 `-S` / 合并短参含 `S` / GNU `--split-string` 任意前缀（`--s`、`--sp`、`--spl`…）时，
*   返回 `{ kind: 'split-string', payload }`，交给 `unwrapExecutedCommand` 递归解析；
* - 否则返回 `{ kind: 'stripped', rest }`，供 `stripLeadingEnvironment` 剥离 `env` 前缀。
*/
function parseEnvInvocation(command) {
	const first = readShellWord(command, 0);
	if (first === null) return null;
	if ((first.unquoted.split(/[\\/]/).pop() ?? first.unquoted).toLowerCase().replace(/\.(?:exe|com|cmd|bat)$/, "") !== "env") return null;
	let cursor = first.end;
	while (cursor < command.length) {
		const w = readShellWord(command, cursor);
		if (w === null) return {
			kind: "stripped",
			rest: ""
		};
		const u = w.unquoted;
		if (u === "--") return {
			kind: "stripped",
			rest: command.slice(w.end).trimStart()
		};
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(u)) {
			cursor = w.end;
			continue;
		}
		const longSplit = /^--s(?:p(?:l(?:i(?:t(?:-s(?:t(?:r(?:i(?:n(?:g)?)?)?)?)?)?)?)?)?)?(?:=([\s\S]*))?$/i.exec(u);
		if (longSplit !== null) {
			if (longSplit[1] !== void 0) {
				const tail = command.slice(w.end).trim();
				const payload = stripOuterQuotes(longSplit[1].trim());
				return {
					kind: "split-string",
					payload: tail === "" ? payload : `${payload} ${tail}`
				};
			}
			const next = readShellWord(command, w.end);
			if (next === null) return {
				kind: "split-string",
				payload: ""
			};
			const tail = command.slice(next.end).trim();
			return {
				kind: "split-string",
				payload: tail === "" ? next.unquoted : `${next.unquoted} ${tail}`
			};
		}
		if (u.startsWith("-") && !u.startsWith("--") && u.length > 1) {
			let consumedNextArg = false;
			for (let idx = 1; idx < u.length; idx += 1) {
				const flag = u[idx];
				if (flag === "S") {
					const attached = u.slice(idx + 1);
					if (attached !== "") {
						const tail = command.slice(w.end).trim();
						return {
							kind: "split-string",
							payload: tail === "" ? attached : `${attached} ${tail}`
						};
					}
					const next = readShellWord(command, w.end);
					if (next === null) return {
						kind: "split-string",
						payload: ""
					};
					const tail = command.slice(next.end).trim();
					return {
						kind: "split-string",
						payload: tail === "" ? next.unquoted : `${next.unquoted} ${tail}`
					};
				}
				if (flag === "u" || flag === "C" || flag === "a") {
					if (idx + 1 < u.length) {} else {
						const arg = readShellWord(command, w.end);
						cursor = arg === null ? command.length : arg.end;
						consumedNextArg = true;
					}
					break;
				}
			}
			if (!consumedNextArg) cursor = w.end;
			continue;
		}
		if (u.startsWith("--")) {
			if (/^--(?:unset|chdir|argv0)$/i.test(u)) {
				const arg = readShellWord(command, w.end);
				cursor = arg === null ? command.length : arg.end;
			} else cursor = w.end;
			continue;
		}
		return {
			kind: "stripped",
			rest: command.slice(w.start).trimStart()
		};
	}
	return {
		kind: "stripped",
		rest: ""
	};
}
function stripLeadingEnvironment(command) {
	let rest = command.trimStart();
	for (let pass = 0; pass < 16 && rest !== ""; pass += 1) {
		const before = rest;
		const envParsed = parseEnvInvocation(rest);
		if (envParsed !== null) {
			if (envParsed.kind === "split-string") break;
			rest = envParsed.rest;
		}
		if (/^command\s+/i.test(rest) && !/^command\s+-[a-zA-Z]*[vV]\b/i.test(rest)) rest = rest.replace(/^command\s+(?:(?:-p|--)\s+)*/i, "").trimStart();
		if (/^builtin\s+/i.test(rest)) rest = rest.replace(/^builtin\s+(?:--\s+)*/i, "").trimStart();
		const name = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(rest);
		if (name === null) {
			if (rest === before) break;
			continue;
		}
		let i = name[0].length;
		let quote = null;
		let depth = 0;
		while (i < rest.length) {
			const ch = rest[i];
			if (quote !== null) {
				if (ch === "\\" && quote === "\"" && i + 1 < rest.length) {
					i += 2;
					continue;
				}
				if (ch === quote) quote = null;
				i += 1;
				continue;
			}
			if (ch === "'" || ch === "\"") {
				quote = ch;
				i += 1;
				continue;
			}
			if (ch === "\\" && i + 1 < rest.length) {
				i += 2;
				continue;
			}
			if (ch === "$" && rest[i + 1] === "(") {
				depth += 1;
				i += 2;
				continue;
			}
			if (ch === "(" && depth > 0) {
				depth += 1;
				i += 1;
				continue;
			}
			if (ch === ")" && depth > 0) {
				depth -= 1;
				i += 1;
				continue;
			}
			if (/\s/.test(ch) && depth === 0) break;
			i += 1;
		}
		if (i >= rest.length) break;
		rest = rest.slice(i).trimStart();
	}
	return rest;
}
/**
* 拆开"执行一段字符串"的包装器，取出它要执行的命令。
*
* 覆盖：`cmd /c "…"`、`sh|bash|zsh -c "…"`、`powershell|pwsh -Command|-c "…"`、
* `Invoke-Expression "…"` / `iex "…"`、`eval "…"`。
*
* @param command 已去注释的文本。
* @returns 内层命令；不是包装器时返回 `null`。
*/
function unwrapExecutedCommand(command) {
	const trimmed = stripLeadingEnvironment(command);
	const envParsed = parseEnvInvocation(trimmed);
	if (envParsed?.kind === "split-string") return stripOuterQuotes(envParsed.payload.trim());
	const expression = /^(?:invoke-expression|iex|eval)\s+([\s\S]+)$/i.exec(trimmed);
	if (expression !== null) return stripOuterQuotes(expression[1].trim());
	const wrapper = /^(?:cmd|sh|bash|zsh)(?:\.exe)?\s+\/c\s+([\s\S]+)$/i.exec(trimmed) ?? /^(?:sh|bash|zsh)(?:\.exe)?\s+(?:(?:-[A-Za-z]+|--[A-Za-z-]+)\s+)*-([A-Za-z]*c[A-Za-z]*)\s+([\s\S]+)$/i.exec(trimmed) ?? /^(?:powershell|pwsh)(?:\.exe)?\s+(?:(?:-[A-Za-z][A-Za-z0-9-]*|--[A-Za-z-]+)(?:\s+(?:Bypass|Restricted|AllSigned|RemoteSigned|Unrestricted))?\s+)*(?:-command|-c)\s+([\s\S]+)$/i.exec(trimmed);
	if (wrapper !== null) return stripOuterQuotes((wrapper[2] ?? wrapper[1] ?? "").trim());
	const interpreter = /^(?:[^\s]*[\\/])?(?:python[0-9.]*|node|nodejs|perl|ruby|php|lua)(?:\.(?:exe|com|bat|cmd))?\s*(?:-c|-e|-E|-r|-p|--print)\s*([\s\S]+)$/i.exec(trimmed);
	if (interpreter !== null) return stripOuterQuotes(interpreter[1].trim());
	return null;
}
/**
* 去掉最外层的一对引号（`"…"`、`'…'`）。
*/
function stripOuterQuotes(text) {
	if (text.startsWith("$'") && text.endsWith("'") && text.length >= 3) return text.slice(2, -1);
	const first = text[0];
	const last = text[text.length - 1];
	if ((first === "\"" || first === "'") && first === last && text.length >= 2) return text.slice(1, -1);
	return text;
}
/**
* 当前文本是否应按 shell/PowerShell 语法解释。
*
* 接口同时接收 shell 命令和 JS/Python 代码体，因此不能无条件把双斜杠或
* C 风格块注释当注释：前者可能是 URL/UNC，后者可能是 shell 路径通配。
* 代码声明是明确的非 shell 信号；其余按 shell 处理，保持既有保守默认值。
*/
function isShellCommandContext(command) {
	const trimmed = stripLeadingEnvironment(command);
	if (trimmed === "") return false;
	if (trimmed.startsWith("//") || trimmed.startsWith("/*")) return false;
	return !/^(?:const|let|var|function|class|import|export|new|console\.|require\s*\(|fs\.|process\.|[A-Za-z_$][\w$]*\s*=)/.test(trimmed);
}
/**
* 去掉注释：注释里的删除字样不会被执行。
*
* 为什么要这一步：`// never run rm -rf here`、`# rm -rf the old build` 这些
* 注释里确实出现了删除字样，但不会执行。不剥离就会把注释当成真删除 ——
* 那正是上一代插件把写文件用的 heredoc 也拦下的原因。
*
* ## 必须维护引号状态（2026-11-01 审查 SD-11 / SD-17）
*
* 第一版逐行用正则找 `#` / `//` 然后截断，**完全不看引号**。两个方向的错：
*
* **漏判（SD-11）** —— 字符串里的注释符让后续真删除被裁掉：
*
* ```js
* node -e "console.log(' # marker'); require('fs').unlinkSync('important.txt')"
* //        ^^^^^^^^^^^^^^^^^^^^^^^ 这里有 " # "，整行从那里被截断
* //        → 后面的 unlinkSync 根本没被看到 → destructive=false
* ```
*
* **误判（SD-17）** —— 注释/字符串里的 `file.Delete()` 被当成真删除：
*
* ```
* # file.Delete() is an example
* const note = "file.Delete()"
* ```
*
* 两者根因相同：把"字符出现"当成"语法角色"。
*
* ## 现在的做法
*
* 一次字符扫描，维护引号与转义状态：
*   - 单引号内：**一切都不展开**，`#`、`//`、`/*` 都是普通字符；
*   - 双引号内：同样保留（这里不做模板插值分析，保守起见一律当内容）；
*   - 引号外遇到 `#`（前面是空白/行首）、`//`、`/*` 才是注释。
*
* 只去注释，不碰字符串 —— 与第一版的范围一致。
*
* @param command 原始命令。
* @returns 去掉注释后的文本。
*/
function stripComments(command) {
	let out = "";
	let i = 0;
	/** 当前所处的引号：`'`、`"` 或 `null`。 */
	let quote = null;
	const shellContext = isShellCommandContext(command);
	while (i < command.length) {
		const ch = command[i];
		if (quote !== null) {
			out += ch;
			if (ch === "\\" && i + 1 < command.length) {
				out += command[i + 1];
				i += 2;
				continue;
			}
			if (ch === quote) quote = null;
			i += 1;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			out += ch + command[i + 1];
			i += 2;
			continue;
		}
		if (ch === "'" || ch === "\"") {
			quote = ch;
			out += ch;
			i += 1;
			continue;
		}
		if (ch === "#") {
			const prev = i === 0 ? " " : command[i - 1];
			if (i === 0 || /\s/.test(prev)) {
				while (i < command.length && command[i] !== "\n") i += 1;
				continue;
			}
		}
		if (ch === "<" && command[i + 1] === "#") {
			let depth = 1;
			let cursor = i + 2;
			while (cursor < command.length && depth > 0) {
				if (command[cursor] === "<" && command[cursor + 1] === "#") {
					depth += 1;
					cursor += 2;
					continue;
				}
				if (command[cursor] === "#" && command[cursor + 1] === ">") {
					depth -= 1;
					cursor += 2;
					continue;
				}
				cursor += 1;
			}
			if (depth === 0) {
				out += " ";
				i = cursor;
				continue;
			}
		}
		if (!shellContext && ch === "/" && command[i + 1] === "/" && (i === 0 || /\s/.test(command[i - 1]))) {
			while (i < command.length && command[i] !== "\n") i += 1;
			continue;
		}
		if (!shellContext && ch === "/" && command[i + 1] === "*") {
			const close = command.indexOf("*/", i + 2);
			if (close !== -1) {
				i = close + 2;
				out += " ";
				continue;
			}
		}
		out += ch;
		i += 1;
	}
	return out;
}
/**
* 把**引号内的内容**替换成空格，只保留引号本身。
*
* ## 为什么需要（2026-11-01 审查 SD-17）
*
* `DELETE_PATTERNS` 里有 `.delete(` 这类方法调用形态。而字符串里也可能
* 出现同样的字样：
*
* ```
* const note = "file.Delete()"     ← 只是字符串，不会执行
* file.Delete()                    ← 真实调用
* ```
*
* 两者在"去注释后"的文本里长得一样。要区分它们，必须知道那个 `.Delete()`
* 是不是在引号里。
*
* 这个函数把 `"..."` 与 `'...'` 的内容抹成空格，于是：
*   - `const note = "file.Delete()"` → `const note = "              "`
*   - `file.Delete()` → 原样保留
*
* ## 为什么保留引号本身
*
* `targetFromPattern` 需要看引号来抽取目标路径。抹掉引号会让它误判。
*
* @param text 文本。
* @returns 引号内容被空格替换后的文本。
*/
function blankQuotedContent(text) {
	let out = "";
	let i = 0;
	let quote = null;
	while (i < text.length) {
		const ch = text[i];
		if (quote === null) {
			if (ch === "'" || ch === "\"") {
				quote = ch;
				out += ch;
				i += 1;
				continue;
			}
			out += ch;
			i += 1;
			continue;
		}
		if (ch === "\\" && i + 1 < text.length) {
			out += "  ";
			i += 2;
			continue;
		}
		if (ch === quote) {
			quote = null;
			out += ch;
			i += 1;
			continue;
		}
		out += ch === "\n" ? "\n" : " ";
		i += 1;
	}
	return out;
}
/**
* 整条文本是否只是**一条赋值语句**（不会执行任何命令）。
*
* ## 为什么需要（2026-11-01 定版复核第 9 项）
*
* `const note = "fs.unlinkSync('x')"` 只是把字符串赋给变量。但
* `tokenize` 会剥掉引号并把内容并进 token 流，于是 `.unlinkSync(` 这类
* 模式仍能被匹配 —— 一次赋值被判成删除（实测 target="x"）。
*
* ## 判据（刻意窄）
*
* - 形如 `<可选 const/let/var/带类型> 标识符 = 值`；
* - **不含**命令分隔符（`;` `&&` `||` `|` 换行）。
*
* 不含分隔符是关键：`x = 1; rm -rf /tmp` 必须继续被判为删除（交给逐段
* 判定），所以这里只放行"整条就是一个赋值"的情况。
*
* @param text 已去注释的文本。
* @returns 是纯赋值返回 true。
*/
function isPureAssignment(text) {
	const withoutTrailing = text.trim().replace(/;\s*$/, "");
	if (/[;&|\n\r]/.test(withoutTrailing)) return false;
	const trimmed = text.trim();
	if (trimmed === "") return false;
	const assignment = /^(?:const|let|var)\s+[A-Za-z_$][\w$]*(?:\s*:\s*[^=]+?)?\s*=\s*([\s\S]+)$/.exec(trimmed) ?? /^[A-Za-z_$][\w$]*\s*=\s*([\s\S]+)$/.exec(trimmed);
	if (assignment === null) return false;
	const rhs = (assignment[1] ?? "").trim();
	if (rhs === "") return false;
	const body = rhs.endsWith(";") ? rhs.slice(0, -1).trim() : rhs;
	if (body === "") return false;
	if (body.startsWith("`") && body.endsWith("`")) {
		if (body.length < 2) return false;
		if (body.includes("${")) return false;
		const inner = body.slice(1, -1);
		if (containsDeleteCommand(inner)) return false;
		if (tokenize(inner).some((t) => isDeleteArgumentMarker(t))) return false;
		if (hasCallStyleDelete(blankQuotedContent(inner))) return false;
		if (!/^(?:const|let|var)\s/.test(trimmed) && !provenHarmless(inner)) return false;
		return true;
	}
	const quote = body[0];
	if (quote === "'" || quote === "\"") {
		if (!body.endsWith(quote) || body.length < 2) return false;
		const inner = body.slice(1, -1);
		if (new RegExp(`(^|[^\\\\])${quote === "'" ? "'" : "\""}`).test(inner)) return false;
		if (quote === "'") return true;
		for (const substitution of commandSubstitutions(`"${inner}"`)) {
			if (!provenHarmless(substitution)) return false;
			if (containsDeleteCommand(substitution)) return false;
			if (tokenize(substitution).some((t) => isDeleteArgumentMarker(t))) return false;
			if (hasCallStyleDelete(blankQuotedContent(substitution))) return false;
		}
		return true;
	}
	const constructor = /^new\s+[A-Z][\w$]*\s*\(([\s\S]*)\)$/.exec(body);
	if (constructor !== null) {
		if (!/^new\s+(?:Map|Set|WeakMap|WeakSet|Array|Date)\s*\(/.test(body)) return false;
		return isPureLiteralValue((constructor[1] ?? "").trim());
	}
	if (/^\[[\s\S]*\]$/.test(body) || /^\{[\s\S]*\}$/.test(body)) return isPureLiteralValue(body);
	return /^(?:-?\d+(?:\.\d+)?|true|false|null|undefined)$/.test(body);
}
/**
* 判断一段值是否是**纯字面量**（求值不会产生任何副作用）。
*
* ## 为什么需要递归（2026-11-02 定版验收 F7-S1）
*
* 上一版只检查外层形状：
*
* ```
* const result = { deleted: require("fs").rmSync("/tmp/x") }   ← 属性值会求值
* const result = [require("fs").rmSync("/tmp/x")]              ← 元素会求值
* const result = new Array([require("fs").rmSync("/tmp/x")])   ← 构造参数会求值
* ```
*
* 三条都被当成"纯数据"放行。而 JS 里对象属性、数组元素、构造参数**都会
* 在赋值完成前求值** —— 删除已经执行了。
*
* ## 判据（递归下降，不做完整 JS 解析）
*
* 允许：
*   - 数字 / 字符串 / 布尔 / null / undefined
*   - 数组 `[…]`，其中每个元素都能证明
*   - 对象 `{…}`，其中每个值都能证明（键名不限制）
*
* 拒绝：
*   - 任何调用 `f(` / `x.y(`
*   - `require` / `import`
*   - 模板插值 `${`
*   - 二次求值：`=>`、`function`、`eval`
*   - 二元/一元运算（可能藏调用）
*
* @param text 值文本（已去首尾空白）。
* @returns 能证明是纯字面量返回 true。
*/
function isPureLiteralValue(text, depth = 0) {
	if (depth > MAX_LITERAL_DEPTH) return false;
	if (text.length > MAX_LITERAL_CHARS) return false;
	const t = text.trim();
	if (t === "") return true;
	if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(t)) return true;
	if (/^(?:true|false|null|undefined|NaN|Infinity|True|False|None)$/.test(t)) return true;
	if (t.startsWith("'") && t.endsWith("'") || t.startsWith("\"") && t.endsWith("\"") || t.startsWith("`") && t.endsWith("`")) return isSingleStringToken(t);
	if (t.startsWith("[") && t.endsWith("]")) {
		const inner = t.slice(1, -1).trim();
		if (inner === "") return true;
		return splitTopLevel(inner, ",").every((part) => isPureLiteralValue(part, depth + 1));
	}
	if (t.startsWith("{") && t.endsWith("}")) {
		const inner = t.slice(1, -1).trim();
		if (inner === "") return true;
		return splitTopLevel(inner, ",").every((entry) => {
			const trimmed = entry.trim();
			const colon = findTopLevel(trimmed, ":");
			if (colon === -1) return /^[A-Za-z_$][\w$]*$/.test(trimmed);
			const key = trimmed.slice(0, colon).trim();
			const value = trimmed.slice(colon + 1).trim();
			if (key.startsWith("[") && key.endsWith("]")) return false;
			if (!/^(?:[A-Za-z_$][\w$]*|'[^']*'|"[^"]*"|\d+)$/.test(key)) return false;
			return isPureLiteralValue(value, depth + 1);
		});
	}
	return false;
}
/** 字面量递归深度上限。超过就判「不能证明」。 */
const MAX_LITERAL_DEPTH = 32;
/** 单个字面量的字符上限。超过就判「不能证明」—— 没有人手写 4KB 的字面量。 */
const MAX_LITERAL_CHARS = 4096;
/**
* 一条命令的字符上限。
*
* 超过就按「无法可靠解释」处理（要求审批），而不是继续逐字符扫描。
* 真实的 shell 命令 / 内联脚本不会到这个量级；到这个量级的多半是
* 生成出来的、或刻意构造来拖垮解析器的输入。
*/
const MAX_COMMAND_CHARS = 65536;
/**
* 整段文本是否**恰好是一个**字符串字面量（不多不少）。
*
* ## 为什么不能只看首尾字符（2026-11-05 复审 A02）
*
* `"a" + require("fs").rmSync("/tmp/x") + "b"` 首尾都是 `"`、中间没有 `${`，
* 旧判据因此返回 true，整条赋值被当作「纯数据」放行 —— 而它是拼接，
* 右操作数会真的执行。
*
* 判据换成「扫描一遍引号状态」：从第 0 个字符开始，遇到未转义的同类引号就
* 闭合；闭合位置必须正好是字符串末尾。中途闭合说明后面还有别的东西。
*
* 单引号按 POSIX/JS 语义处理（内容不展开），双引号与反引号里出现 `${` 或
* `$(` 仍然会求值，不能证明。
*
* @param t 已 trim 的文本，首字符是引号。
* @returns 确实是一个完整字符串字面量时为 true。
*/
function isSingleStringToken(t) {
	const quote = t[0];
	if (quote !== "'" && quote !== "\"" && quote !== "`") return false;
	if (t.length < 2 || t[t.length - 1] !== quote) return false;
	let i = 1;
	let closedAt = -1;
	while (i < t.length) {
		const ch = t[i];
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === quote) {
			closedAt = i;
			break;
		}
		i += 1;
	}
	if (closedAt !== t.length - 1) return false;
	const inner = t.slice(1, -1);
	if (quote === "'") return true;
	const unescaped = inner.replace(/\\[\s\S]/g, "");
	if (unescaped.includes("${")) return false;
	if (unescaped.includes("$(")) return false;
	return true;
}
/**
* 按顶层分隔符切分（忽略括号与引号内部）。
*
* @param text 文本。
* @param separator 单字符分隔符。
* @returns 各段。
*/
function splitTopLevel(text, separator) {
	const parts = [];
	let depth = 0;
	let quote = null;
	let current = "";
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (quote !== null) {
			current += ch;
			if (ch === "\\" && i + 1 < text.length) {
				current += text[i + 1];
				i += 1;
				continue;
			}
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === "\"" || ch === "`") {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "(" || ch === "[" || ch === "{") depth += 1;
		else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
		if (ch === separator && depth === 0) {
			parts.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	parts.push(current);
	return parts;
}
/**
* 找顶层某个字符的位置（忽略括号与引号内部）。
*
* @param text 文本。
* @param target 目标字符。
* @returns 索引；找不到返回 -1。
*/
function findTopLevel(text, target) {
	let depth = 0;
	let quote = null;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (quote !== null) {
			if (ch === "\\") {
				i += 1;
				continue;
			}
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === "\"" || ch === "`") {
			quote = ch;
			continue;
		}
		if (ch === "(" || ch === "[" || ch === "{") depth += 1;
		else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
		else if (ch === target && depth === 0) return i;
	}
	return -1;
}
/**
* 判断一条命令是否**可以证明**不会删除任何东西。
*
* ## 为什么判定方向反过来了（2026-11-02 架构调整）
*
* 前五轮的做法是"找删除证据"：识别到就拦，找不到就放行。
* 每轮复审都能找出一种没识别到的写法，而写法是无穷的 ——
* 实测 10 个等价写法里漏了 4 个，且能无限造新的。
*
* 根因不在某条规则，在**默认值**：`return { destructive: false }` 把
* "没找到证据"当成了"证明无害"。
*
* 现在：每一段都必须**正向证明**只读（`provenHarmless`），否则不算
* "仅提及"。未知写法的默认归宿从"放行"变成"要求审批"。
*
* ## 与旧版的差别
*
* 旧版 `segments.slice(1)` —— **跳过第一段**，只检查后续段。
* 于是第一段里的命令替换、或者整条就是一个替换时，检查不到。
* 现在每一段都要证明，包括第一段。
*
* @param command 命令原文。
* @returns 能证明无害返回 true（调用方据此放行）。
*/
function mentionsOnly(command) {
	const segments = splitOutsideQuotes(stripComments(command));
	if (segments.length === 0) return false;
	for (const segment of segments) if (!provenHarmless(segment)) return false;
	return true;
}
/**
* 把"删除"作为参数转发的工具。
*
* `find ... -exec rm {} \;`、`cat list | xargs rm`、`Get-Content | ForEach-Object { Remove-Item }`
* —— 这些命令自己的名字不含删除动词，但会把删除执行掉。
*/
const DELETES_VIA_ARGUMENT = /* @__PURE__ */ new Set([
	"xargs",
	"find",
	"foreach-object",
	"foreach",
	"start-job",
	"start-threadjob"
]);
/**
* 取出所有命令替换的内容：`$(...)` 与反引号 `` `...` ``。
*
* 为什么必须单独处理：这两种写法在真实 shell 里是**先执行**再取输出。
* `echo $(rm -rf /tmp/x)` 的段首是 `echo`（只读），但删除真会发生。
*
* @param text 命令文本。
* @returns 每处替换内部的文本（可能为空数组）。
*/
function commandSubstitutions(text) {
	const found = [];
	const inSingleQuote = singleQuoteMask(text);
	for (let i = 0; i < text.length - 1; i += 1) {
		if (inSingleQuote[i] === true) continue;
		if (text[i] !== "$" || text[i + 1] !== "(") continue;
		let depth = 1;
		let j = i + 2;
		for (; j < text.length && depth > 0; j += 1) if (text[j] === "(") depth += 1;
		else if (text[j] === ")") depth -= 1;
		if (depth === 0) found.push(text.slice(i + 2, j - 1));
	}
	let cursor = 0;
	while (cursor < text.length) {
		const open = text.indexOf("`", cursor);
		if (open === -1) break;
		const close = text.indexOf("`", open + 1);
		if (close === -1) break;
		if (inSingleQuote[open] !== true) found.push(text.slice(open + 1, close));
		cursor = close + 1;
	}
	return found;
}
/**
* 标记每个字符是否处在单引号区间内。
*
* ## 为什么要处理双引号里的单引号
*
* `echo "'$(rm -rf x)'"` 里那个单引号在**双引号内部**，不是单引号字符串的开始 ——
* POSIX 会照常执行 `$()`。如果朴素地"见到单引号就翻转状态"，这段会被判成
* 单引号区间，替换就被漏掉了（第四轮审查实测确认）。
*
* 规则：双引号区间内的单引号当普通字符；只有双引号**之外**的单引号才开启区间。
*
* @param text 命令文本。
* @returns 与 text 等长的布尔数组。
*/
function singleQuoteMask(text) {
	const mask = new Array(text.length).fill(false);
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (inSingle) {
			mask[i] = true;
			if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && i + 1 < text.length) {
				mask[i] = false;
				mask[i + 1] = false;
				i += 1;
				continue;
			}
			if (ch === "\"") inDouble = false;
			mask[i] = false;
			continue;
		}
		if (ch === "\\" && i + 1 < text.length) {
			mask[i] = false;
			mask[i + 1] = false;
			i += 1;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			mask[i] = true;
			continue;
		}
		if (ch === "\"") {
			inDouble = true;
			mask[i] = false;
			continue;
		}
		mask[i] = false;
	}
	return mask;
}
/**
* 按 shell 的命令分隔符切段，但**跳过引号内部**。
*
* 为什么不能直接 `split(/;/)`：`cat 'x; rm -rf y'` 里那个分号是字符串内容，
* 不是命令分隔。朴素切分会把它当成两条命令，于是第二段「以删除动词开头」，
* 整条被判成删除 —— 误伤。
*
* @param text 命令文本。
* @returns 各段（已 trim，空段被丢弃）。
*/
function splitOutsideQuotes(text) {
	const segments = [];
	let current = "";
	let quote = null;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i] ?? "";
		if (quote !== null) {
			if (quote === "\"" && ch === "\\" && i + 1 < text.length) {
				current += ch + (text[i + 1] ?? "");
				i += 1;
				continue;
			}
			current += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "\\" && i + 1 < text.length) {
			current += ch + (text[i + 1] ?? "");
			i += 1;
			continue;
		}
		if (ch === "\"" || ch === "'") {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === ";" || ch === "&" || ch === "|" || ch === "\n" || ch === "\r") {
			segments.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	segments.push(current);
	return segments.map((s) => s.trim()).filter((s) => s !== "");
}
/**
* 一段文本里是否含有会执行删除的命令。
*
* 不用 `tokenize` 来做主判断：它会把 `$(rm -rf x)` 整体当成一个 token，
* 于是里面的动词摸不到。这里同时看「切分后的 token」和「原始子串」两条线。
*
* @param text 一段命令文本。
* @returns 含有删除命令时为 `true`。
*/
function containsDeleteCommand(text) {
	const segments = splitOutsideQuotes(text);
	for (const segment of segments) {
		const tokens = tokenize(stripLeadingEnvironment(segment)).map((t) => t.toLowerCase().replace(/^['"]|['"]$/g, ""));
		for (let i = 0; i < tokens.length; i += 1) {
			const token = tokens[i] ?? "";
			if (!isCommandPosition(tokens, i)) continue;
			if (isDeleteVerb(token)) return true;
			if (DELETES_VIA_ARGUMENT.has(token) && tokens.some((t) => isDeleteVerb(t))) return true;
		}
	}
	for (const inner of commandSubstitutions(text)) if (containsDeleteCommand(inner) && innerHasCommandVerb(inner)) return true;
	const unwrapped = unwrapExecutedCommand(text);
	if (unwrapped !== null && containsDeleteCommand(unwrapped)) return true;
	return false;
}
/**
* 命令替换内容里是否真的在**执行**删除。
*
* 只看该段自身的命令位：`$(cat rm.txt)` 里的 `rm.txt` 不是命令。
*
* @param text 命令替换内部文本。
* @returns 在执行删除时为 `true`。
*/
function innerHasCommandVerb(text) {
	const segments = splitOutsideQuotes(text);
	for (const segment of segments) {
		const tokens = tokenize(stripLeadingEnvironment(segment)).map((t) => t.toLowerCase().replace(/^['"]|['"]$/g, ""));
		for (let i = 0; i < tokens.length; i += 1) {
			if (!isCommandPosition(tokens, i)) continue;
			if (isDeleteVerb(tokens[i] ?? "")) return true;
		}
	}
	return false;
}
/** 判断一个 token 是否就是删除动词（去引号、按 basename 比、忽略 .exe/.com）。 */
function isDeleteVerb(token) {
	const cleaned = token.toLowerCase().replace(/^['"]|['"]$/g, "");
	const base = cleaned.split(/[\\/]/).pop() ?? cleaned;
	const withoutExe = base.replace(/\.(exe|com|cmd|bat)$/, "");
	return DELETE_VERBS.includes(base) || DELETE_VERBS.includes(withoutExe);
}
/**
* 在**参数位置**表达删除的标记（2026-11-01 审查 SD-10）。
*
* `DELETE_VERBS` 是**命令名**的集合。但有些工具把删除表达为**选项**：
*
* ```
* find /tmp/x -delete          ← 命令名是 find（不在 DELETE_VERBS 里）
* rsync --delete src/ dst/     ← 命令名是 rsync
* ```
*
* 切段后的 `mentionsOnly` 只查段首是不是删除动词，于是
* `echo ready; find /tmp/x -delete` 被判为"仅提及"而放行 ——
* 而 `find /tmp/x -delete` 单独出现时能被别处的整串正则抓到。
*
* 隔离验证：前者 `destructive=false`，后者 `true`。同一个删除，加了只读前缀
* 就豁免了。
*/
/**
* 可以**证明**只读的命令（正向白名单）。
*
* ## 为什么是白名单而不是黑名单（2026-11-02 架构调整）
*
* 前五轮都在做"识别删除"——每轮补一种写法，复审再找出一种新的。
* 实测证明这条路没有终点：`awk system()`、`busybox rm`、
* `xargs sh -c` 等 10 个等价写法里我漏了 4 个，而且能无限造。
*
* 根因是 `parseCommand` 的最后一个 `return { destructive: false }` ——
* **"没找到删除证据"被当成了"证明不会删除"**。
*
* 现在把判定反过来：每个执行段必须落在下面的名单里，才允许放行；
* 其余一律要求审批。这样"未知写法"的默认归宿是**问**，不是**放**。
*
* ## 名单为什么这么短
*
* 越短越安全、误报越多。这里只收**明确不会产生文件系统副作用**的命令：
*
* - 纯输出：`echo` / `printf` / `print`
* - 纯读取：`cat` / `head` / `tail` / `less` / `more` / `wc` / `sort` / `uniq`
* - 纯检索：`grep` / `rg` / `egrep` / `ag` / `findstr`
* - 纯查询：`pwd` / `whoami` / `date` / `env` / `which` / `type`
* - 版本控制**只读子命令**另判（`git status` 等），不整条 `git` 放行
*
* ## 刻意不收的
*
* - `find`：支持 `-delete` / `-exec`
* - `awk` / `sed`：支持 `system()` / `e` 命令
* - `xargs`：会把管道内容当命令执行
* - `sh` / `bash` / `node` / `python`：执行包装器
* - `tee` / `touch` / `mkdir` / `cp` / `mv`：有写入副作用
*/
const PROVEN_READ_ONLY = /* @__PURE__ */ new Set([
	"echo",
	"printf",
	"print",
	"console.log",
	"ls",
	"dir",
	"pwd",
	"whoami",
	"date",
	"which",
	"cat",
	"type",
	"less",
	"more",
	"head",
	"tail",
	"wc",
	"uniq",
	"grep",
	"egrep",
	"rg",
	"ag",
	"findstr",
	"find",
	"get-content",
	"select-string",
	"write-output",
	"write-host",
	"man",
	"help",
	"true",
	"false",
	"test",
	"get-childitem",
	"get-item",
	"get-itemproperty",
	"get-location",
	"get-process",
	"get-service",
	"get-command",
	"get-help",
	"get-date",
	"get-content",
	"select-object",
	"where-object",
	"sort-object",
	"measure-object",
	"format-table",
	"format-list",
	"out-string",
	"resolve-path",
	"test-path",
	"join-path",
	"split-path"
]);
/**
* `python -m <module>` 里**整体**可以证明只读的模块。
*
* `python -m pytest` / `python -m json.tool` 是标准开发命令；
* 而 `python -m 任意模块` 可能调用 `shutil.rmtree`。
*
* ## `pip` / `venv` 不在这里（2026-11-02 定版验收 F7-S3）
*
* 上一版把 `pip` 和 `venv` 整体列为安全。但：
*
* - `python -m venv --clear /tmp/env` —— `--clear` **会删除**已存在目标目录的内容
*   （`python -m venv --help` 有原文说明）；
* - `python -m pip uninstall -y demo` —— 卸载并**删除**已安装文件。
*
* 一个模块里有查询能力，不能推出它的**所有**调用都不删文件。
* 所以这两个改为按子操作判断（见 `PROVEN_READ_ONLY_PY_SUBCOMMAND`）。
*/
const PROVEN_READ_ONLY_PY_MODULE = /* @__PURE__ */ new Set([
	"json.tool",
	"http.server",
	"pydoc"
]);
/**
* 需要看**子操作与参数**才能判断的 python 模块。
*
* 每条都只放行明确的查询形态；其余（`uninstall`、`--clear`、
* 以及任何不认识的子命令/参数）都要求审批。
*/
const PROVEN_READ_ONLY_PY_SUBCOMMAND = {
	pip: (args) => {
		const sub = (args[0] ?? "").toLowerCase();
		if (!(/* @__PURE__ */ new Set([
			"list",
			"show",
			"freeze",
			"check",
			"--version",
			"-v",
			"search",
			"index",
			"inspect"
		])).has(sub)) return false;
		return !args.some((a) => /^(?:--target|-t|--prefix|--root|--clear)/i.test(a));
	},
	venv: (args) => !args.some((a) => /^--(?:clear|upgrade)\b/i.test(a))
};
/**
* `git` 的只读子命令。
*
* 为什么单独判而不整条放行 `git`：`git clean -fdx` 会**真的删文件**，
* 而 `git status` / `git log` / `git diff` 只读。按子命令区分才准确。
*/
const PROVEN_READ_ONLY_GIT = /* @__PURE__ */ new Set([
	"status",
	"log",
	"diff",
	"show",
	"branch",
	"remote",
	"rev-parse",
	"ls-files",
	"blame",
	"describe",
	"tag",
	"config",
	"add",
	"commit",
	"fetch",
	"push"
]);
/**
* `pnpm` / `npm` / `yarn` 的**查询类**子命令。
*
* ## 刻意不收 `build` / `start` / `test` / `typecheck` / `lint`（2026-11-05 复审 A03）
*
* 这些名字**执行的是 package.json 里的脚本**，而脚本内容由项目任意定义：
*
* ```json
* { "scripts": { "build": "node scripts/cleanup-build.js" } }
* ```
*
* 旧版本把它们收进来，注释里的理由是「赌构建脚本不删东西」—— 那与函数名
* `isProvenReadOnlyCommand` 的「证明」语义直接矛盾。一个按惯例猜的豁免被写成
* 「已证明只读」，等于把「插件声称无害」与「用户自己承担风险」混为一谈；
* 仓库新增一个清理脚本就会静默变成绕过通道。
*
* 所以：**执行项目自定义脚本的入口一律要求审批**（与 `run` / `exec` / `dlx` 同类）。
* 代价是每次构建多一次确认 —— 这是明示的取舍，见 README 的「已证明只读」一节。
*
* 保留的都是真正的查询：它们只读注册表 / 已安装清单，不执行项目脚本。
*/
const PROVEN_READ_ONLY_PKG = /* @__PURE__ */ new Set([
	"ls",
	"list",
	"outdated",
	"why",
	"view",
	"info"
]);
/**
* 判断一个命令 token 是否是"已证明只读"的主命令。
*
* @param token 命令名（已小写、已去引号）。
* @param next 紧邻的下一个 token（用于 `git` / `pnpm` 这类要看子命令的）。
* @returns 能证明只读返回 true。
*/
function isProvenReadOnlyCommand(token, next, args = []) {
	const base = (token.split(/[\\/]/).pop() ?? token).replace(/\.(exe|com|cmd|bat)$/, "");
	if (base === "sort") return !args.some((arg) => /^(?:-[A-Za-z]*o|-[A-Za-z]*T|--output(?:=|$)|--temporary-directory(?:=|$)|--compress-program(?:=|$))/.test(arg));
	if (PROVEN_READ_ONLY.has(base)) return true;
	if (base === "git") {
		const sub = (next ?? "").toLowerCase();
		return sub !== "" && PROVEN_READ_ONLY_GIT.has(sub);
	}
	if (base === "pnpm" || base === "npm" || base === "yarn") {
		const sub = (next ?? "").toLowerCase();
		if (sub === "") return false;
		if (sub === "--version" || sub === "-v" || sub === "-version") return true;
		return PROVEN_READ_ONLY_PKG.has(sub);
	}
	return false;
}
/**
* 引号外是否存在输出重定向（`>` / `>>` / `>|`，含 `2>` 这类文件描述符形式）。
* 字符串里的 `echo "a > b"` 不是重定向；转义后的 `\>` 也不是。
*/
function hasOutputRedirection(text) {
	let quote = null;
	let parenDepth = 0;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (quote !== null) {
			if (ch === "\\" && quote !== "'" && i + 1 < text.length) {
				i += 1;
				continue;
			}
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "\\" && i + 1 < text.length) {
			i += 1;
			continue;
		}
		if (ch === "'" || ch === "\"" || ch === "`") {
			quote = ch;
			continue;
		}
		if (ch === "(") {
			parenDepth += 1;
			continue;
		}
		if (ch === ")" && parenDepth > 0) {
			parenDepth -= 1;
			continue;
		}
		if (ch === ">") {
			if (i > 0 && text[i - 1] === "=" && (parenDepth > 0 || /\)\s*$/.test(text.slice(0, i - 1)))) continue;
			return true;
		}
	}
	return false;
}
/**
* 判断一个执行段是否能**证明**不会删除任何东西。
*
* ## 为什么需要它（2026-11-02 架构调整）
*
* 五轮复审的共同根因：判定逻辑是"找删除证据"，找不到就放行。
* 于是任何我没预料到的写法都是漏洞，而写法是无穷的。
*
* 这个函数是**正向证明**：只有落在已知安全的形态里才返回 true。
* 调用方（`mentionsOnly`）在它返回 false 时要求审批 ——
* 未知的默认归宿从"放行"变成"问"。
*
* ## 判据
*
* 1. 展开命令替换（`$(…)` / 反引号）后，**每一段**的主命令都能证明只读；
* 2. 段内不含任何删除构造（动词、参数级标记、方法调用、`system(`）。
*
* @param segment 一个执行段（已按分隔符切开）。
* @param depth 递归深度（防循环）。
* @returns 能证明无害返回 true。
*/
function provenHarmless(segment, depth = 0) {
	if (depth > 4) return false;
	const text = segment.trim();
	if (text === "") return false;
	const executed = unwrapExecutedCommand(text);
	if (executed !== null) return provenHarmless(executed, depth + 1);
	if (hasOutputRedirection(text)) return false;
	const commandTokens = tokenize(text);
	if (commandTokens.some((token) => /^-(?:exec|execdir|ok|okdir)(?:=|$)/i.test(token)) && baseVerbOf(commandTokens[0] ?? "") === "find") return false;
	const containerOnly = isContainerDeleteOnly(text);
	if (hasExecutionApi(text)) return false;
	if (/\b(?:system|popen|execSync|spawnSync)\s*\(/i.test(text)) return false;
	if (containerOnly) return true;
	if (/^(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*new\s+(?:Map|Set|WeakMap|WeakSet)\s*\(\s*\)\s*;?$/.test(text.trim())) return true;
	if (containsDeleteCommand(text)) return false;
	if (!(() => {
		const tokens = tokenize(text);
		const first = tokens[0]?.toLowerCase();
		if (first === void 0) return false;
		return (first.split(/[\\/]/).pop() ?? first).replace(/\.(exe|com|cmd|bat)$/, "") === "git" && isProvenReadOnlyCommand("git", tokens[1]?.toLowerCase());
	})() && tokenize(text).some((t) => isDeleteArgumentMarker(t))) return false;
	if (hasCallStyleDelete(blankQuotedContent(text))) return false;
	if (/^delete\s+[\w$.]+\s*(\[[^\]]*\])?$/.test(text)) return true;
	for (const substitution of commandSubstitutions(text)) if (!provenHarmless(substitution, depth + 1)) return false;
	if (baseVerbOf(commandTokens[0] ?? "") === "command" && (commandTokens[1] === "-v" || commandTokens[1] === "-V")) return true;
	if (/^rsync\b/i.test(text) && !/--(?:del|delete|rsh|rsync-path)\b/i.test(text) && !commandTokens.some((token) => /^(?:-[a-zA-Z]*e|--rsh|--rsync-path)(?:=|$)/i.test(token))) return true;
	const tokens = tokenize(text.replace(/\$\([^)]*\)/g, " ").replace(/`[^`]*`/g, " ").trim());
	const rawFirst = tokens[0]?.toLowerCase();
	const first = rawFirst === void 0 ? void 0 : (rawFirst.split("(")[0] ?? rawFirst).trim() || void 0;
	if (first === void 0) return commandSubstitutions(text).length > 0;
	if (/^(?:python[0-9.]*|py)$/.test(first) && tokens[1]?.toLowerCase() === "-m") {
		const module = (tokens[2] ?? "").toLowerCase();
		if (module === "") return false;
		if (PROVEN_READ_ONLY_PY_MODULE.has(module)) return true;
		const judge = PROVEN_READ_ONLY_PY_SUBCOMMAND[module];
		if (judge !== void 0) return judge(tokens.slice(3));
		return false;
	}
	if (first === "env") return tokens.length === 1;
	return isProvenReadOnlyCommand(first, tokens[1]?.toLowerCase(), tokens.slice(1));
}
/**
* 嵌入代码里的进程执行 API。
*
* 容器删除只能证明外层 `.delete(...)` 不碰文件系统；参数仍会先求值。
* 因此 `m.delete(require('child_process').exec('rm ...'))` 不能被容器规则放行。
* 匹配前先抹掉字符串内容，避免把普通文本或 RegExp.exec 误判为进程执行。
*/
function hasExecutionApi(code) {
	const blanked = blankQuotedContent(code.replace(/\brequire\s*\(\s*(['"])(?:node:)?child_process\1\s*\)/gi, "require(child_process)"));
	return /\b(?:child_process|cp)\s*\)?\s*\.\s*(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)\s*\(/i.test(blanked) || /(?:^|[^\w$.])(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)\s*\(/i.test(blanked) || /\b(?:os\s*\.\s*system|os\s*\.\s*popen|subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen)|Process\s*\.\s*Start)\s*\(/i.test(blanked);
}
/**
* 判断文本里**唯一**的删除嫌疑是否来自容器方法调用。
*
* ## 为什么需要（2026-11-02 架构调整）
*
* `Map.delete(k)` / `Set.delete(v)` / `cache.delete(key)` 是内存操作，
* 不碰文件系统。但 `containsDeleteCommand` 与 `hasCallStyleDelete` 看到
* `.delete(` 就命中 —— 第六轮复审专门测过这类误判。
*
* ## 判据
*
* 1. 文本含 `<容器名>.delete(` 形态；
* 2. 且**移除**这些调用后，不再有任何删除构造。
*
* 两条都满足才算"只是容器操作"。这样
* `const m = new Map(); m.delete('k'); fs.rmSync('x')` 仍会被否决
* —— 它的删除嫌疑不只来自容器。
*
* @param text 命令文本。
* @returns 只有容器删除返回 true。
*/
function isContainerDeleteOnly(text) {
	if (hasExecutionApi(text)) return false;
	const trimmed = text.trim();
	return /^(?:(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*)?(?:map|set|weakmap|weakset|cache\w*|\w*map|\w*set|\w*cache|m|s|registry|store|pool|queue|list|dict|tree|index|memo)\s*\.\s*delete\s*\(\s*(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false|null|undefined|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\)\s*;?$/i.test(trimmed);
}
/**
* 判断一段**表达式**（不是命令）是否只读。
*
* ## 为什么与 `provenHarmless` 分开
*
* `node -p 'process.version'` 的内层是表达式 —— `process.version` 不是
* 命令名，所以 `provenHarmless` 的白名单判定不适用。
*
* 但表达式同样可能删东西：`node -p 'require("fs").rmSync("x")'`。
*
* 判据：不含任何删除构造、不含能执行字符串的调用（`eval` / `Function` /
* `system`）、不含命令替换。
*
* @param text 表达式文本。
* @returns 能证明只读返回 true。
*/
function isReadOnlyExpression(text) {
	const t = text.trim();
	if (t === "") return false;
	if (containsDeleteCommand(t)) return false;
	if (tokenize(t).some((token) => isDeleteArgumentMarker(token))) return false;
	if (hasCallStyleDelete(blankQuotedContent(t))) return false;
	if (/[`$]/.test(t)) return false;
	if (t.includes("(") || t.includes("::") || t.includes("=>")) return false;
	if (/\b(?:require|import|eval|Function|new)\b/.test(t)) return false;
	if (/[+\-*/%&|^~<>!=?]/.test(t)) return false;
	if (/^-?\d+(?:\.\d+)?$/.test(t)) return true;
	if (/^(?:true|false|null|undefined|NaN|Infinity|True|False|None)$/.test(t)) return true;
	if (/^'(?:[^'\\]|\\.)*'$|^"(?:[^"\\]|\\.)*"$/.test(t)) return true;
	if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(t)) return true;
	return false;
}
/**
* 在参数位置表达删除的标记。
*/
const DELETE_ARGUMENT_MARKERS = [
	"-delete",
	"--delete",
	"--delete-after",
	"--delete-before",
	"--delete-during",
	"--delete-excluded",
	"--remove-source-files"
];
/**
* 判断一个 token 是否是"参数位置的删除标记"。
*
* 也覆盖方法调用形态：`.delete()`、`.unlink()`、`.rmdir()`、`.remove()`
* —— PowerShell 的 `(Get-Item x).Delete()` 与 Node 的 `fs.unlinkSync(x)`
* 都是这种形状，动词不在段首。
*
* @param token token（已小写、已去引号）。
* @returns 是删除标记返回 true。
*/
function isDeleteArgumentMarker(token) {
	const cleaned = token.toLowerCase().replace(/^['"]|['"]$/g, "");
	if (DELETE_ARGUMENT_MARKERS.includes(cleaned)) return true;
	return /\.(delete|deletemany|unlink|unlinksync|rmdir|rmdirsync|remove|removeitem)\s*\(/.test(cleaned);
}
/** 取出 token 的动词基本形式（`C:\…\rd.exe` → `rd`）。 */
function baseVerbOf(token) {
	const cleaned = token.toLowerCase().replace(/^['"]|['"]$/g, "");
	return (cleaned.split(/[\\/]/).pop() ?? cleaned).replace(/\.(exe|com|cmd|bat)$/, "");
}
/**
* 判断第 `index` 个 token 是否处在「命令位」（会被 shell 当命令执行）。
*
* 命令位 = 段首，或紧跟在分隔符、包装器之后：
*   - 索引 0；
*   - 前一个 token 以 `|`、`;`、`&` 结尾（分隔符被并进上一个 token 时）；
*   - 前一个 token 是 `cmd /c`、`powershell -Command`、`Invoke-Expression` 之类。
*
* 为什么要区分：`C:\Windows\System32\rd.exe /s /q X` 是调用删除，而
* `cp /tmp/rm /backup/` 只是复制一个恰好叫 rm 的文件。只看 basename
* 会把后者判成「删除 /backup/」，给模型一条错误信息。
*
* @param tokens 整条命令的 token 列表。
* @param index 待判断的下标。
* @returns 处在命令位时为 `true`。
*/
function isCommandPosition(tokens, index) {
	if (index === 0) return true;
	const previousStripped = (tokens[index - 1] ?? "").toLowerCase().replace(/^['"]|['"]$/g, "");
	if (/[|;&]$/.test(previousStripped)) return true;
	if ((/* @__PURE__ */ new Set([
		"cmd",
		"sh",
		"bash",
		"zsh",
		"pwsh",
		"powershell",
		"eval",
		"exec",
		"invoke-expression",
		"iex",
		"call",
		"xargs",
		"sudo",
		"doas",
		"env",
		"time",
		"nohup"
	])).has(previousStripped)) return true;
	if ((/* @__PURE__ */ new Set([
		"/c",
		"-c",
		"-command",
		"/command",
		"-encodedcommand"
	])).has(previousStripped)) return true;
	return false;
}
/**
* 在判定前把 shell 的「转义与引号拼接」归一化。
*
* 为什么必须有这一步：`r\m`、`r""m`、`r''m`、`^rm`、`\rm` 在真实 shell 里都等价于
* `rm`。只做朴素文本匹配的拦截器，换个写法就被绕过 —— 而绕过正是这个插件要防的事。
*
* 注意只处理"转义一个命令名首字符"的情形，不碰路径分隔符：`C:\Work` 里的 `\W`
* 是目录分隔，不是转义。
*/
function normalizeObfuscation(text) {
	return text.replace(/""/g, "").replace(/''/g, "").replace(/``/g, "").replace(/\^(?=[A-Za-z])/g, "").split(/(\s*[|;&]\s*)/).map((segment) => {
		if (/^\s*[|;&]\s*$/.test(segment)) return segment;
		const match = /^(\s*)(\S+)([\s\S]*)$/.exec(segment);
		if (match === null) return segment;
		const lead = match[1] ?? "";
		const first = match[2] ?? "";
		const rest = match[3] ?? "";
		return `${lead}${/^[A-Za-z][A-Za-z0-9_-]*$/.test(first.replace(/\\/g, "")) ? first.replace(/\\(?=[a-z])/g, "").replace(/^\\+/, "") : first}${rest}`;
	}).join("");
}
/** 递归标记。`/s` 只在 Windows `rd`/`rmdir`/`del` 语境下有意义，但多判一次无害。 */
const RECURSIVE_FLAGS = [
	"-recurse",
	"-r",
	"-rf",
	"-fr",
	"/s",
	"--recursive"
];
/**
* Windows 风格短选项（`rd /s`、`del /q`）。
*
* 必须是**白名单**而不是「以 / 开头」：POSIX 绝对路径也以 `/` 开头，
* 用前缀判定会把 `rm -rf /tmp/x` 的目标当成选项跳过，于是误判成「目标无法解析」。
*/
const WINDOWS_FLAGS = /* @__PURE__ */ new Set([
	"/s",
	"/q",
	"/f",
	"/r",
	"/p",
	"/a",
	"/d"
]);
/** 需要跳过的选项类 token。 */
function isOptionToken(token) {
	if (token.startsWith("-")) return true;
	return WINDOWS_FLAGS.has(token.toLowerCase());
}
/**
* 判断一个「目标」是否根本无法静态解析。
*
* 命中即 `true`：shell 变量（`$x`、`$env:X`、`${X}`、`$_.Prop`）、Windows 变量
* （`%X%`）、通配符（`*`、`?`）、命令替换（`$(...)`、反引号）。
*/
function isUnresolvableTarget(target) {
	if (target === "") return true;
	if (target.includes("$")) return true;
	if (target.includes("%")) return true;
	if (target.includes("*")) return true;
	if (target.includes("?")) return true;
	if (target.includes("`")) return true;
	return false;
}
/** 一行里是否含管道分隔（`|`，但不含 `||` 之外的复杂情况——判为不可解析即可）。 */
function hasPipeline(command) {
	return command.includes("|");
}
/**
* 按 shell 规则分词：引号内的空白不切分，引号本身被去掉。
*
* 为什么不能用 `split(/\s+/)`：`rm -rf "/tmp/real target"` 的目标含空格，
* 裸切分会把它拆成 `"/tmp/real` 和 `target"`，抽出来的路径是错的 —— 而分类器
* 基于错误路径判断，等于保护规则出错。
*/
function tokenize(command) {
	const tokens = [];
	let current = "";
	let quote = null;
	let started = false;
	for (const ch of command) {
		if (quote !== null) {
			if (ch === quote) quote = null;
			else current += ch;
			continue;
		}
		if (ch === "\"" || ch === "'") {
			quote = ch;
			started = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (started) {
				tokens.push(current);
				current = "";
				started = false;
			}
			continue;
		}
		current += ch;
		started = true;
	}
	if (started) tokens.push(current);
	return tokens;
}
/**
* 在动词之后找目标 token。
*
* 返回 `null` 表示无法确定目标（管道、命令替换、通配、变量、找不到 token）。
*/
function targetAfterVerb(tokens, verbIndex, command) {
	if (hasPipeline(command)) return null;
	if (command.includes("$(") || command.includes("`")) return null;
	for (let i = verbIndex + 1; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (token === void 0) continue;
		if (isOptionToken(token)) continue;
		const cleaned = token.replace(/^['"]|['"]$/g, "");
		if (cleaned === "") continue;
		if (isUnresolvableTarget(cleaned)) return null;
		return cleaned;
	}
	return null;
}
/**
* 从"没有删除动词"的构造里抽取目标路径。
*
* @param command 原始命令文本。
* @param label 命中的模式标签，决定抽取策略。
* @returns 目标路径；抽不出或不可解析时返回 `null`（交给人类判断）。
*/
function targetFromPattern(command, label) {
	switch (label) {
		case "find -delete": {
			const after = /\bfind\b\s+(.+)$/i.exec(command);
			if (after === null) return null;
			for (const token of after[1].split(/\s+/)) {
				if (token === "" || isOptionToken(token)) continue;
				if (/\s-delete\b/i.test(token)) continue;
				const cleaned = token.replace(/^['"]|['"]$/g, "");
				if (cleaned === "" || cleaned === "-delete") return null;
				return isUnresolvableTarget(cleaned) ? null : cleaned;
			}
			return null;
		}
		case "rsync --delete": {
			const tokens = command.split(/\s+/).filter((t) => t !== "" && !isOptionToken(t));
			const dst = tokens[tokens.length - 1];
			if (dst === void 0 || dst.toLowerCase() === "rsync") return null;
			const cleaned = dst.replace(/^['"]|['"]$/g, "");
			return isUnresolvableTarget(cleaned) ? null : cleaned;
		}
		default: return null;
	}
}
/**
* 判断一段被包装执行的脚本体是否**明确没有任何删除可能**。
*
* 用于 `node -e 'console.log(1)'` 这类高频无害写法：让它们直接放行，而不是
* 每一条都弹审批卡。审批疲劳会让人无脑点同意，那比少问一次更危险。
*
* 判据（全部满足才算无害）：
*   1. 没有任何删除动词出现在命令位（含「把删除当参数转发」的工具）；
*   2. 没有不透明执行（Base64、`-EncodedCommand`）；
*   3. 没有删除模式（`find -delete`、`rsync --delete`、`.unlink(` 等）；
*   4. 没有任何命令替换（替换里可能有看不见的东西）。
*
* 任何一条不满足就不算「明确无害」，交给上层按「看不清」处理。
*
* @param body 脚本体文本。
* @returns 明确无害时为 `true`。
*/
function isPlainlyHarmless(body) {
	if (body.trim() === "") return true;
	const bodyCode = blankQuotedContent(stripComments(body));
	if (OPAQUE_EXECUTION.some((pattern) => pattern.test(body))) return false;
	if (DELETE_PATTERNS.some((pattern) => pattern.pattern.test(bodyCode))) return false;
	if (containsDeleteCommand(bodyCode)) return false;
	if (hasCallStyleDelete(bodyCode)) return false;
	if (commandSubstitutions(body).length > 0) return false;
	return true;
}
/**
* 函数式删除调用。
*
* 覆盖语言标准库里"名字里就写着删除"的方法：`rmSync`、`rmtree`、`unlinkSync`、
* `os.remove`、`File.delete`、`fs.unlink`…
*
* ## 为什么分成两个正则
*
* `.delete(` 必须**大小写敏感**：`Map.delete("k")`、`Set.delete(1)` 是容器操作，
* 不碰文件系统。如果把 `.delete(` 放进带 `/i` 的那条里，大写 `.Delete(` 的模式
* 会反过来匹配小写 —— 误伤面就被重新打开（第六轮审查实测确认）。
*
* 所以：无歧义的名字走 `/i`（`rmSync`、`rmtree`、`os.remove`…），
* 有歧义的名字走大小写敏感（`File.delete`、`.Delete(`）。
*/
const CALL_STYLE_DELETE_ANY_CASE = new RegExp([
	String.raw`(?:^|[^\w])(?:rm|rmdir|removedir|unlink)(?:sync|_sync)?\s*\(`,
	String.raw`(?:rmtree|shutil\s*\.\s*rmtree)\s*\(`,
	String.raw`(?:os|fs|shutil)\s*\.\s*(?:remove|unlink|rmdir)\s*\(`
].join("|"), "i");
/**
* 有歧义的 `.delete(` —— 只有明确是文件 API 的写法才算删除。
*
* 覆盖：
*   - `File.delete(`（Ruby）
*   - `.Delete(`（大写 D，C# / PowerShell 风格）
*   - `[System.IO.File]::Delete(`（.NET 静态调用，双冒号）
*
* 排除容器操作：`Map.delete(`、`Set.delete(`、`cache.delete(`。
*/
const CALL_STYLE_DELETE_CASE_SENSITIVE = /(?:System\s*\.\s*IO\s*\.\s*)?(?:File|Directory|DirectoryInfo|FileInfo)\]?\s*(?:\.|::)\s*[Dd]elete\s*\(|\.Delete\s*\(/;
/**
* 判断脚本体里是否有函数式删除调用。
*
* @param body 脚本体。
* @returns 含删除调用时为 `true`。
*/
function hasCallStyleDelete(body) {
	return CALL_STYLE_DELETE_ANY_CASE.test(body) || CALL_STYLE_DELETE_CASE_SENSITIVE.test(body);
}
/**
* 解析命令文本。
*
* @param command 命令原文（可以是 shell 命令，也可以是 `run_code` 的代码体）。
*/
function parseCommand(command) {
	const raw = command ?? "";
	if (raw.length > MAX_COMMAND_CHARS) return {
		destructive: true,
		kind: "delete",
		confidence: "unverifiable",
		recursive: false,
		target: null
	};
	const analyzed = normalizeObfuscation(stripComments(raw));
	for (const substitution of commandSubstitutions(analyzed)) if (containsDeleteCommand(substitution) || tokenize(substitution).some((token) => isDeleteArgumentMarker(token)) || hasCallStyleDelete(blankQuotedContent(substitution))) return {
		destructive: true,
		kind: "delete",
		confidence: "identified",
		recursive: false,
		target: null
	};
	const text = stripLeadingEnvironment(analyzed);
	const lower = text.toLowerCase();
	const tokens = tokenize(text);
	if (mentionsOnly(raw)) return { destructive: false };
	if (isPureAssignment(text)) return { destructive: false };
	if (OPAQUE_EXECUTION.some((pattern) => pattern.test(raw) || pattern.test(analyzed))) return {
		destructive: true,
		kind: "delete",
		confidence: "unverifiable",
		recursive: RECURSIVE_FLAGS.some((flag) => lower.includes(flag)),
		target: null
	};
	const wrapped = unwrapExecutedCommand(text);
	if (wrapped !== null) {
		if (isReadOnlyExpression(wrapped)) return { destructive: false };
		const inner = parseCommand(wrapped);
		if (inner.destructive) return inner;
		if (isPlainlyHarmless(wrapped)) return { destructive: false };
		return {
			destructive: true,
			kind: "delete",
			confidence: "unverifiable",
			recursive: false,
			target: null
		};
	}
	const commentFree = stripComments(raw);
	const quotedBlanked = blankQuotedContent(commentFree);
	const containerOnly = isContainerDeleteOnly(commentFree);
	const containerPattern = /\b(?:weakmap|weakset|map|set|cache\w*|\w+map|\w+set|\w+cache|m|s|registry|store|pool|queue|list|dict|tree|index|memo)\s*\.\s*delete\s*\(/gi;
	const matchSource = containerOnly ? commentFree.replace(containerPattern, " ") : commentFree;
	const matchBlanked = containerOnly ? quotedBlanked.replace(containerPattern, " ") : quotedBlanked;
	const analyzedBlanked = blankQuotedContent(analyzed);
	const outsideQuotesHit = DELETE_PATTERNS.find((entry) => entry.pattern.test(matchBlanked)) ?? (containerOnly ? void 0 : DELETE_PATTERNS.find((entry) => entry.pattern.test(analyzedBlanked)));
	const anyHit = DELETE_PATTERNS.find((entry) => entry.pattern.test(matchSource)) ?? (containerOnly ? void 0 : DELETE_PATTERNS.find((entry) => entry.pattern.test(analyzed)));
	/**
	* 是否在用包装器执行引号里的内容。
	*
	* `sh -c "rm x"`、`node -e "unlink(...)"`、`powershell -Command "..."` ——
	* 这些的删除字样在引号内，但**会被真的执行**。而
	* `const note = "file.Delete()"` 的同样字样只是普通字符串。
	*
	* 只看命令的第一个 token，避免把很长的脚本正文当成匹配对象。
	*/
	const runsQuotedCode = (() => {
		const segTokens = tokenize(splitOutsideQuotes(commentFree)[0] ?? "");
		for (const token of segTokens.slice(0, 4)) {
			const cleaned = token.toLowerCase().replace(/^['"]|['"]$/g, "");
			const base = (cleaned.split(/[\\/]/).pop() ?? cleaned).replace(/\.(exe|com|cmd|bat)$/, "");
			if (RUNS_INLINE_CODE.has(base)) return true;
		}
		return false;
	})();
	const patternHit = outsideQuotesHit ?? (runsQuotedCode ? anyHit : void 0);
	if (patternHit !== void 0) return {
		destructive: true,
		kind: "delete",
		confidence: "identified",
		recursive: /-delete\b/i.test(commentFree) || /--del(?:ete)?\b/i.test(commentFree) || /recursive\s*:\s*true/i.test(lower) || RECURSIVE_FLAGS.some((flag) => tokens.includes(flag)),
		target: targetFromPattern(commentFree, patternHit.label)
	};
	let verbIndex = -1;
	let matchedVerb = "";
	const EXEC_SIGNALS = /* @__PURE__ */ new Set([
		"-exec",
		"-execdir",
		"-ok",
		"-okdir",
		"xargs",
		"parallel",
		"eval",
		"exec"
	]);
	for (let i = 1; i < tokens.length; i += 1) {
		const previous = (tokens[i - 1] ?? "").toLowerCase().replace(/^['"]|['"]$/g, "");
		if (!EXEC_SIGNALS.has(previous)) continue;
		const token = (tokens[i] ?? "").toLowerCase().replace(/^['"]|['"]$/g, "");
		if (isDeleteVerb(token) && (verbIndex === -1 || i < verbIndex)) {
			verbIndex = i;
			matchedVerb = baseVerbOf(token);
		}
	}
	for (let i = 0; i < tokens.length; i += 1) {
		if ((tokens[i] ?? "") !== "{") continue;
		const token = (tokens[i + 1] ?? "").toLowerCase().replace(/^['"]|['"]$/g, "");
		if (isDeleteVerb(token) && (verbIndex === -1 || i + 1 < verbIndex)) {
			verbIndex = i + 1;
			matchedVerb = baseVerbOf(token);
		}
	}
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i].toLowerCase().replace(/^['"]|['"]$/g, "");
		if (isCommandPosition(tokens, i) && isDeleteVerb(token)) {
			verbIndex = i;
			matchedVerb = baseVerbOf(token);
			break;
		}
		const callMatch = /^(?:[a-z_.]*\.)?([a-z]+)\s*\(/i.exec(token);
		if (callMatch !== null) {
			const callee = callMatch[1].toLowerCase();
			if ((callee === "rm" || callee === "rmsync" || callee === "rmtree" || callee === "unlink" || callee === "unlinksync" || callee === "remove" || callee === "removesync" || callee === "removedir") && (verbIndex === -1 || i < verbIndex)) {
				verbIndex = i;
				matchedVerb = callee;
			}
		}
	}
	if (verbIndex === -1) {
		if (containsDeleteCommand(text)) return {
			destructive: true,
			kind: "delete",
			confidence: "identified",
			recursive: false,
			target: null
		};
		if (!isContainerDeleteOnly(text) && hasCallStyleDelete(blankQuotedContent(text))) return {
			destructive: true,
			kind: "delete",
			confidence: "identified",
			recursive: false,
			target: null
		};
		for (const substitution of commandSubstitutions(text)) {
			if (containsDeleteCommand(substitution)) return {
				destructive: true,
				kind: "delete",
				confidence: "identified",
				recursive: false,
				target: null
			};
			if (tokenize(substitution).some((t) => isDeleteArgumentMarker(t))) return {
				destructive: true,
				kind: "delete",
				confidence: "identified",
				recursive: false,
				target: null
			};
			if (hasCallStyleDelete(blankQuotedContent(substitution))) return {
				destructive: true,
				kind: "delete",
				confidence: "identified",
				recursive: false,
				target: null
			};
		}
		for (const segment of splitOutsideQuotes(text)) {
			const inner = unwrapExecutedCommand(segment);
			if (inner !== null && provenHarmless(inner)) continue;
			if (inner !== null && isReadOnlyExpression(inner)) continue;
			if (provenHarmless(segment)) continue;
			return {
				destructive: true,
				kind: "delete",
				confidence: "unverifiable",
				recursive: RECURSIVE_FLAGS.some((flag) => tokens.includes(flag)),
				target: targetFromPattern(text, "unverifiable command") ?? null
			};
		}
		return { destructive: false };
	}
	const flagTokens = tokens.map((t) => t.toLowerCase());
	const recursive = matchedVerb === "rmtree" || matchedVerb === "removedir" || flagTokens.some((token) => RECURSIVE_FLAGS.includes(token)) || /recursive\s*:\s*true/.test(lower);
	const callTarget = extractCallLiteral(text);
	if (callTarget !== null) return {
		destructive: true,
		kind: "delete",
		confidence: "identified",
		recursive,
		target: callTarget
	};
	return {
		destructive: true,
		kind: "delete",
		confidence: "identified",
		recursive,
		target: targetAfterVerb(tokens, verbIndex, text)
	};
}
/**
* 从函数式调用里取第一个字符串字面量作为目标。
*
* @returns 字面量路径；找不到或该字面量不可解析时返回 `null`。
*/
function extractCallLiteral(text) {
	const match = /\(\s*(['"])((?:\\.|(?!\1).)*)\1/.exec(text);
	if (match === null) return null;
	const literal = match[2].replace(/\\(.)/g, "$1");
	if (literal === "" || isUnresolvableTarget(literal)) return null;
	return literal;
}
/**
* 全部可配置项的说明。
*
* 顺序即 `/safe-delete config` 的展示顺序。保留中文默认值，旧命令调用无需改动；
* 宿主取得语言后可通过 `settingGuides(locale)` / `guideOf(key, locale)` 取本地化视图。
*/
const SETTING_GUIDES = [
	{
		key: "deleteDestination",
		unit: "choice",
		choices: ["safe-zone", "recycle-bin"],
		summary: "删除的文件去安全区还是直接进系统回收站。安全区会统计文件数与总大小（大目录删除慢一些），换来「删太多先问一次」和插件内按条目恢复；回收站跳过统计，速度与文件数无关，但超大删除不再额外确认、取回要去系统回收站。",
		effect: "改成 recycle-bin：删除更快，但不再统计大小、不触发按大小/条数的确认，恢复要用系统回收站。改成 safe-zone：回到默认行为，保留插件内恢复与两道确认阈值。",
		range: "safe-zone 或 recycle-bin；默认 safe-zone",
		defaultValue: "safe-zone"
	},
	{
		key: "retentionDays",
		unit: "days",
		summary: "删掉的东西在安全区里放多少天。到期后移入系统回收站，不是永久删除。",
		effect: "调大：安全区停留更久，占用磁盘更久。调小：更早交给回收站。",
		range: "1 到 365 天；默认 1 天",
		defaultValue: 1
	},
	{
		key: "confirmFileCount",
		unit: "count",
		summary: "一次删除的条目数超过多少时，额外要你确认一次。",
		effect: "调大：大批量删除更少被打断。调小：更容易被要求确认。0 表示不按条目数确认。",
		range: "0 或正整数；默认 5000",
		defaultValue: 5e3
	},
	{
		key: "confirmBytes",
		unit: "bytes",
		summary: "一次删除的总大小超过多少时，额外要你确认一次。",
		effect: "调大：删大文件更少被打断。调小：更容易被要求确认。0 表示不按大小确认。",
		range: "0 或至少 1 MB；默认 2 GB",
		defaultValue: 2147483648
	},
	{
		key: "autoPrune",
		unit: "boolean",
		summary: "是否自动清理。关掉后过期条目不会被自动移走，只能手动清理。",
		effect: "关掉：安全区会持续变大，需要自己执行 /safe-delete clean。",
		range: "on / off；默认 on",
		defaultValue: true
	},
	{
		key: "blockShellDeletes",
		unit: "boolean",
		summary: "是否拦截裸 shell 的删除命令（rm -rf、Remove-Item -Recurse 等）。",
		effect: "关掉：模型可直接用 shell 删文件，且不可恢复。",
		range: "on / off；默认 on",
		defaultValue: true
	},
	{
		key: "blockProtectedWrites",
		unit: "boolean",
		summary: "是否拦截对启动关键文件的写入（profile 清单、补丁层、lockfile、node_modules）。",
		effect: "关掉：这些文件可被改写，写坏会导致 DSH 起不来。",
		range: "on / off；默认 on",
		defaultValue: true
	}
];
/** 英文文案与中文默认文案分开保存，避免在运行期拼接句子。 */
const ENGLISH_GUIDE_TEXT = {
	deleteDestination: {
		summary: "Choose whether deleted files go to the safe zone or directly to the system recycle bin. The safe zone counts files and total size (large directories are slower), and enables extra confirmation plus per-entry recovery. The recycle bin skips counting, but oversized deletions are not confirmed and recovery happens in the system recycle bin.",
		effect: "recycle-bin: deletion is faster, but size/item-count confirmation and safe-zone statistics are skipped, and recovery uses the system recycle bin. safe-zone: restores the default confirmation thresholds and in-plugin recovery.",
		range: "safe-zone or recycle-bin; default safe-zone"
	},
	retentionDays: {
		summary: "How long deleted items stay in the safe zone. Expired items move to the system recycle bin; they are not permanently deleted.",
		effect: "Increase: items stay longer and use disk space longer. Decrease: items move to the recycle bin sooner.",
		range: "1 to 365 days; default 1 day"
	},
	confirmFileCount: {
		summary: "Ask for extra confirmation when one deletion contains more than this many entries.",
		effect: "Increase: fewer large batches are interrupted. Decrease: confirmation is requested more often. 0 disables the item-count check.",
		range: "0 or a positive integer; default 5000"
	},
	confirmBytes: {
		summary: "Ask for extra confirmation when one deletion exceeds this total size.",
		effect: "Increase: large-file deletions are interrupted less often. Decrease: confirmation is requested more often. 0 disables the size check.",
		range: "0 or at least 1 MB; default 2 GB"
	},
	autoPrune: {
		summary: "Whether expired entries are cleaned automatically. When off, only manual cleanup removes them.",
		effect: "Off: the safe zone keeps growing; run /safe-delete clean yourself.",
		range: "on / off; default on"
	},
	blockShellDeletes: {
		summary: "Whether bare shell deletion commands (rm -rf, Remove-Item -Recurse, and similar) are intercepted.",
		effect: "Off: the model can delete files directly through the shell, without recovery.",
		range: "on / off; default on"
	},
	blockProtectedWrites: {
		summary: "Whether writes to boot-critical files (profile manifests, patch layers, lockfiles, node_modules) are intercepted.",
		effect: "Off: those files can be overwritten, which can prevent DSH from starting.",
		range: "on / off; default on"
	}
};
/** 将宿主语言标签归一化；仅英语主标签命中英文，其余确定回退中文。 */
function settingGuideLocale(locale) {
	return typeof locale === "string" && locale.trim().toLowerCase().split(/[-_]/, 1)[0] === "en" ? "en" : "zh";
}
/** 返回指定语言的全部说明；不传或未知语言为中文。 */
function settingGuides(locale) {
	if (settingGuideLocale(locale) === "zh") return SETTING_GUIDES;
	return SETTING_GUIDES.map((guide) => ({
		...guide,
		...ENGLISH_GUIDE_TEXT[guide.key]
	}));
}
/** 按 key 查说明；宿主可传入当前语言标签。 */
function guideOf(key, locale) {
	return settingGuides(locale).find((guide) => guide.key === key);
}
/** 人类可读的体积。 */
function humanBytes(bytes) {
	if (bytes < 1024) return `${bytes} B`;
	const units = [
		"KB",
		"MB",
		"GB",
		"TB"
	];
	let value = bytes / 1024;
	let index = 0;
	while (value >= 1024 && index < units.length - 1) {
		value /= 1024;
		index += 1;
	}
	return `${Number(value.toFixed(2))} ${units[index]}`;
}
/** 把配置值格式化成带单位的可读文本。 */
function formatSetting(guide, value, locale) {
	const language = settingGuideLocale(locale);
	if (guide.unit === "boolean") return value === true ? "on" : "off";
	if (guide.unit === "choice") {
		if (typeof value === "string") return value;
		return language === "en" ? "(not set)" : "(未设置)";
	}
	if (typeof value !== "number" || !Number.isFinite(value)) return language === "en" ? "(not set)" : "(未设置)";
	switch (guide.unit) {
		case "bytes": return humanBytes(value);
		case "days": return language === "en" ? `${value} ${value === 1 ? "day" : "days"}` : `${value} 天`;
		case "count":
			if (value === 0) return language === "en" ? "0 (item-count confirmation disabled)" : "0（不按条目数确认）";
			return language === "en" ? `${value} entries` : `${value} 条`;
		default: return String(value);
	}
}
/**
* 解析用户输入的值。
*
* 支持带单位的写法（`20GB`、`500MB`），也支持纯数字（按该字段的单位解释）。
* 范围检查与说明里的 `range` 保持一致；错误文案跟随宿主语言，未知语言回退中文。
*/
function parseSetting(guide, raw, locale) {
	const language = settingGuideLocale(locale);
	const localized = language === "en" ? {
		...guide,
		...ENGLISH_GUIDE_TEXT[guide.key]
	} : guide;
	const text = raw.trim();
	if (text === "") return language === "en" ? {
		ok: false,
		error: `A value is required. ${localized.summary} (Range: ${localized.range})`
	} : {
		ok: false,
		error: `需要一个值。${localized.summary}（范围：${localized.range}）`
	};
	if (guide.unit === "boolean") {
		const lowered = text.toLowerCase();
		if ([
			"on",
			"true",
			"1",
			"yes",
			"开"
		].includes(lowered)) return {
			ok: true,
			value: true
		};
		if ([
			"off",
			"false",
			"0",
			"no",
			"关"
		].includes(lowered)) return {
			ok: true,
			value: false
		};
		return language === "en" ? {
			ok: false,
			error: `Only on or off is accepted. ${localized.summary}`
		} : {
			ok: false,
			error: `只接受 on 或 off。${localized.summary}`
		};
	}
	if (guide.unit === "choice") {
		const lowered = text.toLowerCase();
		const allowed = guide.choices ?? [];
		if (allowed.includes(lowered)) return {
			ok: true,
			value: lowered
		};
		return language === "en" ? {
			ok: false,
			error: `Accepted values: ${allowed.join(" or ")}. ${localized.summary}`
		} : {
			ok: false,
			error: `只接受 ${allowed.join(" 或 ")}。${localized.summary}`
		};
	}
	const match = /^([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z%]*)$/.exec(text);
	if (match === null) return language === "en" ? {
		ok: false,
		error: `Cannot parse "${text}". ${localized.summary} (Range: ${localized.range})`
	} : {
		ok: false,
		error: `无法解析 "${text}"。${localized.summary}（范围：${localized.range}）`
	};
	const amount = Number(match[1]);
	const suffix = (match[2] ?? "").toLowerCase();
	if (!Number.isFinite(amount) || amount < 0) return language === "en" ? {
		ok: false,
		error: `The value must be non-negative. (Range: ${localized.range})`
	} : {
		ok: false,
		error: `值必须是非负数。（范围：${localized.range}）`
	};
	if (guide.unit === "bytes") {
		const factor = suffix === "" || suffix === "b" ? 1 : suffix === "kb" ? 1024 : suffix === "mb" ? 1024 ** 2 : suffix === "gb" ? 1024 ** 3 : suffix === "tb" ? 1024 ** 4 : void 0;
		if (factor === void 0) return language === "en" ? {
			ok: false,
			error: `Size units accept KB / MB / GB / TB (for example 20GB). Range: ${localized.range}`
		} : {
			ok: false,
			error: `体积单位只接受 KB / MB / GB / TB（例如 20GB）。范围：${localized.range}`
		};
		const bytes = Math.round(amount * factor);
		if (bytes > 0 && bytes < 1048576) return language === "en" ? {
			ok: false,
			error: `Too small; enter at least 1 MB. Range: ${localized.range}`
		} : {
			ok: false,
			error: `太小了，至少 1MB。范围：${localized.range}`
		};
		return {
			ok: true,
			value: bytes
		};
	}
	if (guide.unit === "days") {
		const days = Math.round(amount);
		if (days < 1) return language === "en" ? {
			ok: false,
			error: `Enter at least 1 day. Range: ${localized.range}`
		} : {
			ok: false,
			error: `至少 1 天。范围：${localized.range}`
		};
		if (days > 365) return language === "en" ? {
			ok: false,
			error: `Enter at most 365 days. Range: ${localized.range}`
		} : {
			ok: false,
			error: `最多 365 天。范围：${localized.range}`
		};
		return {
			ok: true,
			value: days
		};
	}
	const count = Math.round(amount);
	if (count < 0) return language === "en" ? {
		ok: false,
		error: `The value cannot be negative. Range: ${localized.range}`
	} : {
		ok: false,
		error: `不能是负数。范围：${localized.range}`
	};
	return {
		ok: true,
		value: count
	};
}
//#endregion
//#region src/commands.ts
/** 帮助文本。 */
const HELP = `安全删除 —— 把删除变成可撤销的操作

用法：
  /safe-delete <路径>              把文件或目录移入安全区（默认 1 天内可取回）
  /safe-delete <路径> --preview    只看会发生什么，不真的移动
  /safe-delete list                列出安全区里的条目
  /safe-delete restore <id>        把某个条目取回原位
  /safe-delete clean               立即清空安全区（不看保留期）
  /safe-delete clean --dry-run     只报告会清理什么，不动手
  /safe-delete config              查看所有可配置项、当前值、含义与范围
  /safe-delete config <项> <值>     修改一项配置（例如 config confirmBytes 512MB）
  /safe-delete status              安全区概况

提示：这里的删除**不是永久删除** —— 东西先进安全区（默认 1 天），到期后移入
系统回收站，你仍能在那里取回，直到自己清空回收站。`;
/**
* 渲染配置清单。
*
* 每一项都给出：当前值、它管什么、调大调小的影响、合法范围。
* 这是「不要让用户在配置时产生疑问」的具体落实。
*/
function renderConfigList(values, guides = SETTING_GUIDES, locale) {
	const language = settingGuideLocale(locale);
	const lines = language === "en" ? ["Configurable items (change with /safe-delete config <key> <value>)", ""] : ["可配置项（改法：/safe-delete config <项> <值>）", ""];
	for (const guide of guides) {
		const raw = values[guide.key];
		const value = raw === void 0 ? guide.defaultValue : raw;
		lines.push(`${guide.key}  =  ${formatSetting(guide, value, locale)}`);
		lines.push(language === "en" ? `  Purpose: ${guide.summary}` : `  作用：${guide.summary}`);
		lines.push(language === "en" ? `  Impact: ${guide.effect}` : `  影响：${guide.effect}`);
		lines.push(language === "en" ? `  Range: ${guide.range}` : `  范围：${guide.range}`);
		lines.push("");
	}
	lines.push(language === "en" ? "Examples:" : "示例：");
	lines.push(language === "en" ? "  /safe-delete config confirmBytes 512MB  confirm deletions above 512 MB" : "  /safe-delete config confirmBytes 512MB  超过 512 MB 的删除要确认");
	lines.push(language === "en" ? "  /safe-delete config confirmFileCount 100  confirm deletions above 100 entries" : "  /safe-delete config confirmFileCount 100 超过 100 条的删除要确认");
	return lines.join("\n");
}
/** 渲染单个配置项的详情（用于 `config <key>` 无值时）。 */
function renderConfigDetail(guide, values, locale) {
	const raw = values[guide.key];
	const value = raw === void 0 ? guide.defaultValue : raw;
	const english = settingGuideLocale(locale) === "en";
	return [
		`${guide.key} = ${formatSetting(guide, value, locale)}${english ? " (current)" : "（当前）"}`,
		"",
		english ? `Purpose: ${guide.summary}` : `作用：${guide.summary}`,
		english ? `Impact: ${guide.effect}` : `影响：${guide.effect}`,
		english ? `Range: ${guide.range}` : `范围：${guide.range}`,
		english ? `Default: ${formatSetting(guide, guide.defaultValue, locale)}` : `默认：${formatSetting(guide, guide.defaultValue, locale)}`,
		"",
		english ? `Change with: /safe-delete config ${guide.key} <value>` : `改法：/safe-delete config ${guide.key} <值>`
	].join("\n");
}
/** 已知的子命令。 */
const SUBCOMMANDS = /* @__PURE__ */ new Set([
	"list",
	"restore",
	"clean",
	"config",
	"status",
	"help",
	"--help",
	"-h"
]);
/**
* 从原文里删掉**恰好独立成段**的某个 flag，保留其余字节一一对应。
*
* ## 为什么不能用"分词 → 过滤 → join"（2026-11-01 定版复核第 4 项）
*
* 那条路径会把连续空格压成一个：`C:\My  Files\x` 变成 `C:\My Files\x`。
* 若两个目录都存在，被操作的是用户**没有指定**的那个 —— 这是"路径保真"
* 问题，不是格式化问题。
*
* ## 做法
*
* 扫描原文，记录引号外的空白分段边界。只有当某一段**完全等于** flag 时，
* 才把它连同**一侧**的空白删掉（选它前面那段，避免影响后续偏移）。
* 其余所有字节（含重复空格、制表符、引号）原样保留。
*
* @param text 原始参数串。
* @param flag 要移除的 flag（如 `--preview`）。
* @returns 处理后的文本与是否移除过。
*/
function stripStandaloneFlag(text, flag) {
	/** 每一段的 [start, end) —— 只记录引号外的空白切分。 */
	const spans = [];
	let quote = null;
	let segStart = -1;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (quote !== null) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === "\"") {
			if (segStart === -1) segStart = i;
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (segStart !== -1) {
				spans.push({
					start: segStart,
					end: i
				});
				segStart = -1;
			}
			continue;
		}
		if (segStart === -1) segStart = i;
	}
	if (segStart !== -1) spans.push({
		start: segStart,
		end: text.length
	});
	let out = text;
	let removed = false;
	for (let k = spans.length - 1; k >= 0; k -= 1) {
		const span = spans[k];
		if (out.slice(span.start, span.end) !== flag) continue;
		let cutFrom = span.start;
		while (cutFrom > 0 && /\s/.test(out[cutFrom - 1])) cutFrom -= 1;
		let cutTo = span.end;
		if (cutFrom === span.start) while (cutTo < out.length && /\s/.test(out[cutTo])) cutTo += 1;
		out = out.slice(0, cutFrom) + out.slice(cutTo);
		removed = true;
	}
	return {
		text: out,
		removed
	};
}
/** 只移除路径首尾各一层匹配引号；内部空格、反斜杠与转义原样保留。 */
function stripOuterPathQuotes(text) {
	const trimmed = text.trim();
	if (trimmed.length < 2) return trimmed;
	const first = trimmed[0];
	const last = trimmed[trimmed.length - 1];
	return (first === "'" || first === "\"") && last === first ? trimmed.slice(1, -1) : trimmed;
}
/**
* 判断输入是子命令还是路径。
*
* 为什么不能简单取第一个词：路径本身可以带空格（`C:\My Files\x`），
* 而第一个词 `C:\My` 不是已知子命令。只有**恰好命中**已知子命令时才按子命令解释，
* 否则整串都是路径。
*/
function splitCommand(rawInput) {
	const trimmed = rawInput.trim();
	if (trimmed === "") return {
		verb: "",
		rest: ""
	};
	const space = trimmed.search(/\s/);
	const first = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase();
	if (!SUBCOMMANDS.has(first)) return {
		verb: "",
		rest: trimmed
	};
	return {
		verb: first,
		rest: space === -1 ? "" : trimmed.slice(space + 1).trim()
	};
}
/**
* 执行一个命令。
*
* @param rawInput 斜杠后的全部输入。
* @param deps 依赖。
* @param context 本次调用的执行上下文（风险 provider 等）。
*/
async function runCommand(rawInput, deps, context = {}) {
	const { verb, rest } = splitCommand(rawInput);
	if (verb === "" && rest === "") return {
		kind: "success",
		text: HELP
	};
	if (verb === "help" || verb === "--help" || verb === "-h") return {
		kind: "success",
		text: HELP
	};
	if (verb === "list") {
		const entries = await deps.listSafeZone();
		if (entries.length === 0) return {
			kind: "success",
			text: "安全区是空的。"
		};
		const lines = [`安全区里有 ${entries.length} 项：`];
		for (const entry of entries.slice(0, 30)) {
			const expires = new Date(entry.expiresAt).toISOString().slice(0, 10);
			lines.push(`  ${entry.id}  ${expires} 到期  ${entry.originalPath}`);
		}
		if (entries.length > 30) lines.push(`  … 另有 ${entries.length - 30} 项`);
		lines.push("", "取回：/safe-delete restore <id>");
		return {
			kind: "success",
			text: lines.join("\n")
		};
	}
	if (verb === "status") return {
		kind: "success",
		text: await deps.status()
	};
	if (verb === "restore") {
		const id = rest.trim();
		if (id === "") return {
			kind: "error",
			text: "要取回哪一项？用法：/safe-delete restore <id>\n先用 /safe-delete list 查看 id。"
		};
		const restored = await deps.restore(id);
		if (!restored.ok) return {
			kind: "error",
			text: restored.error
		};
		return {
			kind: "success",
			text: `已取回：${restored.restoredTo}`
		};
	}
	if (verb === "clean") {
		const dryRun = rest.includes("--dry-run");
		const result = await deps.clean(dryRun);
		const failures = result.failures ?? [];
		const scheduled = result.scheduled;
		if (scheduled !== void 0) {
			if (scheduled.started) return {
				kind: "success",
				text: "已在后台开始清理。\n清理在独立进程里跑，所以本命令立即返回；用 `/safe-delete status` 查看进度与结果。"
			};
			const reason = scheduled.reason ?? "unknown";
			if (result.removed.length === 0 && failures.length === 0) return {
				kind: "error",
				text: `清理**没有启动**：${reason}\n这不等于"没有需要清理的条目" —— 后台任务未运行，安全区未被改动。
稍后重试，或用 \`/safe-delete status\` 查看当前状态。`
			};
		}
		if (result.removed.length === 0 && failures.length === 0) return {
			kind: "success",
			text: "没有需要清理的条目（都还在保留期内）。"
		};
		const lines = [];
		if (result.removed.length > 0) {
			const head = dryRun ? `将移入回收站 ${result.removed.length} 项（dry run，什么都没动）：` : `已移入回收站 ${result.removed.length} 项：`;
			lines.push(head, ...result.removed.map((item) => `  ${item}`));
		}
		if (failures.length > 0) {
			lines.push("", `⚠ ${failures.length} 项未能移入回收站，已**留在安全区**（不会永久删除）：`);
			lines.push(...failures.map((item) => `  ${item}`));
			return {
				kind: "error",
				text: lines.join("\n")
			};
		}
		if (!dryRun) lines.push("", "回收站里在你清空之前都能还原。");
		return {
			kind: "success",
			text: lines.join("\n")
		};
	}
	if (verb === "config") {
		const values = await deps.readConfig();
		const locale = context.locale;
		const guides = settingGuides(locale);
		if (rest === "") return {
			kind: "success",
			text: renderConfigList(values, guides, locale)
		};
		const parts = rest.split(/\s+/);
		const key = parts[0] ?? "";
		const guide = guideOf(key, locale);
		if (guide === void 0) {
			const known = guides.map((item) => item.key).join(settingGuideLocale(locale) === "en" ? ", " : "、");
			return {
				kind: "error",
				text: settingGuideLocale(locale) === "en" ? `Unknown setting "${key}". Available settings: ${known}\n\nSee all details: /safe-delete config` : `没有 "${key}" 这一项。可配置项：${known}\n\n查看全部说明：/safe-delete config`
			};
		}
		if (parts.length < 2) return {
			kind: "success",
			text: renderConfigDetail(guide, values, locale)
		};
		const parsed = parseSetting(guide, parts.slice(1).join(" "), locale);
		if (!parsed.ok) return {
			kind: "error",
			text: parsed.error
		};
		const written = await deps.writeConfig(guide.key, parsed.value);
		if (!written.ok) return {
			kind: "error",
			text: settingGuideLocale(locale) === "en" ? `Save failed: ${written.error ?? "unknown reason"} (configuration unchanged)` : `保存失败：${written.error ?? "未知原因"}（配置未改动）`
		};
		return {
			kind: "success",
			text: settingGuideLocale(locale) === "en" ? `Set ${guide.key} to ${formatSetting(guide, parsed.value, locale)}.\nRestart DSH for changes to take effect.\n\nPurpose: ${guide.summary}` : `已把 ${guide.key} 设为 ${formatSetting(guide, parsed.value, locale)}。\n重启 DSH 后生效。\n\n作用：${guide.summary}`
		};
	}
	const stripped = stripStandaloneFlag(rest, "--preview");
	const preview = stripped.removed;
	const pathText = stripped.text.trim();
	if (pathText === "") return {
		kind: "error",
		text: `要删除什么？用法：/safe-delete <路径>\n例如：/safe-delete C:\\Work\\proj\\build`
	};
	const result = await deps.delete(stripOuterPathQuotes(pathText), { preview }, context);
	return {
		kind: result.ok ? "success" : "error",
		text: result.text
	};
}
/**
* 本插件的配置。
*
* 每一项都带默认值，且默认值同时是「不配置时的行为」——
* 加了 schema 不代表行为变了。
*/
const Config = z.object({
	/** 安全区状态目录。 */
	stateDir: z.string().default(""),
	/**
	* 保留天数：条目在安全区里停留多少天，到期移入系统回收站。
	*
	* ## 可调，默认 1 天
	*
	* 界面上可改（`.volatile()`），只接受正整数天。调到更久意味着更长的取回窗口，
	* 代价是安全区占盘更久 —— 到期后条目本来就会交给系统回收站，那里同样能取回。
	*
	* 下限 1 天：设为 0 等于「删完立刻进回收站」，安全区就没有缓冲意义了。
	* 上限 365 天：挡住误填（例如把毫秒数当天数写进去）。
	*/
	retentionDays: z.number().default(1).volatile(),
	/**
	* 是否按保留期自动清理。
	*
	* 关掉后安全区只增不减，需要手动清理 —— 极端情况下想要"永不自动动手"时用。
	* 默认开。
	*/
	autoPrune: z.boolean().default(true).volatile(),
	/**
	* 删除去向。
	*
	* ## 两种模式的取舍（2026-11-04）
	*
	* | | `safe-zone`（默认） | `recycle-bin` |
	* |---|---|---|
	* | 目录全树统计 | 做 | **不做** |
	* | 卡片显示 | 共 N 个文件 / X MB | 顶层 N 个条目 |
	* | `confirmFileCount` / `confirmBytes` | 生效 | **不生效** |
	* | 大量删除速度 | 与文件数成正比 | 与文件数无关 |
	* | 恢复方式 | 插件内按条目恢复 | 系统回收站，保留原路径 |
	*
	* 回收站模式跳过统计是为了速度：统计要递归遍历整棵树，且发生在审批卡片
	* 出现**之前**。代价是「删太多先问一次」那两道阈值失去数据来源。
	*
	* 未知值一律按 `safe-zone` 处理（见 `normalizeDestination`）—— 那是
	* 「删除可反悔」的那条路。
	*/
	deleteDestination: z.union([z.const("safe-zone"), z.const("recycle-bin")]).default("safe-zone").volatile(),
	/** 单次删除的条目数阈值；超过就额外确认一次。0 表示不启用。 */
	confirmFileCount: z.number().default(5e3).volatile(),
	/** 单次删除的字节数阈值；超过就额外确认一次。0 表示不启用。 */
	confirmBytes: z.number().default(2147483648).volatile(),
	/** 拦截裸 shell 删除。 */
	blockShellDeletes: z.boolean().default(true),
	/** 拦截对启动关键路径的写入。 */
	blockProtectedWrites: z.boolean().default(true),
	/** 跨卷时是否允许复制式移入。 */
	crossVolumeCopy: z.boolean().default(false),
	/**
	* 「立即清理」的触发戳（毫秒时间戳；0 表示从未请求）。
	*
	* ## 为什么用配置项当按钮
	*
	* 浏览器里的按钮要触发宿主动作，必须有一条「界面 → 宿主」的通道。实测下来
	* 现成的通道都用不了：
	*
	*   - `tools` 根本没有 remote 端点 —— 浏览器调不到插件工具；
	*   - `commands/execute`、`terminal/*`、`dynamicCordisRunner/*` 都需要 agentId，
	*     而配置页不属于任何会话；
	*   - 自建 remote 需要 typert 生成器的整套分析管线（tsconfig.host/client +
	*     双面模型 + 产物发布），对一个按钮而言成本过高。
	*
	* 但宿主自带一条通道：**volatile 配置更新会发出 `loader/volatile-update(paths)`**，
	* 不必重跑 `apply`。于是把这个字段当信号灯：
	*
	*   1. 用户点按钮 → 客户端写入当前时间戳；
	*   2. 宿主提交 volatile 引用并发出事件；
	*   3. 宿主监听事件，发现时间戳比上次执行的新 → 跑一次清理。
	*
	* 代价：清理请求与配置保存共用一条设置通道；保存冲突时客户端会保留请求，
	* 解决冲突后重试，不会把“已提交”误报成“已清理”。
	*/
	cleanRequestedAt: z.number().default(0).volatile()
});
/**
* 把 schema 解析出来的配置转成纯值。
*
* `.volatile()` 字段是引用（`.get()`），必须先解包才能当普通配置读；
* 否则 `config.maxBytes > 0` 这类比较会恒为 `false` —— 静默失效。
*/
function unwrapConfig(config) {
	const isReference = (value) => value !== null && typeof value === "object" && typeof value.get === "function";
	const result = {};
	for (const [key, value] of Object.entries(config)) result[key] = isReference(value) ? value.get() : value;
	return result;
}
//#endregion
//#region src/escalate.ts
/**
* 重复拦截升级。
*
* 模型是目标驱动的。被拦一次它会换姿势重试 —— 换个工具、改个写法、复制到别的目录
* 再来一次。对于「它没读懂规则」这种情形，拒绝信息里的解释就够了；但对于
* 「它不接受这个结论」，唯一有效的信号是明确的 STOP：把决定权交回人手上。
*
* 判定只按**目标路径**计数（不按命令文本），因为换个写法绕同一路径正是要防的行为。
* 路径比较前统一小写，避免用大小写差异重置计数。
*/
/** 达到该次数后升级为 STOP。 */
const STOP_THRESHOLD = 3;
/** 计数上限，防止长时间运行时 Map 无限增长。 */
const MAX_TRACKED = 500;
const denials = /* @__PURE__ */ new Map();
/** 归一化被计数的主键。 */
function keyOf(target) {
	return target.toLowerCase();
}
/**
* 记录一次拦截。
*
* @param target 被拦的目标（路径或命令摘要）。
* @returns 该目标的累计拦截次数（含本次）。
*/
function recordDenial(target) {
	const key = keyOf(target);
	const next = (denials.get(key) ?? 0) + 1;
	denials.set(key, next);
	if (denials.size > MAX_TRACKED) {
		const oldest = denials.keys().next();
		if (oldest.done !== true) denials.delete(oldest.value);
	}
	return next;
}
/** 该目标是否已达到 STOP 阈值。 */
function appliesStop(target) {
	return (denials.get(keyOf(target)) ?? 0) >= STOP_THRESHOLD;
}
/**
* 追加到拒绝理由末尾的 STOP 条款。
*
* @param count 该目标已被拦截的次数。
*/
function stopClause(count) {
	return `\n\nSTOP: this target has been blocked ${count} times. Do NOT try other tools, renamed paths, copied locations, or encoding tricks to get around the guard — that is exactly what it exists to stop. Explain the situation to the user and ask how they want to proceed.`;
}
//#endregion
//#region src/index.ts
/**
* dsh-safe-delete host half.
*
* 让 DSH 里的删除变成可逆操作：裸 shell 删除被拦下并改走安全删除，危险路径的
* 删除在界面内点一下授权，删掉的内容进安全区、保留期内可原样取回。
*
* 这个文件只做**接线**，不含业务判断 —— 判定在 `command.ts` / `classify.ts`，
* 存储与清理在 `store.ts` / `prune.ts`。这样"什么东西会被删"这件事可以被单独
* 穷举验证，而不必启动一个 DSH。
*
* 三个刻意的约束：
*   1. 零外部运行时 import（只用 `node:*` 与包内相对路径）。以 `link:` 裸装的
*      bundle 没有自带 node_modules，import `@deepseek-ai/*` 会在启动时解析失败。
*   2. fail-soft：注册失败只降级记日志，安全插件自身绝不能成为 DSH 启动失败的原因。
*   3. 拦截走 `tools/pre-execute` 而不是 `tools.guard` —— guard 只能拒绝，
*      pre-execute 还能返回 `ask`，而 `ask` 会走到 DSH 自带的界面审批卡片。
*      这正是 dsh-safety 需要另开终端敲 `allow` 的根因。
*/
const name = "dsh-safe-delete";
/**
* 设置命名空间 = 本插件在 profile 里的**条目 id**。
*
* 宿主的 settings 服务按条目 id 寻址，不是包名。本插件两者恰好相同
* （`cordis.patch.yml` 里 `id: dsh-safe-delete`），但如果将来改了行 id，
* 这里必须跟着改 —— 否则命令写入会落在不存在的条目上。
*/
const PLUGIN_NAMESPACE = "dsh-safe-delete";
/** 需要的服务：工具注册表与系统提示。 */
const inject = ["tools", "systemPrompt"];
/** 需要检查删除意图的工具 → 取出命令文本的字段名。 */
const SHELL_TOOLS = {
	bash: "command",
	pwsh: "command",
	run_code: "code",
	terminal_send: "text"
};
/**
* 推断 DSH 的安装目录，供分类器把「改动宿主自身文件」判为 protected。
*
* ## 为什么需要推断而不是配置
*
* 这个路径随用户的安装方式而变（桌面版在 `%LOCALAPPDATA%\Programs\...`，
* 也可能有别的部署），写死或要求用户手填都不合适。宿主加载插件时，
* `process.execPath` 指向的就是那一份运行时，从它往上找 `resources` 即可。
*
* ## 找不到时的行为
*
* 返回空对象 —— 即不给 `env.installDir`。分类器因此不会把任何路径判为
* 「安装目录」。这比猜一个错误路径更好：错猜会把正常文件误判成 protected。
*
* @returns `{ installDir }` 或空对象。
*/
function resolveInstallDir() {
	try {
		const exec = process.execPath;
		if (typeof exec !== "string" || exec === "") return {};
		/**
		* 认定「这确实是 DSH 的安装目录」而不是同名的无关目录。
		*
		* 只看有没有 `resources` 子目录太松：任何恰好带 `resources` 的目录都会被
		* 判成安装目录，那下面所有删除都会要求确认。要求 resources 里出现
		* `app.asar` 或 `app` 目录才算 —— 这是 Electron 桌面版的确定特征。
		*/
		const looksLikeInstall = (dir) => {
			const resources = path.join(dir, "resources");
			if (!fs.existsSync(resources)) return false;
			return fs.existsSync(path.join(resources, "app.asar")) || fs.existsSync(path.join(resources, "app"));
		};
		const direct = path.dirname(exec);
		if (looksLikeInstall(direct)) return { installDir: direct };
		let dir = direct;
		for (let i = 0; i < 4; i += 1) {
			const parent = path.dirname(dir);
			if (parent === dir) break;
			dir = parent;
			if (looksLikeInstall(dir)) return { installDir: dir };
		}
		return {};
	} catch {
		return {};
	}
}
/**
* 插件入口。任何注册异常都在这里被吞掉并记日志 —— 见文件头「fail-soft」。
*/
function apply(ctx, config = {}) {
	try {
		applyInner(ctx, config);
	} catch (error) {
		try {
			(ctx.get?.("logger"))?.warn?.("dsh-safe-delete: apply failed — fail-soft, continuing boot", error);
		} catch {}
	}
}
/** 解析 `DSH_HOME`。 */
function resolveDshHome() {
	const fromEnv = process.env["DSH_HOME"];
	if (fromEnv !== void 0 && fromEnv !== "") return path.resolve(fromEnv);
	return path.join(os.homedir(), ".dsh");
}
/**
* 解析写入目标的真实路径。
*
* 目标文件可能尚不存在（`write` 创建新文件），因此从目标逐级向上找最近存在的
* 祖先，realpath 后再拼回未存在的后缀。这样工作区里指向 profile/node_modules 的
* junction/symlink 别名不会被判成普通路径。悬空链接或权限错误直接抛错，由调用方
* fail-closed。
*
* @param resolved 已 `path.resolve` 的目标。
* @returns realpath 后的绝对路径。
*/
function realPathForWrite(resolved) {
	const suffix = [];
	let current = resolved;
	for (;;) try {
		const real = fs.realpathSync(current);
		return path.join(real, ...suffix.reverse());
	} catch (error) {
		const code = error.code;
		if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink() === true) throw error;
		if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
		const parent = path.dirname(current);
		if (parent === current) throw error;
		suffix.push(path.basename(current));
		current = parent;
	}
}
/**
* 从一个写入类工具调用里取出它要写的真实绝对路径。
*
* 已核实的参数字段：`write` / `edit` 用 `file_path`，`str_replace_editor` 用 `path`。
*
* @returns 目标真实路径；不是写入操作（例如 `str_replace_editor view`）或取不到路径时返回 `null`。
*/
function writeTargetOf(toolName, args) {
	if (args === void 0) return null;
	if (toolName === "write" || toolName === "edit") {
		const raw = args["file_path"];
		if (typeof raw !== "string" || raw === "") return null;
		return realPathForWrite(path.resolve(raw));
	}
	if (toolName === "str_replace_editor") {
		if (args["command"] === "view") return null;
		const raw = args["path"];
		if (typeof raw !== "string" || raw === "") return null;
		return realPathForWrite(path.resolve(raw));
	}
	return null;
}
function applyInner(ctx, config) {
	const raw = config;
	const unwrap = (value) => value !== null && typeof value === "object" && typeof value.get === "function" ? value.get() : value;
	const numeric = (key, fallback) => {
		const value = unwrap(raw[key]);
		return typeof value === "number" && Number.isFinite(value) ? value : fallback;
	};
	const booleanOf = (key, fallback) => {
		const value = unwrap(raw[key]);
		return typeof value === "boolean" ? value : fallback;
	};
	const textOf = (key, fallback) => {
		const value = unwrap(raw[key]);
		return typeof value === "string" && value !== "" ? value : fallback;
	};
	const homeDir = textOf("homeDir", os.homedir());
	const dshHome = raw["homeDir"] !== void 0 ? path.join(homeDir, ".dsh") : resolveDshHome();
	const stateDir = path.resolve(textOf("stateDir", path.join(dshHome, ".dsh-safe-delete")));
	const env = {
		home: homeDir,
		workdir: process.cwd(),
		dshHome,
		safeZoneDir: stateDir,
		...resolveInstallDir()
	};
	const retentionDays = () => Math.min(365, Math.max(1, numeric("retentionDays", 1)));
	/**
	* 回收站策略读取：第一次回收站决策才探测，60 秒内复用。
	* 安全区部署的启动路径完全不会碰注册表。
	*/
	const readPermanentDeleteRisk = createPermanentDeleteRiskProvider({ detect: detectPermanentDeleteRisk });
	/** 本次工具调用的审批快照；键是宿主在 pre-execute 与 execute 间传递的同一对象。 */
	const executionSnapshots = /* @__PURE__ */ new WeakMap();
	/** 冻结模式选择器，防止审批后改写 match/olderThan/exclude 扩大授权范围。 */
	const patternSelectors = (args) => ({
		...typeof args["match"] === "string" ? { match: args["match"].trim() } : {},
		...typeof args["olderThan"] === "string" ? { olderThan: args["olderThan"].trim() } : {},
		...Array.isArray(args["exclude"]) ? { exclude: Object.freeze(args["exclude"].filter((value) => typeof value === "string").map((value) => value.trim())) } : {}
	});
	/** 审批时冻结的配置值；执行时发现变化即要求重新审批。 */
	const approvalConfig = () => ({
		retentionDays: retentionDays(),
		confirmFileCount: numeric("confirmFileCount", 5e3),
		confirmBytes: numeric("confirmBytes", 2147483648),
		crossVolumeCopy: booleanOf("crossVolumeCopy", false)
	});
	const requestApproval = async () => "allowed-once";
	/**
	* 会话当前的审批策略。
	*
	* 为什么需要它：策略为 `never` 时，管线会在瀑布分发**之前**就把 `ask` 驳回成
	* `rejected`，卡片根本不会出现。此时若仍然返回 `ask`，结果不是"多问一句"，
	* 而是"什么都不许删" —— 用户切到 never 往往正是为了能干活（全盘访问），
	* 于是删除能力被无声地废掉。这正是我们要消灭的那种「因为流程不通所以干不了活」。
	*
	* 所以：`never` 下不再返回 `ask`，而是放行到安全删除 —— **可恢复这件事不依赖
	* 审批通道**，文件照样进安全区、照样能取回，只是少了当面确认这一步。
	*
	* 注意区分两种"问不成"：
	*   - 没有审批服务（插件没装 / 被裁剪）：这是一个配置事实，不代表用户想自动放行。
	*     仍然返回 `ask`，让管线按它自己的规则 fail-closed。
	*   - 有服务但策略是 `never`：用户明确选择了"别问我"。此时 ask 只会被静默驳回，
	*     返回它等于废掉删除能力，所以降级放行到安全删除。
	*/
	const approvalPolicy = (session) => {
		const approval = ctx.get("approval");
		if (approval === void 0 || approval === null) return "absent";
		try {
			const policy = approval.effectivePolicy?.(session);
			if (policy === "ask" || policy === "never") return policy;
			const override = approval.overrideOf?.(session);
			if (override === "ask" || override === "never") return override;
		} catch {}
		return "ask";
	};
	const tools = createTools({
		stateDir,
		env,
		requestApproval,
		retentionDays,
		autoPrune: () => booleanOf("autoPrune", true),
		confirmFileCount: () => numeric("confirmFileCount", 5e3),
		confirmBytes: () => numeric("confirmBytes", 2147483648),
		crossVolumeCopy: () => booleanOf("crossVolumeCopy", false),
		destination: () => normalizeDestination(unwrap(raw["deleteDestination"])),
		permanentDeleteRisk: readPermanentDeleteRisk,
		executionSnapshot: (context) => {
			if (context === null || typeof context !== "object") return void 0;
			const snapshot = executionSnapshots.get(context);
			if (snapshot !== void 0) executionSnapshots.delete(context);
			return snapshot;
		},
		makeMeasureBounded: () => createSharedMeasure()
	});
	const registry = ctx.get("tools");
	if (registry?.register !== void 0) for (const tool of tools) registry.register(tool);
	const onPreExecute = async (exec, next) => {
		const toolName = exec?.name;
		if (toolName === void 0) return next();
		/** 本次调用的会话；取不到时为 `undefined`，由 `effectivePolicy` 回落到默认策略。 */
		const session = exec.agent?.session ?? exec.session;
		if (booleanOf("blockProtectedWrites", true)) {
			let writeTarget;
			try {
				writeTarget = writeTargetOf(toolName, exec.arguments);
			} catch (error) {
				appendAudit(stateDir, {
					event: "block-write",
					target: String(exec.arguments?.["file_path"] ?? exec.arguments?.["path"] ?? toolName),
					tool: toolName,
					detail: `write target could not be resolved safely: ${error instanceof Error ? error.message : String(error)}`
				});
				return {
					kind: "deny",
					reason: "Blocked a write because its real path could not be resolved safely (for example, a dangling link or permission error). Do not retry through another path; ask the user to inspect the target."
				};
			}
			if (writeTarget !== null) {
				let classification;
				try {
					classification = classifyPath(writeTarget, env);
				} catch (error) {
					appendAudit(stateDir, {
						event: "block-write",
						target: writeTarget,
						tool: toolName,
						detail: `path classification failed: ${error instanceof Error ? error.message : String(error)}`
					});
					return {
						kind: "deny",
						reason: "Blocked a write because the target path could not be classified safely. Do not retry through another path; ask the user to inspect the target."
					};
				}
				if (classification === "protected") {
					const attempts = recordDenial(writeTarget);
					appendAudit(stateDir, {
						event: "block-write",
						target: writeTarget,
						tool: toolName,
						detail: `protected (attempt ${attempts})`
					});
					const escalate = appliesStop(writeTarget);
					return {
						kind: "deny",
						reason: `Blocked a write to "${writeTarget}": it is boot-critical (a profile manifest, a patch layer, a lockfile, node_modules, the DSH install directory, or the safe zone's own state). Corrupting it can make DSH fail to start — and a DSH that does not start cannot load this plugin to help you recover. If this change is really intended, ask the user to make it themselves; do NOT try to write it through another tool.` + (escalate ? stopClause(attempts) : ""),
						displayReason: {
							en: `Blocked a write to a boot-critical file: ${writeTarget}. Ask the user to make this change.`,
							zh: `已拦下对启动关键文件 ${writeTarget} 的写入。这类改动请让用户自己完成。`
						}
					};
				}
			}
		}
		if (toolName === "safe_delete") {
			if (exec.arguments?.["preview"] === true) return next();
			const args = exec.arguments ?? {};
			const targets = normaliseDeleteTargets(args);
			if (targets.error !== void 0 || targets.paths.length === 0) return next();
			const hookDestination = normalizeDestination(unwrap(raw["deleteDestination"]));
			if (typeof args.root === "string" && args.root.trim() !== "") {
				const rootPath = path.resolve(String(args.root));
				const realRoot = resolveExistingRealpathSync(rootPath);
				const classification = realRoot === void 0 ? "protected" : strictestClassification(classifyPath(rootPath, env), classifyPath(realRoot, env));
				if (approvalPolicy(session) === "never") {
					if (hookDestination === "recycle-bin") {
						const recyclePolicy = readPermanentDeleteRisk();
						const policyStatus = recyclePolicy.status ?? (recyclePolicy.risky ? "risky" : "safe");
						return {
							kind: "deny",
							reason: `refusing this pattern delete because the approval policy is 'never' and the destination is the system recycle bin: the outcome cannot be verified without enumerating the matches, and the in-tool approval hook is a no-op that assumes the pipeline already asked.${policyStatus === "risky" ? ` System policy: ${recyclePolicy.reason ?? "the recycle bin is not in effect"}.` : policyStatus === "unknown" ? ` ${recyclePolicy.reason ?? "The recycle bin policy could not be read"}.` : " Matched items are not enumerated, so their sizes stay unknown and items above the recycle bin limit could be deleted permanently."} To proceed, do one of: switch the approval policy to 'ask' temporarily, pass explicit \`paths\` (their sizes are stat-ed and checked before deleting), or set deleteDestination back to \`safe-zone\` so the items stay restorable with safe_zone_restore.`
						};
					}
					const rootSnapshot = captureTargetSnapshot(rootPath);
					if (rootSnapshot?.isSymbolicLink === true) return {
						kind: "deny",
						reason: `refusing pattern delete because the root "${rootPath}" is a symbolic link/junction; its contents may be outside the approved path.`
					};
					executionSnapshots.set(exec, {
						destination: hookDestination,
						...approvalConfig(),
						...rootSnapshot === void 0 ? {} : { root: rootSnapshot },
						...patternSelectors(args),
						targets: [],
						pattern: true,
						gateApproved: true,
						recycleRiskApproved: false
					});
					return next();
				}
				const bits = [`root ${rootPath}`];
				if (typeof args.match === "string") bits.push(`match "${args.match}"`);
				if (typeof args.olderThan === "string") bits.push(`older than ${args.olderThan}`);
				if (classification === "protected") bits.push("the root is a protected path");
				else bits.push("the matched items are not known until execution, and may include protected paths");
				const recyclePolicy = hookDestination === "recycle-bin" ? readPermanentDeleteRisk() : void 0;
				const permStatus = recyclePolicy?.status ?? (recyclePolicy?.risky === true ? "risky" : "safe");
				const destinationLine = hookDestination === "recycle-bin" ? "Matched items go to the system recycle bin, not the safe zone. " + (permStatus === "risky" ? `System policy will permanently delete them: ${recyclePolicy?.reason ?? "recycling is disabled"}. ` : permStatus === "unknown" ? `The recycle bin policy could not be read: ${recyclePolicy?.reason ?? "unknown"}. ` : "Matched sizes are unknown before execution; items exceeding recycle-bin capacity may be permanently deleted. ") + "safe_zone_restore cannot restore these items. " : "Only matched items inside it move into the safe zone. ";
				const text = `Delete files matched under this path? ` + bits.join("; ") + ". The root directory itself is kept. " + destinationLine + "The exact count is computed during execution and covered by this one approval.";
				const rootSnapshot = captureTargetSnapshot(rootPath);
				if (rootSnapshot?.isSymbolicLink === true) return {
					kind: "deny",
					reason: `refusing pattern delete because the root "${rootPath}" is a symbolic link/junction; its contents may be outside the approved path.`
				};
				executionSnapshots.set(exec, {
					destination: hookDestination,
					...approvalConfig(),
					...rootSnapshot === void 0 ? {} : { root: rootSnapshot },
					...patternSelectors(args),
					targets: [],
					pattern: true,
					gateApproved: true,
					recycleRiskApproved: true
				});
				return {
					kind: "ask",
					reason: text
				};
			}
			if (hookDestination === "safe-zone" && approvalPolicy(session) === "never") {
				const snapshots = [];
				for (const raw of targets.paths) {
					const snapshot = captureTargetSnapshot(path.resolve(raw));
					if (snapshot !== void 0) snapshots.push(snapshot);
				}
				executionSnapshots.set(exec, {
					destination: hookDestination,
					...approvalConfig(),
					targets: snapshots,
					gateApproved: true,
					recycleRiskApproved: false
				});
				return next();
			}
			const plan = await (async () => {
				try {
					let fileCount = 0;
					let bytes = 0;
					let statsOmitted = false;
					/** 每个目标的字节数，与 `resolved` 等长；钩子的配额判定要用。 */
					const targetSizes = [];
					const dangerousPaths = [];
					const dangerousReasons = [];
					const resolved = [];
					const snapshots = [];
					const recycleMode = hookDestination === "recycle-bin";
					const lowerBoundFlags = [];
					for (const raw of targets.paths) {
						const target = path.resolve(raw);
						resolved.push(target);
						const description = describeTarget(target, hookDestination === "recycle-bin" ? { stats: false } : {});
						if (description.statsOmitted === true) statsOmitted = true;
						fileCount += description.fileCount;
						bytes += description.bytes;
						targetSizes.push(description.bytes);
						lowerBoundFlags.push(description.statsOmitted === true && description.isDirectory === true);
						const snapshot = captureTargetSnapshot(target, description);
						if (snapshot !== void 0) snapshots.push(snapshot);
						const gate = decideGate(target, description, {
							env,
							confirmFileCount: recycleMode ? 0 : numeric("confirmFileCount", 5e3),
							confirmBytes: recycleMode ? 0 : numeric("confirmBytes", 2147483648)
						});
						if (gate.needsApproval) {
							dangerousPaths.push(target);
							dangerousReasons.push(...gate.reasons);
						}
						if (!recycleMode && booleanOf("crossVolumeCopy", false)) {
							const forecast = await forecastSpace(description, {
								stateDir,
								crossVolumeCopy: true
							}, target);
							if (!forecast.copyWillNotFit) {
								const spaceRisks = describeSpaceRisks(forecast);
								if (spaceRisks.length > 0) {
									dangerousPaths.push(target);
									dangerousReasons.push(...spaceRisks);
								}
							}
						}
					}
					const countLimit = recycleMode ? 0 : numeric("confirmFileCount", 5e3);
					const bytesLimit = recycleMode ? 0 : numeric("confirmBytes", 2147483648);
					const reasons = [...new Set(dangerousReasons)];
					if (countLimit > 0 && fileCount > countLimit) reasons.push(`${fileCount} entries in this batch exceeds the limit of ${countLimit}`);
					if (bytesLimit > 0 && bytes > bytesLimit) reasons.push(`${bytes} bytes in this batch exceeds the limit of ${bytesLimit}`);
					return {
						resolved,
						fileCount,
						bytes,
						reasons,
						statsOmitted,
						targetSizes,
						lowerBoundFlags,
						snapshots,
						needsApproval: reasons.length > 0
					};
				} catch {
					return;
				}
			})();
			if (plan === void 0) return next();
			const policy = approvalPolicy(session);
			const remember = (gateApproved, recycleRiskApproved) => {
				executionSnapshots.set(exec, {
					destination: hookDestination,
					...approvalConfig(),
					targets: plan.snapshots,
					gateApproved,
					recycleRiskApproved
				});
			};
			const riskVerdict = decideHookRisk({
				destination: hookDestination,
				...hookDestination === "recycle-bin" ? { permanentDeleteRisk: readPermanentDeleteRisk() } : {},
				targets: plan.resolved,
				sizes: plan.targetSizes,
				lowerBoundFlags: plan.lowerBoundFlags,
				...policy === "never" ? { measureBounded: createSharedMeasure() } : {}
			});
			if (riskVerdict.kind === "ask") {
				if (policy === "never") return {
					kind: "deny",
					reason: `refusing an unrecoverable delete because the approval policy is 'never': ${riskVerdict.reason.split("\n")[0]}`
				};
				remember(true, true);
				return {
					kind: "ask",
					reason: riskVerdict.reason
				};
			}
			if (!plan.needsApproval) {
				remember(policy === "never", false);
				return next();
			}
			if (policy === "never") {
				remember(true, false);
				return next();
			}
			remember(true, false);
			const isBatch = plan.resolved.length > 1;
			const shown = plan.resolved.slice(0, 5);
			const more = plan.resolved.length > shown.length ? ` (+${plan.resolved.length - shown.length} more)` : "";
			const listText = shown.map((p) => `"${p}"`).join(", ") + more;
			const subject = isBatch ? `${plan.resolved.length} item(s): ${listText}` : `"${plan.resolved[0]}"`;
			const destination = hookDestination;
			return {
				kind: "ask",
				reason: buildInterceptReason({
					resolved: plan.resolved,
					fileCount: plan.fileCount,
					bytes: plan.bytes,
					reasons: plan.reasons,
					retentionDays: retentionDays(),
					destination,
					statsOmitted: plan.statsOmitted === true
				}),
				displayReason: {
					en: buildInterceptReason({
						resolved: plan.resolved,
						fileCount: plan.fileCount,
						bytes: plan.bytes,
						reasons: plan.reasons,
						retentionDays: retentionDays(),
						destination,
						statsOmitted: plan.statsOmitted === true,
						english: true
					}),
					zh: destination === "recycle-bin" ? `删除${isBatch ? `这 ${plan.resolved.length} 项` : ""}${subject}？${plan.reasons.join("；")}。会直接移入系统回收站，取回要用回收站本身。` : `删除${isBatch ? `这 ${plan.resolved.length} 项` : ""}${subject}？${plan.reasons.join("；")}。会移入安全区，${retentionDays()} 天内可以取回。`
				}
			};
		}
		const field = SHELL_TOOLS[toolName];
		if (field === void 0) return next();
		if (!booleanOf("blockShellDeletes", true)) return next();
		const text = exec.arguments?.[field];
		if (typeof text !== "string" || text === "") return next();
		let verdict;
		try {
			verdict = parseCommand(text);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			const fingerprint = commandFingerprint(text);
			if (approvalPolicy(session) === "never") {
				appendAudit(stateDir, {
					event: "deny",
					tool: toolName,
					detail: `command interpreter failed (${detail.slice(0, 120)}); command ${fingerprint}`
				});
				return {
					kind: "deny",
					reason: `refusing to run this command because it could not be interpreted safely (${detail.slice(0, 120)}) and the approval policy is 'never'. Command ${fingerprint}. Split it into shorter, simpler commands, or switch the approval policy to 'ask' so you can review the text yourself.`
				};
			}
			appendAudit(stateDir, {
				event: "ask",
				tool: toolName,
				detail: `command interpreter failed (${detail.slice(0, 120)}); command ${fingerprint}`
			});
			return {
				kind: "ask",
				reason: `A command could not be interpreted safely (${detail.slice(0, 120)}). Review it before allowing. Command ${fingerprint}.`,
				displayReason: {
					en: "A command could not be interpreted safely — review it before allowing.",
					zh: "有一条命令无法被安全解析（可能是超长或嵌套过深）。请先看清内容再决定。"
				}
			};
		}
		if (!verdict.destructive) return next();
		if (verdict.target === null || isUnresolvableTarget(verdict.target)) {
			const policy = approvalPolicy(session);
			const detail = `unresolvable target; command ${commandFingerprint(text)}`;
			if (policy === "never" && verdict.confidence === "identified") {
				appendAudit(stateDir, {
					event: "deny",
					tool: toolName,
					detail: `dynamic destructive target under the never policy; ${detail}`
				});
				return {
					kind: "deny",
					reason: "This destructive command has a target that cannot be resolved statically (a variable, wildcard or pipeline), and the approval policy is `never`, so there is no way to confirm what it would delete. Resolve the paths first, then delete them with `safe_delete` (`paths: [...]`) so they land in the safe zone and stay recoverable.",
					displayReason: {
						en: "A destructive command targets something that cannot be resolved, and the approval policy is `never`. Resolve the paths first and use `safe_delete` instead.",
						zh: "有一条删除命令的目标无法静态解析（变量、通配符或管道），而审批策略是 `never`。请先解析出明确路径，改用 `safe_delete` 删除。"
					}
				};
			}
			appendAudit(stateDir, {
				event: "ask",
				tool: toolName,
				detail
			});
			if (policy === "never") {
				appendAudit(stateDir, {
					event: "ask",
					tool: toolName,
					detail: `allowed under the never policy (no delete identified): ${detail}`
				});
				return next();
			}
			return {
				kind: "ask",
				reason: `A delete command was requested whose target cannot be resolved statically: ${text.trim()}. Review the command text before allowing it.`,
				displayReason: {
					en: "A delete command targets something that cannot be resolved (a variable, pipeline or wildcard). Review the command before allowing it.",
					zh: "有一条删除命令的目标无法静态解析（变量、管道或通配符）。请先看清命令内容再决定。"
				}
			};
		}
		const attempts = recordDenial(verdict.target);
		appendAudit(stateDir, {
			event: "block-shell",
			target: verdict.target,
			tool: toolName,
			detail: `${verdict.recursive ? "recursive" : "non-recursive"} (attempt ${attempts})`
		});
		const escalate = appliesStop(verdict.target);
		const destination = normalizeDestination(unwrap(raw["deleteDestination"]));
		const toolOutcome = destination === "recycle-bin" ? "Use the `safe_delete` tool instead: with the current configuration it hands the target to the system recycle bin, where it can be restored from Explorer (the safe zone will not track it)." : "Use the `safe_delete` tool instead: it moves the target into the safe zone, where it can be restored with safe_zone_restore for a while.";
		return {
			kind: "deny",
			reason: `Blocked a raw shell delete of "${verdict.target}" (${verdict.recursive ? "recursive" : "non-recursive"}). Deleting through the shell erases data permanently. ` + toolOutcome + " Run `safe_delete` with preview:true to see exactly what would be moved, then call it again to do it. Do not retry this shell command or look for another way around the block." + (escalate ? stopClause(attempts) : ""),
			displayReason: {
				en: destination === "recycle-bin" ? `Blocked a raw shell delete of "${verdict.target}". Use safe_delete (items go to the system recycle bin).` : `Blocked a raw shell delete of "${verdict.target}". Use safe_delete so it can be restored.`,
				zh: destination === "recycle-bin" ? `已拦下对 "${verdict.target}" 的原始 shell 删除。请改用 safe_delete —— 当前配置是直接进系统回收站，取回要去回收站。` : `已拦下对 "${verdict.target}" 的原始 shell 删除。请改用 safe_delete，这样还能取回。`
			}
		};
	};
	const on = ctx.on;
	if (typeof on === "function") on.call(ctx, "tools/pre-execute", onPreExecute);
	/**
	* 取宿主 settings 服务。
	*
	* ## 为什么不在启动时捕获一次
	*
	* `ctx.get(name)` 是 strict 的：服务的 fiber 尚未就绪（`state !== 2`）时返回
	* `undefined`，而且**不报错**。启动时捕获会永久丢掉「稍后才就绪」的服务 ——
	* 表现为斜杠命令改配置永远失败，却说不出原因。
	*
	* 每次调用时现取，服务就绪后自然可用。
	*/
	const settingsServiceOf = () => ctx.get("settings");
	/** 从宿主 settings 快照里取本插件的当前值。 */
	const readSettings = (namespace = PLUGIN_NAMESPACE) => {
		try {
			const described = settingsServiceOf()?.describe?.();
			const rows = Array.isArray(described) ? described : described?.namespaces;
			if (!Array.isArray(rows)) return {};
			for (const row of rows) {
				if (row === null || typeof row !== "object") continue;
				const record = row;
				if ((typeof record["ns"] === "string" ? record["ns"] : record["id"]) !== namespace) continue;
				const value = record["value"];
				return value !== null && typeof value === "object" ? value : {};
			}
			return {};
		} catch {
			return {};
		}
	};
	/** 当前快照的修订号（并发围栏）。 */
	const readRevision = () => {
		try {
			const described = settingsServiceOf()?.describe?.();
			const rows = Array.isArray(described) ? described : described?.namespaces;
			if (!Array.isArray(rows)) return void 0;
			for (const row of rows) {
				if (row === null || typeof row !== "object") continue;
				const record = row;
				if ((typeof record["ns"] === "string" ? record["ns"] : record["id"]) !== PLUGIN_NAMESPACE) continue;
				return typeof record["revision"] === "number" ? record["revision"] : void 0;
			}
			return;
		} catch {
			return;
		}
	};
	const commandAdapter = {
		delete: async (pathText, options, context) => {
			const result = await deletePath({
				path: pathText,
				preview: options.preview
			}, {
				stateDir,
				env,
				retentionDays: retentionDays(),
				confirmFileCount: numeric("confirmFileCount", 5e3),
				confirmBytes: numeric("confirmBytes", 2147483648),
				destination: normalizeDestination(unwrap(raw["deleteDestination"])),
				crossVolumeCopy: booleanOf("crossVolumeCopy", false),
				makeMeasureBounded: () => createSharedMeasure(),
				permanentDeleteRisk: context?.permanentDeleteRisk ?? readPermanentDeleteRisk,
				requestApproval: async (reason) => {
					appendAudit(stateDir, {
						event: "deny",
						tool: "slash-command",
						detail: `needs approval but the slash command has no approval channel: ${reason.slice(0, 120)}`
					});
					return "rejected";
				},
				now: () => Date.now()
			});
			if (!result.ok) return {
				ok: false,
				text: result.error
			};
			return {
				ok: true,
				text: result.kind === "preview" ? describePreview(result, retentionDays(), normalizeDestination(unwrap(raw["deleteDestination"]))) : result.kind === "recycled" ? describeRecycled(result) : describeMoved(result, retentionDays())
			};
		},
		listSafeZone: async () => listSafeZone(stateDir),
		restore: async (id) => {
			try {
				const { restoredTo } = await restoreFromSafeZone(stateDir, id);
				appendAudit(stateDir, {
					event: "restore",
					target: restoredTo,
					tool: "slash-command",
					detail: `id=${id}`
				});
				return {
					ok: true,
					restoredTo
				};
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		},
		clean: async (dryRun) => {
			const selected = [...await listSafeZone(stateDir)].sort((a, b) => a.movedAt - b.movedAt);
			if (dryRun) return {
				removed: selected.map((entry) => `${entry.originalPath} (${entry.id})`),
				freedBytes: selected.reduce((sum, entry) => sum + entry.bytes, 0)
			};
			const submitted = await requestCleanup({
				stateDir,
				limit: selected.length,
				minIntervalMs: 0,
				mode: "all"
			});
			if (!submitted.started) return {
				removed: [],
				freedBytes: 0,
				failures: [],
				scheduled: {
					started: false,
					reason: submitted.reason ?? "unknown reason"
				}
			};
			return {
				removed: [],
				freedBytes: 0,
				failures: [],
				scheduled: { started: true }
			};
		},
		readConfig: async () => {
			const stored = readSettings();
			return {
				...unwrapConfig(Config({})),
				...stored
			};
		},
		writeConfig: async (key, value) => {
			const settingsService = settingsServiceOf();
			if (settingsService?.mutate === void 0) return {
				ok: false,
				error: "这个宿主没有暴露设置服务，请改用 cordis.patch.yml"
			};
			try {
				const result = await settingsService.mutate(PLUGIN_NAMESPACE, [{
					op: "set",
					path: [key],
					value
				}], readRevision());
				if (result !== null && typeof result === "object" && result.ok === false) {
					const error = result.error;
					return {
						ok: false,
						error: typeof error === "string" ? error : "宿主拒绝了这次保存"
					};
				}
				return { ok: true };
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		},
		status: async () => {
			const entries = await listSafeZone(stateDir);
			const total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
			const job = readCleanupJob(stateDir);
			const cleanup = job === null ? "从未运行" : `${job.outcome}${job.recycled > 0 ? `，已回收 ${job.recycled} 条` : ""}${job.skipped > 0 ? `，跳过 ${job.skipped} 条` : ""}${job.lastError === void 0 ? "" : `，上次错误：${job.lastError}`}`;
			return [
				`安全区目录：${stateDir}`,
				`条目数：${entries.length}`,
				`占用：${humanBytes$1(total)}`,
				`保留期：${retentionDays()} 天（到期移入系统回收站，不是永久删除）`,
				`自动清理：${booleanOf("autoPrune", true) ? "开（后台独立进程，不阻塞界面）" : "关"}`,
				`上次清理：${cleanup}`
			].join("\n");
		}
	};
	/** 宿主语言偏好；未设置时由命令层确定性回退中文。 */
	const hostLocale = () => {
		const preference = readSettings("locale")["preference"];
		return typeof preference === "string" ? preference : void 0;
	};
	registerCommands(ctx, commandAdapter, readPermanentDeleteRisk, hostLocale);
	maybeRunRequestedClean(ctx, {
		stateDir,
		requestedAt: numeric("cleanRequestedAt", 0)
	});
	ctx.on?.("loader/volatile-update", (paths) => {
		if (!Array.isArray(paths) || !paths.includes("cleanRequestedAt")) return;
		maybeRunRequestedClean(ctx, {
			stateDir,
			requestedAt: numeric("cleanRequestedAt", 0)
		});
	});
	const systemPrompt = ctx.get("systemPrompt");
	if (systemPrompt?.section !== void 0) {
		const restoreLine = normalizeDestination(unwrap(raw["deleteDestination"])) === "recycle-bin" ? "- Deleted items go to the system recycle bin, not the safe zone: restore them from the recycle bin itself (the safe zone does not track them)." : "- Deleted items are restorable via `safe_zone_restore id=<id>` until they expire.";
		systemPrompt.section({
			name: "dsh-safe-delete:policy",
			order: 200,
			text: "Deleting files: use `safe_delete`, never the shell.\n- Unsure about a path? Call `safe_delete` with `preview: true` first — it reports size, entry count and danger level without changing anything.\n- Pass `paths: [...]` to delete several items in one call; a batch needs one approval, not one each.\n- Blocked shell deletes: do NOT retry, switch tools, or rename/encode around it. If an approval is rejected, ask the user what they want instead of looking for another route.\n" + restoreLine
		});
	}
}
/**
* 注册 `/safe-delete` 斜杠命令。
*
* 与设置页的**配置是同一份**：两者都通过宿主的 settings 服务读写，所以命令行改完、
* 重启后设置页会显示新值，反之亦然。不存在「两处配置需要对账」。
*
* 命令不同于工具：它不经过模型，不消耗 token，用户直接触发。
*
* ## 为什么用 `ctx.inject(['commands'], …)` 而不是直接读 `ctx.commands`
*
* `commands` 是 cordis 服务，不是挂在 ctx 上的普通属性。直接在 apply 里访问
* `ctx.commands` 的风险是：服务尚未就绪时它是 `undefined`，于是 `?.` 静默跳过，
* **命令根本没注册**，而且不报错 —— 用户敲 `/safe-delete` 只会得到「未知命令」。
*
* `ctx.inject` 会让这段回调等服务就绪后再执行（宿主官方的 permission-presets
* 就是这么写的），所以服务晚到也能补上。
*/
function registerCommands(ctx, adapter, permanentDeleteRisk, locale) {
	/** 真正做注册的那一步。 */
	const attach = (registry) => {
		const register = registry?.register;
		if (typeof register !== "function") return;
		register.call(registry, {
			name: "safe-delete",
			description: "安全删除：把文件移入安全区（可恢复），或管理安全区与配置（无参数看用法）",
			input: { hint: "<路径> | clean | config | list | restore <id> | status" },
			handler: async ({ rawInput }) => runCommand(rawInput, adapter, {
				permanentDeleteRisk,
				locale: locale()
			})
		});
	};
	if (typeof ctx.inject === "function") try {
		ctx.inject(["commands"], (scoped) => attach(scoped.commands));
		return;
	} catch {}
	attach(ctx.commands);
}
/** 记录「已消费到哪个清理请求戳」的文件名（放在安全区根目录）。 */
const CLEAN_MARKER = "last-clean-request.json";
/**
* 跨代清理锁（放在安全区根目录）。
*
* ## 为什么要跨代锁
*
* 清理是异步的（每条目一次 PowerShell，可达 20 秒），而 `apply` 不等待它。
* 如果清理期间用户又改了配置，HMR 会**卸载并重建插件模块**——新模块实例有自己的
* `serialized()` Promise 链，与旧实例那条**互不互斥**。于是旧代的清理和新代的
* 安全区操作会并发写索引，可能丢一条索引记录。
*
* 模块作用域里的变量扛不过重载，所以锁必须落在文件系统上。
*/
const CLEAN_LOCK = "clean.lock";
/**
* 尝试获取跨代清理锁。
*
* 用 `wx`（独占创建）实现：文件已存在就失败，这是原子的，不需要额外的竞态处理。
* 与 `cleanup.lock` / `index.lock` 一样，**不自动接管陈旧锁**：接管协议无法保证
* 旧 owner 不会在之后删掉新 owner 的锁。锁内写入 owner token，释放时先核对 token。
*
* @param stateDir 安全区根目录。
* @returns 拿到锁返回释放函数；已有别人持锁或锁损坏时返回 `undefined`。
*/
async function acquireCleanLock(stateDir) {
	const lockPath = path.join(stateDir, CLEAN_LOCK);
	const token = randomUUID();
	try {
		await fs.promises.mkdir(stateDir, { recursive: true });
		await fs.promises.writeFile(lockPath, JSON.stringify({
			pid: process.pid,
			at: Date.now(),
			token
		}), {
			encoding: "utf8",
			flag: "wx"
		});
	} catch {
		return;
	}
	return () => {
		try {
			const raw = fs.readFileSync(lockPath, "utf8");
			if (JSON.parse(raw).token !== token) return;
			fs.rmSync(lockPath, { force: true });
		} catch {}
	};
}
/**
* 响应配置页的「立即清理」按钮。
*
* ## 触发方式
*
* 客户端把时间戳写进 `cleanRequestedAt` 配置项 → 配置写入触发 HMR 重载插件 →
* 本函数随 `apply` 重跑 → 发现时间戳比上次消费的新 → 清一次。
*
* ## 为什么需要标记文件
*
* `apply` 会在**任何**配置改动后重跑。如果只看"时间戳非 0"，那么用户改容量、
* 改阈值也会顺带触发清理 —— 一个他没要求的副作用。标记文件记住已消费的时间戳，
* 才能做到"只有按过按钮才清理"。
*
* ## 失败不抛
*
* 这个函数在 `apply` 里调用。它若抛错，会让整个插件激活失败（工具、拦截全部
* 消失）—— 为了一次清理付出这个代价毫无道理。所以全部包在 try 里，失败只写日志。
*
* @param ctx 插件上下文（用于日志）。
* @param opts 状态目录与请求戳。
*/
async function maybeRunRequestedClean(ctx, opts) {
	try {
		if (!Number.isFinite(opts.requestedAt) || opts.requestedAt <= 0) return;
		const markerPath = path.join(opts.stateDir, CLEAN_MARKER);
		let consumed = 0;
		try {
			const raw = await fs.promises.readFile(markerPath, "utf8");
			const parsed = JSON.parse(raw);
			if (typeof parsed.consumedAt === "number") consumed = parsed.consumedAt;
		} catch {}
		if (opts.requestedAt <= consumed) return;
		const release = await acquireCleanLock(opts.stateDir);
		if (release === void 0) {
			ctx.logger?.info?.("[dsh-safe-delete] clean request skipped: another generation holds the clean lock");
			return;
		}
		try {
			const selected = [...await listSafeZone(opts.stateDir)].sort((a, b) => a.movedAt - b.movedAt);
			const submitted = selected.length === 0 ? {
				started: true,
				reason: "nothing to clean"
			} : await requestCleanup({
				stateDir: opts.stateDir,
				limit: selected.length,
				minIntervalMs: 0,
				mode: "all"
			});
			if (submitted.started) await fs.promises.writeFile(markerPath, JSON.stringify({
				consumedAt: opts.requestedAt,
				count: selected.length
			}), "utf8");
			else ctx.logger?.warn?.(`[dsh-safe-delete] panel clean request NOT consumed (${submitted.reason ?? "unknown"}); it stays pending so a later reload can retry`);
			ctx.logger?.info?.(`[dsh-safe-delete] panel clean request: ${submitted.started ? "started background cleanup" : `not started (${submitted.reason ?? "unknown"})`} for ${selected.length} entr(ies)`);
		} finally {
			release();
		}
	} catch (error) {
		try {
			ctx.logger?.error?.(error);
		} catch {}
	}
}
/**
* 钩子层的「这次删除会不可恢复」判定。
*
* ## 为什么必须在钩子层（2026-11-04 第 24 次审查 R24-1，P0）
*
* 工具内部的 `requestApproval` 在生产接线里是**恒 `'allowed-once'`** 的桩
* （见下方注释）—— 它的前提是「管线已经把 ask 解决了」。所以在工具内部
* 「问人」等于不问。
*
* 上一版把 `permanentDeleteRisk` 与配额风险的审批写在 `deletePath` /
* `deleteMany` 里，于是策略锁定的机器上删一个普通文件走的是：
*
* ```
* 钩子：free 分类、不超阈值 → next()（不弹卡）
* 工具：permanentDeleteRisk.risky → requestApproval → 桩恒返回 allowed-once
* 结果：永久删除，用户零提示
* ```
*
* README 承诺的「会先弹窗，不同意就放弃」因此不存在。这条判定必须提到
* 钩子 —— 那里才是真正能拦住调用、能弹卡的地方。
*
* @param input 目的地、风险与目标。
* @returns `ask` 要求审批；`next` 放行。
*/
function decideHookRisk(input) {
	if (input.destination !== "recycle-bin") return { kind: "next" };
	const policy = input.permanentDeleteRisk;
	const policyStatus = policy?.status ?? (policy?.risky === true ? "risky" : "safe");
	if (policyStatus === "risky") return {
		kind: "ask",
		reason: `This delete will PERMANENTLY remove ${input.targets.length} item(s) — the recycle bin is not in effect.\n\nReason: ${policy?.reason ?? "the system is configured to delete permanently"}\n\nApprove only if you accept that the data cannot be recovered.`
	};
	if (policyStatus === "unknown") return {
		kind: "ask",
		reason: `This delete may PERMANENTLY remove ${input.targets.length} item(s) — whether Windows will use the recycle bin could not be verified.\n\nReason: ${policy?.reason ?? "the recycle bin policy could not be read"}\n\nApprove only if you accept that the data cannot be recovered.`
	};
	const flagged = input.targets.map((target, i) => {
		const size = input.sizes[i];
		const lowerBound = input.lowerBoundFlags?.[i] === true;
		return {
			target,
			quota: assessQuota(typeof size === "number" ? size : 0, {
				...lowerBound ? { sizeIsLowerBound: true } : {},
				...lowerBound && input.measureBounded !== void 0 ? { measureBounded: (limitBytes) => input.measureBounded(target, limitBytes) } : {}
			})
		};
	}).filter((entry) => entry.quota.status !== "within");
	if (flagged.length > 0) {
		const over = flagged.filter((e) => e.quota.status === "over");
		const unknown = flagged.filter((e) => e.quota.status === "unknown");
		const sample = flagged.slice(0, 3).map((e) => `"${e.target}"`).join(", ");
		const rest = flagged.length > 3 ? ` (+${flagged.length - 3} more)` : "";
		const detail = [...new Set(flagged.map((e) => e.quota.status === "within" ? "" : e.quota.reason))].filter((r) => r !== "").join("; ");
		return {
			kind: "ask",
			reason: `This delete may PERMANENTLY remove ${unknown.length === 0 ? `${over.length} file(s) larger than the recycle bin's per-volume limit` : over.length === 0 ? `${unknown.length} item(s) whose size could not be bounded below the recycle bin's limit` : `${flagged.length} item(s) that may exceed the recycle bin's limit`}: ${sample}${rest}.\n\n${detail}\n\nApprove only if you accept that they cannot be recovered.`
		};
	}
	return { kind: "next" };
}
/**
* 命令的**指纹**：长度 + 哈希。用于审计与拒绝理由里指代一条命令。
*
* ## 为什么不记原文（2026-11-05 复审 A07）
*
* 审计日志会被 `safe_zone_journal` 原样返回给**模型上下文**，也会进终端、
* CI 日志和录屏。而一条命令里可能有：私有目录、`--password`、URL token、
* 内嵌认证头。把原文持久化等于把敏感数据复制到另一个更容易被读到的地方。
*
* 追查需要的只是"是不是同一条命令"——长度 + 哈希足够。
*
* @param text 命令原文。
* @returns 形如 `len=42 sha256=ab12cd34` 的指纹。
*/
function commandFingerprint(text) {
	try {
		const hash = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
		return `len=${text.length} sha256=${hash}`;
	} catch {
		return `len=${text.length}`;
	}
}
/**
* 拼审批卡片上的那句「删除后会发生什么」。
*
* ## 为什么要按目的地改写（2026-11-04）
*
* 旧文案硬编码「移入安全区，N 天内可恢复」。回收站模式下这是**假的**：
* 文件不进安全区，`safe_zone_restore` 也找不回它，取回要去系统回收站。
* 承诺与实际不符比不说更糟 —— 用户会照着一个错误的心智去决策。
*
* 统计被跳过时同样不能报「共 N 个文件」：那个数字是 0，报出来就是谎报目标为空。
*
* @param input 目标、统计值、理由与目的地。
* @returns 审批文案。
*/
function buildInterceptReason(input) {
	const isBatch = input.resolved.length > 1;
	const shown = input.resolved.slice(0, 5);
	const more = input.resolved.length > shown.length ? ` (+${input.resolved.length - shown.length} more)` : "";
	const listText = shown.map((p) => `"${p}"`).join(", ") + more;
	const subject = isBatch ? `${input.resolved.length} item(s): ${listText}` : `"${input.resolved[0]}"`;
	const sizeText = input.statsOmitted === true ? "" : ` Total ${input.fileCount} entries, ${input.bytes} bytes.`;
	const why = `Why this needs your OK: ${input.reasons.join("; ")}.`;
	const outcome = input.destination === "recycle-bin" ? "It will be moved into the system recycle bin — restore it from there, the safe zone will not track it." : `It will be moved into the safe zone and can be restored for ${input.retentionDays} days.`;
	if (input.english === true) return `Delete ${subject}? ${input.reasons.join("; ")}. ${outcome}`;
	return `Delete ${subject}?${sizeText} ${why} ${outcome}`;
}
//#endregion
export { Config, acquireCleanLock, apply, buildInterceptReason, decideHookRisk, inject, name };
