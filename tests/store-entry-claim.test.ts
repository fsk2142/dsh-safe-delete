import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { destroyEntry, listSafeZone, moveToSafeZone, restoreFromSafeZone } from '../src/store'
import { scratchDir } from './support/tmpdir'

describe('review Important 7: restore and destroy are mutually exclusive per entry', () => {
  it('does not let restore race a slow recycler for the same entry', async () => {
    const root = scratchDir('dsd-entry-claim-')
    const state = path.join(root, 'state')
    const work = path.join(root, 'work')
    const bin = path.join(root, 'bin')
    mkdirSync(work, { recursive: true })
    mkdirSync(bin, { recursive: true })
    const source = path.join(work, 'entry.txt')
    writeFileSync(source, 'DATA')
    const entry = await moveToSafeZone(state, source, { retentionDays: 1 })

    let releaseRecycler!: () => void
    let recyclerStarted!: () => void
    const started = new Promise<void>((resolve) => { recyclerStarted = resolve })
    const gate = new Promise<void>((resolve) => { releaseRecycler = resolve })
    const destroying = destroyEntry(state, entry.id, {
      recycler: async (dir: string) => {
        recyclerStarted()
        await gate
        rmSync(dir, { recursive: true, force: true })
        return { ok: true }
      },
    } as never)
    await started

    let restoreSettled = false
    const restoring = restoreFromSafeZone(state, entry.id).finally(() => { restoreSettled = true })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(restoreSettled, 'restore must wait for the entry claim').toBe(false)

    releaseRecycler()
    await expect(destroying).resolves.toMatchObject({ ok: true, via: 'recycle' })
    await expect(restoring).rejects.toThrow(/unknown safe-zone id|being cleaned|busy/i)
    expect(await listSafeZone(state)).toHaveLength(0)
  }, 5000)
})
