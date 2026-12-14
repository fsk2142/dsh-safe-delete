/**
 * 配置项的中文/英文说明与解析器，供 `/safe-delete config` 复用。
 */

import { humanBytes, humanThresholdBytes } from './delete-core'

export { humanBytes }
export type SettingGuideLocale = 'zh' | 'en'

export interface SettingGuide {
  key: string
  unit: 'bytes' | 'count' | 'boolean'
  summary: string
  effect: string
  range: string
  defaultValue: number | boolean
}

const GB = 1024 * 1024 * 1024

export const SETTING_GUIDES: readonly SettingGuide[] = [
  {
    key: 'confirmFileCount',
    unit: 'count',
    summary: '一次删除的条目数超过多少时，额外要你确认一次。',
    effect: '调大：大批量删除更少被打断。调小：更容易被要求确认。0 表示不按条目数确认。',
    range: '0 或正整数；默认 5000',
    defaultValue: 5000,
  },
  {
    key: 'confirmBytes',
    unit: 'bytes',
    summary: '一次删除的总大小超过多少时，额外要你确认一次。',
    effect: '调大：删大文件更少被打断。调小：更容易被要求确认。0 表示不按大小确认。',
    range: '0 或至少 1 MB；默认 2 GB',
    defaultValue: 2 * GB,
  },
  {
    key: 'blockShellDeletes',
    unit: 'boolean',
    summary: '是否拦截裸 shell 的删除命令（rm -rf、Remove-Item -Recurse 等）。',
    effect: '关掉：模型可直接用 shell 删文件，且不经回收站。',
    range: 'on / off；默认 on',
    defaultValue: true,
  },
  {
    key: 'blockProtectedWrites',
    unit: 'boolean',
    summary: '是否拦截对启动关键文件的写入（profile 清单、补丁层、lockfile、node_modules）。',
    effect: '关掉：这些文件可被改写，写坏会导致 DSH 起不来。',
    range: 'on / off；默认 on',
    defaultValue: true,
  },
]

type GuideText = Pick<SettingGuide, 'summary' | 'effect' | 'range'>

const ENGLISH_GUIDE_TEXT: Record<string, GuideText> = {
  confirmFileCount: {
    summary: 'Ask for extra confirmation when one deletion contains more than this many entries.',
    effect: 'Increase: fewer large batches are interrupted. Decrease: confirmation is requested more often. 0 disables the item-count check.',
    range: '0 or a positive integer; default 5000',
  },
  confirmBytes: {
    summary: 'Ask for extra confirmation when one deletion exceeds this total size.',
    effect: 'Increase: large-file deletions are interrupted less often. Decrease: confirmation is requested more often. 0 disables the size check.',
    range: '0 or at least 1 MB; default 2 GB',
  },
  blockShellDeletes: {
    summary: 'Whether bare shell deletion commands (rm -rf, Remove-Item -Recurse, and similar) are intercepted.',
    effect: 'Off: the model can delete files directly through the shell without going to the recycle bin.',
    range: 'on / off; default on',
  },
  blockProtectedWrites: {
    summary: 'Whether writes to boot-critical files (profile manifests, patch layers, lockfiles, node_modules) are intercepted.',
    effect: 'Off: those files can be overwritten, which can prevent DSH from starting.',
    range: 'on / off; default on',
  },
}

const EN_LOCALE_RE = /^\s*en(?:[-_]|$)/i
const BOOLEAN_TRUE_VALUES: ReadonlySet<string> = new Set(['on', 'true', '1', 'yes', '开'])
const BOOLEAN_FALSE_VALUES: ReadonlySet<string> = new Set(['off', 'false', '0', 'no', '关'])

export function settingGuideLocale(locale?: string): SettingGuideLocale {
  return typeof locale === 'string' && EN_LOCALE_RE.test(locale) ? 'en' : 'zh'
}

const EN_SETTING_GUIDES: readonly SettingGuide[] = SETTING_GUIDES.map((guide) => ({
  ...guide,
  ...ENGLISH_GUIDE_TEXT[guide.key],
}))

const ZH_GUIDE_BY_KEY = new Map<string, SettingGuide>(SETTING_GUIDES.map((g) => [g.key, g]))
const EN_GUIDE_BY_KEY = new Map<string, SettingGuide>(EN_SETTING_GUIDES.map((g) => [g.key, g]))

export function settingGuides(locale?: string): readonly SettingGuide[] {
  return settingGuideLocale(locale) === 'zh' ? SETTING_GUIDES : EN_SETTING_GUIDES
}

export function guideOf(key: string, locale?: string): SettingGuide | undefined {
  return (settingGuideLocale(locale) === 'zh' ? ZH_GUIDE_BY_KEY : EN_GUIDE_BY_KEY).get(key)
}

export function formatSetting(guide: SettingGuide, value: unknown, locale?: string): string {
  const language = settingGuideLocale(locale)
  if (guide.unit === 'boolean') return value === true ? 'on' : 'off'
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return language === 'en' ? '(not set)' : '(未设置)'
  }
  if (guide.unit === 'bytes') return humanThresholdBytes(value)
  if (value === 0) {
    return language === 'en'
      ? '0 (item-count confirmation disabled)'
      : '0（不按条目数确认）'
  }
  return language === 'en' ? `${value} entries` : `${value} 条`
}

export type ParseSetting =
  | { ok: true; value: number | boolean }
  | { ok: false; error: string }

export function parseSetting(guide: SettingGuide, raw: string, locale?: string): ParseSetting {
  const language = settingGuideLocale(locale)
  const localized = language === 'en' ? (EN_GUIDE_BY_KEY.get(guide.key) ?? guide) : guide
  const text = raw.trim()
  if (text === '') {
    return language === 'en'
      ? { ok: false, error: `A value is required. ${localized.summary} (Range: ${localized.range})` }
      : { ok: false, error: `需要一个值。${localized.summary}（范围：${localized.range}）` }
  }

  if (guide.unit === 'boolean') {
    const lowered = text.toLowerCase()
    if (BOOLEAN_TRUE_VALUES.has(lowered)) return { ok: true, value: true }
    if (BOOLEAN_FALSE_VALUES.has(lowered)) return { ok: true, value: false }
    return language === 'en'
      ? { ok: false, error: `Only on or off is accepted. ${localized.summary}` }
      : { ok: false, error: `只接受 on 或 off。${localized.summary}` }
  }

  const match = /^([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z%]*)$/.exec(text)
  if (match === null) {
    return language === 'en'
      ? { ok: false, error: `Cannot parse "${text}". ${localized.summary} (Range: ${localized.range})` }
      : { ok: false, error: `无法解析 "${text}"。${localized.summary}（范围：${localized.range}）` }
  }
  const amount = Number(match[1])
  const suffix = (match[2] ?? '').toLowerCase()
  if (!Number.isFinite(amount) || amount < 0) {
    return language === 'en'
      ? { ok: false, error: `The value must be non-negative. (Range: ${localized.range})` }
      : { ok: false, error: `值必须是非负数。（范围：${localized.range}）` }
  }

  if (guide.unit === 'bytes') {
    const factor =
      suffix === '' || suffix === 'b' ? 1
      : suffix === 'kb' ? 1024
      : suffix === 'mb' ? 1024 ** 2
      : suffix === 'gb' ? 1024 ** 3
      : suffix === 'tb' ? 1024 ** 4
      : undefined
    if (factor === undefined) {
      return language === 'en'
        ? { ok: false, error: `Size units accept KB / MB / GB / TB (for example 20GB). Range: ${localized.range}` }
        : { ok: false, error: `体积单位只接受 KB / MB / GB / TB（例如 20GB）。范围：${localized.range}` }
    }
    const bytes = Math.round(amount * factor)
    if (!Number.isSafeInteger(bytes)) {
      return language === 'en'
        ? { ok: false, error: `Value is too large. Range: ${localized.range}` }
        : { ok: false, error: `数值过大，超出安全整数范围。范围：${localized.range}` }
    }
    if (amount > 0 && bytes < 1024 * 1024) {
      return language === 'en'
        ? { ok: false, error: `Too small; enter at least 1 MB. Range: ${localized.range}` }
        : { ok: false, error: `太小了，至少 1MB。范围：${localized.range}` }
    }
    return { ok: true, value: bytes }
  }

  if (suffix !== '' || !Number.isInteger(amount)) {
    return language === 'en'
      ? { ok: false, error: `Expected a non-negative integer without units. Range: ${localized.range}` }
      : { ok: false, error: `请输入不带单位的非负整数。范围：${localized.range}` }
  }
  if (!Number.isSafeInteger(amount)) {
    return language === 'en'
      ? { ok: false, error: `Value is too large. Range: ${localized.range}` }
      : { ok: false, error: `数值过大，超出安全整数范围。范围：${localized.range}` }
  }
  return { ok: true, value: amount }
}
