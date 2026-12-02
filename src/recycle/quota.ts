/**
 * Windows 回收站容量配额三态评估与 TTL 缓存。
 */
import { execFileSync } from 'node:child_process'

import type { BoundedMeasure } from '../types'

const REG_COMMAND_TIMEOUT_MS = 5_000


/**
 * 每卷回收站配额结论的 TTL 缓存（60 秒）：避免批量删除重复 spawn `reg.exe`，
 * 同时确保运行期间系统配额变更能在短时间内生效。缓存对象为完整三态 `QuotaLimit`。
 */
const QUOTA_CACHE_TTL_MS = 60_000
let quotaCacheReader: ((key: string) => number | undefined) | undefined
let quotaCacheLister: (() => string[]) | undefined
let quotaLimitCache: QuotaLimit | undefined
/** 缓存写入时刻，用于 TTL 判定。 */
let quotaCacheAt = 0

/**
 * 清空配额缓存。
 *
 * 测试用它做隔离；**生产路径也应该在"高风险删除前"调用它** —— 用户在
 * DSH 运行期间改了回收站容量之后，下一次删除不能还按旧结论走。
 */
export function resetQuotaCache(): void {
  quotaLimitCache = undefined
  quotaCacheAt = 0
  quotaCacheReader = undefined
  quotaCacheLister = undefined
}

/** 本机最小回收站每卷上限的读取结果：仅当全部卷都读取成功时才返回 `known`，否则返回 `unknown`。 */
export type QuotaLimit =
  | { kind: 'known'; bytes: number }
  | { kind: 'unknown'; reason: string }

/**
 * 读一次「本机最小的回收站每卷上限」。
 *
 * 任意一卷读失败 → 整体 `unknown`。少一个卷的数据，就没有全局上界。
 *
 * @param readCapacity 单个卷的读取函数。
 * @param listKeys 列卷函数。
 * @returns 三态结论（已缓存，函数标识不同即视为不同来源）。
 */
function quotaLimitBytes(
  readCapacity: (volumeKey: string) => number | undefined,
  listKeys: () => string[],
): QuotaLimit {
  // 仅当 reader/lister 一致且未超过 TTL 时复用缓存，到期重读注册表。
  const cacheFresh = Date.now() - quotaCacheAt < QUOTA_CACHE_TTL_MS
  if (
    cacheFresh &&
    quotaCacheReader === readCapacity &&
    quotaCacheLister === listKeys &&
    quotaLimitCache !== undefined
  ) {
    return quotaLimitCache
  }
  const remember = (limit: QuotaLimit): QuotaLimit => {
    quotaCacheReader = readCapacity
    quotaCacheLister = listKeys
    quotaLimitCache = limit
    quotaCacheAt = Date.now()
    return limit
  }

  let keys: string[]
  try {
    keys = listKeys()
  } catch {
    return remember({
      kind: 'unknown',
      reason: 'the list of recycle-bin volumes could not be read from the registry',
    })
  }
  if (keys.length === 0) {
    return remember({
      kind: 'unknown',
      reason: 'the registry lists no recycle-bin volume, so no per-volume limit can be established',
    })
  }

  let smallestMb: number | undefined
  for (const key of keys) {
    let mb: number | undefined
    try {
      mb = readCapacity(key)
    } catch {
      mb = undefined
    }
    /*
     * 值缺失 / 0 / 负数 / NaN / Infinity 都不是可用上界。
     * 旧实现 `continue` 掉它们，等于把该卷当成"没有限制"。
     */
    if (mb === undefined || !Number.isFinite(mb) || mb <= 0) {
      return remember({
        kind: 'unknown',
        reason: `the recycle-bin limit of volume ${key} could not be read, so no safe bound covers every volume`,
      })
    }
    if (smallestMb === undefined || mb < smallestMb) smallestMb = mb
  }

  // 上面已经排除了 keys 为空与任何一卷失败，这里 smallestMb 必然有值。
  return remember({ kind: 'known', bytes: (smallestMb ?? 0) * 1024 * 1024 })
}

/** 单个目标的回收站配额三态结论：`within`（确认未超）、`over`（确认超限）、`unknown`（无法确认，按风险处理）。 */
export type QuotaAssessment =
  | { status: 'over'; reason: string }
  | { status: 'within' }
  | { status: 'unknown'; reason: string }

/**
 * 评估目标大小相对 Windows 回收站每卷上限的风险。
 *
 * 当 `sizeIsLowerBound` 为真（目录仅量顶层）且下界未超限时：若提供了 `measureBounded`，
 * 执行一次有界早退枚举得出确定结论；否则显式返回 `unknown` 交由审批处理。
 */
export function assessQuota(
  sizeBytes: number,
  options: {
    platform?: NodeJS.Platform
    readCapacityMb?: (volumeKey: string) => number | undefined
    listVolumeKeys?: () => string[]
    sizeIsLowerBound?: boolean
    /**
     * 当下界不足以判定时，做一次**有界早退枚举**来拿到确定结论。
     *
     * 只在 `sizeIsLowerBound === true` 且上限已读到时才会被调用。不传就保持
     * 原有行为（返回 `unknown`，走审批）。
     *
     * 为什么要有它：`never` 策略下 `unknown` 等于拒绝，而目录的下界判定
     * 永远是 `unknown` —— 244.8 MB 的目录对 48.5 GB 的回收站也删不掉。
     */
    measureBounded?: (limitBytes: number) => BoundedMeasure
  } = {},
): QuotaAssessment {
  const platform = options.platform ?? process.platform
  // 非法大小无法比较；即使配额策略不适用，也不能把它报成确定 within。
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return {
      status: 'unknown',
      reason: 'the target size is not a non-negative finite number, so recycle-bin quota risk cannot be verified',
    }
  }
  // 非 Windows 没有回收站配额；那是确认不适用。
  if (platform !== 'win32') return { status: 'within' }

  const readCapacity = options.readCapacityMb ?? readCapacityViaReg
  const listKeys = options.listVolumeKeys ?? listBitBucketVolumeKeys
  // Function identity matters: equal source text can capture different capacities.
  const limit = quotaLimitBytes(readCapacity, listKeys)

  if (limit.kind === 'unknown') {
    return {
      status: 'unknown',
      reason: `${limit.reason}: whether this item exceeds it cannot be verified`,
    }
  }

  const limitBytes = limit.bytes
  if (sizeBytes > limitBytes) {
    return {
      status: 'over',
      reason:
        `the file is larger than the recycle bin's per-volume limit ` +
        `(${Math.round(limitBytes / (1024 * 1024))} MB): Windows will delete it permanently instead of recycling it`,
    }
  }

  if (options.sizeIsLowerBound === true) {
    // 下界不足以判定时，用有界枚举升级为确定结论（exact / over / incomplete）。
    const measure = options.measureBounded
    if (measure !== undefined) {
      const measured = measure(limitBytes)
      if (measured.kind === 'over') {
        return {
          status: 'over',
          reason:
            `the directory is already larger than the recycle bin's per-volume limit ` +
            `(${Math.round(limitBytes / (1024 * 1024))} MB): Windows will delete its contents permanently ` +
            `instead of recycling them`,
        }
      }
      if (measured.kind === 'exact') {
        if (measured.bytes > limitBytes) {
          return {
            status: 'over',
            reason:
              `the directory is ${Math.round(measured.bytes / (1024 * 1024))} MB, larger than the recycle bin's ` +
              `per-volume limit (${Math.round(limitBytes / (1024 * 1024))} MB): Windows will delete its contents ` +
              `permanently instead of recycling them`,
          }
        }
        return { status: 'within' }
      }
      return {
        status: 'unknown',
        reason: `${measured.reason}: whether this item exceeds it cannot be verified`,
      }
    }
    return {
      status: 'unknown',
      reason:
        `only ${Math.round(sizeBytes / (1024 * 1024))} MB could be measured at the top level (recursive stats are ` +
        `skipped in recycle-bin mode), while the limit is ${Math.round(limitBytes / (1024 * 1024))} MB: ` +
        'a file nested deeper may exceed it and be deleted permanently',
    }
  }

  return { status: 'within' }
}

/**
 * 兼容包装：超过上限**或无法判定**时返回一句说明，确定没超时返回 `undefined`。
 *
 * 调用方若需要区分「超了」与「不知道」（措辞、审计），用 `assessQuota`。
 *
 * @param sizeBytes 目标大小。
 * @param options 注入点（测试用）。
 * @returns 风险说明；确定没风险时 `undefined`。
 */
export function detectQuotaRisk(
  sizeBytes: number,
  options: {
    platform?: NodeJS.Platform
    readCapacityMb?: (volumeKey: string) => number | undefined
    listVolumeKeys?: () => string[]
    sizeIsLowerBound?: boolean
  } = {},
): string | undefined {
  const assessment = assessQuota(sizeBytes, options)
  return assessment.status === 'within' ? undefined : assessment.reason
}

/** 列出 BitBucket 下的卷键（形如 `{GUID}` 或卷名）。 */
export function listBitBucketVolumeKeys(): string[] {
  /*
   * root 用**完整**前缀，与 `reg query` 输出一致。
   *
   * 传 `HKCU\...` 给 reg 是可以的（它会展开），但**输出**里写的是
   * `HKEY_CURRENT_USER\...`。用缩写去做 startsWith 永远匹配不上 ——
   * 那会让配额完全读不到，超配额文件静默永久删除。
   */
  const root = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume'
  try {
    const out = execFileSync('reg', ['query', root], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: REG_COMMAND_TIMEOUT_MS,
    })
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      /*
       * 只接受 root 的**子键**：`reg query <root>` 列出的子键都以 root 开头。
       *
       * 旧写法是 `line.startsWith('HKEY_')` —— 过宽。虽然当前输出里只有键行
       * 以 HKEY_ 开头（值行有缩进，被 trim 后以值名开头），但如果某个卷的键里
       * 恰好有一个**值**名叫 `HKEY_whatever`，它就会被当成卷键，然后拿去读
       * MaxCapacity，得到一个空结果。
       *
       * 加 root + 反斜杠前缀后，只有真正的子键能通过。
       */
      .filter((line) => line.startsWith(`${root}\\`))
  } catch {
    return []
  }
}

/** 读一个卷键的 `MaxCapacity`（MB）。 */
function readCapacityViaReg(volumeKey: string): number | undefined {
  try {
    const out = execFileSync('reg', ['query', volumeKey, '/v', 'MaxCapacity'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: REG_COMMAND_TIMEOUT_MS,
    })
    const line = out.split(/\r?\n/).find((l) => l.includes('MaxCapacity'))
    if (line === undefined) return undefined
    const parts = line.trim().split(/\s+/)
    const raw = parts[parts.length - 1] ?? ''
    const value = raw.startsWith('0x') ? Number.parseInt(raw, 16) : Number(raw)
    return Number.isFinite(value) ? value : undefined
  } catch {
    return undefined
  }
}
