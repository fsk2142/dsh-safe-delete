import { describe, expect, it, vi } from 'vitest'

/*
 * `resolveDshHome()` 优先读宿主注入的 `DSH_HOME`，会盖掉本文件注入的 `homeDir`。
 * 清掉它，让 `dshHome` 跟随 `homeDir` 派生。
 */
delete process.env['DSH_HOME']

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
    /*
     * 关键是**拒绝**这个行为，而不是文案。
     * v3 的拒绝文案统一是 "Blocked write to protected path (...)"：
     * `classifyPath` 抛错时按受保护处理，与已知受保护路径走同一条分支。
     */
    expect(decision.reason).toMatch(/protected path|classif|fail-closed|无法判定/i)
  })
})
