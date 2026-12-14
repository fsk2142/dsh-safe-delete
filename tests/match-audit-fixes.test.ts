import { describe, expect, it } from 'vitest'

import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync, type Stats } from 'node:fs'
import { join } from 'node:path'

import { matchInTree } from '../src/match'
import { scratchDir } from './support/tmpdir'

function fileStat(): Stats {
  return {
    dev: 1,
    ino: 1,
    size: 1,
    mtimeMs: 0,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  } as Stats
}

describe('matchInTree audit fixes', () => {
  it('normalizes consecutive globstars without catastrophic backtracking', () => {
    const root = join(scratchDir('dsd-match-redos-'), 'virtual-root')
    const deepName = Array(24).fill('a').join('/') + '.txt'
    const reads: string[] = []

    const result = matchInTree({
      root,
      pattern: '**/'.repeat(10) + 'a.log',
      readdirSync: (dir) => {
        reads.push(dir)
        return dir === root ? [deepName] : []
      },
      lstatSync: () => fileStat(),
    })

    expect(result.paths).toEqual([])
    expect(reads).toEqual([root])
  }, 2000)

  it.each([
    ['arbitrary-length star runs', '******/'.repeat(10) + 'a.log'],
    ['mixed globstar segments', '**/****/'.repeat(6) + 'a.log'],
  ])('normalizes %s without nested greedy fragments', (_label, pattern) => {
    const root = join(scratchDir('dsd-match-redos-mixed-'), 'virtual-root')
    const deepName = Array(24).fill('a').join('/') + '.txt'

    const result = matchInTree({
      root,
      pattern,
      readdirSync: (dir) => dir === root ? [deepName] : [],
      lstatSync: () => fileStat(),
    })

    expect(result.paths).toEqual([])
  }, 2000)

  it('prunes keep/** before reading the excluded directory', () => {
    const root = scratchDir('dsd-match-prune-keep-')
    mkdirSync(join(root, 'keep', 'nested'), { recursive: true })
    writeFileSync(join(root, 'keep', 'nested', 'a.log'), 'x')
    writeFileSync(join(root, 'drop.log'), 'x')
    const reads: string[] = []

    const result = matchInTree({
      root,
      pattern: '**/*.log',
      exclude: ['keep/**'],
      readdirSync: (dir) => {
        reads.push(dir)
        return readdirSync(dir)
      },
      lstatSync,
    })

    expect(result.paths.map((path) => path.split(/[\\/]/).pop())).toEqual(['drop.log'])
    expect(reads).not.toContain(join(root, 'keep'))
  })

  it('does not treat a trailing-slash exclusion as a plain-file name match', () => {
    const root = scratchDir('dsd-match-latest-file-')
    writeFileSync(join(root, 'latest'), 'plain file')

    const result = matchInTree({ root, exclude: ['latest/'] })

    expect(result.paths).toEqual([join(root, 'latest')])
  })

  it('treats latest/ as a directory exclusion and preserves latest/a.log', () => {
    const root = scratchDir('dsd-match-prune-latest-')
    mkdirSync(join(root, 'latest'), { recursive: true })
    writeFileSync(join(root, 'latest', 'a.log'), 'x')
    writeFileSync(join(root, 'old.log'), 'x')
    const reads: string[] = []

    const result = matchInTree({
      root,
      pattern: '**/*.log',
      exclude: ['latest/'],
      readdirSync: (dir) => {
        reads.push(dir)
        return readdirSync(dir)
      },
      lstatSync,
    })

    expect(result.paths.map((path) => path.split(/[\\/]/).pop())).toEqual(['old.log'])
    expect(existsSync(join(root, 'latest', 'a.log'))).toBe(true)
    expect(reads).not.toContain(join(root, 'latest'))
  })
})
