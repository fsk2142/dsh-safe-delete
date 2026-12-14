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

const DELETE_VERB_SET = new Set<string>(DELETE_VERBS)
const DELETE_ARGUMENT_MARKER_SET = new Set<string>(DELETE_ARGUMENT_MARKERS)
const MAX_CONTAINS_DELETE_DEPTH = 8

function stripOuterQuotesLower(token: string): string {
  const lower = token.toLowerCase()
  const len = lower.length
  if (len === 0) return lower
  const first = lower.charCodeAt(0)
  const last = lower.charCodeAt(len - 1)
  const start = first === 39 || first === 34 ? 1 : 0
  const end = last === 39 || last === 34 ? len - 1 : len
  return start === 0 && end === len ? lower : lower.slice(start, Math.max(start, end))
}

/**
 * 一段文本里是否含有会执行删除的命令。
 *
 * 不用 `tokenize` 来做主判断：它会把 `$(rm -rf x)` 整体当成一个 token，
 * 于是里面的动词摸不到。这里同时看「切分后的 token」和「原始子串」两条线。
 *
 * @param text 一段命令文本。
 * @param depth 递归深度上限（超过时 fail-closed 返回 true）。
 * @returns 含有删除命令时为 `true`。
 */
export function containsDeleteCommand(text: string, depth = 0): boolean {
  if (depth > MAX_CONTAINS_DELETE_DEPTH) return true

  // 引号内的分隔符不是命令分隔（`cat 'x; rm -rf y'` 是一个命令）。
  const segments = splitOutsideQuotes(text)

  for (const segment of segments) {
    const tokens = tokenize(stripLeadingEnvironment(segment)).map(stripOuterQuotesLower)

    // 只看命令位：路径参数里恰好叫 `rm` 的文件不是删除命令。
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? ''
      if (!isCommandPosition(tokens, i)) continue
      if (isDeleteVerb(token)) return true
      if (DELETES_VIA_ARGUMENT.has(token) && tokens.some((t) => isDeleteVerb(t))) return true
    }
  }

  // 2) 命令替换里的是命令，直接递归按命令位判（避免重复切词并覆盖包装器嵌套）。
  for (const inner of commandSubstitutions(text)) {
    if (containsDeleteCommand(inner, depth + 1)) return true
  }

  // 3) 解包命令执行包装器（如 `sh -c "..."`）并递归检查内层代码。
  const unwrapped = unwrapExecutedCommand(text)
  if (unwrapped !== null && containsDeleteCommand(unwrapped, depth + 1)) return true

  return false
}


/** 判断一个 token 是否就是删除动词（去引号、按 basename 比、忽略 .exe/.com）。 */
export function isDeleteVerb(token: string): boolean {
  const cleaned = stripOuterQuotesLower(token)
  const sepIdx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  const base = sepIdx >= 0 ? cleaned.slice(sepIdx + 1) : cleaned
  // Windows 上 `rd.exe` / `del.exe` 与 `rd` / `del` 等同；DELETE_VERB_SET 不含后缀，单次查询即可。
  const withoutExe = base.replace(/\.(exe|com|cmd|bat)$/, '')
  return DELETE_VERB_SET.has(withoutExe)
}

/**
 * 判断一个 token 是否是参数位置的删除标记（如 `find -delete`、`rsync --delete`）
 * 或删除方法调用（`.delete()`、`.unlink()`、`.rmdir()`、`.remove()`）。
 */
export function isDeleteArgumentMarker(token: string): boolean {
  const cleaned = token.toLowerCase().replace(/^['"]|['"]$/g, '')
  if (DELETE_ARGUMENT_MARKER_SET.has(cleaned)) return true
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

