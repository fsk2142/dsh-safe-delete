import { describe, expect, it } from 'vitest'

import { Config, unwrapConfig } from '../src/config'

/**
 * `.volatile()` 配置的读取。
 *
 * 为什么这个测试重要：`.volatile()` 字段是**引用**（`.get()`），不是普通值。
 * 如果插件直接拿它做 `> 0` / `!== undefined` 比较，结果恒为假 ——
 * 表现是「设置面板改了值，插件行为一点没变」，而且**不报错**。
 *
 * ## v3.0.0 的 schema
 *
 * 只剩五项：`stateDir` / `confirmFileCount` / `confirmBytes` /
 * `blockShellDeletes` / `blockProtectedWrites`。
 * `retentionDays`、`autoPrune`、`crossVolumeCopy`、`deleteDestination`、
 * `cleanRequestedAt` 全部随安全区移除。
 */

describe('config schema', () => {
  it('parses an empty config into the documented defaults', () => {
    const parsed = Config({})
    const values = unwrapConfig(parsed) as Record<string, unknown>
    expect(values['stateDir']).toBe('')
    expect(values['confirmFileCount']).toBe(5000)
    expect(values['confirmBytes']).toBe(2 * 1024 ** 3)
    expect(values['blockShellDeletes']).toBe(true)
    expect(values['blockProtectedWrites']).toBe(true)
  })

  it('no longer exposes the safe-zone era parameters', () => {
    /*
     * 这些不是"默认值变了"，而是**从产品里移除了**。
     * 留一条断言，防止以后有人「顺手加回来」。
     */
    const values = unwrapConfig(Config({})) as Record<string, unknown>
    for (const removed of [
      'maxBytes',
      'pruneAtPercent',
      'autoPruneIntervalMs',
      'retentionDays',
      'autoPrune',
      'crossVolumeCopy',
      'deleteDestination',
      'cleanRequestedAt',
    ]) {
      expect(values[removed], `${removed} 已随安全区移除，不该回到 schema`).toBeUndefined()
    }
  })

  it('exposes volatile fields as references that unwrapConfig resolves', () => {
    const parsed = Config({ confirmBytes: 1234 })
    const rawValue = (parsed as unknown as Record<string, unknown>)['confirmBytes']
    // 引用本身不是数字 —— 这就是为什么必须解包。
    expect(typeof rawValue).not.toBe('number')
    expect((rawValue as { get: () => unknown }).get()).toBe(1234)
    expect((unwrapConfig(parsed) as Record<string, unknown>)['confirmBytes']).toBe(1234)
  })

  it('declares confirmFileCount as volatile so the settings form can edit it', () => {
    /*
     * 宿主只在 settings 表单里暴露 `.volatile()` 字段。漏了 `.volatile()`
     * 界面会**不显示**这个输入框 —— 而且不报错。
     *
     * 这条只看声明形态（是引用而不是裸数字），不看值。
     */
    const parsed = Config({ confirmFileCount: 42 })
    const raw = (parsed as unknown as Record<string, unknown>)['confirmFileCount']
    expect(typeof raw, 'confirmFileCount 必须是引用（.volatile()），否则界面改不了').not.toBe('number')
    expect((raw as { get: () => unknown }).get()).toBe(42)
    expect((unwrapConfig(parsed) as Record<string, unknown>)['confirmFileCount']).toBe(42)
  })

  it('keeps non-volatile fields as plain values', () => {
    const parsed = Config({})
    const rawValue = (parsed as unknown as Record<string, unknown>)['blockShellDeletes']
    expect(typeof rawValue).toBe('boolean')
    expect(rawValue).toBe(true)
  })

  it('preserves an explicitly configured value over the default', () => {
    const parsed = Config({ stateDir: 'C:\\custom', confirmFileCount: 0 })
    const values = unwrapConfig(parsed) as Record<string, unknown>
    expect(values['stateDir']).toBe('C:\\custom')
    // 0 是有效值（表示关闭该阈值），不能被默认值吃掉。
    expect(values['confirmFileCount']).toBe(0)
  })

  it('tolerates unknown keys without throwing (profile patches carry stale fields)', () => {
    // schemastery 对未知键宽容，所以旧 profile 里的 deleteDestination 不会炸。
    const parsed = Config({ deleteDestination: 'safe-zone', retentionDays: 7 } as never)
    const values = unwrapConfig(parsed) as Record<string, unknown>
    expect(values['confirmFileCount']).toBe(5000)
  })
})
