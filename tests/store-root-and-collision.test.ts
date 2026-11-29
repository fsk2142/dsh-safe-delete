import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  isStrictlyUnder,
  listSafeZone,
  moveManyToSafeZone,
  moveToSafeZone,
} from '../src/store'
import { scratchDir } from './support/tmpdir'

const missingDescription = {
  exists: false,
  isDirectory: true,
  bytes: 0,
  fileCount: 0,
  topEntries: [],
  truncated: false,
  statsIncomplete: false,
}

describe('audit fix: filesystem roots retain their separator boundary', () => {
  it.runIf(process.platform === 'win32')('handles a Windows drive root', async () => {
    const root = path.parse(process.cwd()).root
    const state = path.join(root, 'dsd-root-self-protection')
    expect(isStrictlyUnder(path.join(root, 'child'), root)).toBe(true)
    expect(isStrictlyUnder(root, root)).toBe(false)

    await expect(
      moveToSafeZone(state, root, { retentionDays: 1, description: missingDescription }),
    ).rejects.toThrow(/safe zone itself/i)
  })

  it.runIf(process.platform !== 'win32')('handles the POSIX root', async () => {
    const state = '/tmp/dsd-root-self-protection'
    expect(isStrictlyUnder('/child', '/')).toBe(true)
    expect(isStrictlyUnder('/', '/')).toBe(false)

    await expect(
      moveToSafeZone(state, '/', { retentionDays: 1, description: missingDescription }),
    ).rejects.toThrow(/safe zone itself/i)
  })
})

describe('audit fix: batch staging retries deterministic id collisions', () => {
  it('retries a bounded number of times and preserves the colliding entry', async () => {
    const root = scratchDir('dsd-batch-collision-')
    const state = path.join(root, 'state')
    const work = path.join(root, 'work')
    mkdirSync(work, { recursive: true })

    const now = new Date(2026, 10, 29, 12, 0, 0).getTime()
    const stamp = '20261129-120000-000000'
    const collisionDir = path.join(state, 'items', stamp)
    mkdirSync(collisionDir, { recursive: true })
    writeFileSync(path.join(collisionDir, 'existing.txt'), 'EXISTING-UNIQUE-CONTENT')

    const originalRandom = Math.random
    const values = [0, 0, 0.5, 0.75]
    let randomCalls = 0
    Math.random = () => values[Math.min(randomCalls++, values.length - 1)] as number
    try {
      const first = path.join(work, 'first.txt')
      const second = path.join(work, 'second.txt')
      writeFileSync(first, 'FIRST')
      writeFileSync(second, 'SECOND')

      const results = await moveManyToSafeZone(state, [first, second], { retentionDays: 1, now })
      expect(results.every((result) => result.entry !== undefined)).toBe(true)
      expect(await listSafeZone(state)).toHaveLength(2)
      expect(existsSync(first)).toBe(false)
      expect(existsSync(second)).toBe(false)
      expect(readFileSync(path.join(collisionDir, 'existing.txt'), 'utf8')).toBe('EXISTING-UNIQUE-CONTENT')
      expect(new Set((await listSafeZone(state)).map((entry) => entry.id)).size).toBe(2)
    } finally {
      Math.random = originalRandom
    }
  })

  it('fails clearly after the retry budget and leaves the source untouched', async () => {
    const root = scratchDir('dsd-batch-collision-budget-')
    const state = path.join(root, 'state')
    const work = path.join(root, 'work')
    mkdirSync(work, { recursive: true })
    const now = new Date(2026, 10, 29, 12, 0, 0).getTime()
    const collisionDir = path.join(state, 'items', '20261129-120000-000000')
    mkdirSync(collisionDir, { recursive: true })
    writeFileSync(path.join(collisionDir, 'existing.txt'), 'KEEP')

    const originalRandom = Math.random
    Math.random = () => 0
    try {
      const source = path.join(work, 'source.txt')
      writeFileSync(source, 'SOURCE')
      const [result] = await moveManyToSafeZone(state, [source], { retentionDays: 1, now })

      expect(result?.entry).toBeUndefined()
      expect(result?.error).toMatch(/after 5 attempts/i)
      expect(readFileSync(source, 'utf8')).toBe('SOURCE')
      expect(readFileSync(path.join(collisionDir, 'existing.txt'), 'utf8')).toBe('KEEP')
    } finally {
      Math.random = originalRandom
    }
  })
})
