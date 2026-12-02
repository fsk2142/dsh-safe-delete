/**
 * 回收站永久删除策略三态检测（组策略 NoRecycleFiles + 卷级 NukeOnDelete）。
 */
import { spawnSync } from 'node:child_process'

import { listBitBucketVolumeKeys } from './quota'

const REG_COMMAND_TIMEOUT_MS = 5_000

export type RiskStatus = 'risky' | 'safe' | 'unknown'

export type PermanentDeleteRisk = {
  /** 三态判定。`unknown` 必须按风险处理（ask / never 下拒绝）。 */
  status: RiskStatus
  /**
   * 兼容字段：`status === 'risky'`。
   *
   * 保留它是因为调用点很多，且**只有确定 risky 才该当成确定永久删除**；
   * `unknown` 在 `risky` 上仍是 false，别把它读成「安全」—— 判 `status`。
   */
  risky: boolean
  reason?: string
}

/**
 * 一次 `reg` 调用的结果。
 *
 * 用「退出码 + 输出」而不是异常，是因为**异常里没有可判定的语义**：
 * `execFileSync` 抛出的东西对不同失败原因长得一样，调用方只能猜。
 */
export type RegQueryOutcome = {
  status: number | null
  stdout?: string
  stderr?: string
  /** 进程根本没起来（ENOENT / EACCES / 被策略拦截）。 */
  spawnError?: string
}

/**
 * 执行一次 `reg query`。`name` 省略表示查询整个键。
 *
 * 抽成参数是为了让测试能在**不碰真实注册表**的前提下构造
 * 「访问被拒绝」「起不来」「输出异常」—— 这三种在这台机器上构造不出来。
 */
export type RegQueryRunner = (key: string, name?: string) => RegQueryOutcome

/**
 * 读注册表值的结果（三态）。
 *
 * ## 为什么不能是 `string | undefined`（2026-11-05 第三轮复审 R01）
 *
 * `undefined` 同时承担了两个相反的语义：
 *
 * | 事实 | 该字段的旧值 | 下游结论 |
 * |---|---|---|
 * | 值确实不存在 | `undefined` | safe（对） |
 * | 访问被拒绝 | `undefined` | safe（**错**） |
 * | `reg.exe` 起不来 | `undefined` | safe（**错**） |
 * | 查询失败 / 输出解析不了 | `undefined` | safe（**错**） |
 *
 * 而 `safe` 的下游动作是「不问、直接进回收站」，那一步可能是永久删除。
 * 所以结果类型必须**能把"不存在"和"读不到"分开**。
 */
export type RegistryReadResult =
  | { kind: 'value'; value: string }
  | { kind: 'missing' }
  | { kind: 'error'; reason: string }

/** 读取注册表值的替身（测试注入）。 */
export type RegistryRead = (key: string, name: string) => RegistryReadResult

/**
 * `detectPermanentDeleteRisk` 接受的读取函数。
 *
 * 允许直接返回字符串是给**测试**用的便利写法：`() => '1'` 明确表达
 * "读到了 1"。注意它**没有** `undefined` 这一档 —— 想表达"值不存在"必须写
 * `{ kind: 'missing' }`，这样"读不到"就没法被悄悄写成"不存在"。
 */
export type RegistryReader = (key: string, name: string) => RegistryReadResult | string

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
function coerceRegistryRead(result: unknown): RegistryReadResult {
  if (typeof result === 'string') return { kind: 'value', value: result }
  if (result !== null && typeof result === 'object') {
    const kind = (result as { kind?: unknown }).kind
    if (kind === 'missing') return { kind: 'missing' }
    if (kind === 'value') {
      const value = (result as { value?: unknown }).value
      if (typeof value === 'string') return { kind: 'value', value }
      return { kind: 'error', reason: 'the registry reader returned a "value" result without a string value' }
    }
    if (kind === 'error') {
      const reason = (result as { reason?: unknown }).reason
      return {
        kind: 'error',
        reason: typeof reason === 'string' ? reason : 'the registry read failed without a reason',
      }
    }
  }
  /*
   * `undefined` / `null` / 数字 / 布尔 / 数组 / 无 kind 的对象。
   *
   * 旧测试里的 `() => undefined` 曾经表示"值不存在"。那正是 R01 要消灭的歧义，
   * 所以这里**不能**把它当 missing —— 它是一个不该出现的返回值，按未知处理。
   */
  return {
    kind: 'error',
    reason: `the registry reader returned an unrecognised result (${result === null ? 'null' : typeof result})`,
  }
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
function runRegQuery(key: string, name?: string): RegQueryOutcome {
  const args = name === undefined ? ['query', key] : ['query', key, '/v', name]
  const result = spawnSync('reg', args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: REG_COMMAND_TIMEOUT_MS,
  })
  const status = result.status ?? null
  if (result.error !== undefined && result.error !== null) {
    return { status, spawnError: result.error.message }
  }
  return { status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/** 控制探针用的键：任何 Windows 账户下都必然可读。 */
const PROBE_KEY = 'HKCU\\Software'
/** 必然不存在的值名 —— 用来取本机"找不到"这一条消息的原文。 */
const PROBE_VALUE = '__dsh_safe_delete_probe__'

/**
 * 把一条 `reg` 消息规范成可比较的形态。
 *
 * 只做与语言无关的规整（去首尾空白、压缩内部空白、小写）——
 * **不比对任何具体文本**，否则换一种系统语言就静默失效。
 *
 * @param text 原文。
 * @returns 规范后的文本。
 */
function normaliseMessage(text: string | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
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
function parseValueLine(stdout: string, name: string): string | undefined {
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('HKEY_')) continue
    const parts = line.split(/\s+/)
    if (parts[0] !== name) continue
    const typeAt = parts.findIndex((p) => p.startsWith('REG_'))
    if (typeAt < 0 || typeAt + 1 >= parts.length) continue
    return parts.slice(typeAt + 1).join(' ')
  }
  return undefined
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
export function createRegReader(run: RegQueryRunner = runRegQuery): RegistryRead {
  /** `undefined` = 还没探过；`null` = 探针本身不可信。 */
  let notFoundMessage: string | null | undefined

  const probeNotFound = (): string | null => {
    if (notFoundMessage !== undefined) return notFoundMessage
    notFoundMessage = null
    const positive = run(PROBE_KEY)
    if (positive.spawnError !== undefined || positive.status !== 0) return notFoundMessage
    const negative = run(PROBE_KEY, PROBE_VALUE)
    if (negative.spawnError !== undefined || negative.status === 0) return notFoundMessage
    const text = normaliseMessage(negative.stderr)
    // 没有消息的失败无法与"访问被拒绝"区分 —— 不能据此说"不存在"。
    if (text === '') return notFoundMessage
    notFoundMessage = text
    return notFoundMessage
  }

  return (key, name) => {
    const outcome = run(key, name)
    if (outcome.spawnError !== undefined) {
      return { kind: 'error', reason: `could not run reg.exe (${outcome.spawnError})` }
    }
    if (outcome.status === 0) {
      const value = parseValueLine(outcome.stdout ?? '', name)
      return value === undefined
        ? { kind: 'error', reason: `reg query ${key} succeeded but its output had no "${name}" value` }
        : { kind: 'value', value }
    }
    const notFound = probeNotFound()
    const message = normaliseMessage(outcome.stderr)
    if (notFound !== null && message !== '' && message === notFound) return { kind: 'missing' }
    return {
      kind: 'error',
      reason:
        `could not read ${key} /v ${name}: whether Windows will delete permanently is unknown` +
        (message === '' ? ' (reg printed no error message)' : ` — ${notFound === null ? 'the reference probe could not run' : message.slice(0, 120)}`),
    }
  }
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
function detectPerVolumeNukeRisk(
  read: RegistryReader,
  listKeys: () => string[],
): PermanentDeleteRisk {
  let keys: string[]
  try {
    keys = listKeys()
  } catch (error) {
    return {
      status: 'unknown',
      risky: false,
      reason:
        `could not list the recycle-bin volumes (${error instanceof Error ? error.message : String(error)}); ` +
        'whether any volume bypasses the recycle bin is unknown',
    }
  }
  if (keys.length === 0) {
    return {
      status: 'unknown',
      risky: false,
      reason:
        'the registry lists no recycle-bin volume, so whether any volume bypasses the recycle bin is unknown',
    }
  }

  const disablers: string[] = []
  for (const key of keys) {
    let result: RegistryReadResult
    try {
      result = coerceRegistryRead(read(key, 'NukeOnDelete'))
    } catch (error) {
      return {
        status: 'unknown',
        risky: false,
        reason:
          `could not read NukeOnDelete for volume ${key} ` +
          `(${error instanceof Error ? error.message : String(error)}); whether it bypasses the recycle bin is unknown`,
      }
    }
    /*
     * 值不存在 = 默认 0 = 该卷正常使用回收站。这是**确认**的事实，
     * 因为读取器已经把"读失败"和"不存在"分开了（第三轮复审 R01）。
     */
    if (result.kind === 'missing') continue;
    if (result.kind === 'error') {
      return {
        status: 'unknown',
        risky: false,
        reason:
          `could not read NukeOnDelete for volume ${key} (${result.reason}); ` +
          'whether it bypasses the recycle bin is unknown',
      }
    }
    const value = result.value.trim().toLowerCase()
    if (value === '1' || value === '0x1' || value === 'true') {
      disablers.push(key)
      continue
    }
    if (value === '0' || value === '0x0' || value === 'false') continue
    return {
      status: 'unknown',
      risky: false,
      reason:
        `volume ${key} has an unrecognised NukeOnDelete value ("${value.slice(0, 40)}"); ` +
        'whether it bypasses the recycle bin is unknown',
    }
  }

  if (disablers.length > 0) {
    return {
      status: 'risky',
      risky: true,
      reason:
        `the NukeOnDelete policy is enabled for ${disablers.length} volume(s) ` +
        `(${disablers.slice(0, 3).join(', ')}${disablers.length > 3 ? ` +${disablers.length - 3} more` : ''}): ` +
        'deletes on those volumes bypass the recycle bin and are permanently deleted',
    }
  }
  return { status: 'safe', risky: false }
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
export function detectPermanentDeleteRisk(
  options: {
    platform?: NodeJS.Platform
    readRegistry?: RegistryReader
    listVolumeKeys?: () => string[]
  } = {},
): PermanentDeleteRisk {
  const platform = options.platform ?? process.platform
  // 非 Windows 没有回收站策略；那是**确认不适用**，不是未知。
  if (platform !== 'win32') return { status: 'safe', risky: false }

  const read = options.readRegistry ?? createRegReader()
  const globalPolicies = [
    readGlobalRecyclePolicy(read, 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'HKCU'),
    // 旧版/企业组策略使用的 machine hive；不能把 HKCU 的安全结论当成全局结论。
    readGlobalRecyclePolicy(read, 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'HKLM'),
  ]

  // 已知致命优先；另一个 hive 读失败不能把已经证实的风险降级。
  const risky = globalPolicies.find((policy) => policy.status === 'risky')
  if (risky !== undefined) return risky
  const unknownReasons = globalPolicies
    .filter((policy) => policy.status === 'unknown')
    .map((policy) => policy.reason)
  if (unknownReasons.length > 0) {
    return { status: 'unknown', risky: false, reason: unknownReasons.join('; ') }
  }

  // 两个 hive 都确认安全后，仍须检查每卷开关。
  return detectPerVolumeNukeRisk(read, options.listVolumeKeys ?? listBitBucketVolumeKeys)
}

/**
 * 读取一个 hive 上的全局 NoRecycleFiles 策略。
 *
 * 两个 hive 都是全局策略来源；任一读失败都不能被另一个 hive 的安全值掩盖。
 */
function readGlobalRecyclePolicy(
  read: RegistryReader,
  key: string,
  hive: 'HKCU' | 'HKLM',
): PermanentDeleteRisk {
  let raw: RegistryReadResult
  try {
    raw = coerceRegistryRead(read(key, 'NoRecycleFiles'))
  } catch (error) {
    return {
      status: 'unknown',
      risky: false,
      reason:
        `could not read the ${hive} NoRecycleFiles policy ` +
        `(${error instanceof Error ? error.message : String(error)}); whether Windows will delete permanently is unknown`,
    }
  }
  if (raw.kind === 'error') {
    return { status: 'unknown', risky: false, reason: `${hive}: ${raw.reason}` }
  }
  if (raw.kind === 'missing') return { status: 'safe', risky: false }

  const value = raw.value.trim().toLowerCase()
  if (value === '1' || value === '0x1' || value === 'true') {
    return {
      status: 'risky',
      risky: true,
      reason:
        `the ${hive} NoRecycleFiles policy is enabled: ` +
        'Windows will permanently delete instead of using the recycle bin',
    }
  }
  if (value === '0' || value === '0x0' || value === 'false') {
    return { status: 'safe', risky: false }
  }
  return {
    status: 'unknown',
    risky: false,
    reason:
      `the ${hive} NoRecycleFiles policy has an unrecognised value ("${value.slice(0, 40)}"); ` +
      'whether Windows will delete permanently is unknown',
  }
}

/** 永久删除风险结论的缓存有效期。 */
const PERMANENT_RISK_CACHE_TTL_MS = 60_000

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
export function createPermanentDeleteRiskProvider(options: {
  detect?: () => PermanentDeleteRisk
  now?: () => number
  ttlMs?: number
} = {}): () => PermanentDeleteRisk {
  const detect = options.detect ?? detectPermanentDeleteRisk
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? PERMANENT_RISK_CACHE_TTL_MS
  let cached: PermanentDeleteRisk | undefined
  let cachedAt = 0

  return () => {
    if (cached !== undefined && now() - cachedAt < ttlMs) return cached
    try {
      cached = detect()
    } catch (error) {
      cached = {
        status: 'unknown',
        risky: false,
        reason: `could not read the recycle-bin policy (${error instanceof Error ? error.message : String(error)})`,
      }
    }
    cachedAt = now()
    return cached
  }
}
