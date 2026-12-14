/**
 * 插件详情页配置卡片样式管理（全量使用 DSH `--dsw-alias-*` 宿主变量，零硬编码色值）。
 */

const PLUGIN_ATTR = 'dsh-safe-delete'
const CSS_ID = 'dsh-safe-delete/page.css'
const STYLE_SELECTOR = `style[data-plugin="${PLUGIN_ATTR}"][data-plugin-css="${CSS_ID}"]`

export type StyleRoot = Document | ShadowRoot

interface StyleMountState {
  tokens: Set<symbol>
  style: Element | null
}

const activeMounts = new WeakMap<StyleRoot, StyleMountState>()
const NOOP_CLEANUP = (): void => {}

export const PAGE_CSS = `
.dsd-root {
  font-size: 13px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
}

.dsd-header {
  padding: 0 0 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}

.dsd-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.dsd-subtitle {
  margin: 2px 0 0;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}

.dsd-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}

.dsd-row--last {
  border-bottom: none;
}

.dsd-row-info {
  min-width: 0;
  flex: 1 1 auto;
}

.dsd-row-label {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}

.dsd-row-desc {
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
  word-break: break-word;
}

.dsd-row-control {
  display: inline-flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  flex: 0 0 auto;
}

.dsd-control-group {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.dsd-input,
.dsd-select {
  height: 30px;
  box-sizing: border-box;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  outline: none;
  transition: border-color 0.15s ease;
}

.dsd-input {
  width: 104px;
  padding: 0 10px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.dsd-select {
  padding: 0 8px;
  cursor: pointer;
}

.dsd-input:hover,
.dsd-select:hover {
  border-color: var(--dsw-alias-border-l3);
}

.dsd-input:focus-visible,
.dsd-select:focus-visible,
.dsd-btn:focus-visible {
  border-color: var(--dsw-alias-state-business-primary);
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}

.dsd-input[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary, var(--dsw-alias-state-business-primary));
}

.dsd-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}

.dsd-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  white-space: nowrap;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
}

.dsd-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l3);
}

.dsd-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.dsd-btn--primary {
  background: var(--dsw-alias-button-primary-fill);
  border-color: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
  font-weight: 600;
}

.dsd-btn--primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill));
  border-color: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill));
}

.dsd-loading {
  padding: 12px 0;
  font-size: 12.5px;
  color: var(--dsw-alias-label-tertiary);
}

.dsd-status {
  margin: 8px 0 2px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
}

.dsd-error {
  display: block;
  font-size: 11.5px;
  color: var(--dsw-alias-state-error-primary, var(--dsw-alias-state-business-primary));
}

.dsd-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.5;
}

.dsd-badge--muted {
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
}

.dsd-badge--latest {
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary));
}

.dsd-badge--update {
  background: var(--dsw-alias-state-business-tertiary, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-state-business-primary);
  font-weight: 600;
}
`.trim()

function resolveRoot(root?: StyleRoot): StyleRoot | undefined {
  if (root !== undefined) return root
  return typeof document !== 'undefined' ? document : undefined
}

function isShadowRootLike(root: StyleRoot): root is ShadowRoot {
  return 'host' in root && typeof (root as ShadowRoot).appendChild === 'function'
}

function resolveOwnerDocument(root: StyleRoot): Document | undefined {
  if (typeof (root as Document).createElement === 'function') return root as Document
  const owner = (root as ShadowRoot).ownerDocument
  if (owner !== null && owner !== undefined && typeof owner.createElement === 'function') return owner
  return typeof document !== 'undefined' && typeof document.createElement === 'function' ? document : undefined
}

function isUsableRoot(root: StyleRoot | undefined): root is StyleRoot {
  return root !== undefined && typeof root.querySelector === 'function'
}

/** 幂等注入插件页样式表（兼容 Document 与 ShadowRoot 样式隔离），返回引用计数清理函数。 */
export function ensurePageStyles(root?: StyleRoot): () => void {
  const target = resolveRoot(root)
  if (!isUsableRoot(target)) return NOOP_CLEANUP

  const ownerDoc = resolveOwnerDocument(target)
  if (ownerDoc === undefined) return NOOP_CLEANUP

  const parent = isShadowRootLike(target) ? target : (target.head ?? target.documentElement)
  if (parent === null || parent === undefined || typeof parent.appendChild !== 'function') {
    return NOOP_CLEANUP
  }

  let state = activeMounts.get(target)
  const detached =
    state !== undefined &&
    state.style !== null &&
    'isConnected' in state.style &&
    state.style.isConnected === false
  if (state === undefined || state.tokens.size === 0 || detached) {
    const existing = target.querySelector(STYLE_SELECTOR)
    let styleEl: Element
    if (existing !== null) {
      if (existing.textContent !== PAGE_CSS) existing.textContent = PAGE_CSS
      styleEl = existing
    } else {
      const style = ownerDoc.createElement('style')
      style.setAttribute('data-plugin', PLUGIN_ATTR)
      style.setAttribute('data-plugin-css', CSS_ID)
      style.textContent = PAGE_CSS
      parent.appendChild(style)
      styleEl = style
    }
    state = state !== undefined && state.tokens.size > 0
      ? { tokens: state.tokens, style: styleEl }
      : { tokens: new Set<symbol>(), style: styleEl }
    activeMounts.set(target, state)
  }

  const token = Symbol('dsd-style-mount')
  state.tokens.add(token)
  return () => {
    const current = activeMounts.get(target)
    // 仅清理仍属于当前代际的挂载令牌，避免外部 removePageStyles 后旧闭包误删新挂载样式
    if (current === undefined || !current.tokens.delete(token)) return
    if (current.tokens.size === 0) {
      activeMounts.delete(target)
      if (current.style !== null && typeof current.style.remove === 'function') {
        current.style.remove()
      } else {
        target.querySelector(STYLE_SELECTOR)?.remove()
      }
    }
  }
}

/** 移除已注入的插件页样式标签。 */
export function removePageStyles(root?: StyleRoot): void {
  const target = resolveRoot(root)
  if (!isUsableRoot(target)) return
  const state = activeMounts.get(target)
  activeMounts.delete(target)
  if (state?.style !== null && state?.style !== undefined && typeof state.style.remove === 'function') {
    state.style.remove()
    return
  }
  target.querySelector(STYLE_SELECTOR)?.remove()
}
