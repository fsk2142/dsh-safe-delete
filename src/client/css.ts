/**
 * 插件详情页配置卡片样式管理（参考 dsh-theme-kit 圆角分组折叠卡片设计，全量使用 DSH `--dsw-alias-*` 宿主变量，零硬编码色值）。
 *
 * 每个 `--dsw-alias-*` 都带 CSS 系统色回退（Canvas / CanvasText / Highlight / GrayText / ButtonFace）：
 * 正常宿主下回退不生效；旧版 DSH 缺少某个 token 时仍能保持可读与可操作。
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
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary, CanvasText);
  -webkit-font-smoothing: antialiased;
}

.dsd-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 10px;
  padding: 2px 2px 4px;
}

.dsd-header-main {
  min-width: 0;
  flex: 1 1 auto;
}

.dsd-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.3;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.dsd-subtitle {
  margin: 2px 0 0;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary, CanvasText);
}

.dsd-card {
  box-sizing: border-box;
  border-radius: 13px;
  border: 1px solid var(--dsw-alias-border-l1, GrayText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  box-shadow:
    0 1px 2px color-mix(in srgb, var(--dsw-alias-label-primary, CanvasText) 4%, transparent),
    0 2px 8px color-mix(in srgb, var(--dsw-alias-label-primary, CanvasText) 2.5%, transparent);
  overflow: hidden;
  transition: border-color 0.2s ease, box-shadow 0.22s ease;
}

.dsd-card:hover {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, Highlight) 24%, var(--dsw-alias-border-l1, GrayText));
}

.dsd-card-hdr {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 11px 14px;
  background: transparent;
  border: none;
  cursor: pointer;
  user-select: none;
  text-align: left;
  color: var(--dsw-alias-label-primary, CanvasText);
  transition: background-color 0.16s ease;
}

.dsd-card-hdr:hover {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, Highlight) 4.5%, transparent);
}

.dsd-card-hdr:active {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, Highlight) 8%, transparent);
}

.dsd-card-hdr:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, Highlight);
  outline-offset: -2px;
}

.dsd-card-hdr-left {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 auto;
}

.dsd-card-hdr-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 48%;
  flex-shrink: 0;
}

.dsd-card-icon {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, Highlight) 11%, transparent);
  color: var(--dsw-alias-state-business-primary, Highlight);
  transition: transform 0.24s cubic-bezier(0.34, 1.56, 0.64, 1), background-color 0.2s ease;
}

.dsd-card-hdr:hover .dsd-card-icon {
  transform: scale(1.06);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, Highlight) 16%, transparent);
}

.dsd-card-title-wrap {
  min-width: 0;
}

.dsd-card-title {
  font-weight: 700;
  font-size: 13px;
  line-height: 1.25;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.dsd-card-subtitle {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, CanvasText);
  margin-top: 1px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dsd-chevron {
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--dsw-alias-label-tertiary, CanvasText);
  transition: transform 0.28s cubic-bezier(0.22, 1, 0.36, 1), color 0.18s ease;
}

.dsd-chevron svg {
  display: block;
  width: 13px;
  height: 13px;
}

.dsd-card-hdr:hover .dsd-chevron {
  color: var(--dsw-alias-state-business-primary, Highlight);
}

.dsd-chevron[data-open="1"] {
  transform: rotate(90deg);
  color: var(--dsw-alias-state-business-primary, Highlight);
}

.dsd-card-body-wrap {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition: grid-template-rows 0.3s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.22s ease;
}

.dsd-card-body-wrap[data-open="1"] {
  grid-template-rows: 1fr;
  opacity: 1;
}

.dsd-card-body-inner {
  overflow: hidden;
  min-height: 0;
}

.dsd-card-body-pad {
  box-sizing: border-box;
  padding: 2px 14px 8px;
  border-top: 1px solid var(--dsw-alias-border-l1, GrayText);
}

.dsd-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 10px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1, GrayText);
}

.dsd-row:last-child,
.dsd-row--last {
  border-bottom: none;
  padding-bottom: 4px;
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
  font-size: 12.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.dsd-row-desc {
  margin-top: 2px;
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-tertiary, CanvasText);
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
  border: 1px solid var(--dsw-alias-border-l2, GrayText);
  background: var(--dsw-alias-bg-layer-2, ButtonFace);
  color: var(--dsw-alias-label-primary, CanvasText);
  font-size: 12.5px;
  outline: none;
  transition: border-color 0.16s ease, background-color 0.16s ease, box-shadow 0.16s ease;
}

.dsd-input {
  width: 104px;
  padding: 0 10px;
  text-align: right;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.dsd-select {
  padding: 0 10px;
  font-weight: 500;
  cursor: pointer;
}

.dsd-input:hover,
.dsd-select:hover {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, Highlight) 45%, var(--dsw-alias-border-l2, GrayText));
}

.dsd-input:focus-visible,
.dsd-select:focus-visible,
.dsd-btn:focus-visible {
  border-color: var(--dsw-alias-state-business-primary, Highlight);
  box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--dsw-alias-state-business-primary, Highlight) 20%, transparent);
  outline: 2px solid var(--dsw-alias-state-business-primary, Highlight);
  outline-offset: 2px;
}

.dsd-input[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary, var(--dsw-alias-state-business-primary, Highlight));
}

.dsd-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 0 4px;
  border-top: 1px solid var(--dsw-alias-border-l1, GrayText);
}

.dsd-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  white-space: nowrap;
  border: 1px solid var(--dsw-alias-border-l2, GrayText);
  background: var(--dsw-alias-bg-layer-2, ButtonFace);
  color: var(--dsw-alias-label-primary, CanvasText);
  transition: background-color 0.15s ease, border-color 0.15s ease, opacity 0.15s ease, transform 0.12s ease;
}

.dsd-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, ButtonFace);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, Highlight) 45%, var(--dsw-alias-border-l2, GrayText));
}

.dsd-btn:active:not(:disabled) {
  transform: scale(0.97);
}

.dsd-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.dsd-btn--primary {
  background: color-mix(in srgb, var(--dsw-alias-button-primary-fill, Highlight) 76%, var(--dsw-alias-label-primary, CanvasText));
  border-color: color-mix(in srgb, var(--dsw-alias-button-primary-fill, Highlight) 76%, var(--dsw-alias-label-primary, CanvasText));
  color: var(--dsw-alias-label-primary-foreground, Canvas);
  font-weight: 600;
}

.dsd-btn--primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, Highlight)) 70%, var(--dsw-alias-label-primary, CanvasText));
  border-color: color-mix(in srgb, var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, Highlight)) 70%, var(--dsw-alias-label-primary, CanvasText));
}

.dsd-loading {
  padding: 14px;
  border-radius: 13px;
  border: 1px solid var(--dsw-alias-border-l1, GrayText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  font-size: 12.5px;
  color: var(--dsw-alias-label-tertiary, CanvasText);
}

.dsd-status {
  padding: 9px 12px;
  border-radius: 10px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsw-alias-label-secondary, CanvasText);
  background: var(--dsw-alias-bg-layer-2, ButtonFace);
  border: 1px solid var(--dsw-alias-border-l1, GrayText);
}

.dsd-error {
  display: block;
  font-size: 11.5px;
  color: var(--dsw-alias-state-error-primary, var(--dsw-alias-state-business-primary, Highlight));
}

.dsd-badge {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.dsd-badge--muted {
  background: var(--dsw-alias-bg-layer-2, ButtonFace);
  border: 1px solid var(--dsw-alias-border-l1, GrayText);
  color: var(--dsw-alias-label-secondary, CanvasText);
}

.dsd-badge--accent {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, Highlight) 12%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-business-primary, Highlight) 65%, var(--dsw-alias-label-primary, CanvasText));
}

.dsd-badge--latest {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--dsw-alias-state-business-primary, Highlight)) 10%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary, CanvasText)) 45%, var(--dsw-alias-label-primary, CanvasText));
}

.dsd-badge--update {
  background: var(--dsw-alias-state-business-tertiary, color-mix(in srgb, var(--dsw-alias-state-business-primary, Highlight) 12%, transparent));
  color: color-mix(in srgb, var(--dsw-alias-state-business-primary, Highlight) 65%, var(--dsw-alias-label-primary, CanvasText));
  font-weight: 600;
}

@media (prefers-reduced-motion: reduce) {
  .dsd-card,
  .dsd-card-hdr,
  .dsd-card-icon,
  .dsd-chevron,
  .dsd-card-body-wrap,
  .dsd-input,
  .dsd-select,
  .dsd-btn {
    transition: none;
  }

  .dsd-card-hdr:hover .dsd-card-icon,
  .dsd-btn:active:not(:disabled) {
    transform: none;
  }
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
