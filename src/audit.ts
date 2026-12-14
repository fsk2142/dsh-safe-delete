/**
 * 审计日志：把每次拦截、授权、删除、取回、清理都记下来。
 *
 * 为什么需要它：`safe_zone_list` 只回答"安全区里现在有什么"，回答不了
 * "昨天谁删了什么、当时为什么被拦"。出了问题要事后追查时，只有这份流水账能给答案。
 *
 * 格式：JSONL（一行一条），追加写。写入与有界轮转共用一把跨进程锁；
 * 读侧按行容错，并在返回前统一脱敏。
 */

import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

/** 事件类型。 */
export type AuditEvent =
  | 'delete'
  | 'restore'
  | 'prune'
  | 'block-shell'
  | 'block-write'
  | 'ask'
  | 'deny'

/** 一条审计记录。 */
export interface AuditRecord {
  at: string
  event: AuditEvent
  /** 相关路径。 */
  target?: string
  /** 工具名。 */
  tool?: string
  /** 补充说明（安全区 id、分类、原因等）。 */
  detail?: string
}

/** 日志文件路径。 */
export function journalPath(stateDir: string): string {
  return path.join(stateDir, 'journal.jsonl')
}

/** 当前日志的轮转阈值与保留归档数。单条超大记录可能短暂超过阈值。 */
const JOURNAL_MAX_BYTES = 1024 * 1024
const JOURNAL_ROTATIONS = 2
const JOURNAL_LOCK = 'journal.lock'
const JOURNAL_LOCK_ATTEMPTS = 200
const JOURNAL_LOCK_RETRY_MS = 5
const JOURNAL_LOCK_STALE_MS = 30_000
const SLEEP_INT32 = new Int32Array(new SharedArrayBuffer(4))
const LAST_BYTE_BUF = Buffer.allocUnsafe(1)
const AUDIT_SECRET_FAST_CHECK = /[=:@]|BEGIN|Bearer/i

interface JournalLockHolder {
  pid: number
  at: number
  token: string
}

/** 读取审计锁；旧版裸 token 或损坏内容无法证明 owner 状态，按不可恢复处理。 */
function readJournalLock(file: string): JournalLockHolder | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<JournalLockHolder>
    if (!Number.isFinite(parsed.pid) || !Number.isFinite(parsed.at) || typeof parsed.token !== 'string') return null
    return { pid: parsed.pid as number, at: parsed.at as number, token: parsed.token }
  } catch {
    return null
  }
}

/** 进程是否仍活着（EPERM 说明进程存在但无权发信号，绝不能误判为已死）。 */
function journalOwnerAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/** 获取审计写入锁；只在确认陈旧 owner 已死亡后按 token 校验恢复。 */
function acquireJournalLock(stateDir: string): (() => void) | null {
  mkdirSync(stateDir, { recursive: true })
  const file = path.join(stateDir, JOURNAL_LOCK)
  const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  let recovered = false
  for (let attempt = 0; attempt < JOURNAL_LOCK_ATTEMPTS; attempt += 1) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), token }), { encoding: 'utf8', flag: 'wx' })
      return () => {
        try {
          const holder = readJournalLock(file)
          if (holder?.token === token) unlinkSync(file)
        } catch {
          /* 锁释放失败不阻断主流程；保守地不删除可能属于别人的锁 */
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null
      if (!recovered) {
        const holder = readJournalLock(file)
        if (
          holder !== null &&
          Date.now() - holder.at > JOURNAL_LOCK_STALE_MS &&
          !journalOwnerAlive(holder.pid)
        ) {
          // 恢复前再次读取并核对 token，活锁或已重建锁永不删除。
          const current = readJournalLock(file)
          if (current?.token === holder.token) {
            try {
              unlinkSync(file)
              recovered = true
              continue
            } catch {
              return null
            }
          }
        }
      }
      if (attempt + 1 < JOURNAL_LOCK_ATTEMPTS) {
        Atomics.wait(SLEEP_INT32, 0, 0, JOURNAL_LOCK_RETRY_MS)
      }
    }
  }
  return null
}

/** 在写入锁内按固定归档数轮转；任何不确定错误都上抛并跳过本次审计。 */
function rotateJournalIfNeeded(file: string, incomingBytes: number): void {
  let size: number
  try {
    size = statSync(file).size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (size === 0 || size + incomingBytes <= JOURNAL_MAX_BYTES) return

  rmSync(`${file}.${JOURNAL_ROTATIONS}`, { force: true })
  for (let index = JOURNAL_ROTATIONS - 1; index >= 1; index -= 1) {
    try {
      renameSync(`${file}.${index}`, `${file}.${index + 1}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  renameSync(file, `${file}.1`)
}

/** 在写入锁内追加一个不超过阈值（或单行天然更大）的 JSONL 块。 */
function appendJournalChunk(file: string, lines: string[]): void {
  const body = `${lines.join('\n')}\n`
  const bodyBytes = Buffer.byteLength(body, 'utf8')
  const oversized = bodyBytes > JOURNAL_MAX_BYTES
  rotateJournalIfNeeded(file, bodyBytes)
  // 半行修复：锁内只检查一次，避免并发追加把两条记录拼到同一行。
  let needsLeadingNewline = false
  try {
    const size = statSync(file).size
    if (size > 0) {
      const fd = openSync(file, 'r')
      try {
        readSync(fd, LAST_BYTE_BUF, 0, 1, size - 1)
        needsLeadingNewline = LAST_BYTE_BUF[0] !== 0x0a
      } finally {
        closeSync(fd)
      }
    }
  } catch {
    needsLeadingNewline = false
  }
  appendFileSync(file, `${needsLeadingNewline ? '\n' : ''}${body}`, 'utf8')
  // 单行天然超过阈值时，写完后立即隔离到最新归档；current 保持不存在/受控。
  if (oversized) rotateJournalIfNeeded(file, 0)
}

/** 审计字段的统一凭据脱敏规则。 */
const AUDIT_SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // URL userinfo：保留主机与路径，只抹掉用户/密码部分。
  { pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, replacement: '$1[redacted]@' },
  // 私钥块可能跨行，先于单行规则处理。
  {
    pattern: /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
    replacement: '[redacted-private-key]',
  },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: 'Bearer [redacted]' },
  {
    pattern: /\b(authorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?[^\s,;"']+/gi,
    replacement: '$1[redacted]',
  },
  {
    pattern:
      /\b(password|passwd|pwd|token|access[_-]?token|refresh[_-]?token|api[_-]?key|account[_-]?key|access[_-]?key|shared[_-]?key|auth|sig|signature|secret|client[_-]?secret|credentials?)\b(["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&"']+)/gi,
    replacement: '$1$2[redacted]',
  },
]

/** 抹掉文本中可识别的凭据；普通路径与业务说明保持不变。 */
function redactAuditText(text: string): string {
  if (!AUDIT_SECRET_FAST_CHECK.test(text)) return text
  let out = text
  for (const { pattern, replacement } of AUDIT_SECRET_PATTERNS) out = out.replace(pattern, replacement)
  return out
}

/** 写入与读取共用同一脱敏入口；若无凭据命中则直接复用原对象，避免多余分配。 */
function redactAuditRecord<T extends Omit<AuditRecord, 'at'> & { at?: string }>(record: T): T {
  const target = typeof record.target === 'string' ? redactAuditText(record.target) : undefined
  const tool = typeof record.tool === 'string' ? redactAuditText(record.tool) : undefined
  const detail = typeof record.detail === 'string' ? redactAuditText(record.detail) : undefined
  if (target === record.target && tool === record.tool && detail === record.detail) return record
  return {
    ...record,
    ...(target === undefined ? { target: undefined } : { target }),
    ...(tool === undefined ? { tool: undefined } : { tool }),
    ...(detail === undefined ? { detail: undefined } : { detail }),
  }
}

/**
 * 追加一条审计记录。
 *
 * 刻意不抛错：审计写失败不该让一次删除失败 —— 那会让"记录"变成"功能"。
 */
export function appendAudit(stateDir: string, record: Omit<AuditRecord, 'at'> & { at?: string }): void {
  appendAuditBatch(stateDir, [record])
}

/**
 * 追加一批审计记录：**一次文件操作写多行**。
 *
 * ## 为什么需要它
 *
 * 批量删除 1000 个文件时，`appendAudit` 逐条调用要 728 ms —— 占总耗时的一半以上，
 * 比实际移动（347 ms）还贵。原因是单条实现为了处理「上次写入留下半行」这个边界，
 * 每条都做 `existsSync + statSync + openSync + readSync + closeSync + appendFileSync`
 * 六次系统调用。
 *
 * 那个边界**每批只需要检查一次**：批量内部不会产生半行。所以这里先修一次，再把
 * 所有行拼成一个字符串一次写入。
 *
 * ## 与单条版本的关系
 *
 * 输出格式完全一致（每行一个 JSON）。`appendAudit` 仍保留，用于零散的单条写入
 * （拦截、取回、清理等，一次只有一条）。
 *
 * @param stateDir 安全区目录。
 * @param records 要写入的记录（可含 `at`，否则用当前时间）。
 */
export function appendAuditBatch(
  stateDir: string,
  records: Array<Omit<AuditRecord, 'at'> & { at?: string }>,
): void {
  if (records.length === 0) return
  try {
    const file = journalPath(stateDir)
    const now = new Date().toISOString()
    const lines = records.map((r) => {
      const safe = redactAuditRecord(r)
      return JSON.stringify({ ...safe, at: r.at ?? now })
    })
    const release = acquireJournalLock(stateDir)
    if (release === null) return
    try {
      /*
       * 普通批次保持一次追加；超大批批按完整 JSONL 行拆块，每块单独轮转。
       * 这样 current 始终受 1 MiB 阈值约束，单批大小不再成为绕过上限的缺口。
       */
      let chunkLines: string[] = []
      let chunkBytes = 0
      for (const line of lines) {
        const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8')
        if (chunkLines.length > 0 && chunkBytes + lineBytes > JOURNAL_MAX_BYTES) {
          appendJournalChunk(file, chunkLines)
          chunkLines = []
          chunkBytes = 0
        }
        chunkLines.push(line)
        chunkBytes += lineBytes
      }
      if (chunkLines.length > 0) appendJournalChunk(file, chunkLines)
    } finally {
      release()
    }
  } catch {
    /* 审计失败不阻断主流程 */
  }
}

/**
 * 从文件尾部按块逆向读取最近 limit 条审计记录（最新的在前）。
 *
 * - 避免全量读取不断增长的 journal.jsonl；
 * - 先按原始 Buffer 拼接再统一 UTF-8 解码，防止多字节字符落在块边界被破坏为 U+FFFD；
 * - 末尾不完整半行静默跳过，空文件 / 不存在 / limit <= 0 返回空数组。
 */
export function readAudit(stateDir: string, limit = 20): AuditRecord[] {
  const wanted = Math.trunc(limit)
  if (!Number.isFinite(wanted) || wanted <= 0) return []

  const records: AuditRecord[] = []
  const current = journalPath(stateDir)
  for (let index = 0; index <= JOURNAL_ROTATIONS && records.length < wanted; index += 1) {
    const file = index === 0 ? current : `${current}.${index}`
    records.push(...readAuditFile(file, wanted - records.length))
  }
  return records
}

/** 从单个日志文件的尾部读取至多 wanted 条；文件缺失或不可读时返回空。 */
function readAuditFile(file: string, wanted: number): AuditRecord[] {
  let size: number
  try {
    size = statSync(file).size
  } catch {
    // 文件不存在（或不可 stat）：当作没有记录，与旧行为一致。
    return []
  }
  if (size === 0) return []

  let fd: number
  try {
    fd = openSync(file, 'r')
  } catch {
    return []
  }

  try {
    /*
     * 从末尾往前累积分块，直到攒够 `wanted` 个换行。块大小指数增长，避免
     * 长行时做 O(n²) 次读取。
     *
     * 累积的是 **Buffer**，不是字符串 —— 见上面「先拼字节、后解码」。
     */
    let chunk = Math.min(TAIL_CHUNK_BYTES, size)
    let start = size
    /** 已读到的分块（逆序追加，拼装前一次性 reverse，避免反复 unshift 搬移）。 */
    const parts: Buffer[] = []
    let newlines = 0

    for (;;) {
      const from = Math.max(0, start - chunk)
      const length = start - from
      const bytes = Buffer.allocUnsafe(length)
      const read = readSync(fd, bytes, 0, length, from)
      if (read === 0) break
      const slice = read === length ? bytes : bytes.subarray(0, read)
      parts.push(slice)
      newlines += countNewlineBytesInBuffer(slice)
      start = from

      // UTF-8 中 0x0A 永不出现在多字节续字节里；累计 > wanted 即可覆盖尾换行与首部半行。
      if (start === 0 || newlines > wanted) break
      chunk = Math.min(start, chunk * 2)
    }

    if (parts.length === 0) return []
    /* 只在拼好之后解码一次；单分块直接解码避免 Buffer.concat 冗余拷贝。 */
    const text =
      parts.length === 1 ? parts[0]!.toString('utf8') : Buffer.concat(parts.reverse()).toString('utf8')
    return parseTail(text, wanted, start > 0)
  } catch {
    return []
  } finally {
    try {
      closeSync(fd)
    } catch {
      /* 关闭失败不影响结果 */
    }
  }
}

/** 尾部读取的起始块大小（字节）。够装几十条正常审计记录。 */
const TAIL_CHUNK_BYTES = 16 * 1024

/**
 * 数已读字节里的换行数（不拼字符串、不分配数组）。
 *
 * @param parts 已读到的分块（末尾在前）。
 * @returns 换行字节总数。
 */
function countNewlineBytesInBuffer(part: Buffer): number {
  let count = 0
  for (let pos = part.indexOf(0x0a); pos !== -1; pos = part.indexOf(0x0a, pos + 1)) {
    count += 1
  }
  return count
}

/**
 * 从尾部文本里取最后 `wanted` 条合法记录（最新在前）。
 *
 * @param text 尾部原文（可能从某一行中间开始）。
 * @param wanted 想要多少条。
 * @param dropLeadingPartial 是否从文件中间切入（若是则丢弃首行半行）。
 */
function parseTail(text: string, wanted: number, dropLeadingPartial = false): AuditRecord[] {
  const lines = text.split('\n')
  const minIndex = dropLeadingPartial ? 1 : 0
  const records: AuditRecord[] = []
  for (let i = lines.length - 1; i >= minIndex && records.length < wanted; i -= 1) {
    const line = (lines[i] ?? '').trim()
    if (line === '') continue
    try {
      const parsed = JSON.parse(line) as unknown
      if (parsed !== null && typeof parsed === 'object') {
        const rec = parsed as Record<string, unknown>
        if (typeof rec.at === 'string' && typeof rec.event === 'string') {
          const clean: AuditRecord = {
            at: rec.at,
            event: rec.event as AuditEvent,
            ...(typeof rec.target === 'string' ? { target: rec.target } : {}),
            ...(typeof rec.tool === 'string' ? { tool: rec.tool } : {}),
            ...(typeof rec.detail === 'string' ? { detail: rec.detail } : {}),
          }
          records.push(redactAuditRecord(clean))
        }
      }
    } catch {
      /* 跳过损坏的行（半行、或进程被杀时写坏的结尾） */
    }
  }
  return records
}
