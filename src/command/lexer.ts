/**
 * Shell / PowerShell 词法扫描、引号/注释剥离、混淆归一与切词辅助函数。
 */
import { WINDOWS_FLAGS } from './rules'

const HEX_1_2 = /[0-9A-Fa-f]{1,2}/y
const HEX_1_4 = /[0-9A-Fa-f]{1,4}/y
const HEX_1_8 = /[0-9A-Fa-f]{1,8}/y
const OCT_0_2 = /[0-7]{0,2}/y
const WINDOWS_PATH_WORD = /(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|\\\\)/y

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
export function decodeAnsiC(raw: string): string {
  let out = ''
  let i = 0
  while (i < raw.length) {
    const ch = raw[i] as string
    if (ch !== '\\') {
      out += ch
      i += 1
      continue
    }
    const next = raw[i + 1]
    if (next === undefined) {
      out += '\\'
      break
    }
    i += 2
    switch (next) {
      case 'a': out += '\u0007'; break
      case 'b': out += '\b'; break
      case 'e':
      case 'E': out += '\u001b'; break
      case 'f': out += '\f'; break
      case 'n': out += '\n'; break
      case 'r': out += '\r'; break
      case 't': out += '\t'; break
      case 'v': out += '\v'; break
      case '\\': out += '\\'; break
      case "'": out += "'"; break
      case '"': out += '"'; break
      case '?': out += '?'; break
      case 'x': {
        HEX_1_2.lastIndex = i
        const match = HEX_1_2.exec(raw)
        if (match === null) {
          out += 'x'
          break
        }
        out += String.fromCharCode(Number.parseInt(match[0], 16))
        i += match[0].length
        break
      }
      case 'u':
      case 'U': {
        const re = next === 'u' ? HEX_1_4 : HEX_1_8
        re.lastIndex = i
        const match = re.exec(raw)
        if (match === null) {
          out += next
          break
        }
        const cp = Number.parseInt(match[0], 16)
        out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '\uFFFD'
        i += match[0].length
        break
      }
      case 'c': {
        const control = raw[i]
        if (control !== undefined) {
          const code = control.toUpperCase().charCodeAt(0)
          out += code <= 0x7f ? String.fromCharCode(code ^ 0x40) : control
          i += 1
        }
        break
      }
      default: {
        if (next >= '0' && next <= '7') {
          OCT_0_2.lastIndex = i
          const rest = OCT_0_2.exec(raw)?.[0] ?? ''
          out += String.fromCharCode(Number.parseInt(`${next}${rest}`, 8) & 0xff)
          i += rest.length
          break
        }
        // 未知转义：bash 保留双字符语义，这里退化为去掉反斜杠。
        out += next
      }
    }
  }
  return out
}


function isWordWhitespace(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12 || (code > 127 && /\s/.test(ch))
}

/** 读取从 start 开始的一个完整 shell 词（支持单引号、双引号、ANSI-C $'...' 与反斜杠转义）。 */
export function readShellWord(text: string, start: number): { start: number; end: number; raw: string; unquoted: string } | null {
  let i = start
  while (i < text.length && isWordWhitespace(text[i] as string)) i += 1
  if (i >= text.length) return null
  const wordStart = i
  /*
   * ## 未加引号的 Windows 路径不能按 POSIX 反斜杠转义处理（2026-11-30 red-team）
   *
   * `C:\tools\env.exe -S 'rm -rf /tmp/x'` 里 `\t` 会被解成 `t`，词变成
   * `C:toolsenv.exe`，`env` 就认不出来了 → `unverifiable` → `never` 下放行。
   * 只要这个词以盘符、`.\`/`..\` 或 UNC 双反斜杠开头，就按字面量处理反斜杠。
   */
  WINDOWS_PATH_WORD.lastIndex = wordStart
  const windowsPathWord = WINDOWS_PATH_WORD.test(text)
  let unquoted = ''
  while (i < text.length) {
    const ch = text[i] as string
    if (isWordWhitespace(ch)) break
    if (ch === '$' && text[i + 1] === "'") {
      i += 2
      const segStart = i
      while (i < text.length && text[i] !== "'") {
        if (text[i] === '\\' && i + 1 < text.length) {
          i += 2
          continue
        }
        i += 1
      }
      const content = text.slice(segStart, i)
      if (text[i] === "'") i += 1
      unquoted += decodeAnsiC(content)
      continue
    }
    if (ch === "'") {
      i += 1
      const segStart = i
      const closeIdx = text.indexOf("'", i)
      if (closeIdx === -1) {
        unquoted += text.slice(segStart)
        i = text.length
      } else {
        unquoted += text.slice(segStart, closeIdx)
        i = closeIdx + 1
      }
      continue
    }
    if (ch === '"') {
      i += 1
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === '\\' || text[i + 1] === '$' || text[i + 1] === '`')) {
          unquoted += text[i + 1] as string
          i += 2
          continue
        }
        unquoted += text[i] as string
        i += 1
      }
      if (text[i] === '"') i += 1
      continue
    }
    if (ch === '\\' && i + 1 < text.length && !windowsPathWord) {
      unquoted += text[i + 1] as string
      i += 2
      continue
    }
    unquoted += ch
    i += 1
  }
  return { start: wordStart, end: i, raw: text.slice(wordStart, i), unquoted }
}


/**
 * 词法级解析 `env` 调用（支持带空格的引号路径、引号选项、GNU 长参缩写与任意前置选项）。
 *
 * - 命中 `-S` / 合并短参含 `S` / GNU `--split-string` 任意前缀（`--s`、`--sp`、`--spl`…）时，
 *   返回 `{ kind: 'split-string', payload }`，交给 `unwrapExecutedCommand` 递归解析；
 * - 否则返回 `{ kind: 'stripped', rest }`，供 `stripLeadingEnvironment` 剥离 `env` 前缀。
 */
export function parseEnvInvocation(
  command: string,
): { kind: 'split-string'; payload: string } | { kind: 'stripped'; rest: string } | null {
  const first = readShellWord(command, 0)
  if (first === null) return null
  const base = (first.unquoted.split(/[\\/]/).pop() ?? first.unquoted)
    .toLowerCase()
    .replace(/\.(?:exe|com|cmd|bat)$/, '')
  if (base !== 'env') return null

  let cursor = first.end
  while (cursor < command.length) {
    const w = readShellWord(command, cursor)
    if (w === null) return { kind: 'stripped', rest: '' }
    const u = w.unquoted
    if (u === '--') {
      return { kind: 'stripped', rest: command.slice(w.end).trimStart() }
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(u)) {
      cursor = w.end
      continue
    }
    // GNU 长参 --split-string 的任意唯一前缀（--s / --sp / --spl / ... / --split-string），支持 = 或独立参数。
    const longSplit =
      /^--s(?:p(?:l(?:i(?:t(?:-s(?:t(?:r(?:i(?:n(?:g)?)?)?)?)?)?)?)?)?)?(?:=([\s\S]*))?$/i.exec(u)
    if (longSplit !== null) {
      if (longSplit[1] !== undefined) {
        const tail = command.slice(w.end).trim()
        const payload = stripOuterQuotes(longSplit[1].trim())
        return { kind: 'split-string', payload: tail === '' ? payload : `${payload} ${tail}` }
      }
      const next = readShellWord(command, w.end)
      if (next === null) return { kind: 'split-string', payload: '' }
      const tail = command.slice(next.end).trim()
      return { kind: 'split-string', payload: tail === '' ? next.unquoted : `${next.unquoted} ${tail}` }
    }
    // 短选项簇（排除 -- 开头）：扫描至遇到 S 或带参数的 u/C/a。
    if (u.startsWith('-') && !u.startsWith('--') && u.length > 1) {
      let consumedNextArg = false
      for (let idx = 1; idx < u.length; idx += 1) {
        const flag = u[idx] as string
        if (flag === 'S') {
          const attached = u.slice(idx + 1)
          if (attached !== '') {
            const tail = command.slice(w.end).trim()
            return { kind: 'split-string', payload: tail === '' ? attached : `${attached} ${tail}` }
          }
          const next = readShellWord(command, w.end)
          if (next === null) return { kind: 'split-string', payload: '' }
          const tail = command.slice(next.end).trim()
          return { kind: 'split-string', payload: tail === '' ? next.unquoted : `${next.unquoted} ${tail}` }
        }
        if (flag === 'u' || flag === 'C' || flag === 'a') {
          if (idx + 1 < u.length) {
            // 参数紧贴在选项后（如 -uFOO），本 token 扫描结束。
          } else {
            const arg = readShellWord(command, w.end)
            cursor = arg === null ? command.length : arg.end
            consumedNextArg = true
          }
          break
        }
      }
      if (!consumedNextArg) cursor = w.end
      continue
    }
    // 其它长选项（如 --debug / --default-signal / --ignore-environment / --unset VAR / --chdir DIR 等）。
    if (u.startsWith('--')) {
      if (/^--(?:unset|chdir|argv0)$/i.test(u)) {
        const arg = readShellWord(command, w.end)
        cursor = arg === null ? command.length : arg.end
      } else {
        cursor = w.end
      }
      continue
    }
    // 遇到真正的目标命令。
    return { kind: 'stripped', rest: command.slice(w.start).trimStart() }
  }
  return { kind: 'stripped', rest: '' }
}


export function stripLeadingEnvironment(command: string): string {
  let rest = command.trimStart()
  for (let pass = 0; pass < 16 && rest !== ''; pass += 1) {
    const before = rest
    const envParsed = parseEnvInvocation(rest)
    if (envParsed !== null) {
      if (envParsed.kind === 'split-string') break
      rest = envParsed.rest
    }
    // command [-p] [--] cmd（排除只读查询 command -v / command -V）
    if (/^command\s+/i.test(rest) && !/^command\s+-[a-zA-Z]*[vV]\b/i.test(rest)) {
      rest = rest.replace(/^command\s+(?:(?:-p|--)\s+)*/i, '').trimStart()
    }
    // builtin [--] cmd
    if (/^builtin\s+/i.test(rest)) {
      rest = rest.replace(/^builtin\s+(?:--\s+)*/i, '').trimStart()
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(rest)
    if (name === null) {
      if (rest === before) break
      continue
    }

    let i = name[0].length
    let quote: "'" | '"' | null = null
    let depth = 0
    while (i < rest.length) {
      const ch = rest[i] as string
      if (quote !== null) {
        if (ch === '\\' && quote === '"' && i + 1 < rest.length) {
          i += 2
          continue
        }
        if (ch === quote) quote = null
        i += 1
        continue
      }
      if (ch === "'" || ch === '"') {
        quote = ch
        i += 1
        continue
      }
      if (ch === '\\' && i + 1 < rest.length) {
        i += 2
        continue
      }
      if (ch === '$' && rest[i + 1] === '(') {
        depth += 1
        i += 2
        continue
      }
      if (ch === '(' && depth > 0) {
        depth += 1
        i += 1
        continue
      }
      if (ch === ')' && depth > 0) {
        depth -= 1
        i += 1
        continue
      }
      if (/\s/.test(ch) && depth === 0) break
      i += 1
    }

    // 没有后续命令：这是普通赋值，不能剥离。
    if (i >= rest.length) break
    rest = rest.slice(i).trimStart()
  }
  return rest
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
export function unwrapExecutedCommand(command: string): string | null {
  const trimmed = stripLeadingEnvironment(command)

  // env -S / --split-string 及其等价写法：由词法级 parseEnvInvocation 统一解包 payload。
  const envParsed = parseEnvInvocation(trimmed)
  if (envParsed?.kind === 'split-string') {
    return stripOuterQuotes(envParsed.payload.trim())
  }

  // PowerShell / POSIX 的表达式求值：直接取第一个引号段的全部内容。
  const expression = /^(?:invoke-expression|iex|eval)\s+([\s\S]+)$/i.exec(trimmed)
  if (expression !== null) {
    return stripOuterQuotes(expression[1]!.trim())
  }

  // `cmd /c ...`、`sh -c ...`、`powershell -Command ...` 等。
  const wrapper =
    /^(?:cmd|sh|bash|zsh)(?:\.exe)?\s+\/c\s+([\s\S]+)$/i.exec(trimmed) ??
    /^(?:sh|bash|zsh)(?:\.exe)?\s+(?:(?:-[A-Za-z]+|--[A-Za-z-]+)\s+)*-([A-Za-z]*c[A-Za-z]*)\s+([\s\S]+)$/i.exec(trimmed) ??
    /^(?:powershell|pwsh)(?:\.exe)?\s+(?:(?:-[A-Za-z][A-Za-z0-9-]*|--[A-Za-z-]+)(?:\s+(?:Bypass|Restricted|AllSigned|RemoteSigned|Unrestricted))?\s+)*(?:-command|-c)\s+([\s\S]+)$/i.exec(trimmed)
  if (wrapper !== null) {
    const body = wrapper[2] ?? wrapper[1]
    return stripOuterQuotes((body ?? '').trim())
  }

  // 解释器内联脚本：`python -c '...'`、`node -e '...'`、`perl -e '...'`。
  //
  // 为什么要收：这些会把整段脚本粘成一个 token，动词扫描摸不到内部。
  // `python -c 'import shutil; shutil.rmtree("/tmp/x")'` 的删除动词是**静态可见**的，
  // 只是被引号包住了 —— 与「运行时动态构造的命令」那种真正看不清的情况不同。
  // 脚本体交给嵌套解析处理（分号/换行切分已经就绪）。
  //
  // 细节：允许可选路径前缀（`/usr/bin/python`）、可执行后缀（`python.exe`）
  // 与标志后无空格（`python -c'...'`）—— 三者都是合法 shell 写法，朴素匹配会漏。
  // `python.exe -c` 在 Windows 上尤其自然，与 `isDeleteVerb` 忽略 `.exe` 的做法一致。
  const interpreter =
    /*
     * `-p` / `--print` 是只读求值：`node -p 'process.version'` 打印表达式结果，
     * 与 `-e` 的区别只是"求值并打印"。要能解包才能看到里面有没有删除。
     */
    /^(?:[^\s]*[\\/])?(?:python[0-9.]*|node|nodejs|perl|ruby|php|lua)(?:\.(?:exe|com|bat|cmd))?\s*(?:-c|-e|-E|-r|-p|--print)\s*([\s\S]+)$/i.exec(trimmed)
  if (interpreter !== null) {
    return stripOuterQuotes(interpreter[1]!.trim())
  }

  return null
}


/**
 * 去掉最外层的一对引号（`"…"`、`'…'`）。
 */
export function stripOuterQuotes(text: string): string {
  if (text.startsWith("$'") && text.endsWith("'") && text.length >= 3) {
    return text.slice(2, -1)
  }
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' || first === "'") && first === last && text.length >= 2) {
    return text.slice(1, -1)
  }
  return text
}


/**
 * 当前文本是否应按 shell/PowerShell 语法解释。
 *
 * 接口同时接收 shell 命令和 JS/Python 代码体，因此不能无条件把双斜杠或
 * C 风格块注释当注释：前者可能是 URL/UNC，后者可能是 shell 路径通配。
 * 代码声明是明确的非 shell 信号；其余按 shell 处理，保持既有保守默认值。
 */
export function isShellCommandContext(command: string): boolean {
  const trimmed = stripLeadingEnvironment(command)
  if (trimmed === '') return false
  if (trimmed.startsWith('//') || trimmed.startsWith('/*')) return false
  return !/^(?:const|let|var|function|class|import|export|new|console\.|require\s*\(|fs\.|process\.|[A-Za-z_$][\w$]*\s*=)/.test(
    trimmed,
  )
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
export function stripComments(command: string): string {
  // 无任何注释起始符时直接零分配返回原文
  if (!command.includes('#') && !command.includes('//') && !command.includes('/*')) return command
  let out = ''
  let i = 0
  /** 当前所处的引号：`'`、`"` 或 `null`。 */
  let quote: "'" | '"' | null = null
  const shellContext = isShellCommandContext(command)

  while (i < command.length) {
    const ch = command[i] as string

    if (quote !== null) {
      out += ch
      // POSIX shell 单引号内反斜杠无转义作用（`'foo\'; rm -rf /tmp` 的 `'` 正常闭合）
      if (ch === '\\' && !(shellContext && quote === "'") && i + 1 < command.length) {
        // 转义：把下一个字符原样带上，不让它被当成引号结束。
        out += command[i + 1] as string
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i += 1
      continue
    }

    // 引号外：反斜杠转义下一个字符（避免 \' 或 \" 伪造引号区间）。
    if (ch === '\\' && i + 1 < command.length) {
      out += ch + (command[i + 1] as string)
      i += 2
      continue
    }

    // 引号外：识别注释起始。
    if (ch === "'" || ch === '"') {
      quote = ch
      out += ch
      i += 1
      continue
    }

    /*
     * `#` 注释：POSIX shell 里要求前面是空白或行首，否则 `a#b` 是普通字符。
     * JS 里 `#` 只在正则/私有字段出现，当作注释起始是保守的。
     */
    if (ch === '#') {
      const prev = i === 0 ? ' ' : (command[i - 1] as string)
      if (i === 0 || /\s/.test(prev)) {
        // 跳到行尾（不含换行）。
        while (i < command.length && command[i] !== '\n') i += 1
        continue
      }
    }

    // PowerShell 块注释：`<# ... #>`。支持嵌套，且不依赖语言包装器是否已被解包。
    if (ch === '<' && command[i + 1] === '#') {
      let depth = 1
      let cursor = i + 2
      while (cursor < command.length && depth > 0) {
        if (command[cursor] === '<' && command[cursor + 1] === '#') {
          depth += 1
          cursor += 2
          continue
        }
        if (command[cursor] === '#' && command[cursor + 1] === '>') {
          depth -= 1
          cursor += 2
          continue
        }
        cursor += 1
      }
      if (depth === 0) {
        out += ' '
        i = cursor
        continue
      }
    }

    // `//` 行注释只属于代码语境。shell/PowerShell 中它可能是 URL、UNC 或普通参数。
    if (!shellContext && ch === '/' && command[i + 1] === '/' && (i === 0 || /\s/.test(command[i - 1] as string))) {
      while (i < command.length && command[i] !== '\n') i += 1
      continue
    }

    // C 风格块注释同样只属于代码语境；shell 路径里的 `/* ... */` 不是注释。
    if (!shellContext && ch === '/' && command[i + 1] === '*') {
      const close = command.indexOf('*/', i + 2)
      if (close !== -1) {
        i = close + 2
        // 块注释替换成一个空格，避免把两侧 token 黏在一起。
        out += ' '
        continue
      }
      // 没有配对结束符：这是普通字符，原样保留。
    }

    out += ch
    i += 1
  }

  return out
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
export function blankQuotedContent(text: string): string {
  if (!text.includes("'") && !text.includes('"')) return text
  let out = ''
  let i = 0
  let quote: "'" | '"' | null = null

  while (i < text.length) {
    const ch = text[i] as string
    if (quote === null) {
      if (ch === "'" || ch === '"') {
        quote = ch
        out += ch
        i += 1
        continue
      }
      out += ch
      i += 1
      continue
    }
    // 引号内：保留引号字符本身，其余抹成空格。
    if (ch === '\\' && i + 1 < text.length) {
      out += '  '
      i += 2
      continue
    }
    if (ch === quote) {
      quote = null
      out += ch
      i += 1
      continue
    }
    // 换行保留（避免把多行结构压平），其余抹空格。
    out += ch === '\n' ? '\n' : ' '
    i += 1
  }

  return out
}


/**
 * 按顶层分隔符切分（忽略括号与引号内部）。
 *
 * @param text 文本。
 * @param separator 单字符分隔符。
 * @returns 各段。
 */
export function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: string | null = null
  let current = ''

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string
    if (quote !== null) {
      current += ch
      if (ch === '\\' && i + 1 < text.length) {
        current += text[i + 1] as string
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1

    if (ch === separator && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}


/**
 * 找顶层某个字符的位置（忽略括号与引号内部）。
 *
 * @param text 文本。
 * @param target 目标字符。
 * @returns 索引；找不到返回 -1。
 */
export function findTopLevel(text: string, target: string): number {
  let depth = 0
  let quote: string | null = null

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string
    if (quote !== null) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1
    else if (ch === target && depth === 0) return i
  }
  return -1
}


/**
 * 取出所有命令替换的内容：`$(...)` 与反引号 `` `...` ``。
 *
 * 为什么必须单独处理：这两种写法在真实 shell 里是**先执行**再取输出。
 * `echo $(rm -rf /tmp/x)` 的段首是 `echo`（只读），但删除真会发生。
 *
 * @param text 命令文本。
 * @returns 每处替换内部的文本（可能为空数组）。
 */
function isPrecededByOddBackslashes(text: string, index: number): boolean {
  let count = 0
  for (let k = index - 1; k >= 0 && text[k] === '\\'; k -= 1) count += 1
  return (count & 1) === 1
}

export function commandSubstitutions(text: string): string[] {
  if (!text.includes('$(') && !text.includes('`')) return []
  const found: string[] = []

  // 先算出每个位置是否处在**单引号区间内**。
  //
  // 为什么：POSIX shell 里单引号抑制一切展开，`echo '$(rm -rf x)'` 打印的是
  // 字面量，不会执行；而双引号内 `"$(rm -rf x)"` **会**执行。
  // 不区分引号语境就会把字符串当命令 —— 那是误伤。
  const inSingleQuote = singleQuoteMask(text)

  // `$( ... )`：按括号配对，支持嵌套，同时识别内部引号与反斜杠转义，避免 `$(echo ")"; rm -rf x)` 提前闭合。
  for (let i = 0; i < text.length - 1; i += 1) {
    if (inSingleQuote[i] === true) continue
    if (text[i] !== '$' || text[i + 1] !== '(') continue
    if (isPrecededByOddBackslashes(text, i)) continue
    let depth = 1
    let j = i + 2
    let innerQuote: "'" | '"' | null = null
    for (; j < text.length && depth > 0; j += 1) {
      const c = text[j]
      if (innerQuote === "'") {
        if (c === "'") innerQuote = null
        continue
      }
      if (innerQuote === '"') {
        if (c === '\\' && j + 1 < text.length) {
          j += 1
          continue
        }
        if (c === '"') innerQuote = null
        continue
      }
      if (c === '\\' && j + 1 < text.length) {
        j += 1
        continue
      }
      if (c === "'" || c === '"') {
        innerQuote = c
        continue
      }
      if (c === '(') depth += 1
      else if (c === ')') depth -= 1
    }
    if (depth === 0) found.push(text.slice(i + 2, j - 1))
  }

  // 反引号：成对出现，非贪婪；跳过单引号内以及反斜杠转义的反引号。
  let cursor = 0
  while (cursor < text.length) {
    const open = text.indexOf('`', cursor)
    if (open === -1) break
    if (inSingleQuote[open] === true || isPrecededByOddBackslashes(text, open)) {
      cursor = open + 1
      continue
    }
    let close = -1
    for (let j = open + 1; j < text.length; j += 1) {
      if (text[j] === '\\' && j + 1 < text.length) {
        j += 1
        continue
      }
      if (text[j] === '`') {
        close = j
        break
      }
    }
    if (close === -1) break
    found.push(text.slice(open + 1, close))
    cursor = close + 1
  }

  return found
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
export function singleQuoteMask(text: string): boolean[] {
  const mask = new Array<boolean>(text.length).fill(false)
  let inSingle = false
  let inDouble = false

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]

    if (inSingle) {
      mask[i] = true
      if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < text.length) {
        mask[i] = false
        mask[i + 1] = false
        i += 1
        continue
      }
      // 双引号区内：单引号是普通字符，不开启单引号区间。
      if (ch === '"') inDouble = false
      mask[i] = false
      continue
    }

    if (ch === '\\' && i + 1 < text.length) {
      mask[i] = false
      mask[i + 1] = false
      i += 1
      continue
    }

    if (ch === "'") {
      inSingle = true
      mask[i] = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      mask[i] = false
      continue
    }
    mask[i] = false
  }

  return mask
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
export function splitOutsideQuotes(text: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? ''

    if (quote !== null) {
      if (quote === '"' && ch === '\\' && i + 1 < text.length) {
        current += ch + (text[i + 1] ?? '')
        i += 1
        continue
      }
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '\\' && i + 1 < text.length) {
      current += ch + (text[i + 1] ?? '')
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }

    // 分隔符：`;`、`&`、`|`、换行。`&&`/`||` 会在逐字符处理时自然产生空段。
    if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || ch === '\r') {
      segments.push(current)
      current = ''
      continue
    }
    current += ch
  }
  segments.push(current)

  return segments.map((s) => s.trim()).filter((s) => s !== '')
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
export function normalizeObfuscation(text: string): string {
  const base = text
    .replace(/""/g, '')
    .replace(/''/g, '')
    .replace(/``/g, '')
    .replace(/\^(?=[A-Za-z])/g, '')

  // 反斜杠转义只处理**命令名**（每段命令的第一个 token）。
  //
  // 为什么必须限位：`r\m` 里的 `\` 是转义；而 `C:\x\a.txt` 里的 `\` 是目录分隔。
  // 对整条命令做全局剥离会把后者变成 `C:\xa.txt` —— 分类器基于错误路径判断，
  // 比原来的漏洞更糟。所以按 `|`、`;`、`&` 切段，只清洗每段的命令名。
  return base
    .split(/(\s*[|;&]\s*)/)
    .map((segment) => {
      // 分隔符本身原样保留。
      if (/^\s*[|;&]\s*$/.test(segment)) return segment

      const match = /^(\s*)(\S+)([\s\S]*)$/.exec(segment)
      if (match === null) return segment
      const lead = match[1] ?? ''
      const first = match[2] ?? ''
      const rest = match[3] ?? ''

      // 只剥掉命令名里的反斜杠转义：`r\m` -> `rm`，`\rm` -> `rm`。
      //
      // 前提是这个名字**看起来就是一个命令词**（纯字母，可带扩展名）。
      // `fs.rmSync('C:\\Work\\a', ...)` 这种整段是「函数调用 + 字符串参数」，
      // 里面的反斜杠是转义后的路径分隔，不能碰。
      const looksLikeCommandWord = /^[A-Za-z][A-Za-z0-9_-]*$/.test(first.replace(/\\/g, ''))
      const cleaned = looksLikeCommandWord ? first.replace(/\\(?=[a-z])/g, '').replace(/^\\+/, '') : first
      return `${lead}${cleaned}${rest}`
    })
    .join('')
}


/** 需要跳过的选项类 token。 */
export function isOptionToken(token: string): boolean {
  if (token.startsWith('-')) return true
  return WINDOWS_FLAGS.has(token.toLowerCase())
}


/**
 * 判断一个「目标」是否根本无法静态解析。
 *
 * 命中即 `true`：shell 变量（`$x`、`$env:X`、`${X}`、`$_.Prop`）、Windows 变量
 * （`%X%`）、通配符（`*`、`?`）、命令替换（`$(...)`、反引号）。
 */
export function isUnresolvableTarget(target: string): boolean {
  if (target === '') return true
  if (target.includes('$')) return true
  if (target.includes('%')) return true
  if (target.includes('*')) return true
  if (target.includes('?')) return true
  if (target.includes('`')) return true
  return false
}


/** 一行里是否含管道分隔（`|`，但不含 `||` 之外的复杂情况——判为不可解析即可）。 */
export function hasPipeline(command: string): boolean {
  return command.includes('|')
}


/**
 * 按 shell 规则分词：引号内的空白不切分，引号本身被去掉。
 *
 * 为什么不能用 `split(/\s+/)`：`rm -rf "/tmp/real target"` 的目标含空格，
 * 裸切分会把它拆成 `"/tmp/real` 和 `target"`，抽出来的路径是错的 —— 而分类器
 * 基于错误路径判断，等于保护规则出错。
 */
export function tokenize(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let started = false

  for (const ch of command) {
    if (quote !== null) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (isWordWhitespace(ch)) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += ch
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}


/** 取出 token 的动词基本形式（`C:\…\rd.exe` → `rd`）。 */
export function baseVerbOf(token: string): string {
  const cleaned = token.toLowerCase().replace(/^['"]|['"]$/g, '')
  const sep = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  const base = (sep >= 0 ? cleaned.slice(sep + 1) : cleaned).replace(/\.(exe|com|cmd|bat)$/, '')
  return base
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
const COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
  'cmd',
  'sh',
  'bash',
  'zsh',
  'pwsh',
  'powershell',
  'eval',
  'exec',
  'invoke-expression',
  'iex',
  'call',
  'xargs',
  'sudo',
  'doas',
  'env',
  'time',
  'nohup',
])

const COMMAND_WRAPPER_FLAGS: ReadonlySet<string> = new Set([
  '/c',
  '-c',
  '-command',
  '/command',
  '-encodedcommand',
])

export function isCommandPosition(tokens: readonly string[], index: number): boolean {
  if (index === 0) return true

  const previous = (tokens[index - 1] ?? '').toLowerCase()
  const previousStripped = previous.replace(/^['"]|['"]$/g, '')
  if (/[|;&]$/.test(previousStripped)) return true

  // 包装器之后的那一段也是命令位。
  if (COMMAND_WRAPPERS.has(previousStripped)) return true

  // `cmd /c X`、`powershell -Command X`、`bash -c X`：开关之后的第一项。
  if (COMMAND_WRAPPER_FLAGS.has(previousStripped)) return true

  return false
}


/**
 * 从函数式调用里取第一个字符串字面量作为目标。
 *
 * @returns 字面量路径；找不到或该字面量不可解析时返回 `null`。
 */
export function extractCallLiteral(text: string): string | null {
  const match = /\(\s*(['"])((?:\\.|(?!\1).)*)\1/.exec(text)
  if (match === null) return null
  const literal = match[2]!.replace(/\\(.)/g, '$1')
  if (literal === '' || isUnresolvableTarget(literal)) return null
  return literal
}