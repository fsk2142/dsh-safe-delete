import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SOURCE = join(process.cwd(), 'scripts', 'gate.mjs')
let root: string
let commandLog: string
let head: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsd-gate-'))
  commandLog = join(root, 'commands.jsonl')
  cpSync(SOURCE, join(root, 'gate.mjs'))
  mkdirSync(join(root, 'scripts'))
  for (const name of [
    'privacy-audit.mjs',
    'check-docs.mjs',
    'find-dead-code.mjs',
    'verify-settings-contract.mjs',
    'mutation-check-core.mjs',
    'verify-client-render.mjs',
  ]) {
    writeFileSync(join(root, 'scripts', name), 'process.exit(0)\n')
  }

  const bin = join(root, 'bin')
  mkdirSync(bin)
  const shim = `
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.COMMAND_LOG, JSON.stringify(args) + '\\n')
if (process.env.REPORT_STATE_LOG && args[0] === 'typecheck') {
  fs.writeFileSync(process.env.REPORT_STATE_LOG, String(fs.existsSync('gate-report.json')))
}
`
  writeFileSync(join(bin, 'command.cjs'), shim)
  for (const name of ['pnpm', 'npx']) {
    writeFileSync(join(bin, name), `#!/usr/bin/env node\nrequire('./command.cjs')\n`, { mode: 0o755 })
    writeFileSync(join(bin, `${name}.cmd`), `@"${process.execPath}" "%~dp0command.cjs" %*\r\n`)
  }

  writeFileSync(join(root, '.gitignore'), 'gate-report.json\ncommands.jsonl\nreport-at-start.txt\nbin/\n')
  execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: root })
  execFileSync('git', ['config', 'user.email', 'gate-test@localhost'], { cwd: root })
  execFileSync('git', ['config', 'user.name', 'Gate Test'], { cwd: root })
  execFileSync('git', ['add', '.'], { cwd: root })
  execFileSync('git', ['commit', '--quiet', '-m', 'gate fixture'], { cwd: root })
  head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function gateEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const bin = join(root, 'bin')
  return {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    COMMAND_LOG: commandLog,
    ...extra,
  }
}

function runGate(extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, [join(root, 'gate.mjs')], {
    cwd: root,
    env: gateEnvironment(extra),
    encoding: 'utf8',
    timeout: 30_000,
  })
}

function runGateProbe(probe: string) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: root,
    env: gateEnvironment(),
    encoding: 'utf8',
    timeout: 30_000,
  })
}

function patchReport(mode: 'missing' | 'stale-sha' | 'stale-platform' | 'dirty' | 'not-ok'): string {
  const gateUrl = pathToFileURL(join(root, 'gate.mjs')).href
  return `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const original = fs.writeFileSync
const mode = ${JSON.stringify(mode)}
fs.writeFileSync = function(path, data, ...rest) {
  if (String(path).endsWith('gate-report.json')) {
    if (mode === 'missing') return
    const report = JSON.parse(String(data))
    if (mode === 'stale-sha') report.sha = 'stale-sha'
    if (mode === 'stale-platform') report.platform = 'stale-platform'
    if (mode === 'dirty') report.dirty = true
    if (mode === 'not-ok') report.ok = false
    return original(path, JSON.stringify(report), ...rest)
  }
  return original(path, data, ...rest)
}
syncBuiltinESMExports()
await import(${JSON.stringify(gateUrl)})
`
}

describe('gate uses installed tools and records platform skips', () => {
  it('runs TypeScript probes through the local pnpm binary instead of npx', () => {
    const result = runGate()
    const output = `${result.stdout}\n${result.stderr}`

    expect(result.status, output).toBe(0)
    const commands = readFileSync(commandLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[])
    expect(commands).toContainEqual(['exec', 'tsx', 'scripts/verify-interception.ts'])
    expect(commands).toContainEqual(['exec', 'tsx', 'scripts/adversarial-probe.ts'])
    expect(commands).toContainEqual(['exec', 'tsx', 'scripts/false-positive-probe.ts'])
    expect(commands.some((args) => args[0] === 'tsx')).toBe(false)
    const report = JSON.parse(readFileSync(join(root, 'gate-report.json'), 'utf8')) as Record<string, unknown>
    expect(report).toMatchObject({
      sha: head,
      platform: process.platform,
      dirty: false,
      ok: true,
      runId: expect.any(String),
    })
  })

  it('removes a stale report before the first check starts', () => {
    writeFileSync(join(root, 'gate-report.json'), JSON.stringify({ stale: true }))
    const stateLog = join(root, 'report-at-start.txt')

    const result = runGate({ REPORT_STATE_LOG: stateLog })
    const output = `${result.stdout}\n${result.stderr}`

    expect(result.status, output).toBe(0)
    expect(readFileSync(stateLog, 'utf8')).toBe('false')
    const report = JSON.parse(readFileSync(join(root, 'gate-report.json'), 'utf8')) as Record<string, unknown>
    expect(report.stale).toBeUndefined()
    expect(report.runId).toEqual(expect.any(String))
  })

  it.each(['missing', 'stale-sha', 'stale-platform', 'dirty', 'not-ok'] as const)(
    'fails when the final report is %s',
    (mode) => {
      const result = runGateProbe(patchReport(mode))
      const output = `${result.stdout}\n${result.stderr}`

      expect(result.status, output).not.toBe(0)
      expect(output).toMatch(/gate-report.*校验|校验.*gate-report|报告.*校验/i)
    },
  )

  it('serializes skipped status and reason into the gate report on unsupported platforms', () => {
    const gateUrl = pathToFileURL(join(root, 'gate.mjs')).href
    const probe = `
Object.defineProperty(process, 'platform', { value: 'linux' })
await import(${JSON.stringify(gateUrl)})
`
    const bin = join(root, 'bin')
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
        COMMAND_LOG: commandLog,
      },
      encoding: 'utf8',
      timeout: 30_000,
    })
    const output = `${result.stdout}\n${result.stderr}`

    // Windows 上模拟 linux 会让 .cmd 探针失败；这里只验证报告仍完整生成。
    expect(existsSync(join(root, 'gate-report.json')), output).toBe(true)
    const report = JSON.parse(readFileSync(join(root, 'gate-report.json'), 'utf8')) as {
      ok: boolean
      checks: Array<{ name: string; ok: boolean; skipped?: boolean; reason?: string }>
    }
    const recycle = report.checks.find((check) => check.name.includes('回收站端到端'))
    expect(recycle, output).toMatchObject({ ok: true, skipped: true })
    expect(recycle?.reason).toContain('win32')
    expect(recycle?.reason).toContain('linux')
  })
})
