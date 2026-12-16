/**
 * 插件详情页「安全删除设置」表单与版本更新检查入口。
 *
 * @module dsh-safe-delete/client
 */
import { Component, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { FocusEvent, KeyboardEvent, ReactElement, ReactNode } from 'react'

import en from '../../locale/en.json'
import zh from '../../locale/zh.json'
import { ensurePageStyles } from './css'
import {
  asConfigForm,
  coerceFieldValue,
  defaultTranslate,
  displayValueOf,
  EMPTY_FORM_SNAPSHOT,
  FIELDS,
  formatSavedFieldValue,
  NAMESPACE,
  naturalBytesUnit,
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
import {
  checkLatestRelease,
  PLUGIN_VERSION,
  RELEASE_PAGE_URL,
  type UpdateCheckResult,
} from './update-check'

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
const FIELD_BY_KEY = new Map(FIELDS.map((f) => [f.key, f]))

function isEmptyRecord(record: Record<string, unknown>): boolean {
  for (const _ in record) return false
  return true
}

function showFocusOutline(event: FocusEvent<HTMLElement>): void {
  event.currentTarget.style.outline = '2px solid var(--dsw-alias-state-business-primary, Highlight)'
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
  // 形状不可信时先验再读：数组元素不含 ns/id 时直接返回空视图，避免无效扫描
  if (Array.isArray(payload)) {
    const hasNamedEntry = payload.some((entry) => {
      if (entry === null || typeof entry !== 'object') return false
      const record = entry as Record<string, unknown>
      return typeof record['ns'] === 'string' || typeof record['id'] === 'string'
    })
    if (!hasNamedEntry) return { value: {}, revision: undefined }
  }
  return pickNamespace(payload)
}

function ShieldIcon(): ReactElement {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  )
}

function RefreshIcon(): ReactElement {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  )
}

function ChevronIcon(): ReactElement {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <polyline points="9 6 15 12 9 18" />
    </svg>
  )
}

function SettingsGroupCard({
  id,
  icon,
  title,
  subtitle,
  badge,
  open,
  onToggle,
  children,
}: {
  id: string
  icon: ReactNode
  title: string
  subtitle: string
  badge?: ReactNode
  open: boolean
  onToggle: () => void
  children: ReactNode
}): ReactElement {
  const bodyWrapRef = useRef<HTMLDivElement | null>(null)
  const headerId = `dsd-${id}-hdr`
  const bodyId = `dsd-${id}-body`

  useEffect(() => {
    const el = bodyWrapRef.current as (HTMLDivElement & { inert?: boolean }) | null
    if (el !== null) {
      el.inert = !open
    }
  }, [open])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onToggle()
      }
    },
    [onToggle],
  )

  return (
    <div className="dsd-card">
      <div
        id={headerId}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-controls={bodyId}
        className="dsd-card-hdr"
        onClick={onToggle}
        onKeyDown={handleKeyDown}
      >
        <div className="dsd-card-hdr-left">
          <span className="dsd-card-icon" aria-hidden="true">
            {icon}
          </span>
          <div className="dsd-card-title-wrap">
            <div className="dsd-card-title">{title}</div>
            <div className="dsd-card-subtitle">{subtitle}</div>
          </div>
        </div>
        <div className="dsd-card-hdr-right">
          {badge ?? null}
          <span className="dsd-chevron" data-open={open ? '1' : '0'} aria-hidden="true">
            <ChevronIcon />
          </span>
        </div>
      </div>
      <div
        ref={bodyWrapRef}
        id={bodyId}
        role="region"
        aria-labelledby={headerId}
        aria-hidden={!open ? true : undefined}
        className="dsd-card-body-wrap"
        data-open={open ? '1' : '0'}
      >
        <div className="dsd-card-body-inner">
          <div className="dsd-card-body-pad">{children}</div>
        </div>
      </div>
    </div>
  )
}

class SettingsBoundary extends Component<{ fallback: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  override render(): ReactNode {
    if (this.state.failed) {
      return (
        <div role="alert" className="dsd-status">
          {this.props.fallback}
        </div>
      )
    }
    return this.props.children
  }
}

function UpdateCheckCard({
  t,
  open,
  onToggle,
}: {
  t: Translate
  open: boolean
  onToggle: () => void
}): ReactElement {
  const [result, setResult] = useState<UpdateCheckResult | undefined>(undefined)
  const [checking, setChecking] = useState<boolean>(false)
  const [copied, setCopied] = useState<boolean>(false)
  const aliveRef = useRef<boolean>(true)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const handleCheck = useCallback(() => {
    setChecking(true)
    void checkLatestRelease()
      .then((next) => {
        if (aliveRef.current) setResult(next)
      })
      .finally(() => {
        if (aliveRef.current) setChecking(false)
      })
  }, [])

  const releaseUrl = result?.releaseUrl ?? RELEASE_PAGE_URL

  const handleCopy = useCallback(() => {
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      void navigator.clipboard.writeText(releaseUrl).catch(() => {})
    }
    setCopied(true)
    if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      if (aliveRef.current) setCopied(false)
    }, 1800)
  }, [releaseUrl])

  const handleOpen = useCallback(() => {
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(releaseUrl, '_blank', 'noopener,noreferrer')
    }
  }, [releaseUrl])

  const badge =
    result?.status === 'update' && result.latestVersion !== undefined ? (
      <span className="dsd-badge dsd-badge--update">
        {t('newVersionBadge', { version: result.latestVersion })}
      </span>
    ) : result?.status === 'latest' ? (
      <span className="dsd-badge dsd-badge--latest">
        {t('latestBadge', { version: result.currentVersion })}
      </span>
    ) : (
      <span className="dsd-badge dsd-badge--muted">
        {t('currentVersionLabel', { version: PLUGIN_VERSION })}
      </span>
    )

  const desc =
    result?.status === 'update'
      ? result.releaseUrl
      : result?.status === 'error'
        ? t('checkUpdateFailed')
        : t('updateSourceHint')

  return (
    <SettingsGroupCard
      id="version"
      icon={<RefreshIcon />}
      title={t('versionGroupTitle')}
      subtitle={t('versionGroupDesc')}
      badge={badge}
      open={open}
      onToggle={onToggle}
    >
      <div className="dsd-row dsd-row--last">
        <div className="dsd-row-info">
          <div className="dsd-row-label">
            <span>{t('updateRowTitle')}</span>
          </div>
          <div className="dsd-row-desc">{desc}</div>
        </div>
        <div className="dsd-row-control">
          <div className="dsd-control-group">
            {result?.status === 'update' ? (
              <button
                type="button"
                className="dsd-btn dsd-btn--primary"
                onFocus={showFocusOutline}
                onBlur={clearFocusOutline}
                onClick={handleOpen}
              >
                {t('openRelease')}
              </button>
            ) : null}
            <button
              type="button"
              className="dsd-btn"
              onFocus={showFocusOutline}
              onBlur={clearFocusOutline}
              onClick={handleCopy}
            >
              {copied ? t('copied') : t('copyUpdateUrl')}
            </button>
            <button
              type="button"
              className="dsd-btn"
              disabled={checking}
              onFocus={showFocusOutline}
              onBlur={clearFocusOutline}
              onClick={handleCheck}
            >
              {checking ? t('checkingUpdate') : t('checkUpdateNow')}
            </button>
          </div>
        </div>
      </div>
    </SettingsGroupCard>
  )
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
  const [openGroups, setOpenGroups] = useState<{ thresholds: boolean; version: boolean }>({
    thresholds: true,
    version: true,
  })
  const valuesRef = useRef(values)
  valuesRef.current = values
  const aliveRef = useRef<boolean>(true)
  const sectionRef = useRef<HTMLElement | null>(null)
  const pendingFocusKeyRef = useRef<string | undefined>(undefined)

  const toggleThresholds = useCallback(() => {
    setOpenGroups((prev) => ({ ...prev, thresholds: !prev.thresholds }))
  }, [])

  const toggleVersion = useCallback(() => {
    setOpenGroups((prev) => ({ ...prev, version: !prev.version }))
  }, [])

  // 子组件 SettingsGroupCard 的 useEffect 先于父组件执行，此时 inert 已解除，focus() 在真实浏览器中可生效
  useEffect(() => {
    if (!openGroups.thresholds || pendingFocusKeyRef.current === undefined) return
    const key = pendingFocusKeyRef.current
    pendingFocusKeyRef.current = undefined
    const invalidInput = sectionRef.current?.querySelector<HTMLInputElement>(`#dsd-${key}`)
    if (invalidInput !== null && invalidInput !== undefined && typeof invalidInput.focus === 'function') {
      invalidInput.focus()
    }
  }, [openGroups.thresholds, errors])

  useEffect(() => {
    aliveRef.current = true
    const rootNode = typeof sectionRef.current?.getRootNode === 'function' ? sectionRef.current.getRootNode() : undefined
    const isShadow = rootNode !== undefined && 'host' in rootNode && typeof (rootNode as ShadowRoot).querySelector === 'function'
    const cleanupStyles = ensurePageStyles(isShadow ? (rootNode as ShadowRoot) : undefined)
    return () => {
      aliveRef.current = false
      cleanupStyles()
    }
  }, [])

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
        if (typeof prev[draftKey] === 'string') merged[draftKey] = prev[draftKey]
        if (prev[unitKey] === 'MB' || prev[unitKey] === 'GB') merged[unitKey] = prev[unitKey]
      }
      valuesRef.current = merged
      return merged
    })
    if (isEmptyRecord(snapVals)) {
      setNotice(t('noConfig'))
    } else {
      setNotice((prev) => (prev === t('noConfig') || prev === t('hostRejected') ? undefined : prev))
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
        if (isEmptyRecord(nsView.value)) setNotice(t('noConfig'))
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

  const clearFieldError = useCallback(
    (key: string) => {
      setErrors((prevErr) => {
        if (prevErr[key] === undefined) return prevErr
        const nextErr = { ...prevErr }
        delete nextErr[key]
        return nextErr
      })
      setNotice((prev) => (prev === t('invalidFields') ? undefined : prev))
    },
    [t],
  )

  const setDraft = useCallback(
    (key: string, raw: string) => {
      const prev = valuesRef.current
      const next: Record<string, unknown> = { ...prev, [`${key}.draft`]: raw }
      const spec = FIELD_BY_KEY.get(key as 'confirmFileCount' | 'confirmBytes')
      if (spec?.kind === 'bytes' && prev[`${key}.unit`] === undefined) {
        // 用户仅编辑数字时锁定当前自然单位，避免保存回读后单位跳变
        next[`${key}.unit`] = unitOf(spec, prev)
      }
      valuesRef.current = next
      setValues(next)
      clearFieldError(key)
    },
    [clearFieldError],
  )

  const setUnit = useCallback(
    (key: string, unit: 'MB' | 'GB') => {
      const prev = valuesRef.current
      const next: Record<string, unknown> = { ...prev, [`${key}.unit`]: unit }
      valuesRef.current = next
      setValues(next)
      clearFieldError(key)
    },
    [clearFieldError],
  )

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

    const firstInvalidKey = Object.keys(nextErrors)[0]
    if (firstInvalidKey !== undefined) {
      pendingFocusKeyRef.current = firstInvalidKey
      setErrors(nextErrors)
      setNotice(t('invalidFields'))
      setOpenGroups((prev) => (prev.thresholds ? prev : { ...prev, thresholds: true }))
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
          // 保留在途新数字草稿时同步锁定其绑定单位，保证「数字 × 单位」自洽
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
        if (!aliveRef.current) return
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
      if (!aliveRef.current) return
      const reply = unwrapRemote(result, t('hostRejected'))
      if (!reply.ok) {
        setNotice(t('saveFailed', { error: reply.error }))
        return
      }
      if (typeof activeRemote!.describe === 'function') {
        const refreshed = unwrapRemote(await activeRemote!.describe(), t('hostRejected'))
        if (!aliveRef.current) return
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
      if (aliveRef.current) {
        setNotice(t('saveFailed', { error: err instanceof Error ? err.message : String(err) }))
      }
    } finally {
      if (aliveRef.current) setSaving(false)
    }
  }, [dependencies?.form, dependencies?.remote, revision, t])

  const dirty = useMemo(
    () =>
      FIELDS.some((spec) => {
        const draft = values[`${spec.key}.draft`]
        const unit = values[`${spec.key}.unit`]
        const savedValue = numericOf(values, spec.key, spec.fallback)
        if (typeof draft === 'string' && draft !== formatSavedFieldValue(spec, savedValue)) return true
        if (spec.kind === 'bytes' && (unit === 'MB' || unit === 'GB') && unit !== naturalBytesUnit(savedValue)) {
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
    <section ref={sectionRef} aria-label={t('settingsTitle')} className="dsd-root">
      <header className="dsd-header">
        <div className="dsd-header-main">
          <h3 className="dsd-title">{t('settingsTitle')}</h3>
          <p className="dsd-subtitle">{t('restartNotice')}</p>
        </div>
        <span className="dsd-badge dsd-badge--accent">
          {t('currentVersionLabel', { version: PLUGIN_VERSION })}
        </span>
      </header>

      {loading ? (
        <div className="dsd-loading">{t('loading')}</div>
      ) : (
        <>
          {remote === undefined && form === undefined ? (
            <div role="status" className="dsd-status">
              {t('remoteUnavailable')}
            </div>
          ) : null}

          <SettingsGroupCard
            id="thresholds"
            icon={<ShieldIcon />}
            title={t('thresholdsGroupTitle')}
            subtitle={t('thresholdsGroupDesc')}
            badge={dirty ? <span className="dsd-badge dsd-badge--accent">{t('unsavedBadge')}</span> : undefined}
            open={openGroups.thresholds}
            onToggle={toggleThresholds}
          >
            {FIELDS.map((spec, idx) => {
              const val = displayValueOf(spec, values)
              const unit = unitOf(spec, values)
              const err = errors[spec.key]
              const errId = `dsd-${spec.key}-err`
              const isLast = idx === FIELDS.length - 1
              return (
                <div key={spec.key} className={isLast ? 'dsd-row dsd-row--last' : 'dsd-row'}>
                  <div className="dsd-row-info">
                    <label htmlFor={`dsd-${spec.key}`} className="dsd-row-label">
                      {t(spec.label)}
                    </label>
                    <div className="dsd-row-desc">{t(spec.hint)}</div>
                  </div>
                  <div className="dsd-row-control">
                    <div className="dsd-control-group">
                      <input
                        id={`dsd-${spec.key}`}
                        type="text"
                        className="dsd-input"
                        value={val}
                        aria-label={t(spec.label)}
                        aria-invalid={err !== undefined}
                        aria-describedby={err !== undefined ? errId : undefined}
                        onFocus={showFocusOutline}
                        onBlur={clearFocusOutline}
                        onChange={(e) => setDraft(spec.key, e.target.value)}
                      />
                      {spec.kind === 'bytes' ? (
                        <select
                          className="dsd-select"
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
                    {err !== undefined ? (
                      <small id={errId} role="alert" className="dsd-error">
                        {err}
                      </small>
                    ) : null}
                  </div>
                </div>
              )
            })}

            {dirty ? (
              <div className="dsd-actions">
                <button
                  type="button"
                  className="dsd-btn dsd-btn--primary"
                  disabled={saving}
                  onFocus={showFocusOutline}
                  onBlur={clearFocusOutline}
                  onClick={save}
                >
                  {saving ? t('saving') : t('save')}
                </button>
              </div>
            ) : null}
          </SettingsGroupCard>

          {notice !== undefined ? (
            <div role="status" className="dsd-status">
              {notice}
            </div>
          ) : null}

          <UpdateCheckCard t={t} open={openGroups.version} onToggle={toggleVersion} />
        </>
      )}
    </section>
  )
}

export function SafeZoneSettings(
  props: {
    t?: Translate
    dependencies?: SafeZoneSettingsDependencies
    view?: 'config' | 'summary'
  } = {},
): ReactElement {
  const t = props.t ?? defaultTranslate
  return (
    <SettingsBoundary fallback={t('renderError')}>
      <SafeZoneSettingsBody {...props} />
    </SettingsBoundary>
  )
}

/** 客户端插件入口。 */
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

  guarded('styles.inject', () => {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => {
        const cleanupStyles = ensurePageStyles()
        return () => {
          cleanupStyles()
          capturedRemote = undefined
          capturedForm = undefined
        }
      })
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
