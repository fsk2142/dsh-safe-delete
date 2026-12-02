import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

/**
 * 设置表单的布局约束。
 *
 * 历史（三次改动的来龙去脉，避免以后又改回去）：
 *
 *   1. 最初每项都画 `border-bottom`，视觉上是一排贯穿全宽的横杠
 *      —— 用户："为什么会有横杠杠"。
 *   2. 改成「每项一张小卡片」，又太碎
 *      —— 用户："所有的设置一张卡片"。
 *   3. 现在：外层一张卡片，里面各设置项靠 gap 分隔，**项内没有任何 border**。
 *
 * v3.0.0 重构一度把卡片与网格样式全部丢掉（表单退化成裸摆放），
 * 已在后续修复中恢复 —— 这组测试就是为了钉住它不再退化。
 */
// Git 可能在 Windows 上检出 CRLF；布局锚点统一在 LF 视图里定位。
const source = readFileSync('src/client/index.tsx', 'utf8').replace(/\r\n?/g, '\n')

function sliceAfter(marker: string, length = 900): string {
  const at = source.indexOf(marker)
  if (at < 0) throw new Error(`form-metrics anchor not found: ${marker}`)
  return source.slice(at, at + length)
}

describe('settings form layout', () => {
  // 从 `<section` 开始截，才能同时看到 border / borderRadius / background。
  const card = sliceAfter("<section\n      aria-label={t('settingsTitle')}", 900)

  it('wraps all settings in a single card', () => {
        expect(card, '定位失败：找不到设置表单 section').not.toBe('')
    // 卡片特征：描边 + 圆角 + 底色，三样齐全。
    expect(card).toMatch(/border:\s*'1px solid var\(--dsw-alias-border-l3/)
    expect(card).toMatch(/borderRadius:\s*'/)
    expect(card).toMatch(/background:\s*'/)
  })

  it('uses a border deep enough to see', () => {
    // 用 l1（最浅一档）时用户反馈"框框的颜色太浅"，修正为 l3。
    expect(card, '卡片描边不应再是最浅的 l1').not.toContain('border-l1,')
    expect(card).toMatch(/border-l[34],/)
  })

  it('aligns labels and controls with a fixed grid column', () => {
    // 标签与控件两列对齐：左列定宽，右列吃掉剩余空间。
    const grid = sliceAfter("gridTemplateColumns: '150px minmax(0, 1fr)'", 300)
    expect(grid, '定位失败：没截到设置项网格').not.toBe('')
    expect(grid).toContain('gap:')
  })

  it('does not draw dividers between settings', () => {
    // 项与项之间不能有分隔线 —— 那正是用户要的"不要分割"。
    const rows = sliceAfter("gridTemplateColumns: '150px minmax(0, 1fr)'", 600)
    expect(rows, '设置项不应有边框').not.toMatch(/border(Top|Bottom)?:\s*['"]/)
  })

  it('does not use per-item padding to fake separation', () => {
    const rows = sliceAfter("gridTemplateColumns: '150px minmax(0, 1fr)'", 600)
    expect(rows).not.toMatch(/padding:\s*'16px 0'/)
  })
})

describe('keyboard focus is visible', () => {
  it('draws a visible outline on focus and clears it on blur', () => {
    const show = sliceAfter('function showFocusOutline', 200)
    expect(show, '焦点轮廓必须可见').toContain("outline = '2px solid #3355ff'")
    expect(show).toContain('outlineOffset')

    const clear = sliceAfter('function clearFocusOutline', 200)
    expect(clear, '失焦必须清掉内联轮廓').toMatch(/outline = ''/)
  })

  it('wires the handlers onto every interactive control', () => {
    // input / select / button 都要挂，缺一个就有键盘用户看不见焦点。
    const focusCount = [...source.matchAll(/onFocus=\{showFocusOutline\}/g)].length
    expect(focusCount, 'input / select / button 都应挂 onFocus').toBeGreaterThanOrEqual(3)
    const blurCount = [...source.matchAll(/onBlur=\{clearFocusOutline\}/g)].length
    expect(blurCount, '应成对挂 onBlur').toBe(focusCount)
  })
})




