/**
 * 配置项的人话说明与解析。
 *
 * 为什么单独成模块：斜杠命令里 `config` 的每一项都要说清「它管什么、单位是什么、
 * 改成大一点或小一点会发生什么」。这些文案是产品的一部分，不该散落在命令处理里
 * —— 而且它需要被测试钉住（参数说明缺失 = 用户配置时只能靠猜）。
 *
 * @module dsh-safe-delete/settings-guide
 */

/** 命令层支持的文案语言；未知或缺失语言确定回退到中文。 */
export type SettingGuideLocale = 'zh' | 'en'

/** 一个可配置项的完整说明。 */
export interface SettingGuide {
  /** 配置键（与 `Config` 中的字段一致）。 */
  key: string
  /** 单位（用于显示与解析）。 */
  unit: 'bytes' | 'count' | 'days' | 'boolean' | 'choice'
  /** 一句话：它管什么。 */
  summary: string
  /** 调大 / 调小分别会发生什么。 */
  effect: string
  /** 合法范围的人话描述。 */
  range: string
  /** 默认值（原始单位）。 */
  defaultValue: number | boolean | string
  /** choice 的合法取值（其它 unit 不用）。 */
  choices?: readonly string[]
}

/** 1 GB 的字节数。 */
const GB = 1024 * 1024 * 1024

/**
 * 全部可配置项的说明。
 *
 * 顺序即 `/safe-delete config` 的展示顺序。保留中文默认值，旧命令调用无需改动；
 * 宿主取得语言后可通过 `settingGuides(locale)` / `guideOf(key, locale)` 取本地化视图。
 */
export const SETTING_GUIDES: readonly SettingGuide[] = [
  {
    key: 'deleteDestination',
    unit: 'choice',
    choices: ['safe-zone', 'recycle-bin'],
    summary:
      '删除的文件去安全区还是直接进系统回收站。安全区会统计文件数与总大小（大目录删除慢一些），' +
      '换来「删太多先问一次」和插件内按条目恢复；回收站跳过统计，速度与文件数无关，' +
      '但超大删除不再额外确认、取回要去系统回收站。',
    effect:
      '改成 recycle-bin：删除更快，但不再统计大小、不触发按大小/条数的确认，恢复要用系统回收站。' +
      '改成 safe-zone：回到默认行为，保留插件内恢复与两道确认阈值。',
    range: 'safe-zone 或 recycle-bin；默认 safe-zone',
    defaultValue: 'safe-zone',
  },
  {
    key: 'retentionDays',
    unit: 'days',
    summary: '删掉的东西在安全区里放多少天。到期后移入系统回收站，不是永久删除。',
    effect: '调大：安全区停留更久，占用磁盘更久。调小：更早交给回收站。',
    range: '1 到 365 天；默认 1 天',
    defaultValue: 1,
  },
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
    key: 'autoPrune',
    unit: 'boolean',
    summary: '是否自动清理。关掉后过期条目不会被自动移走，只能手动清理。',
    effect: '关掉：安全区会持续变大，需要自己执行 /safe-delete clean。',
    range: 'on / off；默认 on',
    defaultValue: true,
  },
  {
    key: 'blockShellDeletes',
    unit: 'boolean',
    summary: '是否拦截裸 shell 的删除命令（rm -rf、Remove-Item -Recurse 等）。',
    effect: '关掉：模型可直接用 shell 删文件，且不可恢复。',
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

/** 英文文案与中文默认文案分开保存，避免在运行期拼接句子。 */
const ENGLISH_GUIDE_TEXT: Record<string, GuideText> = {
  deleteDestination: {
    summary:
      'Choose whether deleted files go to the safe zone or directly to the system recycle bin. ' +
      'The safe zone counts files and total size (large directories are slower), and enables ' +
      'extra confirmation plus per-entry recovery. The recycle bin skips counting, but oversized ' +
      'deletions are not confirmed and recovery happens in the system recycle bin.',
    effect:
      'recycle-bin: deletion is faster, but size/item-count confirmation and safe-zone statistics ' +
      'are skipped, and recovery uses the system recycle bin. safe-zone: restores the default ' +
      'confirmation thresholds and in-plugin recovery.',
    range: 'safe-zone or recycle-bin; default safe-zone',
  },
  retentionDays: {
    summary: 'How long deleted items stay in the safe zone. Expired items move to the system recycle bin; they are not permanently deleted.',
    effect: 'Increase: items stay longer and use disk space longer. Decrease: items move to the recycle bin sooner.',
    range: '1 to 365 days; default 1 day',
  },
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
  autoPrune: {
    summary: 'Whether expired entries are cleaned automatically. When off, only manual cleanup removes them.',
    effect: 'Off: the safe zone keeps growing; run /safe-delete clean yourself.',
    range: 'on / off; default on',
  },
  blockShellDeletes: {
    summary: 'Whether bare shell deletion commands (rm -rf, Remove-Item -Recurse, and similar) are intercepted.',
    effect: 'Off: the model can delete files directly through the shell, without recovery.',
    range: 'on / off; default on',
  },
  blockProtectedWrites: {
    summary: 'Whether writes to boot-critical files (profile manifests, patch layers, lockfiles, node_modules) are intercepted.',
    effect: 'Off: those files can be overwritten, which can prevent DSH from starting.',
    range: 'on / off; default on',
  },
}

/** 将宿主语言标签归一化；仅英语主标签命中英文，其余确定回退中文。 */
export function settingGuideLocale(locale?: string): SettingGuideLocale {
  return typeof locale === 'string' && locale.trim().toLowerCase().split(/[-_]/, 1)[0] === 'en'
    ? 'en'
    : 'zh'
}

/** 返回指定语言的全部说明；不传或未知语言为中文。 */
export function settingGuides(locale?: string): readonly SettingGuide[] {
  if (settingGuideLocale(locale) === 'zh') return SETTING_GUIDES
  return SETTING_GUIDES.map((guide) => ({ ...guide, ...ENGLISH_GUIDE_TEXT[guide.key] }))
}

/** 按 key 查说明；宿主可传入当前语言标签。 */
export function guideOf(key: string, locale?: string): SettingGuide | undefined {
  return settingGuides(locale).find((guide) => guide.key === key)
}

/** 人类可读的体积。 */
export function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${Number(value.toFixed(2))} ${units[index]}`
}

/** 把配置值格式化成带单位的可读文本。 */
export function formatSetting(guide: SettingGuide, value: unknown, locale?: string): string {
  const language = settingGuideLocale(locale)
  if (guide.unit === 'boolean') return value === true ? 'on' : 'off'
  if (guide.unit === 'choice') {
    if (typeof value === 'string') return value
    return language === 'en' ? '(not set)' : '(未设置)'
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return language === 'en' ? '(not set)' : '(未设置)'
  }
  switch (guide.unit) {
    case 'bytes':
      return humanBytes(value)
    case 'days':
      return language === 'en'
        ? `${value} ${value === 1 ? 'day' : 'days'}`
        : `${value} 天`
    case 'count':
      if (value === 0) return language === 'en'
        ? '0 (item-count confirmation disabled)'
        : '0（不按条目数确认）'
      return language === 'en' ? `${value} entries` : `${value} 条`
    default:
      return String(value)
  }
}

/** 解析结果。 */
export type ParseSetting =
  | { ok: true; value: number | boolean | string }
  | { ok: false; error: string }

/**
 * 解析用户输入的值。
 *
 * 支持带单位的写法（`20GB`、`500MB`），也支持纯数字（按该字段的单位解释）。
 * 范围检查与说明里的 `range` 保持一致；错误文案跟随宿主语言，未知语言回退中文。
 */
export function parseSetting(guide: SettingGuide, raw: string, locale?: string): ParseSetting {
  const language = settingGuideLocale(locale)
  const localized = language === 'en' ? { ...guide, ...ENGLISH_GUIDE_TEXT[guide.key] } : guide
  const text = raw.trim()
  if (text === '') {
    return language === 'en'
      ? { ok: false, error: `A value is required. ${localized.summary} (Range: ${localized.range})` }
      : { ok: false, error: `需要一个值。${localized.summary}（范围：${localized.range}）` }
  }

  if (guide.unit === 'boolean') {
    const lowered = text.toLowerCase()
    if (['on', 'true', '1', 'yes', '开'].includes(lowered)) return { ok: true, value: true }
    if (['off', 'false', '0', 'no', '关'].includes(lowered)) return { ok: true, value: false }
    return language === 'en'
      ? { ok: false, error: `Only on or off is accepted. ${localized.summary}` }
      : { ok: false, error: `只接受 on 或 off。${localized.summary}` }
  }

  if (guide.unit === 'choice') {
    const lowered = text.toLowerCase()
    const allowed = guide.choices ?? []
    if (allowed.includes(lowered)) return { ok: true, value: lowered }
    return language === 'en'
      ? { ok: false, error: `Accepted values: ${allowed.join(' or ')}. ${localized.summary}` }
      : { ok: false, error: `只接受 ${allowed.join(' 或 ')}。${localized.summary}` }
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
    if (bytes > 0 && bytes < 1024 * 1024) {
      return language === 'en'
        ? { ok: false, error: `Too small; enter at least 1 MB. Range: ${localized.range}` }
        : { ok: false, error: `太小了，至少 1MB。范围：${localized.range}` }
    }
    return { ok: true, value: bytes }
  }

  if (guide.unit === 'days') {
    const days = Math.round(amount)
    if (days < 1) return language === 'en'
      ? { ok: false, error: `Enter at least 1 day. Range: ${localized.range}` }
      : { ok: false, error: `至少 1 天。范围：${localized.range}` }
    if (days > 365) return language === 'en'
      ? { ok: false, error: `Enter at most 365 days. Range: ${localized.range}` }
      : { ok: false, error: `最多 365 天。范围：${localized.range}` }
    return { ok: true, value: days }
  }

  const count = Math.round(amount)
  if (count < 0) return language === 'en'
    ? { ok: false, error: `The value cannot be negative. Range: ${localized.range}` }
    : { ok: false, error: `不能是负数。范围：${localized.range}` }
  return { ok: true, value: count }
}
