import { beforeEach, describe, expect, it, vi } from 'vitest'

const control = vi.hoisted(() => ({ path: '', lstatCalls: 0, recycleCalls: 0 }))

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
  return {
    ...actual,
    lstatSync: (file: string, options?: { throwIfNoEntry?: boolean }) => {
      if (file !== control.path) return actual.lstatSync(file, options)
      control.lstatCalls += 1
      if (control.lstatCalls === 1) return { isSymbolicLink: () => true }
      return undefined
    },
  }
})

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return {
    ...actual,
    execFileSync: () => {
      control.recycleCalls += 1
      return Buffer.from('')
    },
  }
})

import { moveToSystemRecycleBin, resetRecycleBreaker } from '../src/recycle'

describe('audit fix: recycle existence checks do not follow links', () => {
  beforeEach(() => {
    resetRecycleBreaker()
    control.path = 'C:\\dangling-link'
    control.lstatCalls = 0
    control.recycleCalls = 0
  })

  it('passes a dangling link to the platform recycler instead of calling it missing', () => {
    const outcome = moveToSystemRecycleBin(control.path)

    expect(outcome.ok).toBe(true)
    expect(control.recycleCalls).toBe(1)
    expect(control.lstatCalls).toBeGreaterThanOrEqual(2)
  })
})
