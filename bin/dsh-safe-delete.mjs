#!/usr/bin/env node
/**
 * dsh-safe-delete CLI（纯回收站架构）。
 *
 * 子命令：
 * - `delete <path> [--preview]`：移入系统回收站（需要交互审批时拒绝）
 * - `status`：显示回收站可用性、策略风险与配置阈值
 * - `check`：只读环境与配置自检
 * - `journal [n]`：查看最近审计日志
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const USAGE = `dsh-safe-delete — move deletions into the system recycle bin

Usage:
  dsh-safe-delete delete <path> [--preview]   Move a file or directory to the system recycle bin
  dsh-safe-delete status                      Show recycle-bin availability, policy risk, and thresholds
  dsh-safe-delete check                       Read-only composition health check
  dsh-safe-delete journal [n]                 Audit trail, newest first

Notes:
  delete refuses anything that needs interactive approval: a terminal has no
  approval channel. Use the DSH safe_delete tool inside a session for approval cards.
`

function dshHome() {
  const env = process.env.DSH_HOME
  return env !== undefined && env !== '' ? path.resolve(env) : path.join(os.homedir(), '.dsh')
}

function defaultStateDir() {
  return path.join(dshHome(), '.dsh-safe-delete')
}

function stripTrailingComment(text) {
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== null) {
      if (ch === quote && text[i - 1] !== '\\') quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '#') {
      const prev = i === 0 ? '' : text[i - 1]
      if (i === 0 || /\s/.test(prev)) return text.slice(0, i)
    }
  }
  return text
}

function sliceIndentedBlock(lines, start) {
  const baseIndent = lines[start].length - lines[start].trimStart().length
  const out = [lines[start]]
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      out.push(line)
      continue
    }
    const indent = line.length - line.trimStart().length
    if (indent <= baseIndent) break
    out.push(line)
  }
  return out.join('\n')
}

function extractPluginBlock(text, name) {
  const lines = text.split(/\r?\n/)
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const listRe = new RegExp(`^\\s*-\\s*id:\\s*(?:['"]?)${escaped}(?:['"]?)\\s*(?:#.*)?$`)
  const listStart = lines.findIndex((line) => listRe.test(line))
  if (listStart !== -1) return sliceIndentedBlock(lines, listStart)

  const keyRe = new RegExp(`^\\s+(?:['"]?)${escaped}(?:['"]?):\\s*(?:#.*)?$`)
  const keyStart = lines.findIndex((line) => keyRe.test(line))
  if (keyStart !== -1) return sliceIndentedBlock(lines, keyStart)

  return null
}

function readConfigDefaults() {
  const fallback = {
    confirmFileCount: 5000,
    confirmBytes: 2 * 1024 ** 3,
    stateDir: undefined,
    source: 'default',
    note: 'built-in defaults — DSH settings not read (run /safe-delete config inside DSH for live values)',
  }
  try {
    const profile = process.env.DSH_PROFILE
    if (profile === undefined || profile === '') return fallback
    const patchFile = path.join(dshHome(), 'profiles', profile, 'cordis.patch.yml')
    if (!fs.existsSync(patchFile)) return fallback

    const text = fs.readFileSync(patchFile, 'utf8')
    const block = extractPluginBlock(text, 'dsh-safe-delete')
    if (block === null) return fallback

    const pick = (key, fallbackValue) => {
      const m = new RegExp(`^\\s+${key}:\\s*(.+?)\\s*$`, 'm').exec(block)
      if (m === null) return fallbackValue
      const raw = stripTrailingComment(m[1]).trim()
      const n = Number(raw)
      return Number.isFinite(n) && n >= 0 ? n : fallbackValue
    }
    const pickString = (key, fallbackValue) => {
      const m = new RegExp(`^\\s+${key}:\\s*(.+?)\\s*$`, 'm').exec(block)
      if (m === null) return fallbackValue
      let raw = stripTrailingComment(m[1].trim()).trim()
      const quoted =
        (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) ||
        (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2)
      if (quoted) raw = raw.slice(1, -1)
      return raw === '' ? fallbackValue : raw
    }

    return {
      confirmFileCount: pick('confirmFileCount', fallback.confirmFileCount),
      confirmBytes: pick('confirmBytes', fallback.confirmBytes),
      stateDir: pickString('stateDir', undefined),
      source: 'file',
      note: `read from ${patchFile}`,
    }
  } catch {
    return fallback
  }
}

export async function createCliDeleteContext(options) {
  const { createSharedMeasure, detectPermanentDeleteRisk } = await import('../lib/tools.js')
  if (typeof detectPermanentDeleteRisk !== 'function') {
    throw new Error('lib/tools.js does not export detectPermanentDeleteRisk; rebuild dsh-safe-delete')
  }
  const cfg = options.config
  const home = options.home ?? os.homedir()
  const workdir = options.workdir ?? process.cwd()
  const dshRoot = options.dshHome ?? dshHome()
  const detectRisk = options.detectRisk ?? detectPermanentDeleteRisk
  const makeMeasure = options.makeMeasure ?? createSharedMeasure
  return {
    stateDir: options.stateDir,
    env: { home, workdir, dshHome: dshRoot, safeZoneDir: options.stateDir },
    confirmFileCount: cfg.confirmFileCount,
    confirmBytes: cfg.confirmBytes,
    permanentDeleteRisk: () => detectRisk(),
    makeMeasureBounded: () => makeMeasure(),
    requestApproval: async () => 'unavailable',
    now: options.now ?? (() => Date.now()),
  }
}

function parseGlobalArgs(argv) {
  const rest = []
  let stateDirOverride
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--state-dir') {
      const value = argv[i + 1]
      if (typeof value !== 'string' || value === '' || value.startsWith('--')) {
        throw new Error('--state-dir requires a non-empty path value')
      }
      stateDirOverride = path.resolve(value)
      i += 1
      continue
    }
    if (arg.startsWith('--state-dir=')) {
      const value = arg.slice('--state-dir='.length)
      if (value === '') throw new Error('--state-dir requires a non-empty path value')
      stateDirOverride = path.resolve(value)
      continue
    }
    rest.push(arg)
  }
  return { rest, stateDirOverride }
}

async function main(argv) {
  let parsed
  try {
    parsed = parseGlobalArgs(argv)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}
`)
    return 2
  }

  const [command, ...rest] = parsed.rest
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(USAGE)
    return 0
  }

  if (command === '--version' || command === '-v') {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      process.stdout.write(`${pkg.version ?? 'unknown'}\n`)
    } catch {
      process.stdout.write('unknown\n')
    }
    return 0
  }

  if (command === 'check') {
    const { checkComposition } = await import('../lib/tools.js')
    process.stdout.write(`${checkComposition({ home: os.homedir(), workdir: process.cwd(), dshHome: dshHome() })}\n`)
    return 0
  }

  const cfg = command === 'journal' && parsed.stateDirOverride !== undefined ? null : readConfigDefaults()
  const stateDir =
    parsed.stateDirOverride !== undefined
      ? parsed.stateDirOverride
      : cfg?.stateDir !== undefined
        ? path.resolve(cfg.stateDir)
        : defaultStateDir()

  if (command === 'status') {
    const { canRecycle, detectPermanentDeleteRisk, humanBytes, inspectLegacySafeZone, journalPath, recycleIsTripped } =
      await import('../lib/tools.js')
    const perm = detectPermanentDeleteRisk()
    const legacy = inspectLegacySafeZone(stateDir)
    process.stdout.write(
      [
        'destination: system recycle bin',
        `platform recycler: ${canRecycle() ? 'available' : 'unavailable'} (${process.platform})`,
        `permanent-delete policy: ${perm.status}${perm.reason === undefined ? '' : ` (${perm.reason})`}`,
        `recycle breaker: ${recycleIsTripped() ? 'tripped' : 'closed'}`,
        `confirmFileCount: ${cfg.confirmFileCount} (${cfg.note})`,
        `confirmBytes: ${humanBytes(cfg.confirmBytes)}`,
        `audit journal: ${journalPath(stateDir)}`,
        ...(legacy.exists ? [`WARNING: legacy v2.x safe-zone data still exists at ${legacy.itemsDir} (${legacy.itemCount} item(s)) — inspect and recover or remove manually.`] : []),
        '',
      ].join('\n'),
    )
    return 0
  }

  if (command === 'journal') {
    const { readAudit } = await import('../lib/tools.js')
    const limit = rest[0] === undefined ? 20 : Number(rest[0])
    const records = readAudit(stateDir, Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20)
    if (records.length === 0) {
      process.stdout.write('audit journal is empty\n')
      return 0
    }
    for (const r of records) {
      process.stdout.write(`${r.at} [${r.event}]${r.target ? ` ${r.target}` : ''}${r.detail ? ` — ${r.detail}` : ''}\n`)
    }
    return 0
  }

  if (command === 'delete') {
    let preview = false
    let target
    let afterDashDash = false
    for (const arg of rest) {
      if (!afterDashDash && arg === '--') {
        afterDashDash = true
        continue
      }
      if (!afterDashDash && arg === '--preview') {
        preview = true
        continue
      }
      if (!afterDashDash && arg.startsWith('-')) {
        process.stderr.write(`Unknown option for delete: ${arg}\nUsage: dsh-safe-delete delete <path> [--preview]\n`)
        return 2
      }
      if (target === undefined) target = arg
    }
    if (target === undefined || target === '') {
      process.stderr.write('Usage: dsh-safe-delete delete <path> [--preview]\n')
      return 2
    }
    const { deletePath, describePreview, describeRecycled } = await import('../lib/tools.js')
    const ctx = await createCliDeleteContext({ stateDir, config: cfg })
    const result = await deletePath({ path: target, preview }, ctx)
    if (!result.ok) {
      process.stderr.write(`${result.error}\n`)
      return 1
    }
    if (result.kind === 'preview') {
      process.stdout.write(`${describePreview(result)}\n`)
      return 0
    }
    process.stdout.write(`${describeRecycled(result)}\n`)
    return 0
  }

  process.stderr.write(`Unknown command: ${command}\n\n${USAGE}`)
  return 2
}

function resolveEntryRealpath(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

const isEntry =
  process.argv[1] !== undefined &&
  resolveEntryRealpath(process.argv[1]) === resolveEntryRealpath(fileURLToPath(import.meta.url))
if (isEntry) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    },
  )
}
