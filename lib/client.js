window.__ModuleLoader__.load({id:`dsh-safe-delete`,factory:e=>{var t={exports:{}},n=t.exports;Object.defineProperty(n,Symbol.toStringTag,{value:`Module`});let r=e("react"),i=e("react/jsx-runtime");var a={meta:{title:`Safe Delete (dsh-safe-delete)`,description:`Reversible deletion guard for DeepSeek Harness: intercepts shell deletes, protects boot files, and moves all deletions to the system recycle bin.`,detail:`docs/DETAIL.md`},settingsTitle:`Safe Delete Settings`,settingsSummary:`Safe Delete Settings`,restartNotice:`Restart DSH after saving for changes to take effect.`,loading:`Loading configuration…`,remoteUnavailable:`This host does not expose remote.settings; edit cordis.patch.yml instead.`,readFailed:`Failed to read configuration: {error}`,noConfig:`Configuration for this plugin was not found (showing defaults). Restart DSH after installation.`,save:`Save`,saving:`Saving…`,saveUnavailable:`This host does not expose remote.settings; edit cordis.patch.yml instead.`,saveFailed:`Save failed: {error}`,hostRejected:`Host rejected the save request`,invalidFields:`Some fields are invalid; nothing was saved.`,invalidNumber:`Enter a valid number`,belowMinimum:`Enter a number above the minimum`,aboveMaximum:`Enter a number below the maximum`,belowBytesMinimum:`Enter 0 or at least 1 MB`,renderError:`The settings panel failed to render. Refresh or restart DSH and try again.`,savedRestart:`Saved. Restart DSH to take effect.`,savedWithNewer:`Saved. Newer edits made during saving are not submitted yet. Restart DSH to take effect.`,saveUnconfirmed:`Save submitted, but the host still returned previous values. Restart DSH to verify.`,confirmFileCountLabel:`Confirm above entry count`,confirmFileCountHint:`Ask before deleting more than this many entries at once. 0 = off.`,confirmBytesLabel:`Confirm above total size`,confirmBytesHint:`Ask before deleting more than this total size at once. 0 = off.`,bytesUnitLabel:`{label} unit`,updateRowTitle:`Version Check & Quick Update`,updateSourceHint:`GitHub Releases · fsk2142/dsh-safe-delete`,currentVersionLabel:`v{version}`,latestBadge:`✓ v{version} Up to date`,newVersionBadge:`New version v{version}`,checkUpdateFailed:`Check failed; try again later`,checkUpdateNow:`Check Updates`,checkingUpdate:`Checking…`,copyUpdateUrl:`Copy Update Link`,copied:`Copied`,openRelease:`View Release`},o={meta:{title:`安全删除 (dsh-safe-delete)`,description:`DSH 删除的撤销层：拦截裸 shell 删除并保护启动关键文件，所有删除统一移入系统回收站，可在系统回收站中还原。`,detail:`docs/DETAIL.md`},settingsTitle:`安全删除设置`,settingsSummary:`安全删除设置`,restartNotice:`保存后需重启 DSH 生效。`,loading:`正在读取配置…`,remoteUnavailable:`这个宿主没有暴露设置接口（remote.settings 不可用），配置请改用 cordis.patch.yml。`,readFailed:`读取配置失败：{error}`,noConfig:`没有读到本插件的配置（显示的是默认值）。若刚安装，重启 DSH 后再看。`,save:`保存`,saving:`保存中…`,saveUnavailable:`这个宿主没有暴露设置接口，无法保存。配置请改用 cordis.patch.yml。`,saveFailed:`保存失败：{error}`,hostRejected:`宿主拒绝了这次保存`,invalidFields:`有字段不合法，没有保存。`,invalidNumber:`填一个有效数字`,belowMinimum:`填一个不小于下限的数字`,aboveMaximum:`填一个不大于上限的数字`,belowBytesMinimum:`填 0 或至少 1 MB`,renderError:`这个设置面板渲染失败。请刷新页面或重启 DSH 后重试。`,savedRestart:`已保存。重启 DSH 生效。`,savedWithNewer:`已保存。保存期间还有新的修改尚未提交。重启 DSH 生效。`,saveUnconfirmed:`已提交保存，但宿主回读到的仍是旧值。重启 DSH 后再确认。`,confirmFileCountLabel:`单次删除条目数确认`,confirmFileCountHint:`超过这个数量就先问一次。0 = 关闭。`,confirmBytesLabel:`单次删除大小确认`,confirmBytesHint:`超过这个大小就先问一次。0 = 关闭。`,bytesUnitLabel:`{label}单位`,updateRowTitle:`版本检测与快捷更新`,updateSourceHint:`GitHub Releases · fsk2142/dsh-safe-delete`,currentVersionLabel:`v{version}`,latestBadge:`✓ v{version} 已是最新`,newVersionBadge:`发现新版本 v{version}`,checkUpdateFailed:`检查失败，请稍后重试`,checkUpdateNow:`检查更新`,checkingUpdate:`检查中…`,copyUpdateUrl:`复制更新链接`,copied:`已复制`,openRelease:`查看更新`};let s=`dsh-safe-delete`,c=`dsh-safe-delete/page.css`,l=`style[data-plugin="${s}"][data-plugin-css="${c}"]`,u=/* @__PURE__ */ new WeakMap,d=`.dsd-root {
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
}`;function f(e){return e===void 0?typeof document<`u`?document:void 0:e}function p(e){return e!==void 0&&typeof e.querySelector==`function`&&typeof e.createElement==`function`}function m(e){let t=f(e);if(!p(t))return()=>{};let n=t.head??t.documentElement;if(n==null||typeof n.appendChild!=`function`)return()=>{};let r=t.querySelector(l);if(r!==null)r.textContent!==d&&(r.textContent=d);else{let e=t.createElement(`style`);e.setAttribute(`data-plugin`,s),e.setAttribute(`data-plugin-css`,c),e.textContent=d,n.appendChild(e)}u.set(t,(u.get(t)??0)+1);let i=!1;return()=>{if(i)return;i=!0;let e=(u.get(t)??1)-1;e<=0?(u.delete(t),h(t)):u.set(t,e)}}function h(e){let t=f(e);p(t)&&(u.delete(t),t.querySelector(l)?.remove())}let g=`dsh-safe-delete`,_=1048576,v=1024*_,y=[{key:`confirmFileCount`,label:`confirmFileCountLabel`,hint:`confirmFileCountHint`,kind:`integer`,min:0,fallback:5e3},{key:`confirmBytes`,label:`confirmBytesLabel`,hint:`confirmBytesHint`,kind:`bytes`,min:0,fallback:2*v}],b={status:`loading`,value:void 0,revision:void 0,writable:!1};function x(e){if(e.value!==void 0&&e.value!==null&&typeof e.value==`object`)return e.value;if(e.values!==void 0&&e.values!==null&&typeof e.values==`object`)return e.values}function S(e){let t={};for(let[n,r]of Object.entries(e))n!==`meta`&&typeof r==`string`&&(t[n]=r);return t}let C={zh:S(o),en:S(a)},w=(e,t)=>{let n=C.zh[e]??e;return t===void 0?n:n.replace(/\{(\w+)\}/g,(e,n)=>t[n]??e)};function T(e){return typeof e==`object`&&e&&typeof e.get==`function`?e.get():e}function E(e,t,n){let r=T(e[t]);return typeof r==`number`&&Number.isFinite(r)?r:n}function D(e){return e===0||e>=1073741824&&e%1073741824==0?`GB`:`MB`}function O(e){let t=D(e);if(e===0)return{amount:`0`,unit:t};let n=e/(t===`GB`?v:_);return{amount:String(Number.isInteger(n)?n:Number(n.toFixed(2))),unit:t}}function k(e,t){let n=t[`${e.key}.draft`];if(typeof n==`string`)return n;let r=E(t,e.key,e.fallback);if(e.kind===`bytes`){let n=t[`${e.key}.unit`];if(n===`MB`||n===`GB`){let e=r/(n===`GB`?v:_);return String(Number.isInteger(e)?e:Number(e.toFixed(2)))}return O(r).amount}return String(r)}function A(e,t){let n=t[`${e.key}.unit`];return n===`MB`||n===`GB`?n:D(E(t,e.key,e.fallback))}function j(e,t,n,r){let i=t.trim();if(i===``)return{ok:!1,error:r(`invalidNumber`)};let a=Number(i);if(!Number.isFinite(a)||a<0)return{ok:!1,error:r(`invalidNumber`)};if(e.kind===`integer`)return Number.isInteger(a)?a<e.min?{ok:!1,error:r(`belowMinimum`)}:e.max!==void 0&&a>e.max?{ok:!1,error:r(`aboveMaximum`)}:{ok:!0,value:a}:{ok:!1,error:r(`invalidNumber`)};let o=Math.round(a*(n===`GB`?v:_));return o>0&&o<1048576?{ok:!1,error:r(`belowBytesMinimum`)}:e.max!==void 0&&o>e.max?{ok:!1,error:r(`aboveMaximum`)}:{ok:!0,value:o}}function M(e){if(typeof e!=`object`||!e)return;let t=e;if(typeof t.subscribe==`function`&&typeof t.getSnapshot==`function`)return t}function N(e){let t={value:{},revision:void 0};if(typeof e!=`object`||!e)return t;let n=e=>{if(typeof e!=`object`||!e)return;let t=e;if((typeof t.ns==`string`?t.ns:t.id)!==`dsh-safe-delete`)return;let n=t.value,r=typeof t.revision==`number`?t.revision:void 0;return{value:typeof n==`object`&&n?n:{},revision:r}};if(Array.isArray(e)){for(let t of e){let e=n(t);if(e!==void 0)return e}return t}let r=e;if(Array.isArray(r.namespaces))for(let e of r.namespaces){let t=n(e);if(t!==void 0)return t}return n(e)??t}function P(e,t){if(typeof e==`object`&&e&&`ok`in e){let n=e;if(n.ok===!1){let e=n.error;return{ok:!1,error:typeof e==`string`&&e.trim()!==``?e:typeof e==`object`&&e&&typeof e.message==`string`?e.message:t}}if(n.ok===!0)return{ok:!0,value:n.value}}return{ok:!0,value:e}}let F=`fsk2142/dsh-safe-delete`,I=`https://api.github.com/repos/${F}/releases/latest`,L=`https://github.com/${F}/releases/latest`;function R(e){let t=String(e??``).trim().replace(/^v/i,``).split(`+`)[0]??``,n=/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(t);if(n===null)return null;let r=n[4]!==void 0&&n[4]!==``?n[4].split(`.`).map(e=>/^\d+$/.test(e)?Number(e):e):[];return{major:Number(n[1]),minor:Number(n[2]),patch:Number(n[3]),pre:r}}function z(e,t){let n=R(e),r=R(t);if(n===null||r===null)return!1;if(n.major!==r.major)return n.major>r.major;if(n.minor!==r.minor)return n.minor>r.minor;if(n.patch!==r.patch)return n.patch>r.patch;if(n.pre.length===0&&r.pre.length===0)return!1;if(n.pre.length===0)return!0;if(r.pre.length===0)return!1;let i=Math.max(n.pre.length,r.pre.length);for(let e=0;e<i;e+=1){let t=n.pre[e],i=r.pre[e];if(t===void 0)return!1;if(i===void 0)return!0;if(t===i)continue;let a=typeof t==`number`,o=typeof i==`number`;return a&&o?t>i:a===o?String(t)>String(i):!a}return!1}function B(e){let t=e.assets;if(Array.isArray(t))for(let e of t){if(typeof e!=`object`||!e)continue;let t=e.browser_download_url;if(typeof t==`string`&&/^https:\/\/github\.com\//i.test(t)&&/\.tgz$/i.test(t))return t}let n=e.html_url;return typeof n==`string`&&/^https:\/\/github\.com\//i.test(n)?n:L}async function V(e={}){let t=e.currentVersion??`3.0.0`,n=e.fetchImpl??(typeof globalThis.fetch==`function`?globalThis.fetch:void 0);if(n===void 0)return{status:`error`,currentVersion:t,hasUpdate:!1,releaseUrl:L,error:`fetch unavailable`};let r=typeof AbortController==`function`?new AbortController:void 0,i=e.timeoutMs??8e3,a=r!==void 0&&i>0?setTimeout(()=>{r.abort()},i):void 0;try{let e=await n(I,{headers:{accept:`application/vnd.github+json`},...r===void 0?{}:{signal:r.signal}});if(!e.ok)return{status:`error`,currentVersion:t,hasUpdate:!1,releaseUrl:L,error:`HTTP ${e.status}`};let i=await e.json();if(typeof i!=`object`||!i)return{status:`error`,currentVersion:t,hasUpdate:!1,releaseUrl:L,error:`invalid release payload`};let a=i,o=typeof a.tag_name==`string`?a.tag_name.trim().replace(/^v/i,``):``;if(o===``||R(o)===null)return{status:`error`,currentVersion:t,hasUpdate:!1,releaseUrl:L,error:`invalid release tag`};let s=z(o,t);return{status:s?`update`:`latest`,currentVersion:t,latestVersion:o,hasUpdate:s,releaseUrl:B(a)}}catch(e){return{status:`error`,currentVersion:t,hasUpdate:!1,releaseUrl:L,error:e instanceof Error?e.message:String(e)}}finally{a!==void 0&&clearTimeout(a)}}let H,U;function W(e){e.currentTarget.style.outline=`2px solid var(--dsw-alias-state-business-primary)`,e.currentTarget.style.outlineOffset=`2px`}function G(e){e.currentTarget.style.outline=``,e.currentTarget.style.outlineOffset=``}function K(){return()=>{}}function q(e){return Array.isArray(e)&&e.some(e=>{if(typeof e!=`object`||!e)return!1;let t=e;return typeof t.ns==`string`||typeof t.id==`string`}),N(e)}var J=class extends r.Component{state={failed:!1};static getDerivedStateFromError(){return{failed:!0}}render(){return this.state.failed?/* @__PURE__ */ (0,i.jsx)(`div`,{role:`alert`,className:`dsd-status`,children:this.props.fallback}):this.props.children}};function Y({t:e}){let[t,n]=(0,r.useState)(void 0),[a,o]=(0,r.useState)(!1),[s,c]=(0,r.useState)(!1),l=(0,r.useRef)(!0),u=(0,r.useRef)(void 0);(0,r.useEffect)(()=>(l.current=!0,()=>{l.current=!1,u.current!==void 0&&clearTimeout(u.current)}),[]);let d=(0,r.useCallback)(async()=>{o(!0);try{let e=await V();l.current&&n(e)}finally{l.current&&o(!1)}},[]),f=t?.releaseUrl??`https://github.com/fsk2142/dsh-safe-delete/releases/latest`,p=(0,r.useCallback)(()=>{typeof navigator<`u`&&navigator.clipboard!==void 0&&navigator.clipboard.writeText(f).catch(()=>{}),c(!0),u.current!==void 0&&clearTimeout(u.current),u.current=setTimeout(()=>{l.current&&c(!1)},1800)},[f]),m=(0,r.useCallback)(()=>{typeof window<`u`&&typeof window.open==`function`&&window.open(f,`_blank`,`noopener,noreferrer`)},[f]),h=t?.status===`update`&&t.latestVersion!==void 0?/* @__PURE__ */ (0,i.jsx)(`span`,{className:`dsd-badge dsd-badge--update`,children:e(`newVersionBadge`,{version:t.latestVersion})}):t?.status===`latest`?/* @__PURE__ */ (0,i.jsx)(`span`,{className:`dsd-badge dsd-badge--latest`,children:e(`latestBadge`,{version:t.currentVersion})}):/* @__PURE__ */ (0,i.jsx)(`span`,{className:`dsd-badge dsd-badge--muted`,children:e(`currentVersionLabel`,{version:`3.0.0`})}),g=t?.status===`update`?t.releaseUrl:t?.status===`error`?e(`checkUpdateFailed`):e(`updateSourceHint`);return/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-row dsd-row--last`,children:[/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-row-info`,children:[/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-row-label`,children:[/* @__PURE__ */ (0,i.jsx)(`span`,{children:e(`updateRowTitle`)}),h]}),/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-row-desc`,children:g})]}),/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-row-control`,children:/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-control-group`,children:[t?.status===`update`?/* @__PURE__ */ (0,i.jsx)(`button`,{type:`button`,className:`dsd-btn dsd-btn--primary`,onFocus:W,onBlur:G,onClick:m,children:e(`openRelease`)}):null,/* @__PURE__ */ (0,i.jsx)(`button`,{type:`button`,className:`dsd-btn`,onFocus:W,onBlur:G,onClick:p,children:e(s?`copied`:`copyUpdateUrl`)}),/* @__PURE__ */ (0,i.jsx)(`button`,{type:`button`,className:`dsd-btn`,disabled:a,onFocus:W,onBlur:G,onClick:()=>void d(),children:e(a?`checkingUpdate`:`checkUpdateNow`)})]})})]})}function X({t:e=w,dependencies:t,view:n=`config`}){let a=t?.remote??H,o=t?.form??U,s=(0,r.useCallback)(e=>o===void 0?K():o.subscribe(e),[o]),c=(0,r.useCallback)(()=>o===void 0?b:o.getSnapshot(),[o]),l=(0,r.useSyncExternalStore)(s,c,c),[u,d]=(0,r.useState)(()=>({...x(l)??{}})),[f,p]=(0,r.useState)(l.revision),[h,_]=(0,r.useState)(o===void 0?a!==void 0:l.status===`loading`||l.loading===!0),[v,S]=(0,r.useState)(!1),[C,D]=(0,r.useState)({}),[O,M]=(0,r.useState)(void 0),N=(0,r.useRef)(u);N.current=u,(0,r.useEffect)(()=>m(),[]),(0,r.useEffect)(()=>{if(o===void 0)return;if(l.status===`loading`||l.loading===!0){_(!0);return}if(_(!1),l.status===`unavailable`){M(e(`hostRejected`));return}p(l.revision);let t=x(l);t===void 0?M(e(`noConfig`)):(d(e=>{let n={...t};for(let t of y){let r=`${t.key}.draft`,i=`${t.key}.unit`;typeof e[r]==`string`&&(n[r]=e[r]),(e[i]===`MB`||e[i]===`GB`)&&(n[i]=e[i])}return N.current=n,n}),Object.keys(t).length===0&&M(e(`noConfig`)))},[o,l,e]),(0,r.useEffect)(()=>{if(o!==void 0||a===void 0||typeof a.describe!=`function`)return;let t=!0;return _(!0),(async()=>{try{let n=await a.describe();if(!t)return;let r=P(n,e(`hostRejected`));if(!r.ok){M(e(`readFailed`,{error:r.error}));return}let i=q(r.value),o={...i.value};N.current=o,d(o),p(i.revision),Object.keys(i.value).length===0&&M(e(`noConfig`))}catch(n){t&&M(e(`readFailed`,{error:n instanceof Error?n.message:String(n)}))}finally{t&&_(!1)}})(),()=>{t=!1}},[o,a,e]);let F=(0,r.useCallback)((e,t)=>{let n=N.current,r={...n,[`${e}.draft`]:t},i=y.find(t=>t.key===e);i?.kind===`bytes`&&n[`${e}.unit`]===void 0&&(r[`${e}.unit`]=A(i,n)),N.current=r,d(r),D(t=>{if(t[e]===void 0)return t;let n={...t};return delete n[e],n})},[]),I=(0,r.useCallback)((e,t)=>{let n={...N.current,[`${e}.unit`]:t};N.current=n,d(n)},[]),L=(0,r.useCallback)(async()=>{let n=t?.form??U,r=t?.remote??H,i=n!==void 0&&typeof n.mutate==`function`,a=r!==void 0&&typeof r.mutate==`function`;if(!i&&!a){M(e(`saveUnavailable`));return}let o=N.current,s={},c={},l={},u={},m={};for(let t of y){s[t.key]=o[`${t.key}.draft`],l[t.key]=o[`${t.key}.unit`];let n=k(t,o),r=A(t,o);c[t.key]=r;let i=j(t,n,r,e);i.ok?m[t.key]=i.value:u[t.key]=i.error}if(Object.keys(u).length>0){D(u),M(e(`invalidFields`));return}let h=e=>{let t=N.current,n=!1,r={...e};for(let e of y){let i=`${e.key}.draft`,a=`${e.key}.unit`,o=t[i]!==s[e.key]&&t[i]!==void 0,u=t[a]!==l[e.key]&&t[a]!==void 0;o&&(r[i]=t[i],n=!0),u?(r[a]=t[a],n=!0):o&&e.kind===`bytes`&&(r[a]=t[a]??c[e.key])}return N.current=r,d(r),n};S(!0),D({});try{let t=Object.entries(m).map(([e,t])=>({op:`set`,path:[e],value:t}));if(i){let r=await n.mutate(t,f);if(r===!1){M(e(`saveFailed`,{error:e(`hostRejected`)}));return}let i=P(r,e(`hostRejected`));if(!i.ok){M(e(`saveFailed`,{error:i.error}));return}let a=n.getSnapshot(),o=x(a)??{};p(a.revision);let s=Object.entries(m).every(([e,t])=>T(o[e])===t),c=h(o);M(e(s?c?`savedWithNewer`:`savedRestart`:`saveUnconfirmed`));return}let a=P(await r.mutate(g,t,f),e(`hostRejected`));if(!a.ok){M(e(`saveFailed`,{error:a.error}));return}if(typeof r.describe==`function`){let t=P(await r.describe(),e(`hostRejected`));if(t.ok){let n=q(t.value);p(n.revision);let r=Object.entries(m).every(([e,t])=>T(n.value[e])===t),i=h(n.value);M(e(r?i?`savedWithNewer`:`savedRestart`:`saveUnconfirmed`));return}}let o=h(m);M(e(o?`savedWithNewer`:`savedRestart`))}catch(t){M(e(`saveFailed`,{error:t instanceof Error?t.message:String(t)}))}finally{S(!1)}},[t?.form,t?.remote,f,e]),R=(0,r.useMemo)(()=>y.some(e=>{let t=u[`${e.key}.draft`],n=u[`${e.key}.unit`],r=E(u,e.key,e.fallback),i={[e.key]:r};return typeof t==`string`&&t!==k(e,i)||e.kind===`bytes`&&(n===`MB`||n===`GB`)&&n!==A(e,i)}),[u]);return n===`summary`?/* @__PURE__ */ (0,i.jsx)(`div`,{children:e(`settingsSummary`)}):/* @__PURE__ */ (0,i.jsxs)(`section`,{"aria-label":e(`settingsTitle`),className:`dsd-root`,children:[/* @__PURE__ */ (0,i.jsxs)(`header`,{className:`dsd-header`,children:[/* @__PURE__ */ (0,i.jsx)(`h3`,{className:`dsd-title`,children:e(`settingsTitle`)}),/* @__PURE__ */ (0,i.jsx)(`p`,{className:`dsd-subtitle`,children:e(`restartNotice`)})]}),h?/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-loading`,children:e(`loading`)}):/* @__PURE__ */ (0,i.jsxs)(i.Fragment,{children:[a===void 0&&o===void 0?/* @__PURE__ */ (0,i.jsx)(`div`,{role:`status`,className:`dsd-status`,children:e(`remoteUnavailable`)}):null,y.map(t=>{let n=k(t,u),r=A(t,u),a=C[t.key];return/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-row`,children:[/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-row-info`,children:[/* @__PURE__ */ (0,i.jsx)(`label`,{htmlFor:`dsd-${t.key}`,className:`dsd-row-label`,children:e(t.label)}),/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-row-desc`,children:e(t.hint)})]}),/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-row-control`,children:[/* @__PURE__ */ (0,i.jsxs)(`div`,{className:`dsd-control-group`,children:[/* @__PURE__ */ (0,i.jsx)(`input`,{id:`dsd-${t.key}`,type:`text`,className:`dsd-input`,value:n,"aria-label":e(t.label),"aria-invalid":a!==void 0,onFocus:W,onBlur:G,onChange:e=>F(t.key,e.target.value)}),t.kind===`bytes`?/* @__PURE__ */ (0,i.jsxs)(`select`,{className:`dsd-select`,value:r,"aria-label":e(`bytesUnitLabel`,{label:e(t.label)}),onFocus:W,onBlur:G,onChange:e=>I(t.key,e.target.value===`MB`?`MB`:`GB`),children:[/* @__PURE__ */ (0,i.jsx)(`option`,{value:`GB`,children:`GB`}),/* @__PURE__ */ (0,i.jsx)(`option`,{value:`MB`,children:`MB`})]}):null]}),a===void 0?null:/* @__PURE__ */ (0,i.jsx)(`small`,{role:`alert`,className:`dsd-error`,children:a})]})]},t.key)}),R?/* @__PURE__ */ (0,i.jsx)(`div`,{className:`dsd-actions`,children:/* @__PURE__ */ (0,i.jsx)(`button`,{type:`button`,className:`dsd-btn dsd-btn--primary`,disabled:v,onFocus:W,onBlur:G,onClick:()=>void L(),children:e(v?`saving`:`save`)})}):null,O===void 0?null:/* @__PURE__ */ (0,i.jsx)(`div`,{role:`status`,className:`dsd-status`,children:O}),/* @__PURE__ */ (0,i.jsx)(Y,{t:e})]})]})}function Z(e={}){let t=e.t??w;return/* @__PURE__ */ (0,i.jsx)(J,{fallback:t(`renderError`),children:/* @__PURE__ */ (0,i.jsx)(X,{...e})})}let Q=[`slots`,`locale`];function $(e){let t=(e,t)=>{try{t()}catch(t){console.warn(`[dsh-safe-delete] ${e} failed:`,t)}};t(`locale.register`,()=>{typeof e.locale?.register==`function`?e.locale.register(g,{zh:o,en:a}):console.warn(`[dsh-safe-delete] locale.register is unavailable; slot labels may not resolve.`)}),t(`styles.inject`,()=>{typeof e.effect==`function`&&e.effect(()=>m())}),typeof e.inject==`function`?(t(`inject.remote`,()=>{e.inject([`remote`],e=>{let t=e.remote?.settings;t!==void 0&&(H=t)})}),t(`inject.configForms`,()=>{e.inject([`configForms`,`slots`],t=>{let n=t,r=n.configForms;if(r?.get===void 0||r.whileServed===void 0){console.error(`[dsh-safe-delete] configForms service is missing get()/whileServed(); the settings form will not appear.`);return}try{U=M(r.get(g))}catch(e){U=void 0,console.error(`[dsh-safe-delete] configForms.get("${g}") threw:`,e)}let a=n.slots??e.slots,o=()=>{let e=a?.register?.({name:`plugins.bundle.config`,key:g,locale:g},({t:e,view:t})=>t===`summary`?e(`settingsSummary`):/* @__PURE__ */ (0,i.jsx)(Z,{t:e}));return console.info(`[dsh-safe-delete] registered plugins.bundle.config`),e},s=()=>r.whileServed?.([g],()=>a?.inject?.(`plugins.bundle.config`,o)),c=n.effect??e.effect;typeof c==`function`?c(s,`dsh-safe-delete: plugins-page card`):s()})})):(console.warn(`[dsh-safe-delete] ctx.inject is unavailable; settings remote was not captured.`),console.warn(`[dsh-safe-delete] ctx.inject is unavailable; the settings form was not registered.`))}return n.SafeZoneSettings=Z,n.apply=$,n.inject=Q,t.exports}});