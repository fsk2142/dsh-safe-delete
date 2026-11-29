import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

const control = vi.hoisted(() => ({ failures: 0, code: 'EBUSY', removeCalls: 0, replaceOnFailure: false }))

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      control.removeCalls += 1
      if (control.failures > 0) {
        control.failures -= 1
        if (control.replaceOnFailure && String(args[0]).endsWith('index.lock')) {
          actual.writeFileSync(String(args[0]), JSON.stringify({ pid: process.pid, at: Date.now(), token: 'replacement-owner' }))
        }
        throw Object.assign(new Error(`${control.code}: simulated lock contention`), { code: control.code })
      }
      return (actual.rmSync as (...input: Parameters<typeof actual.rmSync>) => void)(...args)
    },
  }
})

import { withIndexLock } from '../src/index-lock'
import { scratchDir } from './support/tmpdir'

describe('audit fix: index-lock release retries transient contention', () => {
  afterEach(() => {
    control.failures = 0
    control.code = 'EBUSY'
    control.removeCalls = 0
    control.replaceOnFailure = false
  })

  it('releases after bounded EBUSY retries', async () => {
    const state = scratchDir('dsd-lock-release-retry-')
    control.failures = 2

    await expect(withIndexLock(state, async () => 'done')).resolves.toBe('done')

    expect(existsSync(join(state, 'index.lock'))).toBe(false)
    expect(control.removeCalls).toBe(3)
  })

  it('rechecks ownership before every retry and never removes a replacement lock', async () => {
    const state = scratchDir('dsd-lock-release-replaced-')
    control.failures = 1
    control.replaceOnFailure = true

    await expect(withIndexLock(state, async () => 'done')).resolves.toBe('done')

    const holder = JSON.parse(readFileSync(join(state, 'index.lock'), 'utf8')) as { token?: string }
    expect(holder.token).toBe('replacement-owner')
  })

  it('surfaces a clear error instead of silently leaving a persistently locked file', async () => {
    const state = scratchDir('dsd-lock-release-stuck-')
    control.failures = 100
    control.code = 'EPERM'

    await expect(withIndexLock(state, async () => 'done')).rejects.toMatchObject({
      code: 'INDEX_LOCK_RELEASE_AFTER_COMMIT',
      message: expect.stringMatching(/committed.*lock|release.*index\.lock/i),
    })

    expect(existsSync(join(state, 'index.lock'))).toBe(true)
    const holder = JSON.parse(readFileSync(join(state, 'index.lock'), 'utf8')) as { token?: string }
    expect(typeof holder.token).toBe('string')
  })
})
