/**
 * `/safe-delete` 斜杠命令处理器（纯回收站模式）。
 */
import type { PermanentDeleteRisk } from './recycle'
import {
  SETTING_GUIDES,
  formatSetting,
  guideOf,
  parseSetting,
  settingGuideLocale,
  settingGuides,
  type SettingGuide,
} from './settings-guide'

export type CommandReply = { kind: 'success' | 'error'; text: string }

export interface CommandExecutionContext {
  permanentDeleteRisk?: () => PermanentDeleteRisk
  locale?: string
}

export interface CommandDeps {
  delete: (
    path: string,
    options: { preview: boolean },
    context?: CommandExecutionContext,
  ) => Promise<{ ok: boolean; text: string }>
  readConfig: () => Promise<Record<string, unknown>>
  writeConfig: (key: string, value: number | boolean) => Promise<{ ok: boolean; error?: string }>
  status: () => Promise<string>
}

const HELP = `安全删除 —— 把删除统一送入系统回收站

用法：
  /safe-delete <路径>              把文件或目录移入系统回收站
  /safe-delete <路径> --preview    只看会发生什么，不真的移动
  /safe-delete config              查看所有可配置项、当前值、含义与范围
  /safe-delete config <项> <值>     修改一项配置（例如 config confirmBytes 512MB）
  /safe-delete status              查看回收站状态、策略风险与阈值配置

提示：删除的文件会直接进入系统回收站，可在回收站中还原。`

const HELP_EN = `Safe Delete — move deletions to the system recycle bin

Usage:
  /safe-delete <path>              Move a file or directory to the system recycle bin
  /safe-delete <path> --preview    Dry-run without moving anything
  /safe-delete config              Show all settings, values, and ranges
  /safe-delete config <key> <val>  Update a setting (e.g. config confirmBytes 512MB)
  /safe-delete status              Show recycle-bin status, policy risk, and thresholds

Tip: deleted files go directly to your OS Recycle Bin / Trash and can be restored there.`

export function renderConfigList(
  values: Record<string, unknown>,
  guides: readonly SettingGuide[] = SETTING_GUIDES,
  locale?: string,
): string {
  const language = settingGuideLocale(locale)
  const lines: string[] = language === 'en'
    ? ['Configurable items (change with /safe-delete config <key> <value>)', '']
    : ['可配置项（改法：/safe-delete config <项> <值>）', '']
  for (const guide of guides) {
    const raw = values[guide.key]
    const value = raw === undefined ? guide.defaultValue : raw
    lines.push(`${guide.key}  =  ${formatSetting(guide, value, locale)}`)
    lines.push(language === 'en' ? `  Purpose: ${guide.summary}` : `  作用：${guide.summary}`)
    lines.push(language === 'en' ? `  Impact: ${guide.effect}` : `  影响：${guide.effect}`)
    lines.push(language === 'en' ? `  Range: ${guide.range}` : `  范围：${guide.range}`)
    lines.push('')
  }
  lines.push(language === 'en' ? 'Examples:' : '示例：')
  lines.push(language === 'en'
    ? '  /safe-delete config confirmBytes 512MB  confirm deletions above 512 MB'
    : '  /safe-delete config confirmBytes 512MB  超过 512 MB 的删除要确认')
  lines.push(language === 'en'
    ? '  /safe-delete config confirmFileCount 100  confirm deletions above 100 entries'
    : '  /safe-delete config confirmFileCount 100 超过 100 条的删除要确认')
  return lines.join('\n')
}

export function renderConfigDetail(guide: SettingGuide, values: Record<string, unknown>, locale?: string): string {
  const raw = values[guide.key]
  const value = raw === undefined ? guide.defaultValue : raw
  const english = settingGuideLocale(locale) === 'en'
  return [
    `${guide.key} = ${formatSetting(guide, value, locale)}${english ? ' (current)' : '（当前）'}`,
    '',
    english ? `Purpose: ${guide.summary}` : `作用：${guide.summary}`,
    english ? `Impact: ${guide.effect}` : `影响：${guide.effect}`,
    english ? `Range: ${guide.range}` : `范围：${guide.range}`,
    english ? `Default: ${formatSetting(guide, guide.defaultValue, locale)}` : `默认：${formatSetting(guide, guide.defaultValue, locale)}`,
    '',
    english ? `Change with: /safe-delete config ${guide.key} <value>` : `改法：/safe-delete config ${guide.key} <值>`,
  ].join('\n')
}

const SUBCOMMANDS = new Set(['config', 'status', 'help', '--help', '-h'])

function isSpaceChar(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12
}

function stripStandaloneFlag(text: string, flag: string): { text: string; removed: boolean } {
  if (!text.includes(flag)) return { text, removed: false }
  const spans: Array<{ start: number; end: number }> = []
  let quote: "'" | '"' | null = null
  let segStart = -1
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      if (segStart === -1) segStart = i
      quote = ch
      continue
    }
    if (isSpaceChar(text.charCodeAt(i))) {
      if (segStart !== -1) {
        spans.push({ start: segStart, end: i })
        segStart = -1
      }
      continue
    }
    if (segStart === -1) segStart = i
  }
  if (segStart !== -1) spans.push({ start: segStart, end: text.length })

  let out = text
  let removed = false
  for (let k = spans.length - 1; k >= 0; k -= 1) {
    const span = spans[k] as { start: number; end: number }
    if (out.slice(span.start, span.end) !== flag) continue
    let cutFrom = span.start
    while (cutFrom > 0 && isSpaceChar(out.charCodeAt(cutFrom - 1))) cutFrom -= 1
    let cutTo = span.end
    if (cutFrom === span.start) {
      while (cutTo < out.length && isSpaceChar(out.charCodeAt(cutTo))) cutTo += 1
    }
    out = out.slice(0, cutFrom) + out.slice(cutTo)
    removed = true
  }
  return { text: out, removed }
}

function stripOuterPathQuotes(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length < 2) return trimmed
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  return (first === "'" || first === '"') && last === first
    ? trimmed.slice(1, -1)
    : trimmed
}

function splitCommand(rawInput: string): { verb: string; rest: string } {
  const trimmed = rawInput.trim()
  if (trimmed === '') return { verb: '', rest: '' }
  const space = trimmed.search(/\s/)
  const first = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase()
  if (!SUBCOMMANDS.has(first)) return { verb: '', rest: trimmed }
  return { verb: first, rest: space === -1 ? '' : trimmed.slice(space + 1).trim() }
}

export async function runCommand(
  rawInput: string,
  deps: CommandDeps,
  context: CommandExecutionContext = {},
): Promise<CommandReply> {
  const { verb, rest } = splitCommand(rawInput)
  const locale = context.locale
  const english = settingGuideLocale(locale) === 'en'
  if (verb === '' && rest === '') return { kind: 'success', text: english ? HELP_EN : HELP }
  if (verb === 'help' || verb === '--help' || verb === '-h') return { kind: 'success', text: english ? HELP_EN : HELP }
  try {
  if (verb === 'status') return { kind: 'success', text: await deps.status() }

  if (verb === 'config') {
    if (rest === '') {
      const values = await deps.readConfig()
      return { kind: 'success', text: renderConfigList(values, settingGuides(locale), locale) }
    }
    const parts = rest.split(/\s+/)
    const key = parts[0] ?? ''
    const guide = guideOf(key, locale)
    if (guide === undefined) {
      const known = settingGuides(locale).map((item) => item.key).join(english ? ', ' : '、')
      return {
        kind: 'error',
        text: english
          ? `Unknown setting "${key}". Available settings: ${known}\n\nSee all details: /safe-delete config`
          : `没有 "${key}" 这一项。可配置项：${known}\n\n查看全部说明：/safe-delete config`,
      }
    }
    if (parts.length < 2) {
      const values = await deps.readConfig()
      return { kind: 'success', text: renderConfigDetail(guide, values, locale) }
    }
    const valueText = parts.slice(1).join(' ')
    const parsed = parseSetting(guide, valueText, locale)
    if (!parsed.ok) return { kind: 'error', text: parsed.error }
    const written = await deps.writeConfig(guide.key, parsed.value)
    if (!written.ok) {
      return {
        kind: 'error',
        text: english
          ? `Save failed: ${written.error ?? 'unknown reason'} (configuration unchanged)`
          : `保存失败：${written.error ?? '未知原因'}（配置未改动）`,
      }
    }
    return {
      kind: 'success',
      text: english
        ? `Set ${guide.key} to ${formatSetting(guide, parsed.value, locale)}.\nRestart DSH for changes to take effect.\n\nPurpose: ${guide.summary}`
        : `已把 ${guide.key} 设为 ${formatSetting(guide, parsed.value, locale)}。\n重启 DSH 后生效。\n\n作用：${guide.summary}`,
    }
  }

  const stripped = stripStandaloneFlag(rest, '--preview')
  const preview = stripped.removed
  const targetPath = stripOuterPathQuotes(stripped.text).trim()
  if (targetPath === '') {
    return {
      kind: 'error',
      text: english
        ? 'What would you like to delete? Usage: /safe-delete <path>\nExample: /safe-delete C:\\Work\\proj\\build'
        : '要删除什么？用法：/safe-delete <路径>\n例如：/safe-delete C:\\Work\\proj\\build',
    }
  }
  const result = await deps.delete(targetPath, { preview }, context)
  return { kind: result.ok ? 'success' : 'error', text: result.text }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return {
      kind: 'error',
      text: english ? `Command failed: ${reason}` : `命令执行失败：${reason}`,
    }
  }
}
