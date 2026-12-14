import { beforeEach, describe, expect, it, vi } from 'vitest'

const observed = vi.hoisted(() => ({
  spawnOptions: [] as Array<{ timeout?: number }>,
  execOptions: [] as Array<{ timeout?: number }>,
}))

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return {
    ...actual,
    spawnSync: (_command: string, _args: string[], options: { timeout?: number }) => {
      observed.spawnOptions.push(options)
      return {
        status: null,
        stdout: '',
        stderr: '',
        error: Object.assign(new Error('spawnSync reg ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      }
    },
    execFileSync: (command: string, args: string[], options: { timeout?: number }) => {
      observed.execOptions.push(options)
      if (command !== 'reg') return ''
      if (args.length === 2) {
        return 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\{vol}\r\n'
      }
      throw Object.assign(new Error('execFileSync reg ETIMEDOUT'), { code: 'ETIMEDOUT' })
    },
  }
})

import { assessQuota, createRegReader, resetQuotaCache } from '../src/recycle'

describe('audit fix: every reg.exe invocation is bounded', () => {
  beforeEach(() => {
    observed.spawnOptions.length = 0
    observed.execOptions.length = 0
    resetQuotaCache()
  })

  it('maps a timed-out policy query to a registry read error', () => {
    const read = createRegReader()
    const result = read('HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoRecycleFiles')

    expect(result.kind).toBe('error')
    expect(result.kind === 'error' ? result.reason : '').toMatch(/ETIMEDOUT|unknown/i)
    expect(observed.spawnOptions).toHaveLength(1)
    expect(observed.spawnOptions[0]?.timeout).toBeTypeOf('number')
    expect(observed.spawnOptions[0]?.timeout).toBeGreaterThan(0)
  })

  it('bounds the combined volume query and returns unknown on timeout', () => {
    const result = assessQuota(1, { platform: 'win32' })

    expect(result.status).toBe('unknown')
    /*
     * 「列卷」与「读容量」已合并成一次 `reg query /s`（一次子进程拿到
     * 所有直接子卷的 MaxCapacity 与 NukeOnDelete），所以这里只应发生 1 次调用。
     */
    expect(observed.execOptions.length, '列卷与读容量合并为一次查询').toBe(1)
    for (const options of observed.execOptions) {
      expect(options.timeout).toBeTypeOf('number')
      expect(options.timeout).toBeGreaterThan(0)
    }
  })
})

