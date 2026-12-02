/**
 * 插件页里的「安全删除设置」表单（v3.0.0 纯回收站架构）。
 *
 * @module dsh-safe-delete/client
 */
import { Component, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { FocusEvent, ReactElement, ReactNode } from 'react'

import en from '../../locale/en.json'
import zh from '../../locale/zh.json'
import {
  asConfigForm,
  coerceFieldValue,
  defaultTranslate,
  displayValueOf,
  EMPTY_FORM_SNAPSHOT,
  FIELDS,
  NAMESPACE,
  numericOf,
  pickNamespace,
  snapshotValueOf,
  unitOf,
  unwrapRemote,
  unwrapVolatile,
  type ConfigForm,
  type SettingsRemote,
  type Translate,
} from './protocol'

interface ClientContext {
  inject?: (services: string[], callback: (scoped: Record<string, unknown>) => unknown) => unknown
  effect?: (fn: () => unknown) => unknown
  slots?: {
    register?: (slot: Record<string, unknown>) => unknown
  }
  locale?: {
    register?: (ns: string, resources: Record<string, unknown>) => unknown
  }
}

export interface SafeZoneSettingsDependencies {
  remote?: SettingsRemote
  form?: ConfigForm
}

let capturedRemote: SettingsRemote | undefined
let capturedForm: ConfigForm | undefined

function showFocusOutline(event: FocusEvent<HTMLElement>): void {
  event.currentTarget.style.outline = '2px solid #3355ff'
  event.currentTarget.style.outlineOffset = '2px'
}

function clearFocusOutline(event: FocusEvent<HTMLElement>): void {
  event.currentTarget.style.outline = ''
  event.currentTarget.style.outlineOffset = ''
}

function emptySubscribe(): () => void {
  return () => {}
}

function readNamespaceFromPayload(payload: unknown): { value: Record<string, unknown>; revision: number | undefined } {
  // 形状不可信时先验再读
  const isEntry = (entry: unknown): boolean => {
    if (entry === null || typeof entry !== 'object') return false
    const record = entry as Record<string, unknown>
    return typeof record['ns'] === 'string' || typeof record['id'] === 'string'
  }
  if (Array.isArray(payload) && payload.some(isEntry)) return pickNamespace(payload)
  return pickNamespace(payload)
}

class SettingsBoundary extends Component<{ fallback: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  override render(): ReactNode {
    if (this.state.failed) return <div role="alert">{this.props.fallback}</div>
    return this.props.children
  }
}

function SafeZoneSettingsBody({
  t = defaultTranslate,
  dependencies,
  view = 'config',
}: {
  t?: Translate
  dependencies?: SafeZoneSettingsDependencies
  view?: 'config' | 'summary'
}): ReactElement {
  const remote = dependencies?.remote ?? capturedRemote
  const form = dependencies?.form ?? capturedForm

  const subscribe = useCallback(
    (listener: () => void) => (form !== undefined ? form.subscribe(listener) : emptySubscribe()),
    [form],
  )
  const getSnapshot = useCallback(
    () => (form !== undefined ? form.getSnapshot() : EMPTY_FORM_SNAPSHOT),
    [form],
  )
  const formSnapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const [values, setValues] = useState<Record<string, unknown>>(() => ({ ...(snapshotValueOf(formSnapshot) ?? {}) }))
  const [revision, setRevision] = useState<number | undefined>(formSnapshot.revision)
  const [loading, setLoading] = useState<boolean>(
    form !== undefined ? formSnapshot.status === 'loading' || formSnapshot.loading === true : remote !== undefined,
  )
  const [saving, setSaving] = useState<boolean>(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const valuesRef = useRef(values)
  valuesRef.current = values

  useEffect(() => {
    if (form === undefined) return
    if (formSnapshot.status === 'loading' || formSnapshot.loading === true) {
      setLoading(true)
      return
    }
    setLoading(false)
    if (formSnapshot.status === 'unavailable') {
      setNotice(t('hostRejected'))
      return
    }
    setRevision(formSnapshot.revision)
    const snapVals = snapshotValueOf(formSnapshot)
    if (snapVals === undefined) {
      setNotice(t('noConfig'))
      return
    }
    setValues((prev) => {
      const merged: Record<string, unknown> = { ...snapVals }
      for (const spec of FIELDS) {
        const draftKey = `${spec.key}.draft`
        const unitKey = `${spec.key}.unit`
        if (typeof prev[draftKey] === 'string') {
          merged[draftKey] = prev[draftKey]
        }
        if (prev[unitKey] === 'MB' || prev[unitKey] === 'GB') {
          merged[unitKey] = prev[unitKey]
        }
      }
      valuesRef.current = merged
      return merged
    })
    if (Object.keys(snapVals).length === 0) {
      setNotice(t('noConfig'))
    }
  }, [form, formSnapshot, t])

  useEffect(() => {
    if (form !== undefined || remote === undefined || typeof remote.describe !== 'function') return
    let alive = true
    setLoading(true)
    void (async () => {
      try {
        const raw = await remote.describe!()
        if (!alive) return
        const unwrapped = unwrapRemote(raw, t('hostRejected'))
        if (!unwrapped.ok) {
          setNotice(t('readFailed', { error: unwrapped.error }))
          return
        }
        const nsView = readNamespaceFromPayload(unwrapped.value)
        const loaded = { ...nsView.value }
        valuesRef.current = loaded
        setValues(loaded)
        setRevision(nsView.revision)
        if (Object.keys(nsView.value).length === 0) setNotice(t('noConfig'))
      } catch (err) {
        if (alive) setNotice(t('readFailed', { error: err instanceof Error ? err.message : String(err) }))
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [form, remote, t])

  const setDraft = useCallback((key: string, raw: string) => {
    const prev = valuesRef.current
    const next: Record<string, unknown> = { ...prev, [`${key}.draft`]: raw }
    const spec = FIELDS.find((f) => f.key === key)
    if (spec?.kind === 'bytes' && prev[`${key}.unit`] === undefined) {
      // 用户没碰单位下拉只改数字时，锁定当时显示的自然单位，防止保存回读后单位跳变
      next[`${key}.unit`] = unitOf(spec, prev)
    }
    valuesRef.current = next
    setValues(next)
    setErrors((prevErr) => {
      if (prevErr[key] === undefined) return prevErr
      const nextErr = { ...prevErr }
      delete nextErr[key]
      return nextErr
    })
  }, [])

  const setUnit = useCallback((key: string, unit: 'MB' | 'GB') => {
    const prev = valuesRef.current
    const next: Record<string, unknown> = { ...prev, [`${key}.unit`]: unit }
    valuesRef.current = next
    setValues(next)
  }, [])

  const save = useCallback(async () => {
    const activeForm = dependencies?.form ?? capturedForm
    const activeRemote = dependencies?.remote ?? capturedRemote
    const canFormMutate = activeForm !== undefined && typeof activeForm.mutate === 'function'
    const canRemoteMutate = activeRemote !== undefined && typeof activeRemote.mutate === 'function'
    if (!canFormMutate && !canRemoteMutate) {
      setNotice(t('saveUnavailable'))
      return
    }
    const current = valuesRef.current
    const submittedDrafts: Record<string, unknown> = {}
    const submittedUnits: Record<string, 'MB' | 'GB'> = {}
    const submittedExplicitUnits: Record<string, unknown> = {}
    const nextErrors: Record<string, string> = {}
    const payload: Record<string, number> = {}

    for (const spec of FIELDS) {
      submittedDrafts[spec.key] = current[`${spec.key}.draft`]
      submittedExplicitUnits[spec.key] = current[`${spec.key}.unit`]
      const rawText = displayValueOf(spec, current)
      const chosenUnit = unitOf(spec, current)
      submittedUnits[spec.key] = chosenUnit
      const coerced = coerceFieldValue(spec, rawText, chosenUnit, t)
      if (!coerced.ok) {
        nextErrors[spec.key] = coerced.error
      } else {
        payload[spec.key] = coerced.value
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      setNotice(t('invalidFields'))
      return
    }

    const mergeAfterSave = (base: Record<string, unknown>): boolean => {
      const live = valuesRef.current
      let hasNewer = false
      const merged: Record<string, unknown> = { ...base }
      for (const spec of FIELDS) {
        const draftKey = `${spec.key}.draft`
        const unitKey = `${spec.key}.unit`
        const draftChanged = live[draftKey] !== submittedDrafts[spec.key] && live[draftKey] !== undefined
        const unitChanged = live[unitKey] !== submittedExplicitUnits[spec.key] && live[unitKey] !== undefined
        if (draftChanged) {
          merged[draftKey] = live[draftKey]
          hasNewer = true
        }
        if (unitChanged) {
          merged[unitKey] = live[unitKey]
          hasNewer = true
        } else if (draftChanged && spec.kind === 'bytes') {
          // 保存期间只改了数字没碰下拉框：锁定保存前显示用的单位（含隐式自然单位）
          merged[unitKey] = live[unitKey] ?? submittedUnits[spec.key]
        }
      }
      valuesRef.current = merged
      setValues(merged)
      return hasNewer
    }

    setSaving(true)
    setErrors({})
    try {
      const ops = Object.entries(payload).map(([key, value]) => ({ op: 'set' as const, path: [key], value }))
      if (canFormMutate) {
        const result = await activeForm!.mutate!(ops, revision)
        if (result === false) {
          setNotice(t('saveFailed', { error: t('hostRejected') }))
          return
        }
        const reply = unwrapRemote(result, t('hostRejected'))
        if (!reply.ok) {
          setNotice(t('saveFailed', { error: reply.error }))
          return
        }
        const latest = activeForm!.getSnapshot()
        const latestVals = snapshotValueOf(latest) ?? {}
        setRevision(latest.revision)
        const confirmed = Object.entries(payload).every(([k, v]) => unwrapVolatile(latestVals[k]) === v)
        const hasNewer = mergeAfterSave(latestVals)
        setNotice(!confirmed ? t('saveUnconfirmed') : hasNewer ? t('savedWithNewer') : t('savedRestart'))
        return
      }
      const result = await activeRemote!.mutate!(NAMESPACE, ops, revision)
      const reply = unwrapRemote(result, t('hostRejected'))
      if (!reply.ok) {
        setNotice(t('saveFailed', { error: reply.error }))
        return
      }
      if (typeof activeRemote!.describe === 'function') {
        const refreshed = unwrapRemote(await activeRemote!.describe(), t('hostRejected'))
        if (refreshed.ok) {
          const nsView = readNamespaceFromPayload(refreshed.value)
          setRevision(nsView.revision)
          const confirmed = Object.entries(payload).every(([k, v]) => unwrapVolatile(nsView.value[k]) === v)
          const hasNewer = mergeAfterSave(nsView.value)
          setNotice(!confirmed ? t('saveUnconfirmed') : hasNewer ? t('savedWithNewer') : t('savedRestart'))
          return
        }
      }
      const hasNewer = mergeAfterSave(payload)
      setNotice(hasNewer ? t('savedWithNewer') : t('savedRestart'))
    } catch (err) {
      setNotice(t('saveFailed', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setSaving(false)
    }
  }, [dependencies?.form, dependencies?.remote, revision, t])

  const dirty = useMemo(
    () =>
      FIELDS.some((spec) => {
        const draft = values[`${spec.key}.draft`]
        const unit = values[`${spec.key}.unit`]
        const savedValue = numericOf(values, spec.key, spec.fallback)
        const baseSnapshot: Record<string, unknown> = { [spec.key]: savedValue }
        if (typeof draft === 'string' && draft !== displayValueOf(spec, baseSnapshot)) return true
        if (spec.kind === 'bytes' && (unit === 'MB' || unit === 'GB') && unit !== unitOf(spec, baseSnapshot)) {
          return true
        }
        return false
      }),
    [values],
  )

  if (view === 'summary') {
    return <div>{t('settingsSummary')}</div>
  }

  return (
    <section
      aria-label={t('settingsTitle')}
      style={{
        display: 'grid',
        gap: '14px',
        padding: '16px',
        border: '1px solid var(--dsw-alias-border-l3, #d0d7de)',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        background: 'var(--dsw-alias-bg-surface, transparent)',
      }}
    >
      <header>
        <h3 style={{ margin: 0 }}>{t('settingsTitle')}</h3>
        <p style={{ margin: '4px 0 0', opacity: 0.75 }}>{t('restartNotice')}</p>
      </header>

      {loading ? (
        <div>{t('loading')}</div>
      ) : (
        <>
          {remote === undefined && form === undefined ? <div role="status">{t('remoteUnavailable')}</div> : null}
          {FIELDS.map((spec) => {
            const val = displayValueOf(spec, values)
            const unit = unitOf(spec, values)
            const err = errors[spec.key]
            return (
              <div
                key={spec.key}
                style={{
                  display: 'grid',
                  gridTemplateColumns: '150px minmax(0, 1fr)',
                  alignItems: 'start',
                  gap: '6px 12px',
                }}
              >
                <label htmlFor={`dsd-${spec.key}`} style={{ paddingTop: '6px' }}>
                  {t(spec.label)}
                </label>
                <div style={{ display: 'grid', gap: '4px' }}>
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                    <input
                      id={`dsd-${spec.key}`}
                      type="text"
                      value={val}
                      aria-label={t(spec.label)}
                      aria-invalid={err !== undefined}
                      onFocus={showFocusOutline}
                      onBlur={clearFocusOutline}
                      onChange={(e) => setDraft(spec.key, e.target.value)}
                    />
                    {spec.kind === 'bytes' ? (
                      <select
                        value={unit}
                        aria-label={t('bytesUnitLabel', { label: t(spec.label) })}
                        onFocus={showFocusOutline}
                        onBlur={clearFocusOutline}
                        onChange={(e) => setUnit(spec.key, e.target.value === 'MB' ? 'MB' : 'GB')}
                      >
                        <option value="GB">GB</option>
                        <option value="MB">MB</option>
                      </select>
                    ) : null}
                  </div>
                  <small style={{ opacity: 0.75 }}>{t(spec.hint)}</small>
                  {err !== undefined ? <small role="alert">{err}</small> : null}
                </div>
              </div>
            )
          })}

          {dirty ? (
            <div>
              <button
                type="button"
                disabled={saving}
                onFocus={showFocusOutline}
                onBlur={clearFocusOutline}
                onClick={() => void save()}
              >
                {saving ? t('saving') : t('save')}
              </button>
            </div>
          ) : null}
          {notice !== undefined ? <div role="status">{notice}</div> : null}
        </>
      )}
    </section>
  )
}

export function SafeZoneSettings(props: {
  t?: Translate
  dependencies?: SafeZoneSettingsDependencies
  view?: 'config' | 'summary'
} = {}): ReactElement {
  const t = props.t ?? defaultTranslate
  return (
    <SettingsBoundary fallback={t('renderError')}>
      <SafeZoneSettingsBody {...props} />
    </SettingsBoundary>
  )
}

export const inject = ['slots', 'locale']

export function apply(ctx: ClientContext): void {
  const guarded = (step: string, run: () => void): void => {
    try {
      run()
    } catch (error) {
      console.warn(`[dsh-safe-delete] ${step} failed:`, error)
    }
  }

  guarded('locale.register', () => {
    if (typeof ctx.locale?.register === 'function') {
      ctx.locale.register(NAMESPACE, { zh, en })
    } else {
      console.warn('[dsh-safe-delete] locale.register is unavailable; slot labels may not resolve.')
    }
  })

  if (typeof ctx.inject !== 'function') {
    console.warn('[dsh-safe-delete] ctx.inject is unavailable; settings remote was not captured.')
    console.warn('[dsh-safe-delete] ctx.inject is unavailable; the settings form was not registered.')
    return
  }

  guarded('inject.remote', () => {
    ctx.inject!(['remote'], (scoped) => {
      const settings = (scoped as { remote?: { settings?: SettingsRemote } }).remote?.settings
      if (settings !== undefined) capturedRemote = settings
    })
  })

  guarded('inject.configForms', () => {
    ctx.inject!(['configForms', 'slots'], (scoped) => {
      const service = scoped as {
        slots?: {
          register?: (
            meta: { name: string; key: string; locale: string },
            render: (props: { t: Translate; view: 'summary' | 'page' }) => ReactNode,
          ) => unknown
          inject?: (name: string, fn: () => unknown) => unknown
        }
        effect?: (fn: () => unknown, label?: string) => unknown
        configForms?: {
          get?: (ns: string) => unknown
          whileServed?: (namespaces: string[], register: () => void) => unknown
        }
      }
      const forms = service.configForms
      if (forms?.get === undefined || forms.whileServed === undefined) {
        console.error(
          '[dsh-safe-delete] configForms service is missing get()/whileServed(); the settings form will not appear.',
        )
        return
      }
      try {
        capturedForm = asConfigForm(forms.get(NAMESPACE))
      } catch (error) {
        capturedForm = undefined
        console.error(`[dsh-safe-delete] configForms.get("${NAMESPACE}") threw:`, error)
      }

      const slots = service.slots ?? (ctx.slots as typeof service.slots)
      const attach = (): unknown => {
        const slot = slots?.register?.(
          { name: 'plugins.bundle.config', key: NAMESPACE, locale: NAMESPACE },
          ({ t, view }: { t: Translate; view: 'summary' | 'page' }) => {
            if (view === 'summary') return t('settingsSummary')
            return <SafeZoneSettings t={t} />
          },
        )
        console.info('[dsh-safe-delete] registered plugins.bundle.config')
        return slot
      }

      const runWhileServed = (): unknown =>
        forms.whileServed?.([NAMESPACE], () => slots?.inject?.('plugins.bundle.config', attach))

      const effect = service.effect ?? (ctx.effect as typeof service.effect)
      if (typeof effect === 'function') {
        effect(runWhileServed, 'dsh-safe-delete: plugins-page card')
      } else {
        runWhileServed()
      }
    })
  })
}
