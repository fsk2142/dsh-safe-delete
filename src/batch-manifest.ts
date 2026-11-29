/**
 * 批次事务清单（manifest）—— 让"聚合到一半崩溃"可恢复。
 *
 * ## 崩溃窗口
 *
 * 清理一批条目的步骤是：
 *
 * ```
 * 1. mkdir batches/<batchId>/items/
 * 2. 逐条 rename items/<id> → batches/<batchId>/items/<id>
 * 3. 对这整个批次目录调一次系统回收站
 * 4. 从索引移除这些 id
 * ```
 *
 * 若在步骤 2 中途进程被杀：
 *
 * - 已搬走的条目：内容在 `batches/` 里，索引却仍指向 `items/`；
 * - 没有清单的话，下次启动**不知道** `batches/` 里装的是什么，
 *   那些条目就成了"索引里有、items/ 里没有"的不一致状态。
 *
 * ## 做法
 *
 * 在**第一次 rename 之前**把整批的预期内容写成 manifest：
 *
 * ```
 * batches/<batchId>/manifest.json
 * {
 *   batchId, createdAt, status,
 *   entries: [{ id, originalPath, bytes }]
 * }
 * ```
 *
 * 恢复时读 manifest，按每个 id 在 `items/` 与 `batches/<id>/items/` 两处找：
 *
 *   - 在 `items/` → 没搬走，无需处理；
 *   - 在 `batches/` → 搬回去（回到"完全没清理"的状态，最安全）；
 *   - 两处都没有 → 内容真没了，从索引移除并记一笔。
 *
 * 恢复的策略刻意选**搬回去**而不是"继续回收"：崩溃说明环境可能有问题，
 * 此时把用户内容原样还回去，比猜测"其实我想删掉它"更安全。
 *
 * @module dsh-safe-delete/batch-manifest
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { isValidEntryId } from './store'

/** 批次里一条条目的记录。 */
export interface BatchManifestEntry {
  /** 安全区条目 id。 */
  id: string
  /** 原始路径（给用户看的）。 */
  originalPath: string
  /** 字节数（诊断用）。 */
  bytes: number
}

/** 批次状态。 */
export type BatchStatus =
  /** 正在把条目搬进批次目录。 */
  | 'staging'
  /** 全部搬完，准备调系统回收站。 */
  | 'staged'
  /** 已提交回收，结果未知（进程可能在此之前崩溃）。 */
  | 'recycling'

/** 批次清单。 */
export interface BatchManifest {
  /** 清单格式版本。 */
  schemaVersion: 1
  /** 批次 id。 */
  batchId: string
  /** 创建时间。 */
  createdAt: number
  /** 当前阶段。 */
  status: BatchStatus
  /** 本批要处理的全部条目。**在第一次 rename 之前就写全**。 */
  entries: BatchManifestEntry[]
}

/** 清单文件名。 */
const MANIFEST = 'manifest.json'

/**
 * 批次目录路径。
 *
 * @param stateDir 安全区目录。
 * @param batchId 批次 id。
 * @returns 批次根目录。
 */
export function batchDirOf(stateDir: string, batchId: string): string {
  return join(stateDir, 'batches', batchId)
}

/**
 * 写清单（原子）。
 *
 * 必须在**第一次 rename 之前**调用 —— 否则崩溃时不知道批次里预期有什么。
 *
 * @param stateDir 安全区目录。
 * @param manifest 清单内容。
 */
export function writeManifest(stateDir: string, manifest: BatchManifest): void {
  const dir = batchDirOf(stateDir, manifest.batchId)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, MANIFEST)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

/**
 * 读清单。
 *
 * @param stateDir 安全区目录。
 * @param batchId 批次 id。
 * @returns 清单；不存在或损坏时 null。
 */
export function readManifest(stateDir: string, batchId: string): BatchManifest | null {
  const file = join(batchDirOf(stateDir, batchId), MANIFEST)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<BatchManifest> | null

    /*
     * ## 严格校验（2026-10-30 复审 SD-N06）
     *
     * 第一版只检查 `batchId` 是字符串、`entries` 是数组，然后直接当成
     * `BatchManifest` 返回。而 `recoverBatch` 会拿 `entry.id` 拼路径：
     *
     * ```
     * join(staged, entry.id)        // entry 是 null → TypeError，整个 Worker 中止
     * join(stateDir, 'items', id)   // id 是 '../..' → 恢复操作越界
     * ```
     *
     * manifest 是**磁盘数据**：可能被崩溃写坏、人工编辑、旧版本写坏。
     * 任何一项不合格就整体返回 null —— 调用方会保留目录，
     * 不推断"缺条目就删索引"。
     */
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    if (typeof parsed.batchId !== 'string' || parsed.batchId === '') return null
    // batchId 必须与请求的目录名一致，否则 manifest 与目录对不上。
    if (parsed.batchId !== batchId) return null
    // schemaVersion 必须为 1；未来有 v2 时应当显式迁移，而不是猜字段。
    if (parsed.schemaVersion !== 1) return null
    const statuses = new Set<string>(['staging', 'staged', 'recycling'])
    if (typeof parsed.status !== 'string' || !statuses.has(parsed.status)) return null
    if (!Number.isFinite(parsed.createdAt)) return null
    if (!Array.isArray(parsed.entries)) return null

    /*
     * 逐条校验。**一个坏条目就让整个 manifest 判为损坏** ——
     * 部分接受会让"批次里到底有什么"变得不确定，而恢复正是据此决定搬什么。
     */
    const seen = new Set<string>()
    const entries: BatchManifestEntry[] = []
    for (const raw of parsed.entries) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
      const e = raw as Partial<BatchManifestEntry>
      if (typeof e.id !== 'string' || e.id === '') return null
      // 与索引用同一套白名单（单一来源，避免两处规则漂移）。
      if (!isValidEntryId(e.id)) return null
      if (seen.has(e.id)) return null
      seen.add(e.id)
      if (typeof e.originalPath !== 'string') return null
      if (!Number.isFinite(e.bytes) || (e.bytes as number) < 0) return null
      entries.push({ id: e.id, originalPath: e.originalPath, bytes: e.bytes as number })
    }

    return {
      schemaVersion: 1,
      batchId: parsed.batchId,
      // 上面已用 Number.isFinite 校验过，这里断言收敛类型。
      createdAt: parsed.createdAt as number,
      status: parsed.status as BatchStatus,
      entries,
    }
  } catch {
    return null
  }
}

/**
 * 更新清单状态。
 *
 * @param stateDir 安全区目录。
 * @param batchId 批次 id。
 * @param status 新状态。
 * @returns 更新后的清单；原本不存在时 null。
 */
export function updateManifestStatus(stateDir: string, batchId: string, status: BatchStatus): BatchManifest | null {
  const manifest = readManifest(stateDir, batchId)
  if (manifest === null) return null
  const next: BatchManifest = { ...manifest, status }
  writeManifest(stateDir, next)
  return next
}

/**
 * 列出所有残留的批次 id。
 *
 * @param stateDir 安全区目录。
 * @returns 批次 id 列表。
 */
export function listBatchIds(stateDir: string): string[] {
  const root = join(stateDir, 'batches')
  if (!existsSync(root)) return []
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return []
  }
}

/** 一条条目的恢复结果。 */
export interface EntryRecovery {
  id: string
  /**
   * 内容最终在哪儿 / 发生了什么。
   *
   * ## 为什么 `recovery-failed` 必须与 `missing` 分开
   *
   * 2026-10-30 复审 P1-02：第一版把「搬不回去」也标成 `missing`，
   * 而调用方见到 `missing` 就把该 id 从索引里剔掉。于是出现最糟的组合：
   *
   *   - 内容**还在** `batches/` 里（没丢）；
   *   - 索引却被删了；
   *   - `safe_zone_restore` 报 `unknown id`，用户无从找回。
   *
   * 两者的语义完全不同：
   *
   *   - `missing`：两处都没有 → 内容真的没了，可以清索引；
   *   - `recovery-failed`：内容还在，只是这次没搬回来 → **必须保留索引**，
   *     下次再试。
   */
  outcome: 'left-in-place' | 'moved-back' | 'recovery-failed' | 'missing'
}

/** 一次批次恢复的结果。 */
export interface BatchRecovery {
  batchId: string
  entries: EntryRecovery[]
  /** 是否删掉了批次目录。 */
  batchRemoved: boolean
}

/**
 * 恢复一个残留批次：把搬走的内容**放回 items/**。
 *
 * ## 为什么不继续回收
 *
 * 崩溃说明当时的环境可能有问题（权限、磁盘、进程被杀）。此时"接着删"
 * 是替用户决定继续一个失败的操作；"放回去"则回到 untouched 状态，
 * 用户下次想清理时再重来。前者不可逆，后者可逆。
 *
 * ## 三种情况
 *
 * - 内容在 `items/<id>` → 没搬走，什么都不做；
 * - 内容在 `batches/<id>/items/<id>` → 搬回 `items/<id>`；
 * - 两处都无 → 内容真的没了，报告 missing（调用方据此清索引）。
 *
 * @param stateDir 安全区目录。
 * @param batchId 批次 id。
 * @returns 每条的结果。
 */
export function recoverBatch(stateDir: string, batchId: string): BatchRecovery {
  const manifest = readManifest(stateDir, batchId)
  const bDir = batchDirOf(stateDir, batchId)
  const staged = join(bDir, 'items')

  const results: EntryRecovery[] = []

  if (manifest === null) {
    /*
     * 没有清单：可能崩在写清单之前（那 items/ 里应该都还在），
     * 也可能清单本身损坏。保守做法是只报告，不动任何文件。
     */
    return { batchId, entries: [], batchRemoved: false }
  }

  for (const entry of manifest.entries) {
    const inItems = join(stateDir, 'items', entry.id)
    const inBatch = join(staged, entry.id)

    /*
     * 注意判的是**目录**，不是"存在"。
     *
     * `existsSync` 对同名文件也返回 true。若那里恰好被一个文件占住，旧代码
     * 会认为"内容已在原位"（`left-in-place`），于是既不搬回、也不报失败 ——
     * 而真正的用户内容还躺在 `batches/` 里。
     */
    if (isDirectory(inItems)) {
      results.push({ id: entry.id, outcome: 'left-in-place' })
      continue
    }
    if (existsSync(inBatch)) {
      try {
        mkdirSync(join(stateDir, 'items'), { recursive: true })
        renameSync(inBatch, inItems)
        results.push({ id: entry.id, outcome: 'moved-back' })
      } catch {
        /*
         * 搬不回去 —— 但内容**还在** `batches/` 里。
         *
         * 必须报 `recovery-failed` 而不是 `missing`：后者会让调用方清掉索引，
         * 于是内容在磁盘上、索引里却没有，用户再也恢复不出来。
         */
        results.push({ id: entry.id, outcome: 'recovery-failed' })
      }
      continue
    }
    // 两处都没有 —— 这才是真正的"内容不在了"。
    results.push({ id: entry.id, outcome: 'missing' })
  }

  /*
   * ## 只有**确认**批次里没有内容时才删（2026-11-01 审查 SD-01）
   *
   * 第一版是：
   *
   * ```
   * const leftovers = existsSync(staged) ? listDirSafe(staged) : []
   * if (leftovers.length === 0) rmSync(bDir, { recursive: true })
   * ```
   *
   * 而 `listDirSafe` 遇到**任何**读取错误都返回 `[]`。于是"读不出来"
   * 被当成了"里面是空的"，随后递归删除 —— 把唯一的用户副本删掉。
   *
   * **读取失败不是空目录的证明。** 读与删是不同系统调用，权限与瞬时错误
   * 可以不同：枚举遇到瞬时 EIO，删除却仍能成功。
   *
   * 现在用三态结果：`readDirState` 明确区分
   *   - `empty`：确实读到了、且是空的 → 可以删；
   *   - `nonempty`：有内容 → 不能删；
   *   - `error`：读失败 → **不确定，一律保留**。
   *
   * 另外：只有 recovery-failed 表示内容可能仍留在批次里；
   * `missing` 已确认两处都没有内容；若目录同时为空，可以回收批次目录。
   */
  const stagedState = readDirState(staged)
  // missing 也是已对账的确定归宿：两处都没有内容，空批次目录可以回收。
  // recovery-failed 则内容仍在 batches/，任何情况下都必须保留目录与索引。
  const allReconciled = results.every((r) => r.outcome !== 'recovery-failed')
  let batchRemoved = false

  if (stagedState.kind === 'empty' && allReconciled) {
    try {
      rmSync(bDir, { recursive: true, force: true })
      batchRemoved = true
    } catch {
      /* 删不掉就留着 */
    }
  }

  return { batchId, entries: results, batchRemoved }
}

/**
 * 读目录的三种结果。
 *
 * 为什么不是 `string[]`：调用方需要区分"空了"和"读不到"。
 * 前者可以删，后者必须保留 —— 把两者混成 `[]` 是 SD-01 的成因。
 */
export type DirState =
  | { kind: 'empty' }
  | { kind: 'nonempty'; names: string[] }
  | { kind: 'error'; reason: string }

/**
 * 读一个目录，明确区分空 / 非空 / 读失败。
 *
 * ## 为什么导出（2026-11-01 第二轮审查 RV-10）
 *
 * 第一版是私有的，于是"读失败怎么办"只能通过 `recoverBatch` 间接观察。
 * 而间接观察需要**注入 I/O 错误**，那在 ESM + 内置模块解构导入下极难做到：
 *
 * - patch CJS 的 `fs.readdirSync` **不会**影响 `import { readdirSync } from 'node:fs'`
 *   —— ESM 的绑定直接连到内置模块，实测命中数为 0；
 * - 用构建产物（`lib/batch-manifest.js`）走不通 —— tsdown 把它 bundle 进了
 *   hash chunk，没有独立入口（实测确认）。
 *
 * 结果第一轮的测试只能"导入失败就 SKIP"，然后一直算通过。
 *
 * 导出这个函数之后，三态语义可以直接测（见 `tests/manifest-read-error.test.ts`
 * 的第一组用例），不需要注入任何全局函数。
 *
 * @param dir 目录。
 * @returns 三态结果。
 */
export function readDirState(dir: string): DirState {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    /*
     * ENOENT：目录确实不存在 —— 那可以当作"没有内容"。
     * 其他错误（EACCES、EIO、EPERM…）是"不知道"，必须当非空处理。
     */
    if (code === 'ENOENT') return { kind: 'empty' }
    return { kind: 'error', reason: error instanceof Error ? error.message : String(error) }
  }
  return names.length === 0 ? { kind: 'empty' } : { kind: 'nonempty', names }
}


/**
 * 判断某个路径是否存在**且是目录**。
 *
 * `existsSync` 对同名文件也返回 true —— 而这里要判断的是"条目的内容目录
 * 是否已经就位"。用文件冒充会让恢复流程误以为内容在原位，实际还躺在批次目录里。
 *
 * @param p 路径。
 * @returns 是目录返回 true。
 */
function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * 恢复所有残留批次。
 *
 * @param stateDir 安全区目录。
 * @returns 每个批次的结果。
 */
export function recoverAllBatches(stateDir: string): BatchRecovery[] {
  return listBatchIds(stateDir).map((id) => recoverBatch(stateDir, id))
}
