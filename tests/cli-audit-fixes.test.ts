import { describe, expect, it } from 'vitest'

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { scratchDir } from './support/tmpdir'

const BIN = fileURLToPath(new URL('../bin/dsh-safe-delete.mjs', import.meta.url))

interface CliResult {
  status: number | null
  stdout: string
  stderr: string
}

function run(args: string[], home: string, extraEnv: Record<string, string> = {}): CliResult {
  const env: Record<string, string> = {
    ...process.env,
    DSH_HOME: home,
    DSH_PROFILE: 'audit-test',
    ...extraEnv,
  } as Record<string, string>
  const result = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env,
    timeout: 30_000,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

function writeConfig(home: string, values: Record<string, unknown>): void {
  const profile = join(home, 'profiles', 'audit-test')
  mkdirSync(profile, { recursive: true })
  const rows = Object.entries(values).map(([key, value]) => {
    const rendered = typeof value === 'string' ? `'${value.replace(/\\/g, '/').replace(/'/g, "''")}'` : String(value)
    return `      ${key}: ${rendered}`
  })
  writeFileSync(
    join(profile, 'cordis.patch.yml'),
    ['plugins:', '  - id: dsh-safe-delete', '    config:', ...rows].join('\n'),
  )
}

describe('CLI audit fixes: global state-dir parsing', () => {
  it.each([
    ['before subcommand, separate value', (state: string, target: string) => ['--state-dir', state, 'delete', target, '--preview']],
    ['before subcommand, equals value', (state: string, target: string) => [`--state-dir=${state}`, 'delete', target, '--preview']],
    ['after subcommand, separate value', (state: string, target: string) => ['delete', '--state-dir', state, target, '--preview']],
    ['after target, equals value', (state: string, target: string) => ['delete', target, `--state-dir=${state}`, '--preview']],
  ])('%s', async (_label, argsFor) => {
    const home = scratchDir('dsd-cli-global-')
    const state = join(home, 'safe zone')
    const target = join(home, 'target with spaces.txt')
    mkdirSync(state, { recursive: true })
    writeFileSync(target, 'preview me')
    writeConfig(home, { stateDir: join(home, 'configured-zone'), deleteDestination: 'safe-zone' })

    const result = run(argsFor(state, target), home)

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(`PREVIEW (nothing moved):\n${target}`)
    expect(result.stdout).not.toContain(`PREVIEW (nothing moved):\n${state}`)
    expect(existsSync(target)).toBe(true)
  })

  it('reports a missing --state-dir value instead of dispatching it as a path', () => {
    const home = scratchDir('dsd-cli-missing-state-')
    const result = run(['delete', '--state-dir'], home)
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/--state-dir.*value|value.*--state-dir/i)
  })
})

describe('CLI audit fixes: direct invocation identity', () => {
  it.runIf(process.platform !== 'win32')('runs when started through a POSIX symlink', () => {
    const link = join(scratchDir('dsd-cli-symlink-'), 'safe-delete')
    symlinkSync(BIN, link)
    const result = spawnSync(process.execPath, [link, '--help'], {
      encoding: 'utf8',
      timeout: 30_000,
    })

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toMatch(/usage/i)
  })

  it.runIf(process.platform === 'win32')('runs when Windows path casing differs', () => {
    const lowerDrive = BIN.replace(/^([A-Za-z]):/, (letter) => letter.toLowerCase())
    const result = spawnSync(process.execPath, [lowerDrive, '--help'], {
      encoding: 'utf8',
      timeout: 30_000,
    })

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toMatch(/usage/i)
  })
})

describe('CLI audit fixes: approval guidance', () => {
  it('does not send users to the slash command as an approval-capable dead end', () => {
    const home = scratchDir('dsd-cli-approval-')
    const target = join(home, 'needs-approval.txt')
    writeFileSync(target, 'xx')
    writeConfig(home, { confirmBytes: 1, deleteDestination: 'safe-zone' })

    const result = run(['delete', target], home)

    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/rejected|approval/i)
    expect(result.stderr).not.toContain('/safe-delete')
    expect(result.stderr).toMatch(/DSH.*tool.*approval|approval policy|configuration/i)
    expect(existsSync(target)).toBe(true)
  })

  it('documents the same approval boundary in help', () => {
    const result = run(['--help'], scratchDir('dsd-cli-help-'))
    expect(result.status).toBe(0)
    expect(result.stdout).not.toContain('/safe-delete')
    expect(result.stdout).toMatch(/DSH.*tool.*approval|approval policy|configuration/i)
  })
})

describe('CLI audit fixes: delete context dependencies', () => {
  it('loads the stable production recycle entry and builds a context without test doubles', async () => {
    /*
     * `lib/` 是构建产物，只有 `package.json#exports` 对外暴露的入口会生成 `.d.ts`
     * （见 `tsdown.config.ts` 的 dts 段），所以这里不能用静态 import 推断类型。
     *
     * host 只保留 `index` / `tools` 两个入口，`lib/recycle.js` 不再产出；
     * CLI 也改为从 `lib/tools.js`（re-export 全部对外符号）取依赖。
     */
    const recycle = (await import('../lib/tools.js' as string)) as {
      detectPermanentDeleteRisk?: unknown
    }
    expect(typeof recycle.detectPermanentDeleteRisk).toBe('function')

    const script = `
      import { pathToFileURL } from 'node:url'
      const bin = await import(${JSON.stringify(pathToFileURL(BIN).href)})
      const ctx = await bin.createCliDeleteContext({
        stateDir: 'C:/test-state',
        config: {
          confirmFileCount: 0,
          confirmBytes: 0,
          source: 'test',
          note: '',
        },
      })
      if (typeof ctx.permanentDeleteRisk !== 'function') throw new Error('production risk provider missing')
      const first = ctx.makeMeasureBounded()
      const second = ctx.makeMeasureBounded()
      if (typeof first !== 'function' || typeof second !== 'function' || first === second) {
        throw new Error('production measure factory missing')
      }
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(result.status, result.stderr).toBe(0)
  })

  it('uses the risk detector and creates a fresh bounded-measure factory per execution', () => {
    const script = `
      import { pathToFileURL } from 'node:url'
      const bin = await import(${JSON.stringify(pathToFileURL(BIN).href)})
      if (typeof bin.createCliDeleteContext !== 'function') throw new Error('missing createCliDeleteContext')
      let detections = 0
      let factories = 0
      const ctx = await bin.createCliDeleteContext({
        stateDir: 'C:/test-state',
        config: {
          confirmFileCount: 0,
          confirmBytes: 0,
          source: 'test',
          note: '',
        },
        detectRisk: () => {
          detections += 1
          return { status: 'safe', risky: false }
        },
        makeMeasure: () => {
          factories += 1
          return () => ({ kind: 'exact', bytes: 0 })
        },
      })
      const risk = ctx.permanentDeleteRisk()
      if (risk.status !== 'safe' || detections !== 1) throw new Error('risk detector was not wired')
      const first = ctx.makeMeasureBounded()
      const second = ctx.makeMeasureBounded()
      if (factories !== 2 || first === second) throw new Error('measure factory was not fresh')
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(result.status, result.stderr).toBe(0)
  })
})

