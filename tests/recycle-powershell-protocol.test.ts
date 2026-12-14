import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { buildRecycleManyScript, parseRecycleManyOutput } from '../src/recycle'

function quote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** Execute the production script with real PowerShell and return its result file. */
function runScript(listPath: string, resultPath: string): string {
  const command =
    `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ` +
    `$listPath = ${quote(listPath)}; $resultPath = ${quote(resultPath)}; ${buildRecycleManyScript()}`
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    timeout: 20_000,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  return readFileSync(resultPath, 'utf8')
}

describe.skipIf(process.platform !== 'win32')('review Minor 12: real PowerShell result-file protocol', () => {
  it('handles an empty list through a temp path containing a single quote', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'dsd-ps-protocol-'))
    try {
      const quoted = path.join(root, "temp's result")
      mkdirSync(quoted, { recursive: true })
      const list = path.join(quoted, 'paths.txt')
      const result = path.join(quoted, 'result.json')
      writeFileSync(list, '', 'utf8')

      const parsed = parseRecycleManyOutput(runScript(list, result))
      expect(parsed).toMatchObject({ ok: 0, fail: 0, errors: [], failedPaths: [], succeededPaths: [] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reports every missing path without invoking the shell delete API', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'dsd-ps-protocol-'))
    try {
      const list = path.join(root, 'paths.txt')
      const result = path.join(root, 'result.json')
      const missing = [path.join(root, "missing's one"), path.join(root, 'missing-two')]
      writeFileSync(list, missing.join('\n'), 'utf8')

      const parsed = parseRecycleManyOutput(runScript(list, result))
      expect(parsed).toMatchObject({ ok: 0, fail: 2, succeededPaths: [] })
      expect(parsed.failedPaths).toEqual(missing)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
