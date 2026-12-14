/**
 * 命令静态分析规则表：删除动词、内联执行器、只读白名单与参数标记。
 */

/**
 * 删除类动词表。
 *
 * 顺序重要：长动词排在短动词前面，否则 `rmdir` 会被 `rm` 抢先匹配。
 *
 * 含 PowerShell 的**文档化别名**（`ri` / `del` / `erase` / `rd` / `rmdir` 都是
 * Remove-Item 的别名）。别名漏一个，模型换个拼写就绕过了。
 */
export const DELETE_VERBS = [
  'remove-item',
  'rmtree',
  'removedir',
  'unlink',
  'rmdir',
  'erase',
  'rd',
  'ri',
  'rm',
  'del',
] as const


/**
 * 无法静态判定目标、但明确可能是删除的构造。
 *
 * `powershell -EncodedCommand <base64>`：命令内容静态看不到。这类构造不能当作
 * "安全"放行 —— 必须交给人看。返回 `true` 表示"看不清，请人判断"。
 */
export const OPAQUE_EXECUTION = [/-e(?:c|n|nc|ncodedcommand)\s+\S+/i, /frombase64string/i]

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
export const RUNS_INLINE_CODE = new Set([
  'sh',
  'bash',
  'zsh',
  'cmd',
  'powershell',
  'pwsh',
  'node',
  'nodejs',
  'python',
  'python3',
  'perl',
  'ruby',
  'eval',
  'exec',
  'invoke-expression',
  'iex',
])

export const DELETE_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  // find ... -delete
  { label: 'find -delete', pattern: /\bfind\b[^\n|]*\s-delete\b/i },
  // rsync --delete / --del
  { label: 'rsync --delete', pattern: /\brsync\b[^\n|]*\s--del(?:ete)?\b/i },
  // .Delete() 方法：.NET / PowerShell 的文件与目录对象。
  //
  // 带大写 D 的形式几乎只出现在文件系统对象上（`(Get-Item x).Delete()`），
  // 而全小写的 `.delete()` 是 Map / Set / 数组的通用方法 —— 用一条正则同时匹配
  // 两者会把 `map.delete(key)` 也当成文件删除。
  { label: '.Delete() method', pattern: /\.Delete\s*\(/ },
  // .unlink() / .unlinkSync() —— 这是 fs 专有的名字，小写也安全。
  { label: '.unlink() method', pattern: /\.unlink(?:sync)?\s*\(/i },
  // .rmdir() / .rmdirSync() —— 同上。
  { label: '.rmdir() method', pattern: /\.rmdir(?:sync)?\s*\(/i },
  // perl unlink q(...)
  { label: 'perl unlink', pattern: /\bunlink\s+[q']/i },
]

/**
 * 去掉命令前的环境赋值与 `env` 启动器。
 * 只识别词法上完整的赋值 token；赋值右侧的引号、空格与转义保持原样。
 */

/** 字面量递归深度上限。超过就判「不能证明」。 */
export const MAX_LITERAL_DEPTH = 32


/** 单个字面量的字符上限。超过就判「不能证明」—— 没有人手写 4KB 的字面量。 */
export const MAX_LITERAL_CHARS = 4096


/**
 * 一条命令的字符上限。
 *
 * 超过就按「无法可靠解释」处理（要求审批），而不是继续逐字符扫描。
 * 真实的 shell 命令 / 内联脚本不会到这个量级；到这个量级的多半是
 * 生成出来的、或刻意构造来拖垮解析器的输入。
 */
export const MAX_COMMAND_CHARS = 64 * 1024


/**
 * 把"删除"作为参数转发的工具。
 *
 * `find ... -exec rm {} \;`、`cat list | xargs rm`、`Get-Content | ForEach-Object { Remove-Item }`
 * —— 这些命令自己的名字不含删除动词，但会把删除执行掉。
 */
export const DELETES_VIA_ARGUMENT = new Set(['xargs', 'find', 'foreach-object', 'foreach', 'start-job', 'start-threadjob'])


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
export const PROVEN_READ_ONLY = new Set([
  'echo',
  'printf',
  'print',
  'console.log',
  'ls',
  'dir',
  'pwd',
  'whoami',
  'date',
  'which',
  'cat',
  'type',
  'less',
  'more',
  'head',
  'tail',
  'wc',
  'uniq',
  'grep',
  'egrep',
  'rg',
  'ag',
  'findstr',
  /*
   * `find` 本身是只读查询。
   *
   * 我起初拒绝把它放进来（因为它支持 `-delete` / `-exec`），但
   * `isDeleteArgumentMarker` 与 `containsDeleteCommand` 已经挡住那些形态：
   * `find /tmp -delete` 会在参数级标记处被否决，不需要靠"不在白名单"。
   *
   * 所以 `find /tmp -name "*.log"` 这种纯查询可以放行 —— 否则每次列文件
   * 都要弹卡。
   */
  'find',
  'get-content',
  'select-string',
  'write-output',
  'write-host',  'man',
  'help',
  'true',
  'false',
  'test',
  // PowerShell 只读形态（大小写在调用处已归一）。
  'get-childitem',
  'get-item',
  'get-itemproperty',
  'get-location',
  'get-process',
  'get-service',
  'get-command',
  'get-help',
  'get-date',
  'select-object',
  'where-object',
  'sort-object',
  'measure-object',
  'format-table',
  'format-list',
  'out-string',
  'resolve-path',
  'test-path',
  'join-path',
  'split-path',
])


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
export const PROVEN_READ_ONLY_PY_MODULE = new Set([
  'json.tool',
  'http.server',
  'pydoc',
])


/**
 * 需要看**子操作与参数**才能判断的 python 模块。
 *
 * 每条都只放行明确的查询形态；其余（`uninstall`、`--clear`、
 * 以及任何不认识的子命令/参数）都要求审批。
 */
const PIP_READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'list',
  'show',
  'freeze',
  'check',
  '--version',
  '-v',
  'search',
  'index',
  'inspect',
])
const PIP_WRITE_FLAG_RE = /^(?:--target|-t|--prefix|--root|--clear)/i
const VENV_DESTRUCTIVE_FLAG_RE = /^--(?:clear|upgrade)\b/i

export const PROVEN_READ_ONLY_PY_SUBCOMMAND: Record<string, (args: readonly string[]) => boolean> = {
  /*
   * `pip` 的只读子命令。`uninstall` / `cache purge` 等会删文件 —— 不放行。
   * 另外 `--target` / `-t` 会写目录，也排除。
   */
  pip: (args) => {
    const sub = (args[0] ?? '').toLowerCase()
    if (!PIP_READ_ONLY_SUBCOMMANDS.has(sub)) return false
    // 写目录的参数即使出现在只读子命令里也不能证明。
    return !args.some((a) => PIP_WRITE_FLAG_RE.test(a))
  },
  /*
   * `venv` 默认会在目标目录创建环境（写文件，但不删已有内容）。
   * `--clear` / `--upgrade` 会先清空目标 —— 必须拦。
   */
  venv: (args) => !args.some((a) => VENV_DESTRUCTIVE_FLAG_RE.test(a)),
}


/**
 * `git` 的只读子命令。
 *
 * 为什么单独判而不整条放行 `git`：`git clean -fdx` 会**真的删文件**，
 * 而 `git status` / `git log` / `git diff` 只读。按子命令区分才准确。
 */
export const PROVEN_READ_ONLY_GIT = new Set([
  'status',
  'log',
  'diff',
  'show',
  'branch',
  'remote',
  'rev-parse',
  'ls-files',
  'blame',
  'describe',
  'tag',
  'config',
  /*
   * `git add` / `git commit` 只改索引与仓库状态，**不删**工作区文件。
   * 第六轮复审测过 `git add rm`（文件名恰好叫 rm）被误判成删除。
   *
   * ## 刻意不收的 git 子命令
   *
   * - `clean`：`git clean -fdx` 会真的删文件；
   * - `checkout` / `restore` / `switch`：会**覆盖**工作区内容（未提交的修改丢失）；
   * - `stash`：把修改移走；
   * - `merge` / `rebase` / `cherry-pick`：可能改写工作区；
   * - `pull`：见下方说明。
   *
   * 它们不"删文件"，但都能让用户丢数据 —— 归入要求审批。
   */
  'add',
  'commit',
  'fetch',
  'push',
])

/*
 * ## `git pull` 不再是「只读」（2026-11-05 复审 A03）
 *
 * 旧版本把它收进只读表，理由是「只改索引与仓库状态，不删工作区文件」。
 * 前半句对 `add` / `commit` 成立，对 `pull` **不成立**：
 *
 * - 上游删除一个已跟踪文件时，`git pull`（fast-forward 或 merge）会把工作区
 *   里那份**一并删掉** —— 一次真实的文件消失，而插件放行了它；
 * - 它还会移动 HEAD、改动当前分支，语义上属于写操作。
 *
 * `fetch` / `push` 保留在只读表里：它们只更新远端与 remote-tracking 引用，
 * 从不改动工作区文件。把 `push` 也拦下只会让模型被要求改用 `safe_delete`，
 * 那对一次推送毫无意义 —— 误拦同样是失效的一种（用户会开始无脑点同意）。
 */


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
export const PROVEN_READ_ONLY_PKG = new Set([
  'ls',
  'list',
  'outdated',
  'why',
  'view',
  'info',
  /*
   * 刻意不收 `run` / `exec` / `dlx` / `build` / `start` / `test` / `typecheck` / `lint`：
   *
   * `run <script>` 与 `build` 这类**裸脚本名**最终都执行 package.json 里写的
   * 任意命令（`"clean": "rimraf dist"`）。它们与 `exec`/`dlx` 同类，
   * 不属于「已证明只读」。
   *
   * 注意 `pnpm build` 与 `pnpm run build` 都会执行 `scripts.build` ——
   * 两者都要问，不存在「不带 run 就安全」这回事。
   */
])


/**
 * 在参数位置表达删除的标记。
 */
export const DELETE_ARGUMENT_MARKERS = [
  '-delete',
  '--delete',
  '--delete-after',
  '--delete-before',
  '--delete-during',
  '--delete-excluded',
  '--remove-source-files',
] as const


/** 递归标记。`/s` 只在 Windows `rd`/`rmdir`/`del` 语境下有意义，但多判一次无害。 */
export const RECURSIVE_FLAGS = ['-recurse', '-r', '-rf', '-fr', '/s', '--recursive'] as const


/**
 * Windows 风格短选项（`rd /s`、`del /q`）。
 *
 * 必须是**白名单**而不是「以 / 开头」：POSIX 绝对路径也以 `/` 开头，
 * 用前缀判定会把 `rm -rf /tmp/x` 的目标当成选项跳过，于是误判成「目标无法解析」。
 */
export const WINDOWS_FLAGS = new Set(['/s', '/q', '/f', '/r', '/p', '/a', '/d'])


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
export const CALL_STYLE_DELETE_ANY_CASE = new RegExp(
  [
    // 语言方法名里带 rm / unlink / rmtree 的，大小写不敏感也安全。
    String.raw`(?:^|[^\w])(?:rm|rmdir|removedir|unlink)(?:sync|_sync)?\s*\(`,
    String.raw`(?:rmtree|shutil\s*\.\s*rmtree)\s*\(`,
    // 资源路径限定的删除：os.remove / fs.unlink / shutil.rmtree。
    String.raw`(?:os|fs|shutil)\s*\.\s*(?:remove|unlink|rmdir)\s*\(`,
  ].join('|'),
  'i',
)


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
export const CALL_STYLE_DELETE_CASE_SENSITIVE =
  /*
   * .NET 的 File **和 Directory** 静态删除（2026-11-02 定版验收 F7-S2）。
   *
   * `[System.IO.Directory]::Delete("C:\Temp\x", $true)` 是递归删目录 ——
   * 上一版只匹配 `File`，于是这条标准 .NET 调用被当成无害。
   */
  /(?:System\s*\.\s*IO\s*\.\s*)?(?:File|Directory|DirectoryInfo|FileInfo)\]?\s*(?:\.|::)\s*[Dd]elete\s*\(|\.Delete\s*\(/

