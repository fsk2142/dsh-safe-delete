/**
 * 删除意图解析主流程：结合词法扫描、规则表与正向无害证明产出 CommandVerdict。
 */
import type { CommandVerdict } from '../types'
import {
  isContainerDeleteOnly,
  isPlainlyHarmless,
  isPureAssignment,
  isReadOnlyExpression,
  mentionsOnly,
  provenHarmless,
} from './harmless'
import {
  baseVerbOf,
  blankQuotedContent,
  commandSubstitutions,
  extractCallLiteral,
  hasPipeline,
  isCommandPosition,
  isOptionToken,
  isUnresolvableTarget,
  normalizeObfuscation,
  splitOutsideQuotes,
  stripComments,
  stripLeadingEnvironment,
  tokenize,
  unwrapExecutedCommand,
} from './lexer'
import {
  containsDeleteCommand,
  hasCallStyleDelete,
  isDeleteArgumentMarker,
  isDeleteVerb,
} from './matchers'
import {
  DELETE_PATTERNS,
  MAX_COMMAND_CHARS,
  OPAQUE_EXECUTION,
  RECURSIVE_FLAGS,
  RUNS_INLINE_CODE,
} from './rules'

const EXEC_SIGNALS = new Set(['-exec', '-execdir', '-ok', '-okdir', 'xargs', 'parallel', 'eval', 'exec'])
const DELETE_CALL_NAMES = new Set(['rm', 'rmsync', 'rmtree', 'unlink', 'unlinksync', 'remove', 'removesync', 'removedir'])
const RECURSIVE_FLAG_SET = new Set<string>(RECURSIVE_FLAGS)
const CONTAINER_DELETE_PATTERN =
  /\b(?:weakmap|weakset|map|set|cache\w*|\w+map|\w+set|\w+cache|m|s|registry|store|pool|queue|list|dict|tree|index|memo)\s*\.\s*delete\s*\(/gi

/**
 * 在动词之后找目标 token。
 *
 * 返回 `null` 表示无法确定目标（管道、命令替换、通配、变量、找不到 token）。
 */
export function targetAfterVerb(tokens: string[], verbIndex: number, command: string): string | null {
  // 整条命令含管道时，删除的输入来自上游，静态解析没有意义。
  if (hasPipeline(command)) return null
  // 含命令替换同理。
  if (command.includes('$(') || command.includes('`')) return null

  for (let i = verbIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === undefined) continue
    if (isOptionToken(token)) continue
    // 该 token 内部若再出现引号包裹的路径，去掉首尾引号。
    const cleaned = token.replace(/^['"]|['"]$/g, '')
    if (cleaned === '') continue
    if (isUnresolvableTarget(cleaned)) return null
    return cleaned
  }
  return null
}


/**
 * 从"没有删除动词"的构造里抽取目标路径。
 *
 * @param command 原始命令文本。
 * @param label 命中的模式标签，决定抽取策略。
 * @returns 目标路径；抽不出或不可解析时返回 `null`（交给人类判断）。
 */
export function targetFromPattern(command: string, label: string): string | null {
  switch (label) {
    case 'find -delete': {
      // `find <path> ... -delete`：`find` 之后的第一个非选项 token 就是起始路径（用 tokenize 保留含空格的引号路径）。
      const after = /\bfind\b\s+(.+)$/i.exec(command)
      if (after === null) return null
      for (const token of tokenize(after[1]!)) {
        if (token === '' || isOptionToken(token)) continue
        const cleaned = token.replace(/^['"]|['"]$/g, '')
        if (cleaned === '' || cleaned.toLowerCase() === '-delete') return null
        return isUnresolvableTarget(cleaned) ? null : cleaned
      }
      return null
    }
    case 'rsync --delete': {
      // `rsync [opts] <src> <dst>`：删除发生在 dst 上，取最后一个非选项 token（用 tokenize 保留含空格的引号路径）。
      const tokens = tokenize(command).filter((t) => t !== '' && !isOptionToken(t))
      const dst = tokens[tokens.length - 1]
      if (dst === undefined || dst.toLowerCase() === 'rsync') return null
      const cleaned = dst.replace(/^['"]|['"]$/g, '')
      return isUnresolvableTarget(cleaned) ? null : cleaned
    }
    default: {
      // 方法调用（`.Delete()` / `.unlink()` / `.rmdir()`）与 perl unlink：
      // 目标通常在括号或引号里，静态抽取不可靠 —— 一律交给人类判断。
      return null
    }
  }
}


/**
 * 解析命令文本。
 *
 * @param command 命令原文（可以是 shell 命令，也可以是 `run_code` 的代码体）。
 */
export function parseCommand(command: string): CommandVerdict {
  const raw = command ?? ''

  /*
   * ## 超长输入：判不了就要求审批（2026-11-05 复审 A04）
   *
   * 解析器是逐字符扫描 + 多处递归，输入长度没有上限。一条 400 KB 的
   * 「命令」让钩子跑 338ms，且结果不可靠 —— 真实 shell 命令不会有这个量级。
   *
   * 直接返回 destructive + target:null（= 目标不可解析 → 走审批而不是放行）。
   * 这比在别处加一堆长度检查更可靠：所有调用方都经过这个入口。
   */
  if (raw.length > MAX_COMMAND_CHARS) {
    return { destructive: true, kind: 'delete', confidence: 'unverifiable', recursive: false, target: null }
  }

  // 去掉注释（注释里的删除字样不会执行），再做转义归一化；复用 commentFree 避免二次扫描。
  const commentFree = stripComments(raw)
  const analyzed = normalizeObfuscation(commentFree)

  // 环境赋值的值也可能先执行 `$(...)`/反引号；剥离赋值前必须单独证明这些替换无害。
  for (const substitution of commandSubstitutions(analyzed)) {
    if (
      containsDeleteCommand(substitution) ||
      tokenize(substitution).some((token) => isDeleteArgumentMarker(token)) ||
      hasCallStyleDelete(blankQuotedContent(substitution))
    ) {
      return { destructive: true, kind: 'delete', confidence: 'identified', recursive: false, target: null }
    }
  }

  // 只是"提到"删除（echo/grep/console.log 的参数里含 rm -rf），不会真的执行。
  // 排在剥离环境赋值与分词之前，避免对纯输出/查询命令做无效分词。
  if (mentionsOnly(raw)) return { destructive: false }

  const text = stripLeadingEnvironment(analyzed)
  const lower = text.toLowerCase()
  const tokens = tokenize(text)

  /*
   * ## 纯赋值 / 纯变量声明不是命令（2026-11-01 定版复核第 9 项）
   *
   * `const note = "fs.unlinkSync('x')"` 与 `const s = "rm -rf /tmp"` 都只是把
   * 字符串赋给变量，不执行任何东西。但 `tokenize` 会剥掉引号、把内容并进
   * token 流，于是 `.unlinkSync(` 这类模式仍能被匹配到。
   *
   * 实测：`const note = "fs.unlinkSync('x')"` 被判 destructive=true、
   * target="x" —— 一次赋值被当成了删除。
   *
   * 判据刻意窄：整条形如 `<标识符> = <值>`（可选 const/let/var 前缀），
   * 且**不含命令分隔符**。这样既拦住赋值，又不放过
   * `x = 1; rm -rf /tmp`（含分隔符，交给后面的逐段判定）。
   */
  if (isPureAssignment(text)) return { destructive: false }

  // 不透明执行（Base64 编码命令等）：静态看不到内容，不能判成安全。
  //
  // **必须排在 unwrap 之前**：`powershell -EncodedCommand <base64>` 也会命中
  // unwrap 的包装器分支，而它的"脚本体"只是一串 base64 —— 若先走 unwrap，
  // 那串字符不含删除动词，会被判成无害放行。那是真实绕过。
  if (OPAQUE_EXECUTION.some((pattern) => pattern.test(raw) || pattern.test(analyzed))) {
    const recursive = RECURSIVE_FLAGS.some((flag) => lower.includes(flag))
    /*
     * 不透明执行是 `unverifiable`：我们**看不到**内容，不是"看到了删除"。
     * 它必须仍然要求审批（`ask` 下会弹卡），但 `never` 下不该被当成
     * "认出的删除"而拒绝 —— 那会把 `powershell -EncodedCommand` 之外的
     * 正常用法一起误伤。
     */
    return { destructive: true, kind: 'delete', confidence: 'unverifiable', recursive, target: null }
  }

  // 包装器命令：`cmd /c "…"`、`sh -c "…"`、`powershell -Command "…"`、
  // `Invoke-Expression "…"` —— 引号里那一段**会被真的执行**。
  //
  // 为什么必须单独处理：`tokenize` 会把整个引号段当成一个 token，于是里面的
  // `rd /s` / `Remove-Item -Recurse` 匹配不到动词，整条命令被判成"非删除"。
  // 这是一条完整的绕过通道（而且是很常见的写法），不能靠动词表兜住。
  const wrapped = unwrapExecutedCommand(text)
  if (wrapped !== null) {
    /*
     * ## 表达式先按表达式判（2026-11-02 架构调整）
     *
     * `node -p 'process.version'` 的内层是**表达式**，不是命令。
     * 若直接 `parseCommand(wrapped)`，`process.version` 会被当成命令名 ——
     * 既不在只读白名单、又"无法证明"，于是被判删除（实测）。
     *
     * 而 `node -p 'require("fs").rmSync("x")'` 必须继续拦住。
     *
     * 所以：能用 `isReadOnlyExpression` 证明只读时直接放行，
     * 否则才走 `parseCommand` 的完整判定。
     */
    if (isReadOnlyExpression(wrapped)) return { destructive: false }

    const inner = parseCommand(wrapped)
    if (inner.destructive) return inner

    // 内层明确无害时放行，而不是一律问人。
    //
    // 为什么要区分：`node -e 'console.log(1)'`、`python -c 'print("hi")'` 是高频
    // 开发写法，全部弹卡会造成审批疲劳 —— 而审批疲劳会让人无脑点同意，反而更危险。
    //
    // 判据是「这段脚本里根本没有任何删除可能」：既没有删除动词（`mentionsOnly`
    // 已排除"仅提及"），也没有不透明执行、没有删除模式。两者都满足才放行。
    if (isPlainlyHarmless(wrapped)) return { destructive: false }

    // 否则仍然要让人看一眼：内层可能有静态看不出来的构造。
    return { destructive: true, kind: 'delete', confidence: 'unverifiable', recursive: false, target: null }
  }

  // 不经过删除动词的构造（find -delete / rsync --delete / .Delete() / unlink …）。
  //
  // 这些写法里没有 `rm`、`del` 这类词，动词表永远匹配不到。漏掉它们就等于
  // 让一条真删除通道完全不设防 —— 而这正是"写了符号却拦截失效"那种最坏的失败。
  // 命中后仍尝试抽取目标；抽不出来就交给人类判断。
  //
  // ## 必须在**去注释后**的文本上匹配（2026-11-01 审查 SD-17）
  //
  // 第一版用 `raw`（原始命令）。于是注释和字符串里的字样也算命中：
  //
  // ```
  // # file.Delete() is an example       ← 注释，不会执行
  // const note = "file.Delete()"        ← 字符串，不会执行
  // ```
  //
  // 两者都被判 destructive=true —— 多出来的审批会让用户开始无脑点允许，
  // 那比少问一次更危险。
  //
  // 用 `stripComments(raw)` 之后的文本来匹配，与上面 `mentionsOnly` 走同一份
  // 词法处理。
  //
  // ## 为什么"抹引号内容"要分两步（2026-11-01 审查 SD-17）
  //
  // 字符串里的 `.delete()` 不会执行，而真实调用会。两者在纯文本上长得一样，
  // 只有引号状态能区分。
  //
  // 但**不能整体抹掉**：`node -e "...unlinkSync('C:\\x')"` 的删除调用就在
  // 双引号内部 —— 整体抹掉会把它当无害，那是把一个真删除放行了。
  //
  // 折中：
  //   1. 先用**原文本**匹配一遍 —— 删除字样出现在引号里也可能真的执行
  //      （`sh -c "rm x"`、`node -e "...unlink(...)"`），命中就是要人看；
  //   2. 若只在"抹掉引号内容"的版本里命中，说明那个字样纯粹在字符串里、
  //      没有任何引号外的调用形态 —— 那种才放行。
  //
  // 换句话说：**可疑就保守**。宁可多问一次，不可放过一条真删除。
  const quotedBlanked = blankQuotedContent(commentFree)

  /*
   * 判定顺序：
   *
   * 1. 先看**引号外**是否就有删除构造（`quotedBlanked`）——
   *    这是最确定的"真删除"，不受字符串干扰。
   * 2. 再看**原文本**里是否命中，但**排除执行包装器**的情况。
   *
   * 第 2 步的例外很关键：`sh -c "rm x"`、`node -e "...unlink..."` 的删除在
   * 引号内，但它**会被执行**。而 `const note = "file.Delete()"` 的同样字样
   * 只是普通字符串。两者的区别是前者有执行包装器在跑那段字符串。
   */
  /*
   * ## 容器操作不参与匹配（2026-11-02 架构调整时发现）
   *
   * `Map.delete(k)` / `Set.delete(v)` / `cache.delete(key)` 是内存操作。
   * 若直接在原文上匹配 `DELETE_PATTERNS`，`node -e 'm.delete("k")'`
   * 会被当成删除 —— 第六轮复审专门测过这类误判。
   *
   * 这里先算出"只有容器删除"的标记，命中时把容器调用从匹配文本里抹掉。
   */
  const containerOnly = isContainerDeleteOnly(commentFree)
  const matchSource = containerOnly ? commentFree.replace(CONTAINER_DELETE_PATTERN, ' ') : commentFree
  const matchBlanked = containerOnly ? quotedBlanked.replace(CONTAINER_DELETE_PATTERN, ' ') : quotedBlanked

  const hasObfuscation = analyzed !== commentFree
  const analyzedBlanked = hasObfuscation ? blankQuotedContent(analyzed) : quotedBlanked
  const outsideQuotesHit =
    DELETE_PATTERNS.find((entry) => entry.pattern.test(matchBlanked)) ??
    (!containerOnly && hasObfuscation ? DELETE_PATTERNS.find((entry) => entry.pattern.test(analyzedBlanked)) : undefined)
  const anyHit =
    DELETE_PATTERNS.find((entry) => entry.pattern.test(matchSource)) ??
    (!containerOnly && hasObfuscation ? DELETE_PATTERNS.find((entry) => entry.pattern.test(analyzed)) : undefined)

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
    const firstSegment = splitOutsideQuotes(commentFree)[0] ?? ''
    const segTokens = tokenize(firstSegment)
    /*
     * 逐一检查**前几个** token，而不是只看第一个。
     *
     * 为什么：含空格的路径会被 `tokenize` 拆开 ——
     * `C:\Program Files\nodejs\node.exe -e '...'` 的第一个 token 是
     * `C:\Program`，真正的命令是后面的 `node.exe`。
     *
     * 只看 `[0]` 会把这条真删除判成无害（回归实测）。
     * 检查前 4 个足够覆盖「路径 + 参数」的常见形态，又不会把
     * 很长的脚本正文当成命令头。
     */
    for (const token of segTokens.slice(0, 4)) {
      const cleaned = token.toLowerCase().replace(/^['"]|['"]$/g, '')
      const base = (cleaned.split(/[\\/]/).pop() ?? cleaned).replace(/\.(exe|com|cmd|bat)$/, '')
      if (RUNS_INLINE_CODE.has(base)) return true
    }
    return false
  })()

  const patternHit = outsideQuotesHit ?? (runsQuotedCode ? anyHit : undefined)
  if (patternHit !== undefined) {
    const recursive =
      /-delete\b/i.test(commentFree) ||
      /--del(?:ete)?\b/i.test(commentFree) ||
      /recursive\s*:\s*true/i.test(lower) ||
      tokens.some((token) => RECURSIVE_FLAG_SET.has(token.toLowerCase()))
    return {
      destructive: true,
      kind: 'delete',
      confidence: 'identified',
      recursive,
      target: targetFromPattern(commentFree, patternHit.label),
    }
  }

  let verbIndex = -1
  let matchedVerb = ''

  // `-exec rm {} \;`、`| xargs rm`、`{ rm ... }`：删除语出现在**非命令位**，
  // 但确实会被执行。这些前缀是明确的"下一项会被执行"信号。
  for (let i = 1; i < tokens.length; i += 1) {
    const previous = (tokens[i - 1] ?? '').toLowerCase().replace(/^['"]|['"]$/g, '')
    if (!EXEC_SIGNALS.has(previous)) continue
    const token = (tokens[i] ?? '').toLowerCase().replace(/^['"]|['"]$/g, '')
    if (isDeleteVerb(token) && (verbIndex === -1 || i < verbIndex)) {
      verbIndex = i
      matchedVerb = baseVerbOf(token)
    }
  }

  // 花括号块：`{ Remove-Item ... }` 里的是命令。
  for (let i = 0; i < tokens.length; i += 1) {
    if ((tokens[i] ?? '') !== '{') continue
    const token = (tokens[i + 1] ?? '').toLowerCase().replace(/^['"]|['"]$/g, '')
    if (isDeleteVerb(token) && (verbIndex === -1 || i + 1 < verbIndex)) {
      verbIndex = i + 1
      matchedVerb = baseVerbOf(token)
    }
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!.toLowerCase().replace(/^['"]|['"]$/g, '')

    // 任何形式（裸动词、带路径、带 .exe）都**只在命令位**才算删除。
    //
    // 为什么不再"精确匹配全位置都算"：`cp /tmp/rm /backup/`、`mv ri ri.bak`、
    // `git add rm` 里那个词只是参数，不是命令。旧行为会把它判成删除，而且
    // 拒绝理由会把目标说成别的路径 —— 给模型一条错误信息，比普通拒绝更坏。
    // 真实会被执行的删除都在命令位上（段首 / 分隔符后 / 包装器后），
    // `isCommandPosition` 已把这些位置列全。
    if (isCommandPosition(tokens, i) && isDeleteVerb(token)) {
      verbIndex = i
      matchedVerb = baseVerbOf(token)
      break
    }

    // 函数式调用：`fs.rmSync(` / `shutil.rmtree(` / `os.remove(`
    const callMatch = /^(?:[a-z_.]*\.)?([a-z]+)\s*\(/i.exec(token)
    if (callMatch !== null) {
      const callee = callMatch[1]!.toLowerCase()
      if (DELETE_CALL_NAMES.has(callee) && (verbIndex === -1 || i < verbIndex)) {
        verbIndex = i
        matchedVerb = callee
      }
    }
  }

  if (verbIndex === -1) {
    // 兜底：分词摸不到动词，但文本里确实有会执行的删除命令。
    //
    // 典型是命令替换 `echo $(rm -rf /tmp/x)` —— `tokenize` 把 `$(rm` 粘成
    // 一个 token，主循环认不出 `rm`。这类命令在 shell 里**真的会删**，
    // 所以宁可判成删除（目标不可解析 → 交给人看），也不能放行。
    if (containsDeleteCommand(text)) {
      return { destructive: true, kind: 'delete', confidence: 'identified', recursive: false, target: null }
    }

    /*
     * ## 函数式调用也要认（2026-11-02 定版终审 F-03B）
     *
     * `containsDeleteCommand` 只看**命令位**的动词。而
     * `require("fs").rmSync("x")` 里没有命令位动词 —— `tokenize` 把
     * `require("fs").rmSync` 粘成一个 token，于是这里判成无害。
     *
     * 实测（修复前）：
     *
     * ```
     * fs.rmSync("x")                  → true
     * require("fs").rmSync("x")       → false   ← 漏
     * ```
     *
     * 两者会被真的执行，判据不该因为前面多了个 `require(...)` 就变。
     * 用与 `isPlainlyHarmless` 相同的 `hasCallStyleDelete`，
     * 且同样先抹掉字符串字面量再匹配。
     *
     * ## 容器操作要排除
     *
     * `Map.delete(k)` / `cache.delete(key)` 是内存操作。若这里不排除，
     * `node -e 'm.delete("k")'` 会被当成删除（第六轮复审测过）。
     */
    if (!isContainerDeleteOnly(text) && hasCallStyleDelete(blankQuotedContent(text))) {
      return { destructive: true, kind: 'delete', confidence: 'identified', recursive: false, target: null }
    }

    /*
     * ## 双引号包裹的命令替换（2026-11-02 定版验收，P1）
     *
     * `result="$(![]...)"` 这类写法里，删除在**双引号内部**。上面的
     * `blankQuotedContent` 会把双引号里的内容抹成空格，于是：
     *
     * ```
     * result="$(fs.rmSync("x"))"    ← 抹掉后 `.rmSync(` 消失
     * result="$(find /tmp -delete)" ← 同上
     * ```
     *
     * 而 Bash 的双引号**不抑制**命令替换 —— 它们是会执行的。
     *
     * 这里改用 `commandSubstitutions`：它按 shell 规则提取 `$(…)` 与反引号
     * 内容（单引号内的不提取），提取出来的每段都真的会被执行，用原文本判。
     */
    if (text !== analyzed) {
      for (const substitution of commandSubstitutions(text)) {
        if (containsDeleteCommand(substitution)) {
          return { destructive: true, kind: 'delete', confidence: 'identified', recursive: false, target: null }
        }
        if (tokenize(substitution).some((t) => isDeleteArgumentMarker(t))) {
          return { destructive: true, kind: 'delete', confidence: 'identified', recursive: false, target: null }
        }
        if (hasCallStyleDelete(blankQuotedContent(substitution))) {
          return { destructive: true, kind: 'delete', confidence: 'identified', recursive: false, target: null }
        }
      }
    }

    /*
     * ## 逐段递归判定（2026-11-01 定版复核第 6 项）
     *
     * `containsDeleteCommand` 只在**整串以包装器开头**时解包，而
     * `echo ready; sh -c "rm -rf /tmp/x"` 的包装器在第二段。
     *
     * `unwrapExecutedCommand` 也不认 `node -e` / `python -c` 这类
     * （它的正则只覆盖 shell 包装器），所以手写解包总会漏一种。
     *
     * 这里直接对该段再调一次 `parseCommand` —— 段内不含顶层分隔符，
     * 所以它的兜底循环里 `slice(1)` 为空，不会无限递归。好处是**复用全部
     * 既有判定**（包装器解包、`node -e`、不透明执行、参数级删除等），
     * 不再有"第二套缩水规则"。
     */
    /*
     * ## 兜底：不能证明无害就要求审批（2026-11-02 架构调整）
     *
     * 这里原来是 `return { destructive: false }` —— 整个五轮复审的根因。
     *
     * "没找到删除证据"和"证明不会删除"是两件事。旧的默认值把它们混为一谈，
     * 于是任何我没预料到的写法都自动放行，而写法是无穷的：
     * `awk system()`、`busybox rm`、`xargs sh -c`、base64 管道…
     *
     * 现在：走到兜底说明既没识别出删除、也没能正向证明无害 ——
     * 那是**未知**，未知必须问人。
     *
     * 判据用 `provenHarmless`（逐段正向证明）。能证明的放行，
     * 其余标为 `unverifiable` 交给审批，并在审计里写明原因。
     *
     * ## 但执行包装器要先看**内容**（开发高频写法）
     *
     * `node -e 'console.log(1)'` / `python -c 'print(1)'` / `sh -c 'echo hi'`
     * 是每天都在用的写法。它们"能执行任意代码"所以不能整体进白名单，
     * 但内容明显无害时不该弹卡 —— 否则审批疲劳会让保护失效。
     *
     * 所以先解包：内层用同样的正向证明判断。`node -e 'fs.rmSync(\'x\')'`
     * 的内层会被认出删除，照样拦。
     */
    for (const segment of splitOutsideQuotes(text)) {
      const inner = unwrapExecutedCommand(segment)
      if (inner !== null && provenHarmless(inner)) continue
      /*
       * `-p` / `--print` 的内层是**表达式**，不是命令：
       * `node -p 'process.version'` 里 `process.version` 不是命令名，
       * 因此 `provenHarmless` 会判它"主命令不在白名单"。
       *
       * 表达式另用一条判据：只要不含任何删除痕迹就放行。
       * `node -p 'require("fs").rmSync("x")'` 会被这条挡住。
       */
      if (inner !== null && isReadOnlyExpression(inner)) continue
      if (provenHarmless(segment)) continue
      /*
       * ## 这里是 `unverifiable`，不是"认出删除"（2026-11-10 回归修复）
       *
       * 走到这里说明既没认出删除、也没能证明无害。它必须仍然返回
       * `destructive: true`（`ask` 下要问人），但可信度是 `unverifiable` ——
       * 否则 `never` 策略会把 `Get-Process vivado`、`launch_rebuild.bat`
       * 这类正常调用全部拒绝。
       */
      return {
        destructive: true,
        kind: 'delete',
        confidence: 'unverifiable',
        recursive: tokens.some((token) => RECURSIVE_FLAG_SET.has(token.toLowerCase())),
        target: null,
      }
    }

    return { destructive: false }
  }

  // 递归判定。
  //
  // 关键：标记必须作为**独立 token** 出现，不能用 `lower.includes('-r')` 这类
  // 子串匹配 —— `C:\my-report`、`C:\data\x-raw` 里都含 `-r`，子串匹配会把一次
  // 普通的单文件删除误判成递归删除。
  const recursive =
    matchedVerb === 'rmtree' ||
    matchedVerb === 'removedir' ||
    tokens.some((token) => RECURSIVE_FLAG_SET.has(token.toLowerCase())) ||
    /recursive\s*:\s*true/.test(lower)

  // 函数式调用：目标取第一个字符串字面量参数。
  const callTarget = extractCallLiteral(text)
  if (callTarget !== null) {
    return { destructive: true, kind: 'delete', confidence: 'identified', recursive, target: callTarget }
  }

  return {
    destructive: true,
    kind: 'delete',
    confidence: 'identified',
    recursive,
    target: targetAfterVerb(tokens, verbIndex, text),
  }
}

