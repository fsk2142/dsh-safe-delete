/*
 * R24-1（P0）回归：不可恢复删除必须在**钩子层**问人。
 *
 * ## 为什么这条测试必须存在
 *
 * 工具内部的 `requestApproval` 在生产接线里是恒 `'allowed-once'` 的桩
 * （见 `src/index.ts` 的 `requestApproval` 定义）—— 它的前提是「管线已经把
 * ask 解决了」。所以在工具内部「问人」等于不问。
 *
 * 上一版把 `permanentDeleteRisk` / 配额风险的审批写在 `deletePath` /
 * `deleteMany` 里，于是策略锁定的机器上删普通文件走的是：钩子放行 →
 * 桩说允许 → 永久删除，用户零提示。
 *
 * 本测试直接断言钩子层的判定函数。
 *
 * ## v3 的签名
 *
 * 配额判定已由调用方的 `assessQuota` 完成，`decideHookRisk` 只消费结论。
 * 所以这里不再传 `sizes`，而是传 `quotas`。
 */
import { describe, expect, it } from 'vitest'

import { decideHookRisk } from '../src/index'

/** 造一条"放得下"的配额结论。 */
function within(target: string) {
  return { target, quota: { status: 'within' as const } }
}

/** 造一条"放不下"的配额结论。 */
function over(target: string, reason = 'the recycle bin quota is exceeded') {
  return { target, quota: { status: 'over' as const, reason } }
}

describe('钩子层的不可恢复删除判定', () => {
  it('NoRecycleFiles 命中时必须要求审批', () => {
    const verdict = decideHookRisk({
      permRisk: { status: 'risky', risky: true, reason: 'NoRecycleFiles is enabled' },
      targets: ['C:\\Work\\a.txt'],
      quotas: [within('C:\\Work\\a.txt')],
      gateReasons: [],
    })

    expect(verdict.needsApproval).toBe(true)
    expect(verdict.hasRecycleRisk).toBe(true)
    expect(verdict.reasons.join('\n')).toMatch(/NoRecycleFiles/)
  })

  it.runIf(process.platform === 'win32')('单个文件超配额时必须要求审批', () => {
    const verdict = decideHookRisk({
      permRisk: { status: 'safe', risky: false },
      targets: ['C:\\Work\\huge.iso', 'C:\\Work\\small.txt'],
      quotas: [over('C:\\Work\\huge.iso'), within('C:\\Work\\small.txt')],
      gateReasons: [],
    })

    expect(verdict.needsApproval).toBe(true)
    // 配额理由按条聚合，不逐个点名目标；关键是它报了 1 个目标有风险。
    const text = verdict.reasons.join('\n')
    expect(text).toMatch(/1 target\(s\)/)
    expect(text, '小文件不该被算进风险目标').not.toMatch(/small\.txt/)
  })

  it('没有风险时不打扰', () => {
    const verdict = decideHookRisk({
      permRisk: { status: 'safe', risky: false },
      targets: ['C:\\Work\\a.txt'],
      quotas: [within('C:\\Work\\a.txt')],
      gateReasons: [],
    })

    expect(verdict.needsApproval).toBe(false)
  })

  it('策略未知同样按风险处理（fail-closed）', () => {
    /*
     * v3 起所有删除都走回收站，没有「安全区模式」这个免判分支。
     * 读不到策略时不能当作 safe —— 那等于赌机器没开永久删除。
     */
    const verdict = decideHookRisk({
      permRisk: { status: 'unknown', risky: false, reason: 'cannot read the registry' },
      targets: ['C:\\Work\\a.txt'],
      quotas: [within('C:\\Work\\a.txt')],
      gateReasons: [],
    })

    expect(verdict.needsApproval).toBe(true)
    expect(verdict.hasRecycleRisk).toBe(true)
  })
})
