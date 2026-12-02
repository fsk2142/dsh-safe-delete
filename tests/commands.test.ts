import { describe, expect, it } from 'vitest'

import { renderConfigDetail, renderConfigList, runCommand, type CommandDeps } from '../src/commands'
import { SETTING_GUIDES, formatSetting, guideOf, parseSetting } from '../src/settings-guide'

function deps(over: Partial<CommandDeps> = {}): CommandDeps {
  return {
    delete: async () => ({ ok: true, text: 'moved to the system recycle bin' }),
    readConfig: async () => ({}),
    writeConfig: async () => ({ ok: true }),
    status: async () => 'status ok',
    ...over,
  }
}

describe('every configurable field explains itself', () => {
  it('has a summary, effect and range for each guide', () => {
    // 这条是「不要让用户在配置时产生疑问」的直接落实：
    // 缺任何一项，用户在命令里就只能靠猜。
    for (const guide of SETTING_GUIDES) {
      expect(guide.summary.length, `${guide.key} 缺少作用说明`).toBeGreaterThan(10)
      expect(guide.effect.length, `${guide.key} 缺少影响说明`).toBeGreaterThan(10)
      expect(guide.range.length, `${guide.key} 缺少范围说明`).toBeGreaterThan(3)
    }
  })

  it('renders all three explanations for every field in the list', () => {
    const text = renderConfigList({})
    for (const guide of SETTING_GUIDES) {
      expect(text, `${guide.key} 未出现在清单里`).toContain(guide.key)
      expect(text).toContain(guide.summary)
      expect(text).toContain(guide.effect)
      expect(text).toContain(guide.range)
    }
  })

  it('renders the same explanations for a single field', () => {
    const guide = guideOf('confirmBytes')!
    const text = renderConfigDetail(guide, { confirmBytes: 30 * 1024 ** 3 })
    expect(text).toContain(guide.summary)
    expect(text).toContain(guide.effect)
    expect(text).toContain(guide.range)
    expect(text).toContain('30 GB')
  })
})

describe('parsing values with units', () => {
  it('accepts byte units', () => {
    const guide = guideOf('confirmBytes')!
    expect(parseSetting(guide, '20GB')).toEqual({ ok: true, value: 20 * 1024 ** 3 })
    expect(parseSetting(guide, '512MB')).toEqual({ ok: true, value: 512 * 1024 ** 2 })
    expect(parseSetting(guide, '1.5GB')).toEqual({ ok: true, value: Math.round(1.5 * 1024 ** 3) })
  })

  it('rejects byte values below 1 MB and unknown units', () => {
    const guide = guideOf('confirmBytes')!
    expect(parseSetting(guide, '10B').ok).toBe(false)
    expect(parseSetting(guide, '20XB').ok).toBe(false)
  })

  it('accepts booleans in several spellings', () => {
    const guide = guideOf('blockShellDeletes')!
    expect(parseSetting(guide, 'on')).toEqual({ ok: true, value: true })
    expect(parseSetting(guide, 'off')).toEqual({ ok: true, value: false })
    expect(parseSetting(guide, '开')).toEqual({ ok: true, value: true })
    expect(parseSetting(guide, 'maybe').ok).toBe(false)
  })

  it('accepts 0 for the confirmation thresholds', () => {
    expect(parseSetting(guideOf('confirmFileCount')!, '0')).toEqual({ ok: true, value: 0 })
    expect(parseSetting(guideOf('confirmBytes')!, '0')).toEqual({ ok: true, value: 0 })
  })
})

describe('formatSetting', () => {
  it('renders human units', () => {
    expect(formatSetting(guideOf('confirmBytes')!, 20 * 1024 ** 3)).toBe('20 GB')
    expect(formatSetting(guideOf('blockShellDeletes')!, true)).toBe('on')
    expect(formatSetting(guideOf('blockProtectedWrites')!, false)).toBe('off')
  })

  it('explains the zero threshold instead of printing a bare 0', () => {
    expect(formatSetting(guideOf('confirmFileCount')!, 0)).toContain('不按条目数确认')
  })
})

describe('runCommand', () => {
  it('prints help when invoked with no input', async () => {
    const reply = await runCommand('', deps())
    expect(reply.kind).toBe('success')
    expect(reply.text).toMatch(/安全删除/)
    expect(reply.text).toMatch(/config/)
  })

  it('describes the recycle bin without stale retention wording', async () => {
    /*
     * v3 起删除直接进系统回收站，没有保留期概念。
     *
     * 这类过期的危害不是「文案不美观」：用户会以为插件还替他保管几天，
     * 实际只有操作系统回收站这一个层。
     */
    const reply = await runCommand('', deps())
    expect(reply.text, '应说明进入系统回收站').toContain('回收站')
    expect(reply.text, '不该再声称插件内保留 N 天').not.toMatch(/保留期|天内可取回/)
    expect(reply.text, '不该再提 clean 子命令').not.toContain('立即清空')
  })

  it('deletes a path', async () => {
    let captured = ''
    const reply = await runCommand('C:\\Work\\junk', deps({
      delete: async (p) => {
        captured = p
        return { ok: true, text: 'moved' }
      },
    }))
    expect(reply.kind).toBe('success')
    expect(captured).toBe('C:\\Work\\junk')
  })

  it('passes --preview through without deleting', async () => {
    let preview = false
    const reply = await runCommand('C:\\Work\\junk --preview', deps({
      delete: async (_p, options) => {
        preview = options.preview
        return { ok: true, text: 'PREVIEW' }
      },
    }))
    expect(reply.kind).toBe('success')
    expect(preview).toBe(true)
  })

  it('refuses an empty path with a usage hint', async () => {
    const reply = await runCommand('', deps())
    expect(reply.text).toContain('/safe-delete')
  })

  it('lists configuration and explains each field', async () => {
    const reply = await runCommand('config', deps())
    expect(reply.kind).toBe('success')
    for (const guide of SETTING_GUIDES) expect(reply.text).toContain(guide.key)
  })

  it('shows one field without writing anything', async () => {
    let wrote = false
    const reply = await runCommand('config confirmBytes', deps({
      writeConfig: async () => {
        wrote = true
        return { ok: true }
      },
    }))
    expect(reply.kind).toBe('success')
    expect(wrote).toBe(false)
  })

  it('writes a field and reports the restart requirement', async () => {
    let written: { key: string; value: unknown } | undefined
    const reply = await runCommand('config confirmBytes 30GB', deps({
      writeConfig: async (key, value) => {
        written = { key, value }
        return { ok: true }
      },
    }))
    expect(reply.kind).toBe('success')
    expect(written).toEqual({ key: 'confirmBytes', value: 30 * 1024 ** 3 })
    expect(reply.text).toContain('重启 DSH')
  })

  it('rejects an unknown key and lists the valid ones', async () => {
    const reply = await runCommand('config nope 1', deps())
    expect(reply.kind).toBe('error')
    expect(reply.text).toContain('confirmBytes')
  })

  it('surfaces a write failure without claiming success', async () => {
    const reply = await runCommand('config confirmBytes 30GB', deps({
      writeConfig: async () => ({ ok: false, error: '宿主拒绝了这次保存' }),
    }))
    expect(reply.kind).toBe('error')
    expect(reply.text).toContain('宿主拒绝')
  })
})
