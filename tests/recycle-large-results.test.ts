import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const control = vi.hoisted(() => ({
  tempRoot: '',
  maxBuffer: 0,
  resultPath: '',
}))

vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os')
  return { ...actual, tmpdir: () => control.tempRoot || actual.tmpdir() }
})

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...actual,
    execFile: (
      _command: string,
      args: string[],
      options: { maxBuffer?: number },
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      control.maxBuffer = options.maxBuffer ?? 0
      const command = String(args[3])
      const match = /\$resultPath = '((?:''|[^'])*)'/.exec(command)
      const resultPath = match?.[1]?.replace(/''/g, "'")
      if (resultPath === undefined) throw new Error('resultPath was not safely injected into PowerShell')
      control.resultPath = resultPath
      const errors = Array.from({ length: 9000 }, (_, index) => ({
        path: `C:\\missing\\file-${index}.txt`,
        message: 'x'.repeat(1200),
      }))
      fs.writeFileSync(resultPath, JSON.stringify({ ok: 1, fail: errors.length, moved: ['C:\\moved.txt'], errors }), 'utf8')
      callback(null, '', '')
    },
  }
})

import { recycleManyToSystemBin, resetRecycleBreaker } from '../src/recycle'

const roots: string[] = []

describe('audit fix: batch recycle results do not depend on stdout maxBuffer', () => {
  beforeEach(() => {
    resetRecycleBreaker()
    control.maxBuffer = 0
    control.resultPath = ''
  })

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it.runIf(process.platform === 'win32')('reads a large result file from a single-quoted temp path', async () => {
    const base = mkdtempSync(path.join(tmpdir(), 'dsd-recycle-result-'))
    roots.push(base)
    const quoted = path.join(base, "temp's result")
    mkdirSync(quoted, { recursive: true })
    control.tempRoot = quoted

    const outcome = await recycleManyToSystemBin([path.join(quoted, "missing's file")])

    expect(outcome.ok, outcome.ok ? '' : outcome.reason).toBe(true)
    expect(outcome.recycled).toBe(1)
    expect(outcome.failed).toHaveLength(9000)
    expect(outcome.failedPaths).toHaveLength(9000)
    expect(outcome.failedPaths?.[0]).toBe('C:\\missing\\file-0.txt')
    expect(control.resultPath.startsWith(quoted)).toBe(true)
    expect(control.maxBuffer).toBeLessThanOrEqual(64 * 1024)
  })
})
