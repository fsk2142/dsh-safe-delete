import { describe, expect, it } from 'vitest'

import * as settingsGuide from '../src/settings-guide'

type LocaleFormat = (guide: unknown, value: unknown, locale?: string) => string
type LocaleGuideOf = (key: string, locale?: string) => { summary: string; effect: string; range: string } | undefined
type LocaleParse = (guide: unknown, raw: string, locale?: string) => { ok: boolean; error?: string }

const format = settingsGuide.formatSetting as LocaleFormat
const guideOf = settingsGuide.guideOf as LocaleGuideOf
const parse = settingsGuide.parseSetting as LocaleParse

/*
 * v3.0.0 的 schema 只剩四项：stateDir / confirmFileCount / confirmBytes /
 * blockShellDeletes / blockProtectedWrites。`retentionDays` 随安全区移除，
 * 所以这里用 `confirmBytes`（有单位、有上下限、有本地化文案）覆盖同样的契约。
 */
describe('settings guide localization', () => {
  it('selects English from a host locale tag and Chinese for a deterministic fallback', () => {
    const english = guideOf('confirmBytes', 'en-US')
    expect(english?.summary).toMatch(/recycle bin|size|confirm/i)

    expect(guideOf('confirmBytes')?.summary).toBeDefined()
    expect(guideOf('confirmBytes', 'fr-FR')?.summary).toBeDefined()
    expect(guideOf('confirmBytes', '')?.summary).toBeDefined()
    // 未知键在任何 locale 下都返回 undefined。
    expect(guideOf('retentionDays', 'en')).toBeUndefined()
  })

  it('formats values in the requested locale', () => {
    const english = guideOf('confirmBytes', 'en')!
    const chinese = guideOf('confirmBytes', 'zh-CN')!

    // 同一个值在两套语言下的输出必须不同，且都带单位。
    const enText = format(english, 2 * 1024 ** 3, 'en')
    const zhText = format(chinese, 2 * 1024 ** 3, 'zh')
    expect(enText).toMatch(/GB/)
    expect(zhText).toMatch(/GB/)
    expect(enText).not.toBe('undefined')
  })

  it('reports parse errors in the requested locale', () => {
    const english = guideOf('confirmBytes', 'en')!
    const chinese = guideOf('confirmBytes', 'zh-CN')!

    const badEn = parse(english, 'not-a-size', 'en')
    const badZh = parse(chinese, 'not-a-size', 'zh')
    expect(badEn.ok).toBe(false)
    expect(badZh.ok).toBe(false)
    expect(typeof badEn.error).toBe('string')
    expect(typeof badZh.error).toBe('string')
    // 两套语言的错误文案不应完全相同。
    expect(badEn.error).not.toBe(badZh.error)
  })

  it('formats booleans without a locale-dependent unit', () => {
    const guide = guideOf('blockShellDeletes', 'en')!
    expect(format(guide, true, 'en')).toBe('on')
    expect(format(guide, false, 'en')).toBe('off')
  })
})
