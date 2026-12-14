/**
 * 回收站永久删除策略三态检测（组策略 NoRecycleFiles + 卷级 NukeOnDelete）。
 */
import { spawnSync } from 'node:child_process'

import { listBitBucketVolumeKeys, readCachedVolumeNukeOnDelete } from './quota'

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
 * 注册表读取三态结果：严格区分「确认不存在 (`missing`)」与「读取失败 (`error`)」，
 * 防止权限受限或 `reg.exe` 失败被静默判成安全。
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

/** 运行时兜底收敛：任何非法/非三态返回值均按 `error`（即 `unknown`）处理，绝不抛错阻断插件运行。 */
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
  // 无法识别的返回值一律视为 error（fail-closed），绝不当作 missing。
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
  if (text === undefined || text === '') return ''
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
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
function parseBinaryPolicyValue(raw: string): boolean | undefined {
  const value = raw.trim().toLowerCase()
  if (value === '1' || value === 'true') return true
  if (value === '0' || value === 'false') return false
  if (value.startsWith('0x') && /^0x[0-9a-f]+$/.test(value)) {
    const num = Number.parseInt(value, 16)
    if (num === 1) return true
    if (num === 0) return false
  }
  return undefined
}

function parseValueLine(stdout: string, name: string): string | undefined {
  const nameLower = name.toLowerCase()
  const nameLen = nameLower.length
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length <= nameLen || line.startsWith('HKEY_')) continue
    const nextCh = line.charCodeAt(nameLen)
    if (nextCh !== 32 && nextCh !== 9) continue
    if (line.slice(0, nameLen).toLowerCase() !== nameLower) continue
    const parts = line.split(/\s+/)
    if (parts[0]?.toLowerCase() !== nameLower) continue
    const typeAt = parts.findIndex((p) => p.toUpperCase().startsWith('REG_'))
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
 * 每卷 `NukeOnDelete` 检查（`BitBucket\Volume\{GUID}`）：
 * 任一卷为 1 → `risky`；全部卷读到且为 0 或确认缺失 → `safe`；列卷或读值失败 → `unknown`。
 */
let defaultRegReader: RegistryRead | undefined
function getDefaultRegReader(): RegistryRead {
  defaultRegReader ??= createRegReader()
  return defaultRegReader
}

function detectPerVolumeNukeRisk(
  read: RegistryReader,
  listKeys: () => string[],
  useVolumeTreeCache: boolean,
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
      const cached = useVolumeTreeCache ? readCachedVolumeNukeOnDelete(key) : undefined
      result = cached ?? coerceRegistryRead(read(key, 'NukeOnDelete'))
    } catch (error) {
      return {
        status: 'unknown',
        risky: false,
        reason:
          `could not read NukeOnDelete for volume ${key} ` +
          `(${error instanceof Error ? error.message : String(error)}); whether it bypasses the recycle bin is unknown`,
      }
    }
    // 读取器已区分「值不存在」与「读取失败」，missing 表示该卷采用默认 0（启用回收站）。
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
    const parsed = parseBinaryPolicyValue(result.value)
    if (parsed === true) {
      disablers.push(key)
      continue
    }
    if (parsed === false) continue
    return {
      status: 'unknown',
      risky: false,
      reason:
        `volume ${key} has an unrecognised NukeOnDelete value ("${result.value.trim().toLowerCase().slice(0, 40)}"); ` +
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
 * 检测 Windows 永久删除策略（同时检查全局 `NoRecycleFiles` 与每卷 `NukeOnDelete`）。
 *
 * 读取失败返回 `unknown`（绝不静默判为 `safe`），由上层在 `ask` 策略下询问、`never` 策略下拒绝。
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

  const read = options.readRegistry ?? getDefaultRegReader()
  // 已知致命优先：HKCU 已证实 risky 时立即短路，避免多余的 HKLM reg.exe 调用。
  const hkcu = readGlobalRecyclePolicy(
    read,
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer',
    'HKCU',
  )
  if (hkcu.status === 'risky') return hkcu

  // 旧版/企业组策略使用的 machine hive；不能把 HKCU 的安全结论当成全局结论。
  const hklm = readGlobalRecyclePolicy(
    read,
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer',
    'HKLM',
  )
  if (hklm.status === 'risky') return hklm

  if (hkcu.status === 'unknown' && hklm.status === 'unknown') {
    return { status: 'unknown', risky: false, reason: `${hkcu.reason}; ${hklm.reason}` }
  }
  if (hkcu.status === 'unknown') return hkcu
  if (hklm.status === 'unknown') return hklm

  // 两个 hive 都确认安全后，仍须检查每卷开关。
  const useVolumeTreeCache = options.readRegistry === undefined && options.listVolumeKeys === undefined
  return detectPerVolumeNukeRisk(read, options.listVolumeKeys ?? listBitBucketVolumeKeys, useVolumeTreeCache)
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

  const parsed = parseBinaryPolicyValue(raw.value)
  if (parsed === true) {
    return {
      status: 'risky',
      risky: true,
      reason:
        `the ${hive} NoRecycleFiles policy is enabled: ` +
        'Windows will permanently delete instead of using the recycle bin',
    }
  }
  if (parsed === false) {
    return { status: 'safe', risky: false }
  }
  return {
    status: 'unknown',
    risky: false,
    reason:
      `the ${hive} NoRecycleFiles policy has an unrecognised value ("${raw.value.trim().toLowerCase().slice(0, 40)}"); ` +
      'whether Windows will delete permanently is unknown',
  }
}

/** 永久删除风险结论的缓存有效期。 */
const PERMANENT_RISK_CACHE_TTL_MS = 60_000

/**
 * 创建惰性、带 TTL（默认 60s）的永久删除风险读取器。
 *
 * 避免在插件 `apply()` 阶段同步执行 `reg.exe` 阻塞启动，同时确保运行期策略变更可在 TTL 后感知；
 * 底层读取异常时保守返回 `unknown`。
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
    const elapsed = now() - cachedAt
    if (cached !== undefined && elapsed >= 0 && elapsed < ttlMs) return cached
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
