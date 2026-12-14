import { describe, expect, it } from 'vitest'

import { linkSync, mkdirSync, readdirSync, writeFileSync, type Stats } from 'node:fs'
import { join } from 'node:path'

import { describeTarget } from '../src/describe'
import { scratchDir } from './support/tmpdir'

describe('describeTarget audit fixes', () => {
  it.each([true, false])('reads the root directory only once when stats=%s', (stats) => {
    const root = scratchDir('dsd-describe-read-once-')
    mkdirSync(join(root, 'nested'))
    writeFileSync(join(root, 'a.txt'), 'abc')
    writeFileSync(join(root, 'nested', 'b.txt'), 'defgh')
    const reads: string[] = []

    const result = describeTarget(root, {
      stats,
      readdirSync: (dir) => {
        reads.push(dir)
        return readdirSync(dir)
      },
    })

    expect(result.exists).toBe(true)
    expect(reads.filter((dir) => dir === root)).toHaveLength(1)
  })

  it('counts hard-link bytes once while still reporting both directory entries', () => {
    const root = scratchDir('dsd-describe-hardlink-')
    const original = join(root, 'original.bin')
    const alias = join(root, 'alias.bin')
    writeFileSync(original, Buffer.alloc(4096, 0x41))
    linkSync(original, alias)

    const result = describeTarget(root)

    expect(result.bytes).toBe(4096)
    expect(result.fileCount).toBe(2)
    expect(result.statsIncomplete).toBeUndefined()
  })

  it('stops at the injected wall-clock deadline and marks statistics incomplete', () => {
    // 截止时间逐个条目检查，所以两个文件就够验证"过期即收手"。
    const root = join(scratchDir('dsd-describe-deadline-'), 'virtual-root')
    let now = 0
    const entries: Record<string, Stats> = {
      [root]: fakeStat({ isDirectory: true }),
      [join(root, 'a.txt')]: fakeStat({ size: 3 }),
      [join(root, 'b.txt')]: fakeStat({ size: 4 }),
    }

    const result = describeTarget(root, {
      deadline: 5,
      now: () => now,
      lstatSync: (target) => {
        const stat = entries[target]
        if (stat === undefined) throw new Error(`unexpected lstat: ${target}`)
        if (target !== root) now = 6
        return stat
      },
      readdirSync: (dir) => {
        if (dir !== root) throw new Error(`unexpected readdir: ${dir}`)
        return ['a.txt', 'b.txt']
      },
    })

    expect(result).toMatchObject({
      exists: true,
      isDirectory: true,
      bytes: 3,
      fileCount: 1,
      topEntries: ['a.txt', 'b.txt'],
      statsIncomplete: true,
    })
  })

  it('rechecks the deadline immediately after the root readdir returns', () => {
    const root = join(scratchDir('dsd-describe-readdir-deadline-'), 'virtual-root')
    let now = 0
    const result = describeTarget(root, {
      deadline: 5,
      now: () => now,
      lstatSync: () => fakeStat({ isDirectory: true }),
      readdirSync: () => {
        now = 6
        return []
      },
    })

    expect(result).toMatchObject({
      exists: true,
      isDirectory: true,
      bytes: 0,
      fileCount: 0,
      topEntries: [],
      statsIncomplete: true,
    })
  })

  it('checks the deadline between every shallow stats:false entry', () => {
    // 同样逐个条目检查：第二个条目处就应发现过期并停止。
    const root = join(scratchDir('dsd-describe-shallow-deadline-'), 'virtual-root')
    let now = 0
    const inspected: string[] = []
    const result = describeTarget(root, {
      stats: false,
      deadline: 5,
      now: () => now,
      lstatSync: (target) => {
        inspected.push(target)
        if (target !== root) now = 6
        return target === root ? fakeStat({ isDirectory: true }) : fakeStat({ size: 3 })
      },
      readdirSync: () => ['a.txt', 'b.txt'],
    })

    expect(result).toMatchObject({
      exists: true,
      isDirectory: true,
      bytes: 3,
      fileCount: 0,
      statsOmitted: true,
      statsIncomplete: true,
    })
    expect(inspected).toEqual([root, join(root, 'a.txt')])
  })

  it('does not enumerate when the deadline was already exhausted', () => {
    const root = join(scratchDir('dsd-describe-expired-'), 'virtual-root')
    let reads = 0
    const result = describeTarget(root, {
      deadline: 5,
      now: () => 6,
      lstatSync: () => fakeStat({ isDirectory: true }),
      readdirSync: () => {
        reads += 1
        return ['a.txt']
      },
    })

    expect(result).toMatchObject({
      exists: true,
      isDirectory: true,
      bytes: 0,
      fileCount: 0,
      topEntries: [],
      statsIncomplete: true,
    })
    expect(reads).toBe(0)
  })
})

function fakeStat(values: { size?: number; isDirectory?: boolean }): Stats {
  const directory = values.isDirectory === true
  return {
    dev: 1,
    ino: 1,
    size: values.size ?? 0,
    nlink: 1,
    isDirectory: () => directory,
    isFile: () => !directory,
    isSymbolicLink: () => false,
  } as Stats
}
