import { describe, expect, it } from 'vitest'

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { captureTargetSnapshot } from '../src/delete-core'
import { describeTarget } from '../src/describe'
import { createTools, type ToolDeps } from '../src/tools'
import type { DeleteExecutionSnapshot } from '../src/types'
import { scratchDir } from './support/tmpdir'

function fixture() {
  const root = scratchDir('dsd-batch-audit-')
  const work = join(root, 'work')
  const state = join(root, 'state')
  mkdirSync(work, { recursive: true })
  return {
    root,
    work,
    state,
    env: {
      home: join(root, 'home'),
      workdir: work,
      dshHome: join(root, 'home', '.dsh'),
      safeZoneDir: state,
      tmpdir: join(root, 'not-the-temp'),
    },
  }
}

function deps(base: ReturnType<typeof fixture>, over: Partial<ToolDeps> = {}): ToolDeps {
  return {
    stateDir: base.state,
    env: base.env,
    retentionDays: 1,
    confirmFileCount: 0,
    confirmBytes: 0,
    autoPrune: false,
    requestApproval: async () => 'allowed-once',
    ...over,
  }
}

function safeDelete(toolDeps: ToolDeps) {
  const tool = createTools(toolDeps).find((entry) => entry.name === 'safe_delete')
  if (tool === undefined) throw new Error('missing safe_delete')
  return tool
}

describe('deleteMany audit fixes', () => {
  it('reports the full listed batch count when aggregate-only approval is rejected', async () => {
    const base = fixture()
    const files = ['a.txt', 'b.txt', 'c.txt'].map((name) => {
      const file = join(base.work, name)
      writeFileSync(file, 'x')
      return file
    })
    const tool = safeDelete(deps(base, {
      confirmBytes: 2,
      requestApproval: async () => 'rejected',
    }))

    const result = await tool.execute({ paths: files })

    expect(result.ok).toBe(false)
    expect(result.error).toContain('batch delete of 3 item(s) was not approved')
    for (const file of files) expect(existsSync(file)).toBe(true)
  })

  it('rechecks identity immediately before safe-zone fallback and never moves a replacement', async () => {
    const base = fixture()
    const a = join(base.work, 'a.txt')
    const b = join(base.work, 'b.txt')
    writeFileSync(a, 'approved a')
    writeFileSync(b, 'approved b')
    const snapshot: DeleteExecutionSnapshot = {
      destination: 'recycle-bin',
      retentionDays: 1,
      confirmFileCount: 0,
      confirmBytes: 0,
      crossVolumeCopy: false,
      targets: [a, b].map((target) => captureTargetSnapshot(target, describeTarget(target))!),
      gateApproved: true,
      recycleRiskApproved: true,
    }
    const tool = safeDelete(deps(base, {
      destination: 'recycle-bin',
      permanentDeleteRisk: { status: 'safe', risky: false },
      executionSnapshot: () => snapshot,
      recyclerMany: (async () => {
        rmSync(a)
        rmSync(b)
        writeFileSync(b, 'replacement object')
        return {
          ok: false,
          reason: 'partial recycle failure',
          recycled: 1,
          succeededPaths: [a],
          failedPaths: [b],
        }
      }),
    }))

    const result = await tool.execute({ paths: [a, b] })

    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/changed|approval/i)
    expect(existsSync(a)).toBe(false)
    // v3 没有安全区可回落：替换对象必须原样留在原地。
    expect(readFileSync(b, 'utf8')).toBe('replacement object')
  })

  it.each([
    ['partial recycle', true],
    ['all-failed recycle', false],
  ])('protects fallback without an execution snapshot after %s', async (_label, partial) => {
    const base = fixture()
    const a = join(base.work, 'a.txt')
    const b = join(base.work, 'b.txt')
    writeFileSync(a, 'approved a')
    writeFileSync(b, 'approved b')
    const tool = safeDelete(deps(base, {
      destination: 'recycle-bin',
      permanentDeleteRisk: { status: 'safe', risky: false },
      recyclerMany: async () => {
        if (partial) rmSync(a)
        rmSync(b)
        writeFileSync(b, 'replacement object')
        return {
          ok: false,
          reason: 'recycle failure',
          recycled: partial ? 1 : 0,
          ...(partial ? { succeededPaths: [a] } : {}),
          failedPaths: partial ? [b] : [a, b],
        }
      },
    }))

    const result = await tool.execute({ paths: [a, b] })

    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/changed|identity|fallback/i)
    expect(readFileSync(b, 'utf8')).toBe('replacement object')
  })

  it('prints a missing path only once even when another item fails to recycle', async () => {
    const base = fixture()
    const recycled = join(base.work, 'recycled.txt')
    const fallback = join(base.work, 'fallback.txt')
    const missing = join(base.work, 'missing.txt')
    writeFileSync(recycled, 'x')
    writeFileSync(fallback, 'x')
    const tool = safeDelete(deps(base, {
      destination: 'recycle-bin',
      permanentDeleteRisk: { status: 'safe', risky: false },
      recyclerMany: () => {
        rmSync(recycled)
        return { ok: false, reason: 'partial recycle failure', recycled: 1, succeededPaths: [recycled], failedPaths: [fallback] }
      },
    }))

    const result = await tool.execute({ paths: [recycled, fallback, missing] })

    expect(result.text.split(missing).length - 1).toBe(1)
    expect(existsSync(recycled)).toBe(false)
    // v3 不回落到安全区：失败项原样留在磁盘上。
    expect(existsSync(fallback)).toBe(true)
  })

  it('reports only the successfully recycled entries as moved', async () => {
    const base = fixture()
    const files = [
      join(base.work, 'five.txt'),
      join(base.work, 'six.txt'),
      join(base.work, 'seven.txt'),
    ]
    writeFileSync(files[0]!, '12345')
    writeFileSync(files[1]!, '123456')
    writeFileSync(files[2]!, '1234567')
    const tool = safeDelete(deps(base, {
      destination: 'recycle-bin',
      permanentDeleteRisk: { status: 'safe', risky: false },
      recyclerMany: () => {
        rmSync(files[0]!)
        rmSync(files[1]!)
        return {
          ok: false,
          reason: 'one item was locked',
          recycled: 2,
          succeededPaths: [files[0]!, files[1]!],
          failedPaths: [files[2]!],
        }
      },
    }))

    const result = await tool.execute({ paths: files })

    expect(result.ok).toBe(false)
    expect(result.text).toContain('Moved 2 item(s)')
    expect(result.text).toContain('Failed to recycle 1 item(s)')
    expect(result.text).toContain(files[2]!)
    expect(existsSync(files[0]!)).toBe(false)
    expect(existsSync(files[2]!)).toBe(true)
  })
})
