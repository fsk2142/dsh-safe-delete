import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/classify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/classify')>()
  return { ...actual, classifyPath: () => { throw new Error('classification exploded') } }
})

const { apply } = await import('../src/index')
const { makeFakeCtx } = await import('./support/fake-ctx')

describe('protected write fail-closed behavior', () => {
  it('denies when path classification throws', async () => {
    const ctx = makeFakeCtx({ home: 'C:/Users/alice' })
    apply(ctx as never, { homeDir: 'C:/Users/alice', stateDir: process.platform === 'win32' ? 'C:/tmp/state' : '/tmp/dsd-test-state' } as never)

    const decision = await ctx.preExecute({
      name: 'write',
      arguments: { file_path: 'C:/Work/proj/file.txt', content: 'x' },
    })

    expect(decision.kind).toBe('deny')
    expect(decision.reason).toMatch(/classif|fail-closed|无法判定/i)
  })
})
