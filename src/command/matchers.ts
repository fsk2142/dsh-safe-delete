/**
 * 删除动词、参数标记与调用风格删除匹配器。
 */
import {
  commandSubstitutions,
  isCommandPosition,
  splitOutsideQuotes,
  stripLeadingEnvironment,
  tokenize,
  unwrapExecutedCommand,
} from './lexer'
import {
  CALL_STYLE_DELETE_ANY_CASE,
  CALL_STYLE_DELETE_CASE_SENSITIVE,
  DELETE_ARGUMENT_MARKERS,
  DELETE_VERBS,
  DELETES_VIA_ARGUMENT,
} from './rules'

/**
 * 一段文本里是否含有会执行删除的命令。
 *
 * 不用 `tokenize` 来做主判断：它会把 `$(rm -rf x)` 整体当成一个 token，
 * 于是里面的动词摸不到。这里同时看「切分后的 token」和「原始子串」两条线。
 *
 * @param text 一段命令文本。
 * @returns 含有删除命令时为 `true`。
 */
export function containsDeleteCommand(text: string): boolean {
  // 引号内的分隔符不是命令分隔（`cat 'x; rm -rf y'` 是一个命令）。
  const segments = splitOutsideQuotes(text)

  for (const segment of segments) {
    const tokens = tokenize(stripLeadingEnvironment(segment)).map((t) => t.toLowerCase().replace(/^['"]|['"]$/g, ''))

    // 只看命令位：路径参数里恰好叫 `rm` 的文件不是删除命令。
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? ''
      if (!isCommandPosition(tokens, i)) continue
      if (isDeleteVerb(token)) return true
      if (DELETES_VIA_ARGUMENT.has(token) && tokens.some((t) => isDeleteVerb(t))) return true
    }
  }

  // 2) 命令替换里的是命令，逐段按命令位判。
  for (const inner of commandSubstitutions(text)) {
    if (containsDeleteCommand(inner) && innerHasCommandVerb(inner)) return true
  }

  /*
   * 3) "把后面的字符串当命令执行"的包装器（2026-11-01 定版复核第 6 项）。
   *
   * 上面只查**命令位**的动词。而 `sh -c "rm -rf /tmp/x"` 里 `rm` 位于字符串
   * 参数中，不在命令位 —— 所以这里原本返回 false。
   *
   * 单独解析整条命令时 `parseCommand` 会先 `unwrapExecutedCommand`，能识别；
   * 但 `mentionsOnly` 只做切段、没做解包，于是"已经是真删除的命令 + 只读
   * 前缀"就漏掉了。
   *
   * 这里补上解包：把包装器里的那段代码按命令再判一次。
   */
  const unwrapped = unwrapExecutedCommand(text)
  if (unwrapped !== null && containsDeleteCommand(unwrapped)) return true

  return false
}


/**
 * 命令替换内容里是否真的在**执行**删除。
 *
 * 只看该段自身的命令位：`$(cat rm.txt)` 里的 `rm.txt` 不是命令。
 *
 * @param text 命令替换内部文本。
 * @returns 在执行删除时为 `true`。
 */
export function innerHasCommandVerb(text: string): boolean {
  const segments = splitOutsideQuotes(text)
  for (const segment of segments) {
    const tokens = tokenize(stripLeadingEnvironment(segment)).map((t) => t.toLowerCase().replace(/^['"]|['"]$/g, ''))
    for (let i = 0; i < tokens.length; i += 1) {
      if (!isCommandPosition(tokens, i)) continue
      if (isDeleteVerb(tokens[i] ?? '')) return true
    }
  }
  return false
}


/** 判断一个 token 是否就是删除动词（去引号、按 basename 比、忽略 .exe/.com）。 */
export function isDeleteVerb(token: string): boolean {
  const cleaned = token.toLowerCase().replace(/^['"]|['"]$/g, '')
  const base = cleaned.split(/[\\/]/).pop() ?? cleaned
  // Windows 上 `rd.exe` / `del.exe` 与 `rd` / `del` 等同。
  const withoutExe = base.replace(/\.(exe|com|cmd|bat)$/, '')
  return (DELETE_VERBS as readonly string[]).includes(base) || (DELETE_VERBS as readonly string[]).includes(withoutExe)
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
 * 判断一个 token 是否是"参数位置的删除标记"。
 *
 * 也覆盖方法调用形态：`.delete()`、`.unlink()`、`.rmdir()`、`.remove()`
 * —— PowerShell 的 `(Get-Item x).Delete()` 与 Node 的 `fs.unlinkSync(x)`
 * 都是这种形状，动词不在段首。
 *
 * @param token token（已小写、已去引号）。
 * @returns 是删除标记返回 true。
 */
export function isDeleteArgumentMarker(token: string): boolean {
  const cleaned = token.toLowerCase().replace(/^['"]|['"]$/g, '')
  if ((DELETE_ARGUMENT_MARKERS as readonly string[]).includes(cleaned)) return true
  /*
   * 方法调用形态：`(get-item c:\x).delete()`、`fs.rmdirsync(...)`、`.unlink()`。
   *
   * 只认"点 + 删除动词 + 左括号"这个紧凑形状，避免把
   * `console.log('delete')` 这种普通字符串也算进来。
   */
  return /\.(delete|deletemany|unlink|unlinksync|rmdir|rmdirsync|remove|removeitem)\s*\(/.test(cleaned)
}


/**
 * 判断脚本体里是否有函数式删除调用。
 *
 * @param body 脚本体。
 * @returns 含删除调用时为 `true`。
 */
export function hasCallStyleDelete(body: string): boolean {
  return CALL_STYLE_DELETE_ANY_CASE.test(body) || CALL_STYLE_DELETE_CASE_SENSITIVE.test(body)
}

