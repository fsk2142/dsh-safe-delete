import { describe, expect, it } from 'vitest'

import { join } from 'node:path'

import { forecastSpace } from '../src/delete-core'
import type { TargetDescription } from '../src/types'
import { scratchDir } from './support/tmpdir'

function desc(bytes: number): TargetDescription {
  return {
    exists: true,
    isDirectory: false,
    bytes,
    fileCount: 1,
    topEntries: [],
    truncated: false,
  }
}

describe('forecastSpace device identity', () => {
  it('uses injected device IDs instead of assuming the same drive letter means one volume', async () => {
    const result = await forecastSpace(
      desc(1024),
      {
        stateDir: 'C:\\safe-zone',
        crossVolumeCopy: true,
        lstatSync: (target) => ({ dev: target === 'C:\\safe-zone' ? 20 : 10 }),
      },
      'C:\\Work\\data.bin',
    )

    expect(result.crossesVolumes).toBe(true)
    expect(result.copyBytes).toBe(1024)
  })

  it('does not report a copy when different path roots resolve to the same injected device', async () => {
    const result = await forecastSpace(
      desc(1024),
      {
        stateDir: 'C:\\safe-zone',
        crossVolumeCopy: true,
        lstatSync: () => ({ dev: 10 }),
      },
      'D:\\Work\\data.bin',
    )

    expect(result.crossesVolumes).toBe(false)
    expect(result.copyBytes).toBe(0)
  })

  it('recognizes different POSIX mount points under the same path root', async () => {
    const result = await forecastSpace(
      desc(2048),
      {
        stateDir: '/mnt/safe-zone',
        crossVolumeCopy: true,
        lstatSync: (target) => ({ dev: target === '/mnt/safe-zone' ? 200 : 100 }),
      },
      '/mnt/source/data.bin',
    )

    expect(result.crossesVolumes).toBe(true)
    expect(result.copyBytes).toBe(2048)
  })

  it('falls back safely to path roots when device identity cannot be read', async () => {
    const sameRoot = process.platform === 'win32' ? 'C:\\Work\\data.bin' : '/work/data.bin'
    const stateDir = process.platform === 'win32' ? 'C:\\safe-zone' : '/safe-zone'
    const result = await forecastSpace(
      desc(10),
      {
        stateDir,
        crossVolumeCopy: true,
        lstatSync: () => {
          throw new Error('identity unavailable')
        },
      },
      sameRoot,
    )

    expect(result.crossesVolumes).toBe(false)
    expect(result.copyBytes).toBe(0)
  })

  it('walks to the nearest existing stateDir ancestor for its device identity', async () => {
    const calls: string[] = []
    const base = scratchDir('dsd-forecast-ancestor-')
    const parent = join(base, 'parent')
    const stateDir = join(parent, 'state')
    const source = join(base, 'source.bin')
    const result = await forecastSpace(
      desc(1024),
      {
        stateDir,
        crossVolumeCopy: true,
        statfsSync: () => ({ bavail: 100, bsize: 1000 }),
        statSync: (target) => {
          calls.push(target)
          if (target === stateDir) throw new Error('missing state')
          if (target === parent) return { dev: 20 }
          return { dev: 10 }
        },
      },
      source,
    )

    expect(result.crossesVolumes).toBe(true)
    expect(result.copyBytes).toBe(1024)
    expect(calls).toContain(stateDir)
    expect(calls).toContain(parent)
  })

  it('prefers statSync so a destination symlink uses the target device', async () => {
    const result = await forecastSpace(
      desc(1024),
      {
        stateDir: '/state-link',
        crossVolumeCopy: true,
        statSync: (target) => ({ dev: target === '/state-link' ? 20 : 10 }),
        lstatSync: () => ({ dev: 99 }),
      },
      '/source/data.bin',
    )

    expect(result.crossesVolumes).toBe(true)
    expect(result.copyBytes).toBe(1024)
  })

  it('uses injected statfs data for the free-space forecast', async () => {
    const result = await forecastSpace(
      desc(5000),
      {
        stateDir: '/mnt/safe-zone',
        lstatSync: (target) => ({ dev: target === '/mnt/safe-zone' ? 2 : 1 }),
        statfsSync: () => ({ bavail: 1, bsize: 1000 }),
      },
      '/mnt/source/data.bin',
    )

    expect(result.freeBytes).toBe(1000)
    expect(result.copyWillNotFit).toBe(true)
  })
})
