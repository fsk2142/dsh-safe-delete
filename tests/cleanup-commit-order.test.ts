import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ failIndexWrite: false }))

vi.mock('../src/store', async () => {
  const actual = await vi.importActual<typeof import('../src/store')>('../src/store')
  return {
    ...actual,
    writeIndexFiltered: async () => {
      if (mocks.failIndexWrite) throw new Error('injected index commit failure')
    },
  }
})

import { readManifest, writeManifest } from '../src/batch-manifest'
import { pruneNowForWorker } from '../src/cleanup-run'
import { listSafeZone, moveToSafeZone } from '../src/store'
import { scratchDir } from './support/tmpdir'

const safeGate = {
  detectPermanentDeleteRisk: () => ({ status: 'safe' as const, risky: false }),
  assessQuota: () => ({ status: 'within' as const }),
}

describe('review Important 8: manifest outlives a failed index commit', () => {
  it('keeps the recycling manifest when the recycler succeeded but index commit fails', async () => {
    const root = scratchDir('dsd-cleanup-commit-order-')
    const state = path.join(root, 'state')
    const work = path.join(root, 'work')
    mkdirSync(work, { recursive: true })
    const source = path.join(work, 'expired.txt')
    writeFileSync(source, 'DATA')
    const entry = await moveToSafeZone(state, source, { retentionDays: 1, now: 0 })
    let batchId = ''
    mocks.failIndexWrite = true

    await expect(pruneNowForWorker(
      state,
      10,
      (batchPath) => {
        batchId = path.basename(path.dirname(batchPath))
        writeManifest(state, {
          schemaVersion: 1,
          batchId,
          createdAt: Date.now(),
          status: 'recycling',
          entries: [{ id: entry.id, originalPath: source, bytes: 4 }],
        })
        rmSync(batchPath, { recursive: true, force: true })
        return { ok: true }
      },
      () => 1_000_000_000_000,
      'expired',
      safeGate,
    )).rejects.toThrow(/injected index commit failure/)

    const manifest = readManifest(state, batchId)
    expect(manifest, 'successful recycle must retain its manifest until index commit succeeds').not.toBeNull()
    expect(manifest?.status).toBe('recycling')
    mocks.failIndexWrite = false
    expect(await listSafeZone(state)).toHaveLength(1)
  })
})
