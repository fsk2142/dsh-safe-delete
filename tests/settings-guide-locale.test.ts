import { describe, expect, it } from 'vitest'

import * as settingsGuide from '../src/settings-guide'

type LocaleFormat = (guide: unknown, value: unknown, locale?: string) => string
type LocaleGuideOf = (key: string, locale?: string) => { summary: string; effect: string; range: string } | undefined
type LocaleParse = (guide: unknown, raw: string, locale?: string) => { ok: boolean; error?: string }

const format = settingsGuide.formatSetting as LocaleFormat
const guideOf = settingsGuide.guideOf as LocaleGuideOf
const parse = settingsGuide.parseSetting as LocaleParse

describe('settings guide localization', () => {
  it('selects English from a host locale tag and Chinese for a deterministic fallback', () => {
    const english = guideOf('retentionDays', 'en-US')
    expect(english?.summary).toContain('safe zone')
    expect(english?.effect).toContain('recycle bin')
    expect(english?.range).toContain('365')

    expect(guideOf('retentionDays')?.summary).toContain('安全区')
    expect(guideOf('retentionDays', 'fr-FR')?.summary).toContain('安全区')
    expect(guideOf('retentionDays', '')?.summary).toContain('安全区')
  })

  it('formats values and parse errors in the requested locale', () => {
    const english = guideOf('retentionDays', 'en')
    const chinese = guideOf('retentionDays', 'zh-CN')
    expect(format(english, 7, 'en')).toBe('7 days')
    expect(format(chinese, 7, 'zh')).toBe('7 天')

    const invalidEnglish = parse(english, '366d', 'en')
    const invalidChinese = parse(chinese, '366d', 'zh')
    expect(invalidEnglish.ok).toBe(false)
    expect(invalidEnglish.error).toContain('at most 365 days')
    expect(invalidChinese.ok).toBe(false)
    expect(invalidChinese.error).toContain('最多 365 天')
  })
})
