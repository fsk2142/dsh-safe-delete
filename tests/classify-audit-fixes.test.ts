import { afterEach, describe, expect, it, vi } from 'vitest'

import { classifyPath, normalize } from '../src/classify'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('audit fixes: Windows path normalization', () => {
  const env = {
    home: 'C:\\Users\\Alice',
    workdir: 'C:\\Work',
    tmpdir: 'C:\\Temp',
  }

  it.each([
    '\\\\?\\C:\\Users\\Alice\\.dsh\\profiles\\desktop\\package.json',
    '\\??\\C:\\Users\\Alice\\.dsh\\profiles\\desktop\\package.json',
    'C:\\Users\\Alice\\.dsh. \\profiles\\desktop\\package.json.   ',
    'C:\\Users\\Alice\\.dsh\\profiles\\desktop\\package.json:stream',
    'C:\\Users\\Alice\\.dsh\\profiles\\desktop\\package.json::$DATA',
    'c:\\users\\alice\\.DSH\\PROFILES\\DESKTOP\\PACKAGE.JSON',
  ])('protects normalized profile manifest variant: %s', (target) => {
    expect(classifyPath(target, env)).toBe('protected')
  })

  it('normalizes extended UNC paths and trailing Windows characters', () => {
    expect(normalize('\\\\?\\UNC\\Server\\Share\\Users\\Alice\\File. ')).toBe(
      '\\\\server\\share\\users\\alice\\file',
    )
    expect(normalize('\\\\?\\unc\\Server\\Share\\Users\\Alice\\File. ')).toBe(
      '\\\\server\\share\\users\\alice\\file',
    )
  })

  it('does not protect ordinary siblings or backup names', () => {
    expect(classifyPath('C:\\Users\\Alice2\\package.json', env)).toBe('free')
    expect(classifyPath('C:\\Users\\Alice\\.dsh\\profiles\\desktop\\package.json.backup', env)).toBe('confirm')
  })
})

describe('audit fixes: protected roots include ancestors', () => {
  it('protects a custom safe-zone parent and higher ancestors', () => {
    const env = {
      home: 'C:\\Users\\Alice',
      workdir: 'C:\\Work',
      tmpdir: 'C:\\Temp',
      safeZoneDir: 'C:\\Safe\\state',
    }
    expect(classifyPath('C:\\Safe\\state\\items\\entry', env)).toBe('protected')
    expect(classifyPath('C:\\Safe', env)).toBe('protected')
    expect(classifyPath('C:\\', env)).toBe('protected')
    expect(classifyPath('C:\\Safe-other\\file', env)).toBe('free')
  })

  it('derives dshHome locally when env.dshHome is omitted and protects its ancestors', () => {
    const env = { home: 'C:\\Users\\Alice', workdir: 'C:\\Work', tmpdir: 'C:\\Temp' }
    expect(classifyPath('C:\\Users\\Alice', env)).toBe('protected')
    expect(classifyPath('C:\\Users', env)).toBe('protected')
    expect(classifyPath('C:\\Users\\Alice2\\file', env)).toBe('free')
  })
})

describe('audit fixes: platform case semantics', () => {
  it('uses case-insensitive comparison for default APFS semantics', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const env = { home: '/Users/Alice', workdir: '/work', tmpdir: '/tmp' }
    expect(classifyPath('/users/alice/.DSH/profiles/desktop/PACKAGE.JSON', env)).toBe('protected')
  })

  it('preserves case on Linux instead of lowercasing every path globally', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    const env = { home: '/Users/Alice', workdir: '/work', tmpdir: '/tmp' }
    expect(normalize('/Users/Alice/File')).toBe('/Users/Alice/File')
    expect(classifyPath('/Users/Alice/.dsh/profiles/desktop/package.json', env)).toBe('protected')
    expect(classifyPath('/users/alice/.dsh/profiles/desktop/package.json', env)).toBe('free')
  })
})
