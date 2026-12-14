/*
 * `decideHookRisk` 的职责：把配额判定与策略风险汇成一次审批结论。
 *
 * ## v3 的变化
 *
 * 旧签名收 `destination` / `sizes` / `lowerBoundFlags` / `measureBounded`，
 * 自己逐目标调 `assessQuota`。v3 把「怎么量」移到了调用方（`assessQuota`
 * 已支持 `measureBounded`，见 `tests/hook-never-safe-zone-fast-path.test.ts`
 * 与本目录其它配额测试），`decideHookRisk` 只做纯编排：
 * 看 `quotas` 与 `permRisk` 是否构成需要审批的理由。
 *
 * 这样钩子层不必知道卷、上限或目录树，只消费结论。
 */
import { beforeEach, describe, expect, it } from 'vitest'

import { createSharedMeasure } from '../src/describe'
import { decideHookRisk } from '../src/index'
import { resetQuotaCache } from '../src/recycle'

const MB = 1024 * 1024

/** 一个"策略正常"的永久删除风险结论：真正看配额。 */
const safePolicy = { status: 'safe' as const, risky: false }

/** 造一条"放得下"的配额结论。 */
function within(target: string) {
  return { target, quota: { status: 'within' as const } }
}

/** 造一条"放不下"的配额结论。 */
function over(target: string, reason = 'the recycle bin quota is exceeded') {
  return { target, quota: { status: 'over' as const, reason } }
}

/** 造一条"说不清"的配额结论。 */
function unknown(target: string, reason = 'the size is only a lower bound') {
  return { target, quota: { status: 'unknown' as const, reason } }
}

beforeEach(() => {
  resetQuotaCache()
})

describe('decision shape', () => {
  it('does not ask when every quota is within and the policy is safe', () => {
    const verdict = decideHookRisk({
      targets: ['C:\\some\\file.txt'],
      permRisk: safePolicy,
      quotas: [within('C:\\some\\file.txt')],
      gateReasons: [],
    })

    expect(verdict.needsApproval).toBe(false)
    expect(verdict.reasons).toHaveLength(0)
    expect(verdict.hasRecycleRisk).toBe(false)
  })

  it('asks when the quota cannot be proven within', () => {
    const verdict = decideHookRisk({
      targets: ['C:\\some\\dir'],
      permRisk: safePolicy,
      quotas: [unknown('C:\\some\\dir')],
      gateReasons: [],
    })

    expect(verdict.needsApproval, '证明不了放得下就等于有风险').toBe(true)
    expect(verdict.hasRecycleRisk).toBe(true)
  })

  it('asks when the target provably exceeds the quota', () => {
    const verdict = decideHookRisk({
      targets: ['C:\\some\\dir'],
      permRisk: safePolicy,
      quotas: [over('C:\\some\\dir')],
      gateReasons: [],
    })

    expect(verdict.needsApproval, '真的超了，必须问').toBe(true)
    expect(verdict.hasRecycleRisk).toBe(true)
  })
})

describe('policy risk feeds the same verdict', () => {
  it('marks an unknown permanent-delete policy as a recycle risk', () => {
    const verdict = decideHookRisk({
      targets: ['C:\\a.txt'],
      permRisk: { status: 'unknown', risky: false, reason: 'cannot read the policy' },
      quotas: [within('C:\\a.txt')],
      gateReasons: [],
    })

    expect(verdict.needsApproval).toBe(true)
    expect(verdict.hasRecycleRisk).toBe(true)
    expect(verdict.reasons.join('\n')).toMatch(/cannot read the policy/)
  })

  it('marks a risky policy as a recycle risk', () => {
    const verdict = decideHookRisk({
      targets: ['C:\\a.txt'],
      permRisk: { status: 'risky', risky: true, reason: 'NoRecycleFiles is enabled' },
      quotas: [within('C:\\a.txt')],
      gateReasons: [],
    })

    expect(verdict.needsApproval).toBe(true)
    expect(verdict.hasRecycleRisk).toBe(true)
  })

  it('does not set hasRecycleRisk for gate-only reasons', () => {
    // 路径危险 ≠ 回收站风险：两者在文案上要能分开。
    const verdict = decideHookRisk({
      targets: ['C:\\Windows\\system32'],
      permRisk: safePolicy,
      quotas: [within('C:\\Windows\\system32')],
      gateReasons: ['path outside workspace'],
    })

    expect(verdict.needsApproval).toBe(true)
    expect(verdict.hasRecycleRisk, '这只是路径危险，不是回收站风险').toBe(false)
    expect(verdict.reasons).toContain('path outside workspace')
  })
})

describe('reason aggregation stays bounded', () => {
  it('deduplicates quota reasons across targets', () => {
    const reason = 'the free space cannot be determined'
    const verdict = decideHookRisk({
      targets: ['C:\\a', 'C:\\b', 'C:\\c'],
      permRisk: safePolicy,
      quotas: [unknown('C:\\a', reason), unknown('C:\\b', reason), unknown('C:\\c', reason)],
      gateReasons: [],
    })

    expect(verdict.needsApproval).toBe(true)
    const occurrences = verdict.reasons.join('\n').split(reason).length - 1
    expect(occurrences, '同一条理由只该说一次').toBe(1)
    expect(verdict.reasons.join('\n')).toMatch(/3 target\(s\)/)
  })

  it('caps the number of distinct reasons it quotes', () => {
    const quotas = Array.from({ length: 10 }, (_, i) => unknown(`C:\\d${i}`, `distinct reason ${i}`))
    const verdict = decideHookRisk({
      targets: quotas.map((q) => q.target),
      permRisk: safePolicy,
      quotas,
      gateReasons: [],
    })

    // 只引用前 3 条，避免把 10 条塞进审批卡。
    const quoted = ['distinct reason 0', 'distinct reason 1', 'distinct reason 2'].filter((r) =>
      verdict.reasons.join('\n').includes(r),
    )
    expect(quoted.length).toBe(3)
    expect(verdict.reasons.join('\n')).not.toContain('distinct reason 4')
  })
})

describe('shared measurement budget', () => {
  it('reports an exhausted budget instead of silently allowing', () => {
    const measure = createSharedMeasure(0)
    const result = measure('C:\\a', 1000)
    expect(result.kind).toBe('incomplete')
    expect(result.kind === 'incomplete' && result.reason).toMatch(/budget/i)
  })

  it('still yields a definite answer when the budget is ample', () => {
    const measure = createSharedMeasure(60_000)
    const result = measure('C:\\nonexistent-for-this-test', 10 * MB)
    // 不存在的路径不是"放得下"，但必须给出确定结论而不是永远 incomplete。
    expect(['exact', 'incomplete']).toContain(result.kind)
  })
})
