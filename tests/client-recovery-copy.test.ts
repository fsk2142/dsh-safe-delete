import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import en from '../locale/en.json'
import zh from '../locale/zh.json'

const readme = readFileSync('README.md', 'utf8')
const detail = readFileSync('docs/DETAIL.md', 'utf8')

/*
 * v3.0.0 只有一个删除去向：系统回收站。
 * 因此文案不再描述「安全区模式 / 回收站模式」这对分支，
 * 只需保证 (a) 不承诺插件内可恢复，(b) 说清取回依赖系统回收站。
 */
describe('recovery copy matches the single recycle-bin destination', () => {
  it('does not promise a safe-zone detour', () => {
    expect(readme).not.toContain('删除先进安全区，到期移入系统回收站，清空回收站才真正消失。')
    expect(detail).not.toContain('删除先进安全区，保留期内可原样取回；到期后自动移入系统回收站。')
    expect(zh.meta.description).not.toContain('删除先进安全区')

    expect(readme).not.toContain('默认安全区模式')
    expect(detail).not.toContain('默认安全区模式')
    expect(zh.meta.description).not.toContain('默认安全区模式')
    expect(en.meta.description).not.toContain('safe-zone mode')
  })

  it('states that deletions go straight to the system recycle bin', () => {
    expect(readme).toContain('系统回收站')
    expect(detail).toContain('系统回收站')
    expect(zh.meta.description).toContain('回收站')
    expect(en.meta.description).toMatch(/recycle bin/i)
  })

  it('warns that recovery depends on the system, not on the plugin', () => {
    // 不能让用户以为插件替他保管副本。
    const combined = `${readme}\n${detail}\n${zh.meta.description}\n${en.meta.description}`
    expect(combined).toMatch(/系统回收站|system recycle bin/i)
    expect(readme + detail).toMatch(/保留期|取回|还原/)
  })
})
