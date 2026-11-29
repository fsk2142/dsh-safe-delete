import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { batchDirOf, listBatchIds, readManifest, writeManifest } from '../src/batch-manifest'
import { pruneNowForWorker, recoverResidualBatches as recoverEntries } from '../src/cleanup-run'
import { listSafeZone, moveToSafeZone } from '../src/store'
import { scratchDir } from './support/tmpdir'

const safeGate = {
  detectPermanentDeleteRisk: () => ({ status: 'safe' as const, risky: false }),
  assessQuota: () => ({ status: 'within' as const }),
}

/** Stage one expired entry. */
async function stageExpired(state: string, work: string): Promise<string> {
  mkdirSync(work, { recursive: true })
  const source = path.join(work, 'expired.txt')
  writeFileSync(source, 'DATA')
  const entry = await moveToSafeZone(state, source, { retentionDays: 1, now: 0 })
  return entry.id
}

describe('audit fix: cleanup persists its recycling state', () => {
  it('writes recycling before invoking the recycler', async () => {
    const root = scratchDir('dsd-recycling-state-')
    const state = path.join(root, 'state')
    const id = await stageExpired(state, path.join(root, 'work'))
    const statuses: Array<string | undefined> = []

    await pruneNowForWorker(
      state,
      10,
      (batchPath) => {
        const batchId = path.basename(path.dirname(batchPath))
        statuses.push(readManifest(state, batchId)?.status)
        rmSync(batchPath, { recursive: true, force: true })
        return { ok: true }
      },
      () => 1_000_000_000_000,
      'expired',
      safeGate,
    )

    expect(statuses).toEqual(['recycling'])
    expect((await listSafeZone(state)).map((entry) => entry.id)).not.toContain(id)
  })
})

describe('audit fix: reconciliation removes empty all-missing batches', () => {
  it('removes the batch directory and index entry after confirmed loss', async () => {
    const root = scratchDir('dsd-missing-batch-')
    const state = path.join(root, 'state')
    const id = await stageExpired(state, path.join(root, 'work'))
    rmSync(path.join(state, 'items', id), { recursive: true, force: true })
    const batchId = 'all-missing'
    writeManifest(state, {
      schemaVersion: 1,
      batchId,
      createdAt: 1,
      status: 'recycling',
      entries: [{ id, originalPath: 'C:\\gone.txt', bytes: 4 }],
    })

    await recoverEntries(state)

    expect(await listSafeZone(state)).toHaveLength(0)
    expect(listBatchIds(state)).toEqual([])
    expect(existsSync(batchDirOf(state, batchId))).toBe(false)
  })

  it('keeps the public recovery result consistent with directory removal', async () => {
    const root = scratchDir('dsd-missing-batch-result-')
    const state = path.join(root, 'state')
    const id = await stageExpired(state, path.join(root, 'work'))
    rmSync(path.join(state, 'items', id), { recursive: true, force: true })
    writeManifest(state, {
      schemaVersion: 1,
      batchId: 'missing-direct',
      createdAt: 1,
      status: 'staged',
      entries: [{ id, originalPath: 'C:\\gone.txt', bytes: 4 }],
    })

    const recovered = await recoverEntries(state)
    expect(recovered).toBe(1)
    expect(listBatchIds(state)).toEqual([])
  })
})
