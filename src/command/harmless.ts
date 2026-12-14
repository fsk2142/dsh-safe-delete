/**
 * 正向无害证明：纯赋值、纯字面量、只读命令与容器属性 delete 判定。
 */
import {
  baseVerbOf,
  blankQuotedContent,
  commandSubstitutions,
  findTopLevel,
  splitOutsideQuotes,
  splitTopLevel,
  stripComments,
  tokenize,
  unwrapExecutedCommand,
} from './lexer'
import {
  containsDeleteCommand,
  hasCallStyleDelete,
  isDeleteArgumentMarker,
} from './matchers'
import {
  DELETE_PATTERNS,
  MAX_LITERAL_CHARS,
  MAX_LITERAL_DEPTH,
  OPAQUE_EXECUTION,
  PROVEN_READ_ONLY,
  PROVEN_READ_ONLY_GIT,
  PROVEN_READ_ONLY_PKG,
  PROVEN_READ_ONLY_PY_MODULE,
  PROVEN_READ_ONLY_PY_SUBCOMMAND,
} from './rules'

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
function isAsciiSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12
}

function hasUnescapedChar(inner: string, target: string): boolean {
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === target) return true
  }
  return false
}

export function isPureAssignment(text: string): boolean {
  /*
   * ## 分号要区分"尾分号"与"语句分隔"（2026-11-02 定版验收）
   *
   * 上一版这里是 `/[;&|\n\r]/.test(text)` —— 只要出现分号就直接拒绝。
   * 而后面还有一段"允许一个尾分号"的逻辑（`body.endsWith(';')`），
   * 那段因此**永远不可达**。
   *
   * 后果：`const note = "rm -rf /tmp"` 能正确放行，
   * 但 `const note = "rm -rf /tmp";` 被判为删除 —— 一次普通赋值
   * 因为多了一个分号就弹审批。
   *
   * 现在：先把**一个**尾分号摘掉，再看剩下的是否还含分隔符。
   * 这样 `x = "a"; rm -rf /tmp`（分号后还有语句）仍会被拒绝，
   * 而 `x = "a";`（只是收尾）可以放行。
   */
  const trimmed = text.trim()
  if (trimmed === '') return false

  const withoutTrailing = trimmed.replace(/;\s*$/, '')
  // 只检查引号外的分隔符：允许 `const url = "https://a.com?x=1&y=2"`，仍拒绝 `x = 1; rm -rf /tmp`。
  if (/[;&|\n\r]/.test(blankQuotedContent(withoutTrailing))) return false

  /*
   * ## 右侧必须是**纯字面量**（2026-11-02 定版终审 F-03A）
   *
   * 上一版只要求"形如赋值"，右侧接受任意内容。于是这些被判成无害：
   *
   * ```
   * const result = fs.rmSync("x")      ← 右侧是函数调用，会真的删
   * result=$(rm -rf /tmp/x)            ← 右侧是命令替换，会被执行
   * ```
   *
   * 终审确认：1.11.2 对两者都是 destructive=true，2.0.0 变成 false ——
   * 这是我引入的**回归**。
   *
   * 现在只放行右侧为字面量的赋值：字符串、数字、布尔、null/undefined。
   * 任何调用、命令替换、拼接都继续走删除判定。
   */
  const assignment =
    /^(?:const|let|var)\s+[A-Za-z_$][\w$]*(?:\s*:\s*[^=]+?)?\s*=\s*([\s\S]+)$/.exec(trimmed) ??
    /^[A-Za-z_$][\w$]*\s*=\s*([\s\S]+)$/.exec(trimmed)
  if (assignment === null) return false

  const rhs = (assignment[1] ?? '').trim()
  if (rhs === '') return false

  // 允许一个尾分号（`const x = "a";`）。
  const body = rhs.endsWith(';') ? rhs.slice(0, -1).trim() : rhs
  if (body === '') return false

  /*
   * ## 反引号有两种语境（2026-11-02 定版验收，P1）
   *
   * `body` 以反引号包裹时：
   *
   * - **JavaScript 模板字符串**：纯文本就是字面量，`${…}` 会执行；
   * - **Bash 命令替换**：`result=`rm -rf /tmp/x`` 里反引号内**会被执行**。
   *
   * 上一版只按 JS 规则判断（"无 `${}` 就是纯字面量"），于是：
   *
   * ```
   * result=`rm -rf /tmp/x`     → destructive:false   ← Bash 里会真的删
   * ```
   *
   * 这与已修的 `result=$(rm -rf /tmp/x)` 是**同一种能力的两种写法**，
   * 不该因为反引号长得像 JS 模板就放过。
   *
   * ## 判据
   *
   * 不看"是哪种语言"（接口没有语境参数），而看**内容是否有执行风险**：
   * 反引号内若出现删除命令或命令替换，就按删除处理。
   * 纯文字的模板字符串仍然放行 —— 那样不会误拦常见写法。
   */
  if (body.startsWith('`') && body.endsWith('`')) {
    if (body.length < 2) return false
    // `${…}` 插值：两种语境都会执行。
    if (body.includes('${')) return false
    const inner = body.slice(1, -1)
    /*
     * 反引号内若是可执行的删除（Bash 语境），不能当纯字面量。
     *
     * 三道都要：
     *   - `containsDeleteCommand`：命令位动词、包装器解包；
     *   - `isDeleteArgumentMarker`：`find -delete`、`rsync --delete` 这类
     *     动词在参数里的形态；
     *   - `hasCallStyleDelete`：`fs.rmSync(...)` 这类方法调用。
     *
     * 只查第一道会漏掉后两类（本轮实测）。
     */
    if (containsDeleteCommand(inner)) return false
    if (tokenize(inner).some((t) => isDeleteArgumentMarker(t))) return false
    if (hasCallStyleDelete(blankQuotedContent(inner))) return false
    // Shell backticks execute unknown programs too; declarations are JS templates.
    if (!/^(?:const|let|var)\s/.test(trimmed) && !provenHarmless(inner)) return false
    return true
  }

  /*
   * 单/双引号字符串。
   *
   * 要求首尾配对且中间**没有**未转义的同类引号 —— 否则说明它是拼接
   * 或调用的一部分（如 `"a" + f()`），不能当纯字面量。
   *
   * ## 但单引号与双引号在 Bash 里**根本不同**（2026-11-02 定版验收，P1）
   *
   * 这是我连续三轮漏掉的地方，每轮只修了一种表面写法：
   *
   * - 第一轮漏 `const r = fs.rmSync("x")`（右侧是调用）；
   * - 第二轮漏 `result=`rm -rf /tmp/x``（裸反引号）；
   * - 第三轮漏 `result="$(rm -rf /tmp/x)"`（**双引号里的命令替换**）。
   *
   * POSIX shell 规则：
   *   - **单引号**内一切都不展开 —— `'$(rm x)'` 就是字面量，安全；
   *   - **双引号**内 `$(…)` 与反引号**照常执行**，只是结果不分词。
   *
   * 所以"被双引号包裹"不能当作"纯文字"。这里对双引号内容单独检查。
   */
  const quote = body[0]
  if (quote === "'" || quote === '"') {
    if (!body.endsWith(quote) || body.length < 2) return false
    const inner = body.slice(1, -1)
    // 内部若有同类引号（非转义，含 `\\"` 这类转义反斜杠后的引号），说明外层不是单一字面量。
    if (hasUnescapedChar(inner, quote)) return false

    // 单引号：内容不展开，可以直接当字面量。
    if (quote === "'") return true

    /*
     * 双引号：检查内部**仍会执行**的命令替换。
     *
     * `commandSubstitutions` 已经正确处理"单引号内不展开"的语境，
     * 所以直接复用它：它返回的每段都会被 shell 真的执行。
     */
    for (const substitution of commandSubstitutions(`"${inner}"`)) {
      if (!provenHarmless(substitution)) return false
      if (containsDeleteCommand(substitution)) return false
      if (tokenize(substitution).some((t) => isDeleteArgumentMarker(t))) return false
      if (hasCallStyleDelete(blankQuotedContent(substitution))) return false
    }

    // 没有会执行的删除（含转义后的 `\$(`）→ 是字面量。
    return true
  }

  /*
   * `new X()` 纯构造。
   *
   * **参数也要能证明是纯值**（2026-11-02 定版验收 F7-S1）：
   * 上一版只检查外层形状 `new X([...])`，于是
   * `new Array([require("fs").rmSync("/tmp/x")])` 被当成纯值放行 ——
   * 而构造参数会**求值**，删除在赋值完成前就执行了。
   *
   * 现在参数为空、或参数是能递归证明的纯字面量，才放行。
   */
  const constructor = /^new\s+[A-Z][\w$]*\s*\(([\s\S]*)\)$/.exec(body)
  if (constructor !== null) {
    // Pure arguments do not prove an arbitrary constructor has no side effects.
    if (!/^new\s+(?:Map|Set|WeakMap|WeakSet|Array|Date)\s*\(/.test(body)) return false
    return isPureLiteralValue((constructor[1] ?? '').trim())
  }

  /*
   * 对象 / 数组字面量：`const cfg = { delete: true }`。
   *
   * 这里的 `delete` 是**对象键**，不是方法调用 —— 第六轮复审测过它被误判。
   *
   * ## 内部元素必须逐个证明是纯值（F7-S1）
   *
   * 上一版用 `[\s\S]*` / `[^{}]*` 只看形状，于是：
   *
   * ```
   * const result = { deleted: require("fs").rmSync("/tmp/x") }
   * const result = [require("fs").rmSync("/tmp/x")]
   * ```
   *
   * 都被当成"纯数据"放行。但对象属性值与数组元素**都会求值**。
   *
   * 现在递归检查每个元素。
   */
  if (/^\[[\s\S]*\]$/.test(body) || /^\{[\s\S]*\}$/.test(body)) {
    return isPureLiteralValue(body)
  }

  // 数字 / 布尔 / 空值。
  return /^(?:-?\d+(?:\.\d+)?|true|false|null|undefined)$/.test(body)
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
export function isPureLiteralValue(text: string, depth = 0): boolean {
  /*
   * ## 深度与长度的硬上限（2026-11-05 复审 A02）
   *
   * 这是一个递归下降判定，而输入来自模型。5,000 层嵌套数组会抛
   * `RangeError: Maximum call stack size exceeded`（实测 448ms 后抛出），
   * 而上层钩子的 catch 是 fail-open —— 抛错就等于「不保护」。
   *
   * 判不了就不要硬判：返回 false（= 不能证明），调用方据此要求审批。
   */
  if (depth > MAX_LITERAL_DEPTH) return false
  if (text.length > MAX_LITERAL_CHARS) return false

  const t = text.trim()
  if (t === '') return true

  // 标量。
  if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(t)) return true
  if (/^(?:true|false|null|undefined|NaN|Infinity|True|False|None)$/.test(t)) return true
  if (
    (t.startsWith("'") && t.endsWith("'")) ||
    (t.startsWith('"') && t.endsWith('"')) ||
    (t.startsWith('`') && t.endsWith('`'))
  ) {
    /*
     * ## 整串必须**就是**一个字符串字面量（2026-11-05 复审 A02）
     *
     * 旧判据只看「首尾是不是同种引号 + 中间没有 `${`」。于是：
     *
     * ```
     * "a" + require("fs").rmSync("/tmp/x") + "b"
     * ```
     *
     * 以 `"` 开头、以 `"` 结尾、中间没有 `${` —— 被判成纯字面量，整个赋值
     * 因此走 `isPureAssignment` 提前放行。而它在 JS 里会被求值，删除在赋值
     * 完成前就执行了。Bash 的 `["$(rm -rf /tmp/x)"]` 是同一个洞：`$(…)` 在
     * 双引号里照样执行。
     *
     * 现在要求这是一个**语法上完整**的单一字符串：按引号规则走到结尾时
     * 恰好闭合。中途出现未转义的同类引号、或闭合后还有剩余字符，都说明它
     * 是拼接/调用的一部分，不能证明。
     */
    return isSingleStringToken(t)
  }

  // 数组：逐个元素证明。
  if (t.startsWith('[') && t.endsWith(']')) {
    const inner = t.slice(1, -1).trim()
    if (inner === '') return true
    return splitTopLevel(inner, ',').every((part) => isPureLiteralValue(part, depth + 1))
  }

  // 对象：逐个值证明。键可以是标识符、字符串或计算后的简写。
  if (t.startsWith('{') && t.endsWith('}')) {
    const inner = t.slice(1, -1).trim()
    if (inner === '') return true
    return splitTopLevel(inner, ',').every((entry) => {
      const trimmed = entry.trim()
      // `{ delete: true }` —— 找顶层冒号。
      const colon = findTopLevel(trimmed, ':')
      if (colon === -1) {
        /*
         * 简写属性 `{ fn }`：值就是变量 `fn` 本身。
         *
         * 变量引用不会执行任何东西（读取变量无副作用），但为了保守，
         * 只接受纯标识符。
         */
        return /^[A-Za-z_$][\w$]*$/.test(trimmed)
      }
      const key = trimmed.slice(0, colon).trim()
      const value = trimmed.slice(colon + 1).trim()
      // 键必须是字面量或标识符（计算键 `[f()]: 1` 会求值）。
      if (key.startsWith('[') && key.endsWith(']')) return false
      if (!/^(?:[A-Za-z_$][\w$]*|'[^']*'|"[^"]*"|\d+)$/.test(key)) return false
      return isPureLiteralValue(value, depth + 1)
    })
  }

  // 其他形态（调用、运算、模板插值…）一律不能证明。
  return false
}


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
export function isSingleStringToken(t: string): boolean {
  const quote = t[0]
  if (quote !== "'" && quote !== '"' && quote !== '`') return false
  if (t.length < 2 || t[t.length - 1] !== quote) return false

  let i = 1
  let closedAt = -1
  while (i < t.length) {
    const ch = t[i] as string
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote) {
      closedAt = i
      break
    }
    i += 1
  }

  // 没闭合，或闭合之后还有内容（`"a" + f()`）—— 都不是单一字面量。
  if (closedAt !== t.length - 1) return false

  const inner = t.slice(1, -1)
  /*
   * 单引号：内容在任何被支持的语言里都不展开（POSIX 与 JS 都是）。
   */
  if (quote === "'") return true
  /*
   * 双引号 / 反引号：`${…}` 与 `$(…)` 会被求值。
   *
   * `\$(…)` 是转义的字面量，所以先抹掉转义序列再查。
   */
  const unescaped = inner.replace(/\\[\s\S]/g, '')
  if (unescaped.includes('${')) return false
  if (unescaped.includes('$(')) return false
  if (quote === '"' && unescaped.includes('`')) return false
  return true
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
export function mentionsOnly(command: string): boolean {
  const stripped = stripComments(command)

  /*
   * 按 shell 分隔符切段（引号感知）。
   *
   * `echo hi; rm -rf /tmp/x` 的第二段是真删除 —— 必须逐段判。
   */
  const segments = splitOutsideQuotes(stripped)
  if (segments.length === 0) return false

  /*
   * 每一段都要能证明无害。
   *
   * 旧版跳过第一段，理由是"第一段是主命令"。但第一段也可能含命令替换
   * （`"$(rm -rf x)"` 整条就是一段），跳过它等于不检查。
   */
  for (const segment of segments) {
    if (!provenHarmless(segment)) return false
  }

  return true
}


/**
 * 判断一个命令 token 是否是"已证明只读"的主命令。
 *
 * @param token 命令名（已小写、已去引号）。
 * @param next 紧邻的下一个 token（用于 `git` / `pnpm` 这类要看子命令的）。
 * @returns 能证明只读返回 true。
 */
export function isProvenReadOnlyCommand(token: string, next?: string, args: readonly string[] = []): boolean {
  const base = (token.split(/[\\/]/).pop() ?? token).replace(/\.(exe|com|cmd|bat)$/, '')
  if (base === 'sort') {
    return !args.some((arg) =>
      /^(?:-[A-Za-z]*o|-[A-Za-z]*T|--output(?:=|$)|--temporary-directory(?:=|$)|--compress-program(?:=|$))/.test(arg),
    )
  }
  if (PROVEN_READ_ONLY.has(base)) return true
  if (base === 'git') {
    const sub = (next ?? '').toLowerCase()
    // 没有子命令、或子命令不在只读表里 → 不能证明。
    return sub !== '' && PROVEN_READ_ONLY_GIT.has(sub)
  }
  if (base === 'pnpm' || base === 'npm' || base === 'yarn') {
    const sub = (next ?? '').toLowerCase()
    if (sub === '') return false
    /*
     * 版本查询是只读的，但它写成**旗标**而不是子命令：
     * `pnpm --version` / `npm -v`。
     *
     * 注意 `pnpm version`（不带横线）是**写**操作 —— 它会改 package.json
     * 并打 tag，所以只接受带横线的形态。
     */
    if (sub === '--version' || sub === '-v' || sub === '-version') return true
    return PROVEN_READ_ONLY_PKG.has(sub)
  }
  return false
}


/**
 * 引号外是否存在输出重定向（`>` / `>>` / `>|`，含 `2>` 这类文件描述符形式）。
 * 字符串里的 `echo "a > b"` 不是重定向；转义后的 `\>` 也不是。
 */
export function hasOutputRedirection(text: string): boolean {
  let quote: "'" | '"' | '`' | null = null
  let parenDepth = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string
    if (quote !== null) {
      if (ch === '\\' && quote !== "'" && i + 1 < text.length) {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '\\' && i + 1 < text.length) {
      i += 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(') {
      parenDepth += 1
      continue
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1
      continue
    }
    if (ch === '>') {
      // JS/TS 箭头函数 `() => {}` / `test('...', () => {})` 不是 shell 输出重定向。
      if (i > 0 && text[i - 1] === '=') {
        if (parenDepth > 0) continue
        let k = i - 2
        while (k >= 0 && isAsciiSpace(text.charCodeAt(k))) k -= 1
        if (k >= 0 && text[k] === ')') continue
      }
      return true
    }
  }
  return false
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
export function provenHarmless(segment: string, depth = 0): boolean {
  if (depth > 4) return false

  const text = segment.trim()
  if (text === '') return false

  // 包装器内的脚本才是真正要证明的代码；不能只看外层引号外的容器方法。
  const executed = unwrapExecutedCommand(text)
  if (executed !== null) return provenHarmless(executed, depth + 1)

  if (hasOutputRedirection(text)) return false
  const commandTokens = tokenize(text)
  if (
    commandTokens.some((token) => /^-(?:exec|execdir|ok|okdir)(?:=|$)/i.test(token)) &&
    baseVerbOf(commandTokens[0] ?? '') === 'find'
  ) {
    return false
  }

  /*
   * ## 容器操作不是文件删除（2026-11-02 架构调整时发现）
   *
   * `Map.delete(k)` / `Set.delete(v)` / `cache.delete(key)` 是内存数据结构
   * 的操作，不碰文件系统。而 `containsDeleteCommand` 看到 `.delete(` 就命中，
   * 于是 `node -e 'const m=new Map(); m.delete("k")'` 被判成删除。
   *
   * 第六轮复审专门测过这一点。在正向证明里把它排除掉：
   * 如果**唯一**的删除嫌疑来自容器方法调用，就不算否决理由。
   */
  const containerOnly = isContainerDeleteOnly(text)

  /*
   * `system(` / `exec(` 是"把字符串当命令执行"的通用通道 ——
   * awk / perl / 某些 DSL 都支持。看不清内容就不放行。
   *
   * 这条要排在容器判定**之前**：`m.delete(system('x'))` 里的 `system`
   * 会被执行，不能因为外层是容器调用就放过。
   */
  if (hasExecutionApi(text)) return false
  if (/\b(?:system|popen|execSync|spawnSync)\s*\(/i.test(text)) return false

  /*
   * 纯容器操作：`m.delete("k")` 是内存操作，不碰文件系统。
   *
   * 这里要**直接返回 true**，而不是像下面那样"跳过否决"——
   * 因为主命令 `m` 不在只读白名单里，走到末尾仍会被判 unverifiable。
   *
   * `isContainerDeleteOnly` 已确保"移除容器调用后没有其它删除痕迹"，
   * 所以 `m.delete(k); fs.rmSync(x)` 不会到这里。
   */
  if (containerOnly) return true
  if (/^(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*new\s+(?:Map|Set|WeakMap|WeakSet)\s*\(\s*\)\s*;?$/.test(text.trim())) {
    return true
  }

  // 段内任何删除构造都直接否决。
  if (containsDeleteCommand(text)) return false
  /*
   * ## `git` 的 `--delete` 删的是**引用**，不是文件
   *
   * `git branch --delete old` 与 `git branch -d old` 等价 —— 删的是分支，
   * 工作区文件不受影响。但 `--delete` 在 `DELETE_ARGUMENT_MARKERS` 里
   * （`rsync --delete` 用它删文件），于是长写法被误拦而短写法放行。
   *
   * 判据：主命令是 `git` 且子命令在只读表里 → 忽略参数级标记。
   * `git clean -fdx` 不在只读表里，仍会走完整判定。
   */
  const isGitReadOnly = (() => {
    const first = commandTokens[0]?.toLowerCase()
    if (first === undefined) return false
    const base = (first.split(/[\\/]/).pop() ?? first).replace(/\.(exe|com|cmd|bat)$/, '')
    return base === 'git' && isProvenReadOnlyCommand('git', commandTokens[1]?.toLowerCase())
  })()

  if (!isGitReadOnly && commandTokens.some((t) => isDeleteArgumentMarker(t))) return false
  if (hasCallStyleDelete(blankQuotedContent(text))) return false

  /*
   * ## 两种"看着像删除但不会删文件"的形态
   *
   * `delete obj.key` —— JS 的 `delete` **运算符**，删的是对象属性，
   * 不碰文件系统。它与命令 `del` 只差一个字母，但语义完全不同。
   *
   * `rsync -a src/ dst/` —— **不带** `--delete` 时只做复制。
   * 而 `rsync --delete` 会删目标端多余文件（参数级标记已挡住那种）。
   */
  if (/^delete\s+[\w$.]+\s*(\[[^\]]*\])?$/.test(text)) return true

  /*
   * 命令替换里的内容会被执行 —— 递归证明（必须在 rsync 放行之前）。
   */
  const substitutions = commandSubstitutions(text)
  for (const substitution of substitutions) {
    if (!provenHarmless(substitution, depth + 1)) return false
  }

  if (baseVerbOf(commandTokens[0] ?? '') === 'command' && (commandTokens[1] === '-v' || commandTokens[1] === '-V')) {
    return true
  }
  if (
    /^rsync\b/i.test(text) &&
    !/--(?:del|delete|rsh|rsync-path)\b/i.test(text) &&
    !commandTokens.some((token) => /^(?:-[a-zA-Z]*e|--rsh|--rsync-path)(?:=|$)/i.test(token))
  ) {
    return true
  }

  /*
   * 主命令判定。把替换抹掉后看剩下的第一个 token。
   *
   * ## 命令名要按 `(` 截断
   *
   * `tokenize` 不把 `(` 当分隔符，于是 `console.log(1)` 会成为**一个** token，
   * 与白名单里的 `console.log` 对不上 —— 内侧无害的 `node -e 'console.log(1)'`
   * 因此被判 unverifiable（实测）。
   *
   * 这里取第一个 token 时截到 `(` 为止，与 shell 的"命令名 + 参数"形态一致。
   */
  const stripped = text.replace(/\$\([^)]*\)/g, ' ').replace(/`[^`]*`/g, ' ').trim()
  const tokens = tokenize(stripped)
  const rawFirst = tokens[0]?.toLowerCase()
  const first =
    rawFirst === undefined ? undefined : (rawFirst.split('(')[0] ?? rawFirst).trim() || undefined
  if (first === undefined) {
    // 整段就是一个替换 —— 已在上面递归证明过。
    return substitutions.length > 0
  }

  /*
   * `python -m <module>`：模块名不是文件，按已知只读模块判断。
   *
   * `python -m pytest` 是标准开发命令；`python -m 任意模块` 可能删文件。
   */
  if (/^(?:python[0-9.]*|py)$/.test(first) && tokens[1]?.toLowerCase() === '-m') {
    const module = (tokens[2] ?? '').toLowerCase()
    if (module === '') return false

    // 整体只读的模块。
    if (PROVEN_READ_ONLY_PY_MODULE.has(module)) return true

    /*
     * 要看子操作与参数的模块（`pip` / `venv`）。
     *
     * F7-S3：`venv --clear` 会清空目标目录、`pip uninstall` 会删安装文件 ——
     * 不能因为模块名在白名单里就整体放行。
     */
    const judge = PROVEN_READ_ONLY_PY_SUBCOMMAND[module]
    if (judge !== undefined) return judge(tokens.slice(3))

    return false
  }

  /*
   * 取子命令时注意：`console.log(1)` 的第一个 token 没有第二个，
   * 而 `git status` 有。用同一个 token 列表即可。
   */
  // env with operands executes another program; only the bare query is safe.
  if (first === 'env') return tokens.length === 1
  return isProvenReadOnlyCommand(first, tokens[1]?.toLowerCase(), tokens.slice(1))
}


/**
 * 嵌入代码里的进程执行 API。
 *
 * 容器删除只能证明外层 `.delete(...)` 不碰文件系统；参数仍会先求值。
 * 因此 `m.delete(require('child_process').exec('rm ...'))` 不能被容器规则放行。
 * 匹配前先抹掉字符串内容，避免把普通文本或 RegExp.exec 误判为进程执行。
 */
export function hasExecutionApi(code: string): boolean {
  // 保留 require 的模块名后再抹字符串，避免 `require('child_process').exec(...)`
  // 因模块名被抹掉而漏判；外层字符串里的同名文本仍会被整体抹除。
  const normalized = code.replace(
    /\brequire\s*\(\s*(['"])(?:node:)?child_process\1\s*\)/gi,
    'require(child_process)',
  )
  const blanked = blankQuotedContent(normalized)
  return (
    /\b(?:child_process|cp)\s*\)?\s*\.\s*(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)\s*\(/i.test(blanked) ||
    /(?:^|[^\w$.])(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)\s*\(/i.test(blanked) ||
    /\b(?:os\s*\.\s*system|os\s*\.\s*popen|subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen)|Process\s*\.\s*Start)\s*\(/i.test(
      blanked,
    )
  )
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
export function isContainerDeleteOnly(text: string): boolean {
  if (hasExecutionApi(text)) return false

  /*
   * 严格收窄为独立容器单语句：<container>.delete(<pureArg>);?。
   * 绝不能用子串替换后“没看到删除动词就放行”，否则逗号表达式或编码命令里夹带
   * m.delete(0)（如 m.delete(0), require("fs")["rmSync"]("/x")）会整段短路放行。
   */
  const trimmed = text.trim()
  const standalone =
    /^(?:(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*)?(?:map|set|weakmap|weakset|cache\w*|\w*map|\w*set|\w*cache|m|s|registry|store|pool|queue|list|dict|tree|index|memo)\s*\.\s*delete\s*\(\s*(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false|null|undefined|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\)\s*;?$/i
  return standalone.test(trimmed)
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
export function isReadOnlyExpression(text: string): boolean {
  const t = text.trim()
  if (t === '') return false

  /*
   * ## 从"未命中即安全"改成"正向证明"（2026-11-02 定版验收 F7-S2）
   *
   * 上一版是列出若干危险模式，**都没命中就 return true**。于是
   * `pwsh -Command '[System.IO.Directory]::Delete("C:\Temp\x", $true)'`
   * 被放行 —— 而它的裸调用形式却能进 ask：
   *
   * | 输入 | 结果 |
   * |---|---|
   * | `[System.IO.Directory]::Delete("x", $true)` | ask ✓ |
   * | `pwsh -Command '[System.IO.Directory]::Delete("x", $true)'` | **放行** ✗ |
   *
   * 同一个删除，加了执行包装反而绕过 —— 与五轮复审的根因完全同型：
   * 黑名单挡不住没想到的写法。
   *
   * ## 现在的判据
   *
   * 只有落在下面这些**已知安全形态**里才返回 true：
   *   - 纯标量：数字、字符串字面量、布尔、null
   *   - 属性读取：`process.version`、`a.b.c`
   *   - 上述的简单组合（不含调用、不含运算副作用）
   *
   * 其余（含任何 `(`、`[`、`::`、`=>`）一律不能证明 —— 要求审批。
   */
  if (containsDeleteCommand(t)) return false
  if (tokenize(t).some((token) => isDeleteArgumentMarker(token))) return false
  if (hasCallStyleDelete(blankQuotedContent(t))) return false

  /*
   * 任何调用形态都不能证明：`f(`、`x.y(`、`::`、`=>`、`[`（索引器可能触发访问器）。
   */
  if (/[`$]/.test(t)) return false
  if (t.includes('(') || t.includes('::') || t.includes('=>')) return false
  if (/\b(?:require|import|eval|Function|new)\b/.test(t)) return false
  if (/[+\-*/%&|^~<>!=?]/.test(t)) return false

  /*
   * 正向形态：
   *   - 纯标量（数字 / 字符串 / 布尔 / 空值）
   *   - 属性链 `a.b.c`（读取属性无副作用）
   */
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return true
  if (/^(?:true|false|null|undefined|NaN|Infinity|True|False|None)$/.test(t)) return true
  if (/^'(?:[^'\\]|\\.)*'$|^"(?:[^"\\]|\\.)*"$/.test(t)) {
    return true
  }
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(t)) return true

  // 不认识 → 不能证明。
  return false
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
export function isPlainlyHarmless(body: string): boolean {
  if (body.trim() === '') return true
  /*
   * ## 匹配前先抹掉字符串字面量（2026-11-01 定版复核第 9 项）
   *
   * `node -e "const note = 'file.Delete()'"` 里 `.Delete()` 只是字符串内容。
   * 若直接在原文上匹配 `DELETE_PATTERNS`，这条会被判成"有删除可能"，
   * 于是每个纯赋值脚本都弹一次审批 —— 审批疲劳本身会让保护失效。
   *
   * 抹掉引号内容后仍是代码的地方才继续判断。
   *
   * 注意顺序：**先抹再判**。反过来的话字符串里的模式已经命中了。
   */
  const bodyCode = blankQuotedContent(stripComments(body))
  if (OPAQUE_EXECUTION.some((pattern) => pattern.test(body))) return false
  if (DELETE_PATTERNS.some((pattern) => pattern.pattern.test(bodyCode))) return false
  if (containsDeleteCommand(bodyCode)) return false

  // 函数式调用形态：`fs.rmSync(...)`、`shutil.rmtree(...)`、`File.delete(...)`。
  //
  // `containsDeleteCommand` 只看"命令位的动词"，摸不到这种写法 —— 而
  // `node -e 'require("fs").rmSync("/x")'` 正是它。漏了这条就会把真删除
  // 判成无害（本轮改动一度造成这个回归）。
  if (hasCallStyleDelete(bodyCode)) return false

  // 命令替换里可能藏着删除，看不清就不算无害。
  if (commandSubstitutions(body).length > 0) return false

  return true
}

