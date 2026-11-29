import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

const control = vi.hoisted(() => ({ source: '' }))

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
  }
})

import { normalize } from '../src/classify'
import { listSafeZone, moveToSafeZone } from '../src/store'
import { scratchDir } from './support/tmpdir'

const description = {
  exists: true,
  isDirectory: false,
  bytes: 4,
  fileCount: 1,
  topEntries: [],
  truncated: false,
  statsIncomplete: false,
}

describe('review Important 6: a normalized source has one cross-volume move owner', () => {
  it('waits for a live source claim before describe/copy/commit/source removal', async () => {
    const root = scratchDir('dsd-source-claim-')
    const state = path.join(root, 'state')
    const source = path.join(root, 'shared.txt')
    mkdirSync(state, { recursive: true })
    writeFileSync(source, 'DATA')
    control.source = source

    const key = createHash('sha256').update(normalize(source)).digest('hex')
    const claimDir = path.join(state, '.claims')
    const claim = path.join(claimDir, `source-${key}.lock`)
    mkdirSync(claimDir, { recursive: true })
    writeFileSync(claim, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'live-owner' }), 'utf8')

    let settled = false
    const moving = moveToSafeZone(state, source, { retentionDays: 1, crossVolumeCopy: true, description })
      .finally(() => { settled = true })
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(settled, 'a live source claim must block the entire move').toBe(false)
    expect(existsSync(source)).toBe(true)
    expect(await listSafeZone(state)).toHaveLength(0)

    const { rmSync } = await import('node:fs')
    rmSync(claim, { force: true })
    await moving

    expect(await listSafeZone(state)).toHaveLength(1)
    expect(existsSync(source)).toBe(false)
    control.source = ''
  }, 5000)
})
