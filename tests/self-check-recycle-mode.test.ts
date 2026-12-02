/*
 * 自检发现的三个遗漏（2026-11-04 自检）。
 *
 * 这三个都是「修审查时只修了单路径 / 只修了审批卡」留下的同类错误。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createTools } from '../src/tools'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsd-self-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function base(overrides: Record<string, unknown> = {}) {
  return {
    stateDir: join(root, 'state'),
    env: {
      home: join(root, 'home'),
      workdir: join(root, 'work'),
      dshHome: join(root, 'home', '.dsh'),
      safeZoneDir: join(root, 'state'),
      tmpdir: join(root, 'not-the-temp'),
    },
    confirmFileCount: 0,
    confirmBytes: 0,
    destination: 'recycle-bin',
    requestApproval: async () => 'allowed-once',
    recyclerMany: (paths: readonly string[]) => ({ ok: true, recycled: paths.length }),
    ...overrides,
  }
}

function safeDelete(overrides: Record<string, unknown> = {}) {
  const tool = createTools(base(overrides) as never).find((t) => t.name === 'safe_delete')
  if (tool === undefined) throw new Error('safe_delete not found')
  return tool
}

describe('batch preview in recycle mode', () => {
  it('does not claim 0 entries for a directory whose contents were not measured', async () => {
    const dir = join(root, 'dir')
    mkdirSync(join(dir, 'sub'), { recursive: true })
    writeFileSync(join(dir, 'sub', 'deep.txt'), 'x')

    const tool = safeDelete()
    const result = (await tool.execute({ paths: [dir], preview: true } as never)) as {
      ok: boolean
      text: string
    }

    // 统计被跳过时旧文案会打印「dir, 0 entries, 0 B」——谎报目录为空。
    expect(result.text).not.toMatch(/0 entries/)
    expect(result.text).toMatch(/top-level entries/)
  })
})

describe('batch quota check wiring', () => {
  it('consults the quota risk inside deleteMany too', () => {
    /*
     * 静态断言：造一个真超过 50 GB 的文件代价太大，而这里的缺陷形态就是
     * 「某一侧忘了调用」，静态断言正好覆盖。
     *
     * 2026-11-05 第二轮复审 R01/R02：判定入口从 `detectQuotaRisk`（二态）换成
     * `assessQuota`（risky/within/unknown 三态），因为它要能表达「目录只量了
     * 顶层、真实大小未知」。这里跟着断言新入口。
     */
    const src = readFileSync('src/tools.ts', 'utf8')
    const manyStart = src.indexOf('async function deleteMany')
    expect(manyStart).toBeGreaterThan(-1)
    expect(src.slice(manyStart)).toMatch(/assessQuota/)
    // 目录的下界必须传下去，否则「顶层 0 字节」又会被判成 within。
    expect(src.slice(manyStart)).toMatch(/sizeIsLowerBound/)
  })
})

describe('confirm thresholds in v3 (single recycle-bin destination)', () => {
  it('fires confirmBytes when a file exceeds the configured limit', async () => {
    /*
     * v3.0.0 取消了「回收站模式下阈值失效」这条取舍 —— 既然没有安全区了，
     * 用户设的 confirmBytes 就是唯一的规模闸门，必须始终生效。
     */
    const file = join(root, 'big.bin')
    writeFileSync(file, Buffer.alloc(4096))

    let asked = false
    const tool = safeDelete({
      confirmBytes: 1,
      permanentDeleteRisk: { status: 'safe', risky: false },
      requestApproval: async () => {
        asked = true
        return 'allowed-once'
      },
    })

    await tool.execute({ path: file } as never)

    expect(asked, '超过 confirmBytes 必须弹卡').toBe(true)
  })

  it('does not fire when the file is under the limit', async () => {
    const file = join(root, 'small2.bin')
    writeFileSync(file, Buffer.alloc(16))

    let asked = false
    const tool = safeDelete({
      confirmBytes: 4096,
      permanentDeleteRisk: { status: 'safe', risky: false },
      requestApproval: async () => {
        asked = true
        return 'allowed-once'
      },
    })

    await tool.execute({ path: file } as never)

    expect(asked, '未超阈值不该打扰用户').toBe(false)
  })
})
