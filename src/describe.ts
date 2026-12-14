/**
 * 描述一个待删除目标：它是什么、多大、里面有什么。
 *
 * 这是「删之前让你看清」的依据，也是审批卡片上那行文字的来源。
 *
 * 实现约束：
 *   - 不抛错：权限被拒、链接损坏都只跳过，不能让描述失败挡住一次删除判定。
 *   - 不跟随符号链接：避免链接环导致无限递归。
 *   - 顶层条目排序：输出稳定，测试才能断言。
 */

import { lstatSync, readdirSync, type Stats } from 'node:fs'
import path from 'node:path'

import type { BoundedMeasure, TargetDescription } from './types'

/** 顶层条目最多列多少个。 */
const MAX_TOP_ENTRIES = 20

/** 递归遍历时最多访问多少个条目，防止超大目录拖死事件循环。 */
const MAX_WALK_ENTRIES = 200_000

/**
 * 有界枚举的墙钟预算。
 *
 * 这个函数在钩子里**同步**跑，而钩子对每次工具调用都要跑一遍 —— 几万个条目的
 * `lstatSync` 就是几秒的事件循环阻塞。超时退回 `incomplete`（按风险处理），
 * 比"卡住所有工具调用"要好。
 *
 * 1.5 s 的取法：实测 2238 个文件 39 ms，十万级目录才会接近这个量级。
 */
export const DEFAULT_MEASURE_BUDGET_MS = 1500

/**
 * 造一个**整批共享预算**的测量函数。
 *
 * 每个目标各自计时会退化成「目标数 × 单次预算」的阻塞：一次调用里十个目录就是
 * 十五秒的事件循环停顿。共享一个截止时间之后，前面的目标用掉多少，后面的就少
 * 多少，超了退回 `incomplete` —— 保守方向不变（那仍然是按风险处理）。
 *
 * 放在 `describe.ts` 而不是插件入口：`delete-core` 与 `tools` 都要用它，而它们
 * 不该 import 插件入口（那会把整份 apply 连工具注册一起拉进来）。
 *
 * @param budgetMs 整批可用时间。
 * @returns 符合 `assessQuota` / `decideHookRisk` 需要的测量回调。
 */
export function createSharedMeasure(
  budgetMs = DEFAULT_MEASURE_BUDGET_MS,
): (target: string, limitBytes: number) => BoundedMeasure {
  const deadline = Date.now() + budgetMs
  return (target, limitBytes) => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return {
        kind: 'incomplete',
        reason: `the measurement budget for this batch (${budgetMs} ms) was exhausted`,
      }
    }
    return measureTreeBounded(target, limitBytes, { budgetMs: remaining })
  }
}

/**
 * 带早退的有界枚举：判定目标大小是否超过 `limitBytes`。
 *
 * - 累计超限时立刻返回 `over`；
 * - 完整遍历未超限时返回 `exact`；
 * - 发生权限错误、命中条目上限或时间预算耗尽时返回 `incomplete`（不跟随符号链接）。
 */
export function measureTreeBounded(
  absPath: string,
  limitBytes: number,
  options: { maxEntries?: number; budgetMs?: number; now?: () => number } = {},
): BoundedMeasure {
  if (!Number.isFinite(limitBytes) || limitBytes < 0) {
    return { kind: 'incomplete', reason: 'the size limit is not a non-negative finite number' }
  }
  const maxEntries = options.maxEntries ?? MAX_WALK_ENTRIES
  const budgetMs = options.budgetMs ?? DEFAULT_MEASURE_BUDGET_MS
  const clock = options.now ?? Date.now

  if (budgetMs <= 0) {
    return { kind: 'incomplete', reason: 'no time budget was available to measure the tree' }
  }
  const deadline = clock() + budgetMs
  const exhausted = (): BoundedMeasure | undefined =>
    clock() > deadline
      ? {
          kind: 'incomplete',
          reason: `the tree could not be measured within ${budgetMs} ms, so its total size is unknown`,
        }
      : undefined

  let rootStat
  try {
    rootStat = lstatSync(absPath)
  } catch {
    return { kind: 'incomplete', reason: 'the target could not be inspected' }
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    // 单文件没有「下界」问题，直接给确定值。
    return { kind: 'exact', bytes: rootStat.size }
  }

  const pending = [absPath]
  let seenFiles: Set<string> | undefined
  let total = 0
  let visited = 0

  while (pending.length > 0) {
    const over = exhausted()
    if (over !== undefined) return over
    const current = pending.pop() as string
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return {
        kind: 'incomplete',
        reason: `part of the tree could not be read (${path.basename(current) || current})`,
      }
    }
    for (const entry of entries) {
      if (visited >= maxEntries) {
        return {
          kind: 'incomplete',
          reason: `the tree exceeded ${maxEntries} entries, so its total size could not be established`,
        }
      }
      // 每个条目都看一次表：循环体里有 lstatSync 这类同步 I/O，
      // Date.now() 的几十纳秒相对单次 I/O 可以忽略；按步长抽查反而会在
      // 慢盘（SMB / 虚拟挂载 / 机械盘）上让预算超支成百上千毫秒。
      const over = exhausted()
      if (over !== undefined) return over
      visited += 1
      if (entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        pending.push(full)
        continue
      }
      let st
      try {
        st = lstatSync(full)
      } catch {
        return {
          kind: 'incomplete',
          reason: `an entry could not be inspected (${entry.name})`,
        }
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        pending.push(full)
        continue
      }
      if (st.ino !== 0 && st.nlink > 1) {
        seenFiles ??= new Set<string>()
        const identity = `${st.dev}:${st.ino}`
        if (seenFiles.has(identity)) continue
        seenFiles.add(identity)
      }
      total += st.size
      // 早退：继续走不会改变"已经超了"这个结论。
      if (total > limitBytes) return { kind: 'over', bytes: total }
    }
  }

  return { kind: 'exact', bytes: total }
}

/** `describeTarget` 的遍历选项；fs/clock 注入用于确定性测试与边界防护。 */
export interface DescribeTargetOptions {
  /** 是否统计目录内容；缺省 `true`。 */
  stats?: boolean
  /** 绝对墙钟截止时间（毫秒）；到期后停止枚举并标记 `statsIncomplete`。 */
  deadline?: number
  /** 时钟，测试可注入。 */
  now?: () => number
  /** `lstatSync` 替身。 */
  lstatSync?: (target: string) => Stats
  /** `readdirSync` 替身。 */
  readdirSync?: (dir: string) => string[]
}

interface WalkAcc {
  bytes: number
  fileCount: number
  incomplete: boolean
}

/**
 * 递归累加目录的大小与文件数。
 *
 * 根目录条目由调用方预先读取并传入，避免统计后再为 topEntries 读第二次。
 * 硬链接仍按目录条目计入 fileCount，但字节只按首个 `dev:ino` 计一次。
 */
function walk(
  dir: string,
  acc: WalkAcc,
  options: DescribeTargetOptions,
  rootNames: string[],
): void {
  const pending: Array<{ dir: string; names?: string[] }> = [{ dir, names: rootNames }]
  const lstat = options.lstatSync ?? lstatSync
  const readdir = options.readdirSync ?? readdirSync
  const clock = options.now ?? Date.now
  const expired = (): boolean => options.deadline !== undefined && clock() >= options.deadline
  let seenFiles: Set<string> | undefined
  let visited = 0

  while (pending.length > 0) {
    if (visited >= MAX_WALK_ENTRIES || expired()) {
      acc.incomplete = true
      return
    }
    const current = pending.pop() as { dir: string; names?: string[] }
    let names = current.names
    if (names === undefined) {
      try {
        names = readdir(current.dir)
      } catch {
        acc.incomplete = true
        continue
      }
      if (expired()) {
        acc.incomplete = true
        return
      }
    }
    for (const name of names) {
      if (visited >= MAX_WALK_ENTRIES || expired()) {
        acc.incomplete = true
        return
      }
      visited += 1
      const full = path.join(current.dir, name)
      let st: Stats
      try {
        st = lstat(full)
      } catch {
        acc.incomplete = true
        continue
      }
      if (st.isSymbolicLink()) {
        acc.fileCount += 1
        continue
      }
      if (st.isDirectory()) {
        pending.push({ dir: full })
        continue
      }
      acc.fileCount += 1
      // inode 为 0 表示文件系统没有提供可用身份；非硬链接也不去重。
      // Windows 上普通文件可能共享 inode，只有 nlink > 1 才可按 dev:ino 合并。
      if (st.ino === 0 || st.nlink < 2) {
        acc.bytes += st.size
        continue
      }
      seenFiles ??= new Set<string>()
      const identity = `${st.dev}:${st.ino}`
      if (seenFiles.has(identity)) continue
      seenFiles.add(identity)
      acc.bytes += st.size
    }
  }
}

/**
 * 仅统计目录顶层直接文件的字节总和（不递归），用于跳过全树统计时给出保守下界。
 */
export function shallowBytes(dir: string): number {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  return shallowBytesFromEntries(dir, entries, lstatSync, () => false).bytes
}

/** 使用已读取的顶层条目计算下界，避免根目录被重复 readdir。 */
function shallowBytesFromEntries(
  dir: string,
  entries: string[],
  lstat: (target: string) => Stats,
  expired: () => boolean,
): { bytes: number; incomplete: boolean } {
  let total = 0
  let incomplete = entries.length > MAX_WALK_ENTRIES
  let seenFiles: Set<string> | undefined
  const limit = Math.min(entries.length, MAX_WALK_ENTRIES)
  for (let i = 0; i < limit; i += 1) {
    if (expired()) {
      incomplete = true
      break
    }
    const name = entries[i]!
    try {
      const st = lstat(path.join(dir, name))
      // 目录本身的大小没有意义，只用文件大小；子目录展开会让成本退回 O(文件数)。
      if (!st.isFile()) continue
      if (st.ino !== 0 && st.nlink > 1) {
        seenFiles ??= new Set<string>()
        const identity = `${st.dev}:${st.ino}`
        if (seenFiles.has(identity)) continue
        seenFiles.add(identity)
      }
      total += st.size
    } catch {
      // 不可读条目不阻断遍历，但必须标记 incomplete 避免下界被误判为完整
      incomplete = true
    }
  }
  return { bytes: total, incomplete }
}

/** 从目录名数组中按字典序选出前 K 项；大目录避免 O(N log N) 全量排序。 */
function pickTopEntryNames(names: string[], k: number): string[] {
  if (names.length <= 64) {
    return names.sort().slice(0, k)
  }
  const top: string[] = []
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i]!
    if (top.length === k && name >= top[k - 1]!) continue
    let pos = top.length
    while (pos > 0 && name < top[pos - 1]!) pos -= 1
    top.splice(pos, 0, name)
    if (top.length > k) top.pop()
  }
  return top
}

/**
 * 描述目标路径（使用 `lstatSync`，符号链接只描述自身）。
 *
 * 当 `options.stats === false` 时，目录跳过递归遍历，仅计算顶层文件大小下界并标记 `statsOmitted: true`；
 * 单文件始终返回真实字节数。
 */
export function describeTarget(
  absPath: string,
  options: DescribeTargetOptions = {},
): TargetDescription {
  const stats = options.stats !== false
  const lstat = options.lstatSync ?? lstatSync
  const readdir = options.readdirSync ?? readdirSync
  const clock = options.now ?? Date.now
  const expired = (): boolean => options.deadline !== undefined && clock() >= options.deadline
  let st: Stats
  try {
    st = lstat(absPath)
  } catch {
    return { exists: false, isDirectory: false, bytes: 0, fileCount: 0, topEntries: [], truncated: false }
  }

  if (st.isSymbolicLink() || !st.isDirectory()) {
    return {
      exists: true,
      isDirectory: false,
      bytes: st.size,
      fileCount: 1,
      topEntries: [],
      truncated: false,
    }
  }

  const acc: WalkAcc = { bytes: 0, fileCount: 0, incomplete: false }
  let names: string[] | undefined
  if (expired()) {
    acc.incomplete = true
  } else {
    try {
      // 只读一次；递归统计与 topEntries 共用这份根目录列表。
      names = readdir(absPath)
      if (expired()) acc.incomplete = true
    } catch {
      acc.incomplete = true
    }
  }

  if (stats) {
    if (names !== undefined && !expired()) walk(absPath, acc, options, names)
  } else if (names !== undefined && !expired()) {
    // 跳过递归时仍统计顶层字节下界，避免目录配额判定恒按 0 处理。
    const shallow = shallowBytesFromEntries(absPath, names, lstat, expired)
    acc.bytes = shallow.bytes
    if (shallow.incomplete) acc.incomplete = true
  }

  const topEntries = names === undefined ? [] : pickTopEntryNames(names, MAX_TOP_ENTRIES)
  return {
    exists: true,
    isDirectory: true,
    bytes: acc.bytes,
    fileCount: acc.fileCount,
    topEntries,
    truncated: names !== undefined && names.length > MAX_TOP_ENTRIES,
    ...(stats ? {} : { statsOmitted: true }),
    ...(acc.incomplete ? { statsIncomplete: true } : {}),
  }
}
