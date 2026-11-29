import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it, vi } from 'vitest'
import ts from 'typescript'

const control = vi.hoisted(() => ({
  source: '',
  startedPath: '',
  donePath: '',
  shortFinishedDuringCopy: false,
}))

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...actual,
    renameSync: (from: string, to: string): void => {
      if (from === control.source && to.includes(`${path.sep}items${path.sep}`)) {
        throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
      }
      actual.renameSync(from, to)
    },
    cpSync: (...args: Parameters<typeof actual.cpSync>) => {
      if (args[0] !== control.source) return (actual.cpSync as (...input: Parameters<typeof actual.cpSync>) => void)(...args)
      actual.writeFileSync(control.startedPath, 'copying')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800)
      control.shortFinishedDuringCopy = actual.existsSync(control.donePath)
      return (actual.cpSync as (...input: Parameters<typeof actual.cpSync>) => void)(...args)
    },
  }
})

import { listSafeZone, moveToSafeZone, writeIndexFiltered } from '../src/store'
import { scratchDir } from './support/tmpdir'

/** Run a short index commit from a real child process while the parent copies. */
function runShortIndexCommit(state: string, startedPath: string, donePath: string): Promise<void> {
  const source = readFileSync('src/index-lock.ts', 'utf8')
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
  }).outputText
  const lockModule = path.join(state, 'index-lock-under-test.mjs')
  writeFileSync(lockModule, compiled, 'utf8')
  const script = `
    const { existsSync, writeFileSync } = await import('node:fs');
    const { withIndexLock } = await import(${JSON.stringify(pathToFileURL(lockModule).href)});
    while (!existsSync(${JSON.stringify(startedPath)})) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await withIndexLock(${JSON.stringify(state)}, async () => {
      writeFileSync(${JSON.stringify(donePath)}, 'done', 'utf8');
    });
  `
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore', windowsHide: true })
    child.once('error', reject)
    child.once('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`short index child exited with ${String(code)}`))
    })
  })
}

describe('audit fix: expensive staging does not hold the index lock', () => {
  it('allows a short cross-process index commit during a slow copy', async () => {
    const root = scratchDir('dsd-lock-scope-')
    const state = path.join(root, 'state')
    const source = path.join(root, 'slow.bin')
    mkdirSync(state, { recursive: true })
    writeFileSync(source, Buffer.alloc(1024, 0x41))
    control.source = source
    control.startedPath = path.join(root, 'copy-started')
    control.donePath = path.join(root, 'short-done')
    control.shortFinishedDuringCopy = false

    const shortCommit = runShortIndexCommit(state, control.startedPath, control.donePath)
    const moving = moveToSafeZone(state, source, {
      retentionDays: 1,
      crossVolumeCopy: true,
      description: {
        exists: true,
        isDirectory: false,
        bytes: 1024,
        fileCount: 1,
        topEntries: [],
        truncated: false,
        statsIncomplete: false,
      },
    })
    const deadline = Date.now() + 3000
    while (!existsSync(control.startedPath) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(existsSync(control.startedPath), 'copy barrier must be reached').toBe(true)

    await Promise.all([shortCommit, moving])

    expect(control.shortFinishedDuringCopy, 'short index commit must finish before the slow copy releases').toBe(true)
    expect(await listSafeZone(state)).toHaveLength(1)
    await writeIndexFiltered(state, (entry) => entry.originalPath === source)
  }, 10_000)
})
