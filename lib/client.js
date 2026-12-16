window.__ModuleLoader__.load({id:`dsh-safe-delete`,factory:e=>{var t={exports:{}},n=t.exports;Object.defineProperty(n,Symbol.toStringTag,{value:`Module`});let r=e("react"),i=e("react/jsx-runtime");var a={meta:{title:`Safe Delete`,description:`Reversible deletion guard for DeepSeek Harness: intercepts shell deletes, protects boot files, and moves all deletions to the system recycle bin.`,detail:`docs/DETAIL.md`},settingsTitle:`Safe Delete Settings`,settingsSummary:`Safe Delete Settings`,restartNotice:`Restart DSH after saving for changes to take effect.`,thresholdsGroupTitle:`Confirmation Thresholds`,thresholdsGroupDesc:`Ask for confirmation when a single deletion exceeds these limits`,unsavedBadge:`Unsaved`,versionGroupTitle:`Version & Updates`,versionGroupDesc:`Check GitHub Releases for new versions and copy release links`,loading:`Loading configuration…`,remoteUnavailable:`This host does not expose remote.settings; edit cordis.patch.yml instead.`,readFailed:`Failed to read configuration: {error}`,noConfig:`Configuration for this plugin was not found (showing defaults). Restart DSH after installation.`,save:`Save`,saving:`Saving…`,saveUnavailable:`This host does not expose remote.settings; edit cordis.patch.yml instead.`,saveFailed:`Save failed: {error}`,hostRejected:`Host rejected the save request`,invalidFields:`Some fields are invalid; nothing was saved.`,invalidNumber:`Enter a valid number`,belowMinimum:`Enter a number above the minimum`,aboveMaximum:`Enter a number below the maximum`,belowBytesMinimum:`Enter 0 or at least 1 MB`,renderError:`The settings panel failed to render. Refresh or restart DSH and try again.`,savedRestart:`Saved. Restart DSH to take effect.`,savedWithNewer:`Saved. Newer edits made during saving are not submitted yet. Restart DSH to take effect.`,saveUnconfirmed:`Save submitted, but the host still returned previous values. Restart DSH to verify.`,confirmFileCountLabel:`Confirm above entry count`,confirmFileCountHint:`Ask before deleting more than this many entries at once. 0 = off.`,confirmBytesLabel:`Confirm above total size`,confirmBytesHint:`Ask before deleting more than this total size at once. 0 = off.`,bytesUnitLabel:`{label} unit`,updateRowTitle:`Version Check & Quick Update`,updateSourceHint:`GitHub Releases · fsk2142/dsh-safe-delete`,currentVersionLabel:`v{version}`,latestBadge:`✓ v{version} Up to date`,newVersionBadge:`New version v{version}`,checkUpdateFailed:`Check failed; try again later`,checkUpdateNow:`Check Updates`,checkingUpdate:`Checking…`,copyUpdateUrl:`Copy Update Link`,copied:`Copied`,openRelease:`View Release`},o={meta:{title:`安全删除`,description:`DSH 删除的撤销层：拦截裸 shell 删除并保护启动关键文件，所有删除统一移入系统回收站，可在系统回收站中还原。`,detail:`docs/DETAIL.md`},settingsTitle:`安全删除设置`,settingsSummary:`安全删除设置`,restartNotice:`保存后需重启 DSH 生效。`,thresholdsGroupTitle:`安全确认阈值`,thresholdsGroupDesc:`单次删除超过条目数或体积上限时弹出确认卡片`,unsavedBadge:`未保存`,versionGroupTitle:`版本与更新`,versionGroupDesc:`检测 GitHub Releases 新版本并快速获取更新链接`,loading:`正在读取配置…`,remoteUnavailable:`这个宿主没有暴露设置接口（remote.settings 不可用），配置请改用 cordis.patch.yml。`,readFailed:`读取配置失败：{error}`,noConfig:`没有读到本插件的配置（显示的是默认值）。若刚安装，重启 DSH 后再看。`,save:`保存`,saving:`保存中…`,saveUnavailable:`这个宿主没有暴露设置接口，无法保存。配置请改用 cordis.patch.yml。`,saveFailed:`保存失败：{error}`,hostRejected:`宿主拒绝了这次保存`,invalidFields:`有字段不合法，没有保存。`,invalidNumber:`填一个有效数字`,belowMinimum:`填一个不小于下限的数字`,aboveMaximum:`填一个不大于上限的数字`,belowBytesMinimum:`填 0 或至少 1 MB`,renderError:`这个设置面板渲染失败。请刷新页面或重启 DSH 后重试。`,savedRestart:`已保存。重启 DSH 生效。`,savedWithNewer:`已保存。保存期间还有新的修改尚未提交。重启 DSH 生效。`,saveUnconfirmed:`已提交保存，但宿主回读到的仍是旧值。重启 DSH 后再确认。`,confirmFileCountLabel:`单次删除条目数确认`,confirmFileCountHint:`超过这个数量就先问一次。0 = 关闭。`,confirmBytesLabel:`单次删除大小确认`,confirmBytesHint:`超过这个大小就先问一次。0 = 关闭。`,bytesUnitLabel:`{label}单位`,updateRowTitle:`版本检测与快捷更新`,updateSourceHint:`GitHub Releases · fsk2142/dsh-safe-delete`,currentVersionLabel:`v{version}`,latestBadge:`✓ v{version} 已是最新`,newVersionBadge:`发现新版本 v{version}`,checkUpdateFailed:`检查失败，请稍后重试`,checkUpdateNow:`检查更新`,checkingUpdate:`检查中…`,copyUpdateUrl:`复制更新链接`,copied:`已复制`,openRelease:`查看更新`};let s=`dsh-safe-delete`,c=`dsh-safe-delete/page.css`,l=`style[data-plugin="${s}"][data-plugin-css="${c}"]`,u=/* @__PURE__ */ new WeakMap,d=()=>{},f=`.dsd-root {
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
}`;function p(e){return e===void 0?typeof document<`u`?document:void 0:e}function m(e){return`host`in e&&typeof e.appendChild==`function`}function h(e){if(typeof e.createElement==`function`)return e;let t=e.ownerDocument;return t!=null&&typeof t.createElement==`function`?t:typeof document<`u`&&typeof document.createElement==`function`?document:void 0}function g(e){return e!==void 0&&typeof e.querySelector==`function`}function _(e){let t=p(e);if(!g(t))return d;let n=h(t);if(n===void 0)return d;let r=m(t)?t:t.head??t.documentElement;if(r==null||typeof r.appendChild!=`function`)return d;let i=u.get(t),a=i!==void 0&&i.style!==null&&`isConnected`in i.style&&i.style.isConnected===!1;if(i===void 0||i.tokens.size===0||a){let e=t.querySelector(l),a;if(e!==null)e.textContent!==f&&(e.textContent=f),a=e;else{let e=n.createElement(`style`);e.setAttribute(`data-plugin`,s),e.setAttribute(`data-plugin-css`,c),e.textContent=f,r.appendChild(e),a=e}i=i!==void 0&&i.tokens.size>0?{tokens:i.tokens,style:a}:{tokens:/* @__PURE__ */ new Set,style:a},u.set(t,i)}let o=Symbol(`dsd-style-mount`);return i.tokens.add(o),()=>{let e=u.get(t);e!==void 0&&e.tokens.delete(o)&&e.tokens.size===0&&(u.delete(t),e.style!==null&&typeof e.style.remove==`function`?e.style.remove():t.querySelector(l)?.remove())}}let v=`dsh-safe-delete`,y=1048576,b=1024*y,x=[{key:`confirmFileCount`,label:`confirmFileCountLabel`,hint:`confirmFileCountHint`,kind:`integer`,min:0,fallback:5e3},{key:`confirmBytes`,label:`confirmBytesLabel`,hint:`confirmBytesHint`,kind:`bytes`,min:0,fallback:2*b}],ee={status:`loading`,value:void 0,revision:void 0,writable:!1};function S(e){return typeof e==`object`&&!!e&&!Array.isArray(e)}function C(e){if(S(e.value))return e.value;if(S(e.values))return e.values}function w(e){let t={};for(let[n,r]of Object.entries(e))n!==`meta`&&typeof r==`string`&&(t[n]=r);return t}let T=w(o),E=(e,t)=>{let n=T[e]??e;return t===void 0?n:n.replace(/\{(\w+)\}/g,(e,n)=>Object.prototype.hasOwnProperty.call(t,n)?t[n]??e:e)};function D(e){return typeof e==`object`&&e&&typeof e.get==`function`?e.get():e}function O(e,t,n){let r=D(e[t]);return typeof r==`number`&&Number.isFinite(r)?r:n}function k(e){return e===0||e>=1073741824&&e%1073741824==0?`GB`:`MB`}function A(e){let t=k(e);if(e===0)return{amount:`0`,unit:t};let n=e/(t===`GB`?b:y);return{amount:String(Number.isInteger(n)?n:Number(n.toFixed(2))),unit:t}}function j(e,t,n){if(e.kind===`bytes`){if(n===`MB`||n===`GB`){let e=t/(n===`GB`?b:y);return String(Number.isInteger(e)?e:Number(e.toFixed(2)))}return A(t).amount}return String(t)}function te(e,t){let n=t[`${e.key}.draft`];if(typeof n==`string`)return n;let r=O(t,e.key,e.fallback),i=t[`${e.key}.unit`];return j(e,r,i===`MB`||i===`GB`?i:void 0)}function M(e,t){let n=t[`${e.key}.unit`];return n===`MB`||n===`GB`?n:k(O(t,e.key,e.fallback))}function ne(e,t,n,r){let i=t.trim();if(i===``)return{ok:!1,error:r(`invalidNumber`)};let a=Number(i);if(!Number.isFinite(a)||a<0)return{ok:!1,error:r(`invalidNumber`)};if(e.kind===`integer`)return Number.isInteger(a)?Number.isSafeInteger(a)?a<e.min?{ok:!1,error:r(`belowMinimum`)}:e.max!==void 0&&a>e.max?{ok:!1,error:r(`aboveMaximum`)}:{ok:!0,value:a}:{ok:!1,error:r(`aboveMaximum`)}:{ok:!1,error:r(`invalidNumber`)};let o=Math.round(a*(n===`GB`?b:y));return Number.isSafeInteger(o)?a>0&&o<1048576?{ok:!1,error:r(`belowBytesMinimum`)}:e.max!==void 0&&o>e.max?{ok:!1,error:r(`aboveMaximum`)}:{ok:!0,value:o}:{ok:!1,error:r(`aboveMaximum`)}}function N(e){if(typeof e!=`object`||!e)return;let t=e;if(typeof t.subscribe==`function`&&typeof t.getSnapshot==`function`)return t}function P(e){if(!S(e)||(typeof e.ns==`string`?e.ns:e.id)!==`dsh-safe-delete`)return;let t=e.value,n=typeof e.revision==`number`&&Number.isFinite(e.revision)?e.revision:void 0;return{value:S(t)?t:{},revision:n}}function F(e){let t={value:{},revision:void 0};if(typeof e!=`object`||!e)return t;if(Array.isArray(e)){for(let t of e){let e=P(t);if(e!==void 0)return e}return t}let n=e;if(Array.isArray(n.namespaces))for(let e of n.namespaces){let t=P(e);if(t!==void 0)return t}return P(e)??t}function I(e,t){if(typeof e==`object`&&e&&`ok`in e){let n=e;if(n.ok===!1){let e=n.error;return{ok:!1,error:typeof e==`string`&&e.trim()!==``?e:typeof e==`object`&&e&&typeof e.message==`string`?e.message:t}}if(n.ok===!0)return{ok:!0,value:n.value}}return{ok:!0,value:e}}let L=`1.1.0`,R=`fsk2142/dsh-safe-delete`,z=`https://api.github.com/repos/${R}/releases/latest`,B=`https://github.com/${R}/releases/latest`,V=/^v/i,H=/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/,U=/^\d+$/,W=/\.tgz$/i;function G(e){let t=String(e??``).trim().replace(V,``).split(`+`)[0]??``,n=H.exec(t);if(n===null)return null;let r=n[4]!==void 0&&n[4]!==``?n[4].split(`.`).map(e=>U.test(e)?Number(e):e):[];return{major:Number(n[1]),minor:Number(n[2]),patch:Number(n[3]),pre:r}}function K(e,t){if(e===t)return!1;let n=G(e),r=G(t);if(n===null||r===null)return!1;if(n.major!==r.major)return n.major>r.major;if(n.minor!==r.minor)return n.minor>r.minor;if(n.patch!==r.patch)return n.patch>r.patch;if(n.pre.length===0&&r.pre.length===0)return!1;if(n.pre.length===0)return!0;if(r.pre.length===0)return!1;let i=Math.max(n.pre.length,r.pre.length);for(let e=0;e<i;e+=1){let t=n.pre[e],i=r.pre[e];if(t===void 0)return!1;if(i===void 0)return!0;if(t===i)continue;let a=typeof t==`number`,o=typeof i==`number`;return a&&o?t>i:a===o?String(t)>String(i):!a}return!1}let re=`/${R}/`.toLowerCase();function q(e){if(typeof e!=`string`||e===``)return!1;try{let t=new URL(e);return t.protocol===`https:`&&t.hostname.toLowerCase()===`github.com`&&t.pathname.toLowerCase().startsWith(re)}catch{return!1}}function ie(e){let t=e.assets;if(Array.isArray(t))for(let e of t){if(typeof e!=`object`||!e)continue;let t=e.browser_download_url;if(q(t)&&W.test(t))return t}let n=e.html_url;return q(n)?n:B}let J,Y;async function ae(e={}){let t=e.currentVersion??`1.1.0`,n=e.fetchImpl===void 0&&t===`1.1.0`,r=Y===void 0?-1:Date.now()-Y.at;if(n&&Y!==void 0&&r>=0&&r<3e5)return Y.result;if(n&&J!==void 0)return J;let i=async()=>{let n=e.fetchImpl??(typeof globalThis.fetch==`function`?globalThis.fetch:void 0);if(n===void 0)return{status:`error`,currentVersion:t,hasUpdate:!1,releaseUrl:B,error:`fetch unavailable`};let r=typeof AbortController==`function`?new AbortController:void 0,i=e.timeoutMs??8e3,a=Number.isFinite(i)&&i>0?Math.min(i,6e4):0,o=r!==void 0&&a>0?setTimeout(()=>{r.abort()},a):void 0;try{let e=await n(z,{headers:{accept:`application/vnd.github+json`},...r===void 0?{}:{signal:r.signal}});if(!e.ok)return typeof e.body?.cancel==`function`&&e.body.cancel().catch(()=>{}),{status:`error`,currentVersion:t,hasUpdate:!1,releaseUrl:B,error:`HTTP ${e.status}`};let i=await e.json();if(typeof i!=`object`||!i)return{status:`error`,currentVersion:t,hasUpdate:!1,releaseUrl:B,error:`invalid release payload`};let a=i,o=typeof a.tag_name==`string`?a.tag_name.trim().replace(V,``):``;if(o===``||G(o)===null)return{status:`error`,currentVersion:t,hasUpdate:!1,releaseUrl:B,error:`invalid release tag`};let s=K(o,t);return{status:s?`update`:`latest`,currentVersion:t,latestVersion:o,hasUpdate:s,releaseUrl:ie(a)}}catch(e){return{status:`error`,currentVersion:t,hasUpdate:!1,releaseUrl:B,error:e instanceof Error?e.message:String(e)}}finally{o!==void 0&&clearTimeout(o)}};return n?(J=i().then(e=>(e.status!==`error`&&(Y={result:e,at:Date.now()}),e)).finally(()=>{J=void 0}),J):i()}let X,Z,oe=new Map(x.map(e=>[e.key,e]));function se(e){for(let t in e)return!1;return!0}function Q(e){e.currentTarget.style.outline=`2px solid var(--dsw-alias-state-business-primary, Highlight)`,e.currentTarget.style.outlineOffset=`2px`}function $(e){e.currentTarget.style.outline=``,e.currentTarget.style.outlineOffset=``}function ce(){return()=>{}}function le(e){return Array.isArray(e)&&!e.some(e=>{if(typeof e!=`object`||!e)return!1;let t=e;return typeof t.ns==`string`||typeof t.id==`string`})?{value:{},revision:void 0}:F(e)}function ue(){return/* @__PURE__ */ (0,i.jsxs)(`svg`,{width:`13`,height:`13`,viewBox:`0 0 24 24`,fill:`none`,stroke:`currentColor`,strokeWidth:`2`,strokeLinecap:`round`,strokeLinejoin:`round`,children:[/* @__PURE__ */ (0,i.jsx)(`path`,{d:`M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z`}),/* @__PURE__ */ (0,i.jsx)(`path`,{d:`m9 12 2 2 4-4`})]})}function de(){return/* @__PURE__ */ (0,i.jsxs)(`svg`,{width:`13`,height:`13`,viewBox:`0 0 24 24`,fill:`none`,stroke:`currentColor`,strokeWidth:`2`,strokeLinecap:`round`,strokeLinejoin:`round`,children:[/* @__PURE__ */ (0,i.jsx)(`path`,{d:`M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8`}),/* @__PURE__ */ (0,i.jsx)(`path`,{d:`M21 3v5h-5`})]})}function fe(){return/* @__PURE__ */ (0,i.jsx)(`svg`,{width:`13`,height:`13`,viewBox:`0 0 24 24`,fill:`none`,stroke:`currentColor`,strokeWidth:`2.4`,strokeLinecap:`round`,strokeLinejoin:`round`,children:/* @__PURE__ */ (0,i.jsx)(`polyline`,{points:`9 6 15 12 9 18`})})}function pe({id:e,icon:t,title:n,subtitle:a,badge:o,open:s,onToggle:c,children:l}){let u=(0,r.useRef)(null),d=`dsd-${e}-hdr`,f=`dsd-${e}-body`;(0,r.useEffect)(()=>{let e=u.current;e!==null&&(e.inert=!s)},[s]);let p=(0,r.useCallback)(e=>{(e.key===`Enter`||e.key===` `)&&(e.preventDefault(),c())},[c]);return/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-card`,children:[/* @__PURE__ */ (0,i.jsxs)(`div`,{id:d,role:`button`,tabIndex:0,"aria-expanded":s,"aria-controls":f,className:`dsd-card-hdr`,onClick:c,onKeyDown:p,children:[/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-card-hdr-left`,children:[/* @__PURE__ */ (0,i.jsx)(`span`,{className:`dsd-card-icon`,"aria-hidden":`true`,children:t}),/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-card-title-wrap`,children:[/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-card-title`,children:n}),/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-card-subtitle`,children:a})]})]}),/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-card-hdr-right`,children:[o??null,/* @__PURE__ */ (0,i.jsx)(`span`,{className:`dsd-chevron`,"data-open":s?`1`:`0`,"aria-hidden":`true`,children:/* @__PURE__ */ (0,i.jsx)(fe,{})})]})]}),/* @__PURE__ */ (0,i.jsx)(`div`,{ref:u,id:f,role:`region`,"aria-labelledby":d,"aria-hidden":!s||void 0,className:`dsd-card-body-wrap`,"data-open":s?`1`:`0`,children:/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-card-body-inner`,children:/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-card-body-pad`,children:l})})})]})}var me=class extends r.Component{state={failed:!1};static getDerivedStateFromError(){return{failed:!0}}render(){return this.state.failed?/* @__PURE__ */ (0,i.jsx)(`div`,{role:`alert`,className:`dsd-status`,children:this.props.fallback}):this.props.children}};function he({t:e,open:t,onToggle:n}){let[a,o]=(0,r.useState)(void 0),[s,c]=(0,r.useState)(!1),[l,u]=(0,r.useState)(!1),d=(0,r.useRef)(!0),f=(0,r.useRef)(void 0);(0,r.useEffect)(()=>(d.current=!0,()=>{d.current=!1,f.current!==void 0&&clearTimeout(f.current)}),[]);let p=(0,r.useCallback)(()=>{c(!0),ae().then(e=>{d.current&&o(e)}).finally(()=>{d.current&&c(!1)})},[]),m=a?.releaseUrl??`https://github.com/fsk2142/dsh-safe-delete/releases/latest`,h=(0,r.useCallback)(()=>{typeof navigator<`u`&&navigator.clipboard!==void 0&&navigator.clipboard.writeText(m).catch(()=>{}),u(!0),f.current!==void 0&&clearTimeout(f.current),f.current=setTimeout(()=>{d.current&&u(!1)},1800)},[m]),g=(0,r.useCallback)(()=>{typeof window<`u`&&typeof window.open==`function`&&window.open(m,`_blank`,`noopener,noreferrer`)},[m]),_=a?.status===`update`&&a.latestVersion!==void 0?/* @__PURE__ */ (0,i.jsx)(`span`,{className:`dsd-badge dsd-badge--update`,children:e(`newVersionBadge`,{version:a.latestVersion})}):a?.status===`latest`?/* @__PURE__ */ (0,i.jsx)(`span`,{className:`dsd-badge dsd-badge--latest`,children:e(`latestBadge`,{version:a.currentVersion})}):/* @__PURE__ */ (0,i.jsx)(`span`,{className:`dsd-badge dsd-badge--muted`,children:e(`currentVersionLabel`,{version:L})}),v=a?.status===`update`?a.releaseUrl:a?.status===`error`?e(`checkUpdateFailed`):e(`updateSourceHint`);return/* @__PURE__ */ (0,i.jsx)(pe,{id:`version`,icon:/* @__PURE__ */ (0,i.jsx)(de,{}),title:e(`versionGroupTitle`),subtitle:e(`versionGroupDesc`),badge:_,open:t,onToggle:n,children:/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-row dsd-row--last`,children:[/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-row-info`,children:[/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-row-label`,children:/* @__PURE__ */ (0,i.jsx)(`span`,{children:e(`updateRowTitle`)})}),/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-row-desc`,children:v})]}),/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-row-control`,children:/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-control-group`,children:[a?.status===`update`?/* @__PURE__ */ (0,i.jsx)(`button`,{type:`button`,className:`dsd-btn dsd-btn--primary`,onFocus:Q,onBlur:$,onClick:g,children:e(`openRelease`)}):null,/* @__PURE__ */ (0,i.jsx)(`button`,{type:`button`,className:`dsd-btn`,onFocus:Q,onBlur:$,onClick:h,children:e(l?`copied`:`copyUpdateUrl`)}),/* @__PURE__ */ (0,i.jsx)(`button`,{type:`button`,className:`dsd-btn`,disabled:s,onFocus:Q,onBlur:$,onClick:p,children:e(s?`checkingUpdate`:`checkUpdateNow`)})]})})]})})}function ge({t:e=E,dependencies:t,view:n=`config`}){let a=t?.remote??X,o=t?.form??Z,s=(0,r.useCallback)(e=>o===void 0?ce():o.subscribe(e),[o]),c=(0,r.useCallback)(()=>o===void 0?ee:o.getSnapshot(),[o]),l=(0,r.useSyncExternalStore)(s,c,c),[u,d]=(0,r.useState)(()=>({...C(l)??{}})),[f,p]=(0,r.useState)(l.revision),[m,h]=(0,r.useState)(o===void 0?a!==void 0:l.status===`loading`||l.loading===!0),[g,y]=(0,r.useState)(!1),[b,S]=(0,r.useState)({}),[w,T]=(0,r.useState)(void 0),[A,N]=(0,r.useState)({thresholds:!0,version:!0}),P=(0,r.useRef)(u);P.current=u;let F=(0,r.useRef)(!0),R=(0,r.useRef)(null),z=(0,r.useRef)(void 0),B=(0,r.useCallback)(()=>{N(e=>({...e,thresholds:!e.thresholds}))},[]),V=(0,r.useCallback)(()=>{N(e=>({...e,version:!e.version}))},[]);(0,r.useEffect)(()=>{if(!A.thresholds||z.current===void 0)return;let e=z.current;z.current=void 0;let t=R.current?.querySelector(`#dsd-${e}`);t!=null&&typeof t.focus==`function`&&t.focus()},[A.thresholds,b]),(0,r.useEffect)(()=>{F.current=!0;let e=typeof R.current?.getRootNode==`function`?R.current.getRootNode():void 0,t=_(e!==void 0&&`host`in e&&typeof e.querySelector==`function`?e:void 0);return()=>{F.current=!1,t()}},[]),(0,r.useEffect)(()=>{if(o===void 0)return;if(l.status===`loading`||l.loading===!0){h(!0);return}if(h(!1),l.status===`unavailable`){T(e(`hostRejected`));return}p(l.revision);let t=C(l);t===void 0?T(e(`noConfig`)):(d(e=>{let n={...t};for(let t of x){let r=`${t.key}.draft`,i=`${t.key}.unit`;typeof e[r]==`string`&&(n[r]=e[r]),(e[i]===`MB`||e[i]===`GB`)&&(n[i]=e[i])}return P.current=n,n}),se(t)?T(e(`noConfig`)):T(t=>t===e(`noConfig`)||t===e(`hostRejected`)?void 0:t))},[o,l,e]),(0,r.useEffect)(()=>{if(o!==void 0||a===void 0||typeof a.describe!=`function`)return;let t=!0;return h(!0),(async()=>{try{let n=await a.describe();if(!t)return;let r=I(n,e(`hostRejected`));if(!r.ok){T(e(`readFailed`,{error:r.error}));return}let i=le(r.value),o={...i.value};P.current=o,d(o),p(i.revision),se(i.value)&&T(e(`noConfig`))}catch(n){t&&T(e(`readFailed`,{error:n instanceof Error?n.message:String(n)}))}finally{t&&h(!1)}})(),()=>{t=!1}},[o,a,e]);let H=(0,r.useCallback)(t=>{S(e=>{if(e[t]===void 0)return e;let n={...e};return delete n[t],n}),T(t=>t===e(`invalidFields`)?void 0:t)},[e]),U=(0,r.useCallback)((e,t)=>{let n=P.current,r={...n,[`${e}.draft`]:t},i=oe.get(e);i?.kind===`bytes`&&n[`${e}.unit`]===void 0&&(r[`${e}.unit`]=M(i,n)),P.current=r,d(r),H(e)},[H]),W=(0,r.useCallback)((e,t)=>{let n={...P.current,[`${e}.unit`]:t};P.current=n,d(n),H(e)},[H]),G=(0,r.useCallback)(async()=>{let n=t?.form??Z,r=t?.remote??X,i=n!==void 0&&typeof n.mutate==`function`,a=r!==void 0&&typeof r.mutate==`function`;if(!i&&!a){T(e(`saveUnavailable`));return}let o=P.current,s={},c={},l={},u={},m={};for(let t of x){s[t.key]=o[`${t.key}.draft`],l[t.key]=o[`${t.key}.unit`];let n=te(t,o),r=M(t,o);c[t.key]=r;let i=ne(t,n,r,e);i.ok?m[t.key]=i.value:u[t.key]=i.error}let h=Object.keys(u)[0];if(h!==void 0){z.current=h,S(u),T(e(`invalidFields`)),N(e=>e.thresholds?e:{...e,thresholds:!0});return}let g=e=>{let t=P.current,n=!1,r={...e};for(let e of x){let i=`${e.key}.draft`,a=`${e.key}.unit`,o=t[i]!==s[e.key]&&t[i]!==void 0,u=t[a]!==l[e.key]&&t[a]!==void 0;o&&(r[i]=t[i],n=!0),u?(r[a]=t[a],n=!0):o&&e.kind===`bytes`&&(r[a]=t[a]??c[e.key])}return P.current=r,d(r),n};y(!0),S({});try{let t=Object.entries(m).map(([e,t])=>({op:`set`,path:[e],value:t}));if(i){let r=await n.mutate(t,f);if(!F.current)return;if(r===!1){T(e(`saveFailed`,{error:e(`hostRejected`)}));return}let i=I(r,e(`hostRejected`));if(!i.ok){T(e(`saveFailed`,{error:i.error}));return}let a=n.getSnapshot(),o=C(a)??{};p(a.revision);let s=Object.entries(m).every(([e,t])=>D(o[e])===t),c=g(o);T(e(s?c?`savedWithNewer`:`savedRestart`:`saveUnconfirmed`));return}let a=await r.mutate(v,t,f);if(!F.current)return;let o=I(a,e(`hostRejected`));if(!o.ok){T(e(`saveFailed`,{error:o.error}));return}if(typeof r.describe==`function`){let t=I(await r.describe(),e(`hostRejected`));if(!F.current)return;if(t.ok){let n=le(t.value);p(n.revision);let r=Object.entries(m).every(([e,t])=>D(n.value[e])===t),i=g(n.value);T(e(r?i?`savedWithNewer`:`savedRestart`:`saveUnconfirmed`));return}}let s=g(m);T(e(s?`savedWithNewer`:`savedRestart`))}catch(t){F.current&&T(e(`saveFailed`,{error:t instanceof Error?t.message:String(t)}))}finally{F.current&&y(!1)}},[t?.form,t?.remote,f,e]),K=(0,r.useMemo)(()=>x.some(e=>{let t=u[`${e.key}.draft`],n=u[`${e.key}.unit`],r=O(u,e.key,e.fallback);return typeof t==`string`&&t!==j(e,r)||e.kind===`bytes`&&(n===`MB`||n===`GB`)&&n!==k(r)}),[u]);return n===`summary`?/* @__PURE__ */ (0,i.jsx)(`div`,{children:e(`settingsSummary`)}):/* @__PURE__ */ (0,i.jsxs)(`section`,{ref:R,"aria-label":e(`settingsTitle`),className:`dsd-root`,children:[/* @__PURE__ */ (0,i.jsxs)(`header`,{className:`dsd-header`,children:[/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-header-main`,children:[/* @__PURE__ */ (0,i.jsx)(`h3`,{className:`dsd-title`,children:e(`settingsTitle`)}),/* @__PURE__ */ (0,i.jsx)(`p`,{className:`dsd-subtitle`,children:e(`restartNotice`)})]}),/* @__PURE__ */ (0,i.jsx)(`span`,{className:`dsd-badge dsd-badge--accent`,children:e(`currentVersionLabel`,{version:L})})]}),m?/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-loading`,children:e(`loading`)}):/* @__PURE__ */ (0,i.jsxs)(i.Fragment,{children:[a===void 0&&o===void 0?/* @__PURE__ */ (0,i.jsx)(`div`,{role:`status`,className:`dsd-status`,children:e(`remoteUnavailable`)}):null,/* @__PURE__ */ (0,i.jsxs)(pe,{id:`thresholds`,icon:/* @__PURE__ */ (0,i.jsx)(ue,{}),title:e(`thresholdsGroupTitle`),subtitle:e(`thresholdsGroupDesc`),badge:K?/* @__PURE__ */ (0,i.jsx)(`span`,{className:`dsd-badge dsd-badge--accent`,children:e(`unsavedBadge`)}):void 0,open:A.thresholds,onToggle:B,children:[x.map((t,n)=>{let r=te(t,u),a=M(t,u),o=b[t.key],s=`dsd-${t.key}-err`,c=n===x.length-1;return/* @__PURE__ */ (0,i.jsxs)(`div`,{className:c?`dsd-row dsd-row--last`:`dsd-row`,children:[/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-row-info`,children:[/* @__PURE__ */ (0,i.jsx)(`label`,{htmlFor:`dsd-${t.key}`,className:`dsd-row-label`,children:e(t.label)}),/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-row-desc`,children:e(t.hint)})]}),/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-row-control`,children:[/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-control-group`,children:[/* @__PURE__ */ (0,i.jsx)(`input`,{id:`dsd-${t.key}`,type:`text`,className:`dsd-input`,value:r,"aria-label":e(t.label),"aria-invalid":o!==void 0,"aria-describedby":o===void 0?void 0:s,onFocus:Q,onBlur:$,onChange:e=>U(t.key,e.target.value)}),t.kind===`bytes`?/* @__PURE__ */ (0,i.jsxs)(`select`,{className:`dsd-select`,value:a,"aria-label":e(`bytesUnitLabel`,{label:e(t.label)}),onFocus:Q,onBlur:$,onChange:e=>W(t.key,e.target.value===`MB`?`MB`:`GB`),children:[/* @__PURE__ */ (0,i.jsx)(`option`,{value:`GB`,children:`GB`}),/* @__PURE__ */ (0,i.jsx)(`option`,{value:`MB`,children:`MB`})]}):null]}),o===void 0?null:/* @__PURE__ */ (0,i.jsx)(`small`,{id:s,role:`alert`,className:`dsd-error`,children:o})]})]},t.key)}),K?/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-actions`,children:/* @__PURE__ */ (0,i.jsx)(`button`,{type:`button`,className:`dsd-btn dsd-btn--primary`,disabled:g,onFocus:Q,onBlur:$,onClick:G,children:e(g?`saving`:`save`)})}):null]}),w===void 0?null:/* @__PURE__ */ (0,i.jsx)(`div`,{role:`status`,className:`dsd-status`,children:w}),/* @__PURE__ */ (0,i.jsx)(he,{t:e,open:A.version,onToggle:V})]})]})}function _e(e={}){let t=e.t??E;return/* @__PURE__ */ (0,i.jsx)(me,{fallback:t(`renderError`),children:/* @__PURE__ */ (0,i.jsx)(ge,{...e})})}let ve=[`slots`,`locale`];function ye(e){let t=(e,t)=>{try{t()}catch(t){console.warn(`[dsh-safe-delete] ${e} failed:`,t)}};t(`locale.register`,()=>{typeof e.locale?.register==`function`?e.locale.register(v,{zh:o,en:a}):console.warn(`[dsh-safe-delete] locale.register is unavailable; slot labels may not resolve.`)}),t(`styles.inject`,()=>{typeof e.effect==`function`&&e.effect(()=>{let e=_();return()=>{e(),X=void 0,Z=void 0}})}),typeof e.inject==`function`?(t(`inject.remote`,()=>{e.inject([`remote`],e=>{let t=e.remote?.settings;t!==void 0&&(X=t)})}),t(`inject.configForms`,()=>{e.inject([`configForms`,`slots`],t=>{let n=t,r=n.configForms;if(r?.get===void 0||r.whileServed===void 0){console.error(`[dsh-safe-delete] configForms service is missing get()/whileServed(); the settings form will not appear.`);return}try{Z=N(r.get(v))}catch(e){Z=void 0,console.error(`[dsh-safe-delete] configForms.get("${v}") threw:`,e)}let a=n.slots??e.slots,o=()=>{let e=a?.register?.({name:`plugins.bundle.config`,key:v,locale:v},({t:e,view:t})=>t===`summary`?e(`settingsSummary`):/* @__PURE__ */ (0,i.jsx)(_e,{t:e}));return console.info(`[dsh-safe-delete] registered plugins.bundle.config`),e},s=()=>r.whileServed?.([v],()=>a?.inject?.(`plugins.bundle.config`,o)),c=n.effect??e.effect;typeof c==`function`?c(s,`dsh-safe-delete: plugins-page card`):s()})})):(console.warn(`[dsh-safe-delete] ctx.inject is unavailable; settings remote was not captured.`),console.warn(`[dsh-safe-delete] ctx.inject is unavailable; the settings form was not registered.`))}return n.SafeZoneSettings=_e,n.apply=ye,n.inject=ve,t.exports}});