import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import path from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const observed = vi.hoisted(() => ({ wholeFileReads: 0, largestRead: 0, destinationFd: -1, failDestinationClose: false }))

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...actual,
    linkSync: () => {
      throw Object.assign(new Error('hard links unsupported'), { code: 'ENOTSUP' })
    },
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      if (String(args[0]).endsWith('large.bin')) observed.wholeFileReads += 1
      return (actual.readFileSync as (...input: Parameters<typeof actual.readFileSync>) => unknown)(...args)
    }) as typeof actual.readFileSync,
    readSync: ((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | null) => {
      observed.largestRead = Math.max(observed.largestRead, length)
      return actual.readSync(fd, buffer, offset, length, position)
    }) as typeof actual.readSync,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const fd = (actual.openSync as (...input: Parameters<typeof actual.openSync>) => number)(...args)
      if (String(args[0]).endsWith('large.bin') && args[1] === 'wx') observed.destinationFd = fd
      return fd
    }) as typeof actual.openSync,
    closeSync: (fd: number) => {
      actual.closeSync(fd)
      if (fd === observed.destinationFd && observed.failDestinationClose) {
        observed.failDestinationClose = false
        throw Object.assign(new Error('EIO: injected destination close failure'), { code: 'EIO' })
      }
    },
  }
})

import { listSafeZone, moveToSafeZone, restoreFromSafeZone } from '../src/store'
import { scratchDir } from './support/tmpdir'

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs')
const SIZE = 3 * 1024 * 1024 + 123

/** Create a sparse file with readable markers at both ends. */
function makeSparseFile(file: string): void {
  writeFileSync(file, 'HEAD')
  const fd = openSync(file, 'r+')
  try {
    ftruncateSync(fd, SIZE)
    writeSync(fd, Buffer.from('TAIL'), 0, 4, SIZE - 4)
  } finally {
    closeSync(fd)
  }
  chmodSync(file, 0o600)
  utimesSync(file, new Date('2026-01-02T03:04:05.000Z'), new Date('2026-02-03T04:05:06.000Z'))
}

/** Stage one file and return its entry id. */
async function stage(state: string, source: string): Promise<string> {
  await moveToSafeZone(state, source, { retentionDays: 1 })
  const entry = (await listSafeZone(state)).find((candidate) => candidate.originalPath === source)
  if (entry === undefined) throw new Error('entry was not staged')
  return entry.id
}

describe('audit fix: large restores copy in bounded chunks', () => {
  beforeEach(() => {
    observed.wholeFileReads = 0
    observed.largestRead = 0
    observed.destinationFd = -1
    observed.failDestinationClose = false
  })

  it('restores a sparse top-level file without a whole-file read and preserves metadata', async () => {
    const root = scratchDir('dsd-chunk-top-')
    const state = path.join(root, 'state')
    const source = path.join(root, 'large.bin')
    makeSparseFile(source)
    const before = statSync(source)
    const id = await stage(state, source)

    const { restoredTo } = await restoreFromSafeZone(state, id)
    const after = statSync(restoredTo)

    expect(restoredTo).toBe(source)
    expect(after.size).toBe(SIZE)
    expect(actualFs.readFileSync(restoredTo).subarray(0, 4).toString()).toBe('HEAD')
    expect(actualFs.readFileSync(restoredTo).subarray(SIZE - 4).toString()).toBe('TAIL')
    expect(observed.wholeFileReads, 'large source must not be read with readFileSync').toBe(0)
    expect(observed.largestRead, 'each read must be bounded').toBeGreaterThan(0)
    expect(observed.largestRead).toBeLessThanOrEqual(1024 * 1024)
    expect(Math.abs(after.mtimeMs - before.mtimeMs)).toBeLessThan(2)
    expect(after.mode & 0o777).toBe(before.mode & 0o777)
  })

  it('propagates a non-EBADF destination close failure and keeps the top-level source', async () => {
    const root = scratchDir('dsd-chunk-close-top-')
    const state = path.join(root, 'state')
    const source = path.join(root, 'large.bin')
    makeSparseFile(source)
    const id = await stage(state, source)
    observed.failDestinationClose = true

    await expect(restoreFromSafeZone(state, id)).rejects.toThrow(/EIO.*close/i)

    expect((await listSafeZone(state)).map((entry) => entry.id)).toContain(id)
    expect(existsSync(path.join(state, 'items', id, 'large.bin'))).toBe(true)
  })

  it('propagates a nested destination close failure instead of deleting the directory source', async () => {
    const root = scratchDir('dsd-chunk-close-nested-')
    const state = path.join(root, 'state')
    const sourceDir = path.join(root, 'tree')
    mkdirSync(sourceDir, { recursive: true })
    makeSparseFile(path.join(sourceDir, 'large.bin'))
    const id = await stage(state, sourceDir)
    observed.failDestinationClose = true

    await expect(restoreFromSafeZone(state, id)).rejects.toThrow(/EIO.*close/i)

    expect((await listSafeZone(state)).map((entry) => entry.id)).toContain(id)
    expect(existsSync(path.join(state, 'items', id))).toBe(true)
  })

  it.runIf(process.platform !== 'win32')('preserves POSIX setuid/setgid/sticky permission bits', async () => {
    const root = scratchDir('dsd-chunk-posix-mode-')
    const state = path.join(root, 'state')
    const source = path.join(root, 'large.bin')
    makeSparseFile(source)
    chmodSync(source, 0o6754)
    const before = statSync(source)
    const id = await stage(state, source)

    const { restoredTo } = await restoreFromSafeZone(state, id)

    expect(statSync(restoredTo).mode & 0o7777).toBe(before.mode & 0o7777)
  })

  it('uses the same bounded copy for a large file nested in a restored directory', async () => {
    const root = scratchDir('dsd-chunk-nested-')
    const state = path.join(root, 'state')
    const sourceDir = path.join(root, 'tree')
    mkdirSync(sourceDir, { recursive: true })
    const source = path.join(sourceDir, 'large.bin')
    makeSparseFile(source)
    const id = await stage(state, sourceDir)

    const { restoredTo } = await restoreFromSafeZone(state, id)
    const restoredFile = path.join(restoredTo, 'large.bin')

    expect(statSync(restoredFile).size).toBe(SIZE)
    expect(actualFs.readFileSync(restoredFile).subarray(SIZE - 4).toString()).toBe('TAIL')
    expect(observed.wholeFileReads).toBe(0)
    expect(observed.largestRead).toBeGreaterThan(0)
    expect(observed.largestRead).toBeLessThanOrEqual(1024 * 1024)
    expect(existsSync(path.join(state, 'items', id))).toBe(false)
  })
})
