/**
 * 设置表单纯协议与数值换算辅助函数（无 React 状态依赖）。
 */
import zh from '../../locale/zh.json'

export type LocaleKey = Exclude<keyof typeof zh, 'meta'>
export type Translate = (key: LocaleKey, params?: Record<string, string>) => string

export const NAMESPACE = 'dsh-safe-delete'
export const MB = 1024 * 1024
export const GB = 1024 * MB

export interface FieldSpec {
  key: 'confirmFileCount' | 'confirmBytes'
  label: LocaleKey
  hint: LocaleKey
  kind: 'integer' | 'bytes'
  min: number
  max?: number
  fallback: number
}

export const FIELDS: readonly FieldSpec[] = [
  {
    key: 'confirmFileCount',
    label: 'confirmFileCountLabel',
    hint: 'confirmFileCountHint',
    kind: 'integer',
    min: 0,
    fallback: 5000,
  },
  {
    key: 'confirmBytes',
    label: 'confirmBytesLabel',
    hint: 'confirmBytesHint',
    kind: 'bytes',
    min: 0,
    fallback: 2 * GB,
  },
]

export interface SettingsRemote {
  describe?: () => Promise<unknown>
  mutate?: (
    ns: string,
    ops: Array<{ op: 'set'; path: string[]; value: unknown }>,
    revision?: number,
  ) => Promise<unknown>
}

export interface ConfigFormSnapshot {
  status?: 'loading' | 'ready' | 'unavailable'
  value?: Record<string, unknown> | undefined
  values?: Record<string, unknown> | undefined
  revision?: number | undefined
  writable?: boolean
  loading?: boolean
}

export interface ConfigForm {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => ConfigFormSnapshot
  mutate?: (
    ops: readonly { op: 'set'; path: readonly string[]; value: unknown }[],
    expectedRevision?: number,
  ) => Promise<unknown>
}

export interface NamespaceView {
  value: Record<string, unknown>
  revision: number | undefined
}

export const EMPTY_FORM_SNAPSHOT: ConfigFormSnapshot = {
  status: 'loading',
  value: undefined,
  revision: undefined,
  writable: false,
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function snapshotValueOf(snapshot: ConfigFormSnapshot): Record<string, unknown> | undefined {
  if (isPlainRecord(snapshot.value)) return snapshot.value
  if (isPlainRecord(snapshot.values)) return snapshot.values
  return undefined
}

function dictionaryOf(resource: Record<string, unknown>): Record<LocaleKey, string> {
  const out = {} as Record<LocaleKey, string>
  for (const [k, v] of Object.entries(resource)) {
    if (k !== 'meta' && typeof v === 'string') out[k as LocaleKey] = v
  }
  return out
}

const ZH_DICTIONARY = dictionaryOf(zh)

export const defaultTranslate: Translate = (key, params) => {
  const template = ZH_DICTIONARY[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (m, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? (params[name] ?? m) : m,
  )
}

export function unwrapVolatile(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get: () => unknown }).get()
  }
  return value
}

export function numericOf(source: Record<string, unknown>, key: string, fallback: number): number {
  const value = unwrapVolatile(source[key])
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function naturalBytesUnit(bytes: number): 'MB' | 'GB' {
  if (bytes === 0) return 'GB'
  return bytes >= GB && bytes % GB === 0 ? 'GB' : 'MB'
}

export function toBytesInput(value: number): { amount: string; unit: 'MB' | 'GB' } {
  const unit = naturalBytesUnit(value)
  if (value === 0) return { amount: '0', unit }
  const divisor = unit === 'GB' ? GB : MB
  const amount = value / divisor
  return { amount: Number.isInteger(amount) ? String(amount) : String(Number(amount.toFixed(2))), unit }
}

export function formatSavedFieldValue(spec: FieldSpec, savedValue: number, explicitUnit?: 'MB' | 'GB'): string {
  if (spec.kind === 'bytes') {
    if (explicitUnit === 'MB' || explicitUnit === 'GB') {
      const divisor = explicitUnit === 'GB' ? GB : MB
      const amount = savedValue / divisor
      return Number.isInteger(amount) ? String(amount) : String(Number(amount.toFixed(2)))
    }
    return toBytesInput(savedValue).amount
  }
  return String(savedValue)
}

export function displayValueOf(spec: FieldSpec, source: Record<string, unknown>): string {
  const draft = source[`${spec.key}.draft`]
  if (typeof draft === 'string') return draft
  const current = numericOf(source, spec.key, spec.fallback)
  const explicit = source[`${spec.key}.unit`]
  return formatSavedFieldValue(spec, current, explicit === 'MB' || explicit === 'GB' ? explicit : undefined)
}

export function unitOf(spec: FieldSpec, source: Record<string, unknown>): 'MB' | 'GB' {
  const explicit = source[`${spec.key}.unit`]
  if (explicit === 'MB' || explicit === 'GB') return explicit
  return naturalBytesUnit(numericOf(source, spec.key, spec.fallback))
}

export function coerceFieldValue(
  spec: FieldSpec,
  rawText: string,
  unit: 'MB' | 'GB',
  t: Translate,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = rawText.trim()
  if (trimmed === '') return { ok: false, error: t('invalidNumber') }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num < 0) return { ok: false, error: t('invalidNumber') }

  if (spec.kind === 'integer') {
    if (!Number.isInteger(num)) return { ok: false, error: t('invalidNumber') }
    if (!Number.isSafeInteger(num)) return { ok: false, error: t('aboveMaximum') }
    if (num < spec.min) return { ok: false, error: t('belowMinimum') }
    if (spec.max !== undefined && num > spec.max) return { ok: false, error: t('aboveMaximum') }
    return { ok: true, value: num }
  }

  const bytes = Math.round(num * (unit === 'GB' ? GB : MB))
  if (!Number.isSafeInteger(bytes)) return { ok: false, error: t('aboveMaximum') }
  if (num > 0 && bytes < MB) return { ok: false, error: t('belowBytesMinimum') }
  if (spec.max !== undefined && bytes > spec.max) return { ok: false, error: t('aboveMaximum') }
  return { ok: true, value: bytes }
}

export function asConfigForm(value: unknown): ConfigForm | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as Partial<ConfigForm>
  if (typeof candidate.subscribe !== 'function' || typeof candidate.getSnapshot !== 'function') return undefined
  return candidate as ConfigForm
}

function namespaceViewFromEntry(entry: unknown): NamespaceView | undefined {
  if (!isPlainRecord(entry)) return undefined
  const name = typeof entry['ns'] === 'string' ? entry['ns'] : entry['id']
  if (name !== NAMESPACE) return undefined
  const value = entry['value']
  const revision = typeof entry['revision'] === 'number' && Number.isFinite(entry['revision']) ? entry['revision'] : undefined
  return {
    value: isPlainRecord(value) ? value : {},
    revision,
  }
}

export function pickNamespace(payload: unknown): NamespaceView {
  const empty: NamespaceView = { value: {}, revision: undefined }
  if (payload === null || typeof payload !== 'object') return empty

  if (Array.isArray(payload)) {
    for (const entry of payload) {
      const found = namespaceViewFromEntry(entry)
      if (found !== undefined) return found
    }
    return empty
  }

  const record = payload as Record<string, unknown>
  if (Array.isArray(record['namespaces'])) {
    for (const entry of record['namespaces']) {
      const found = namespaceViewFromEntry(entry)
      if (found !== undefined) return found
    }
  }
  return namespaceViewFromEntry(payload) ?? empty
}

export function unwrapRemote(
  result: unknown,
  fallbackError: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (result !== null && typeof result === 'object' && 'ok' in (result as object)) {
    const envelope = result as { ok?: unknown; value?: unknown; error?: unknown }
    if (envelope.ok === false) {
      const err = envelope.error
      const text =
        typeof err === 'string' && err.trim() !== ''
          ? err
          : err !== null && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
            ? (err as { message: string }).message
            : fallbackError
      return { ok: false, error: text }
    }
    if (envelope.ok === true) return { ok: true, value: envelope.value }
  }
  return { ok: true, value: result }
}
