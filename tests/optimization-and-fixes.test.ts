import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { deletePath, inspectLegacySafeZone } from '../src/delete-core'

const CLI = join(process.cwd(), 'bin', 'dsh-safe-delete.mjs')
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('v3.0.0 pure recycle-bin architecture & legacy migration', () => {
  it('routes deletions directly to the system recycler and keeps files untouched on recycler failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsd-recycle-only-'))
    tempDirs.push(root)
    const file = join(root, 'sample.txt')
    writeFileSync(file, 'hello', 'utf8')

    const failed = await deletePath(
      { path: file },
      {
        stateDir: join(root, '.state'),
        env: { home: root, workdir: root, dshHome: join(root, '.dsh') },
        confirmFileCount: 5000,
        confirmBytes: 2 * 1024 ** 3,
        now: () => Date.now(),
        permanentDeleteRisk: () => ({ status: 'safe', risky: false }),
        recycler: async () => ({ ok: false, recycled: 0, failedPaths: [file], reason: 'simulated recycle failure' }),
        requestApproval: async () => 'allowed-once',
      },
    )
    expect(failed.ok).toBe(false)
    expect(existsSync(file)).toBe(true)

    const recycledPaths: string[] = []
    const ok = await deletePath(
      { path: file },
      {
        stateDir: join(root, '.state'),
        env: { home: root, workdir: root, dshHome: join(root, '.dsh') },
        confirmFileCount: 5000,
        confirmBytes: 2 * 1024 ** 3,
        now: () => Date.now(),
        permanentDeleteRisk: () => ({ status: 'safe', risky: false }),
        recycler: async (paths) => {
          recycledPaths.push(...paths)
          return { ok: true, recycled: paths.length, succeededPaths: [...paths] }
        },
        requestApproval: async () => 'allowed-once',
      },
    )
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.kind).toBe('recycled')
    expect(recycledPaths).toEqual([file])
  })

  it('detects leftover v2.x safe-zone items directory and warns without deleting them', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsd-legacy-'))
    tempDirs.push(root)
    const stateDir = join(root, '.dsh-safe-delete')
    const itemsDir = join(stateDir, 'items')
    mkdirSync(itemsDir, { recursive: true })
    writeFileSync(join(itemsDir, 'old-entry-1'), 'recoverable', 'utf8')

    const info = inspectLegacySafeZone(stateDir)
    expect(info.exists).toBe(true)
    expect(info.itemCount).toBe(1)
    expect(info.itemsDir).toBe(itemsDir)
    expect(existsSync(join(itemsDir, 'old-entry-1'))).toBe(true)
  })

  it('stops CLI cordis.patch.yml list-form parsing at the next top-level section', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsd-cli-yaml-'))
    tempDirs.push(root)
    const profileDir = join(root, 'profiles', 'demo')
    mkdirSync(profileDir, { recursive: true })
    const wrongZone = join(root, 'other-section-zone')
    writeFileSync(
      join(profileDir, 'cordis.patch.yml'),
      [
        'plugins:',
        "  - id: 'dsh-safe-delete' # plugin entry",
        '    config:',
        '      confirmFileCount: 123',
        'settings:',
        `  stateDir: '${wrongZone.replace(/\\/g, '/')}'`,
        '  confirmFileCount: 9999',
        '',
      ].join('\n'),
      'utf8',
    )

    const out = execFileSync(process.execPath, [CLI, 'status'], {
      env: { ...process.env, DSH_HOME: root, DSH_PROFILE: 'demo' },
      encoding: 'utf8',
    })

    expect(out).toContain('destination: system recycle bin')
    expect(out).toContain('confirmFileCount: 123')
    expect(out).not.toContain('other-section-zone')
  })

  it('emits slim minified build with .d.ts only for public exports (. and ./tools)', () => {
    for (const publicDts of ['lib/index.d.ts', 'lib/tools.d.ts']) {
      expect(existsSync(publicDts), `missing public dts: ${publicDts}`).toBe(true)
    }
    for (const removed of [
      'lib/store.js',
      'lib/prune.js',
      'lib/cleanup-worker.js',
      'lib/cleanup-run.js',
      'lib/audit.d.ts',
      'lib/recycle.d.ts',
      'lib/delete-core.d.ts',
      'lib/describe.d.ts',
    ]) {
      expect(existsSync(removed), `unexpected removed artifact: ${removed}`).toBe(false)
    }
  })

  it('fails mutation-check-core.mjs when any anchor is skipped and uses pnpm exec', () => {
    const script = readFileSync('scripts/mutation-check-core.mjs', 'utf8')
    expect(script).toContain('skipped === 0')
    expect(script).toContain("execFileSync('pnpm', ['exec', 'vitest'")
    expect(script).not.toContain("execFileSync('npx'")
  })
})
