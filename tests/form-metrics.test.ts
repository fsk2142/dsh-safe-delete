import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * 设置表单的布局与无障碍焦点契约（对齐 DSH 插件详情页与 dsh-theme-netease-red 风格）。
 *
 * - 样式统一托管于 `src/client/css.ts`（`dsd-*` 类名前缀），全量使用 DSH `--dsw-alias-*` 变量，零硬编码色值；
 * - 顶层 `.dsd-root` 无冗余厚重外框，行与行之间使用 `1px solid var(--dsw-alias-border-l1)` 发丝线分隔；
 * - 每行左右布局，右侧紧凑控件统一高 30px、圆角 8px、发丝描边 `--dsw-alias-border-l2`；
 * - 键盘焦点环使用宿主变量 `--dsw-alias-state-business-primary`（不再硬编码 `#3355ff`）。
 */
const source = readFileSync('src/client/index.tsx', 'utf8').replace(/\r\n?/g, '\n')
const cssSource = readFileSync('src/client/css.ts', 'utf8').replace(/\r\n?/g, '\n')

function sliceAfter(text: string, marker: string, length = 600): string {
  const at = text.indexOf(marker)
  if (at < 0) throw new Error(`form-metrics anchor not found: ${marker}`)
  return text.slice(at, at + length)
}

function sliceRuleBlock(text: string, marker: string): string {
  const at = text.indexOf(marker)
  if (at < 0) throw new Error(`form-metrics anchor not found: ${marker}`)
  const end = text.indexOf('}', at)
  return end < 0 ? text.slice(at) : text.slice(at, end + 1)
}

describe('settings form layout', () => {
  it('mounts the settings card with a borderless dsd-root container backed by css.ts', () => {
    expect(source).toContain('className="dsd-root"')
    const rootRule = sliceAfter(cssSource, '.dsd-root {', 200)
    expect(rootRule).toContain('color: var(--dsw-alias-label-primary, CanvasText)')
    expect(rootRule, '顶层容器不应画冗余外框').not.toMatch(/\bborder:/)
  })

  it('separates rows with a 1px --dsw-alias-border-l1 hairline divider and left-right layout', () => {
    const rowRule = sliceAfter(cssSource, '.dsd-row {', 260)
    expect(rowRule).toContain('display: flex')
    expect(rowRule).toContain('justify-content: space-between')
    expect(rowRule).toContain('border-bottom: 1px solid var(--dsw-alias-border-l1, GrayText)')

    const descRule = sliceAfter(cssSource, '.dsd-row-desc {', 200)
    expect(descRule).toContain('font-size: 11.5px')
    expect(descRule).toContain('var(--dsw-alias-label-tertiary, CanvasText)')
  })

  it('styles compact 30px/8px inputs and selects with --dsw-alias-border-l2 and primary buttons', () => {
    const controlRule = sliceAfter(cssSource, '.dsd-input,\n.dsd-select {', 360)
    expect(controlRule).toContain('height: 30px')
    expect(controlRule).toContain('border-radius: 8px')
    expect(controlRule).toContain('1px solid var(--dsw-alias-border-l2, GrayText)')

    const primaryBtn = sliceRuleBlock(cssSource, '.dsd-btn--primary {')
    expect(primaryBtn).toContain('var(--dsw-alias-button-primary-fill, Highlight)')
    expect(primaryBtn).toContain('var(--dsw-alias-label-primary-foreground, Canvas)')
  })

  it('uses zero hardcoded hex or rgb colors across client css and component', () => {
    expect(cssSource).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(source).not.toMatch(/#[0-9a-f]{3,8}\b/i)
  })
})

describe('keyboard focus is visible', () => {
  it('draws a host-token focus outline on focus and clears it on blur', () => {
    const show = sliceAfter(source, 'function showFocusOutline', 240)
    expect(show, '焦点轮廓必须使用宿主主题变量而非硬编码色值').toContain(
      "outline = '2px solid var(--dsw-alias-state-business-primary, Highlight)'",
    )
    expect(show).toContain('outlineOffset')

    const clear = sliceAfter(source, 'function clearFocusOutline', 200)
    expect(clear, '失焦必须清掉内联轮廓').toMatch(/outline = ''/)
  })

  it('wires the handlers onto every interactive control', () => {
    const focusCount = [...source.matchAll(/onFocus=\{showFocusOutline\}/g)].length
    expect(focusCount, 'input / select / button 都应挂 onFocus').toBeGreaterThanOrEqual(3)
    const blurCount = [...source.matchAll(/onBlur=\{clearFocusOutline\}/g)].length
    expect(blurCount, '应成对挂 onBlur').toBe(focusCount)
  })
})
