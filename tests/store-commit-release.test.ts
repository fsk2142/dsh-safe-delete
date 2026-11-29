import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

const control = vi.hoisted(() => ({ source: '', failIndexRelease: false }))

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...actual,
    renameSync: (from: string, to: string): void => {
      if (control.source !== '' && from === control.source && to.includes(`${path.sep}items${path.sep}`)) {
        throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
      }
      actual.renameSync(from, to)
    },
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      if (control.failIndexRelease && String(args[0]).endsWith('index.lock')) {
        throw Object.assign(new Error('EBUSY: simulated release failure'), { code: 'EBUSY' })
      }
      return (actual.rmSync as (...input: Parameters<typeof actual.rmSync>) => void)(...args)
    },
  }
})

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

describe('review Critical 1: a committed index must never be rolled back for a release failure', () => {
  it('keeps same-volume content in the safe zone when release fails after commit', async () => {
    const root = scratchDir('dsd-commit-release-same-')
    const state = path.join(root, 'state')
    const source = path.join(root, 'same.txt')
    mkdirSync(state, { recursive: true })
    writeFileSync(source, 'DATA')
    control.failIndexRelease = true

    await expect(moveToSafeZone(state, source, { retentionDays: 1, description })).rejects.toMatchObject({
      code: 'INDEX_LOCK_RELEASE_AFTER_COMMIT',
    })

    const entries = await listSafeZone(state)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.originalPath).toBe(source)
    expect(existsSync(path.join(state, 'items', entries[0]!.id, 'same.txt'))).toBe(true)
    expect(existsSync(source)).toBe(false)
    control.failIndexRelease = false
  })

  it('does not delete a cross-volume copy or its still-present source after commit', async () => {
    const root = scratchDir('dsd-commit-release-cross-')
    const state = path.join(root, 'state')
    const source = path.join(root, 'cross.txt')
    mkdirSync(state, { recursive: true })
    writeFileSync(source, 'DATA')
    control.source = source
    control.failIndexRelease = true

    await expect(
      moveToSafeZone(state, source, { retentionDays: 1, crossVolumeCopy: true, description }),
    ).rejects.toMatchObject({ code: 'INDEX_LOCK_RELEASE_AFTER_COMMIT' })

    const entries = await listSafeZone(state)
    expect(entries).toHaveLength(1)
    expect(readFileSync(path.join(state, 'items', entries[0]!.id, 'cross.txt'), 'utf8')).toBe('DATA')
    expect(readFileSync(source, 'utf8')).toBe('DATA')
    control.failIndexRelease = false
    control.source = ''
  })
})
