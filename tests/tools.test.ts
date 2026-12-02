import { describe, expect, it } from 'vitest'

import type { ClassifyEnv } from '../src/classify'
import { createTools, type ToolDeps } from '../src/tools'
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { scratchDir } from './support/tmpdir'

function scratch() {
  const root = scratchDir('dsd-tools-')
  return { work: join(root, 'work'), state: join(root, 'state') }
}

function deps(over: Partial<ToolDeps> = {}): ToolDeps & { stateDir: string; env: ClassifyEnv } {
  const { work, state } = scratch()
  mkdirSync(work, { recursive: true })
  // 测试骨架本身建在系统临时目录里，但这里的 `env` 是**逻辑上的**主目录与临时目录，
  // 与真实磁盘位置无关 —— 分类器只看这两份路径事实。让 home 与 tmpdir 互相分离，
  // 才能分别测到 confirm 与 free 两条分支。
  return {
    stateDir: state,
    env: { home: join(work, 'home'), workdir: work, tmpdir: join(work, 'tmp') },
    requestApproval: async () => 'allowed-once',
    // v3 直接调用系统回收站；替身只记录并真的移除文件，不碰本机回收站。
    recyclerMany: (paths) => {
      for (const p of paths) {
        const st = statSync(p, { throwIfNoEntry: false })
        if (st !== undefined && st.isFile()) unlinkSync(p)
      }
      return { ok: true, recycled: paths.length, succeededPaths: [...paths] }
    },
    permanentDeleteRisk: { status: 'safe', risky: false },
    ...over,
  } as ToolDeps & { stateDir: string; env: ClassifyEnv }
}

function toolOf(list: ReturnType<typeof createTools>, name: string) {
  const found = list.find((t) => t.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

describe('safe_delete', () => {
  it('previews without moving anything', async () => {
    const d = deps()
    const file = join(d.env.workdir, 'a.txt')
    writeFileSync(file, 'hello')
    const result = await toolOf(createTools(d), 'safe_delete').execute({ path: file, preview: true })
    expect(result.ok).toBe(true)
    expect(result.text).toMatch(/PREVIEW/i)
    expect(existsSync(file)).toBe(true)
  })

  it('moves a free-path file without asking for approval', async () => {
    let asked = false
    const d = deps({
      requestApproval: async () => {
        asked = true
        return 'allowed-once'
      },
    })
    const file = join(d.env.workdir, 'a.txt')
    writeFileSync(file, 'hello')
    const result = await toolOf(createTools(d), 'safe_delete').execute({ path: file })
    expect(result.ok).toBe(true)
    expect(asked).toBe(false)
    expect(existsSync(file)).toBe(false)
  })

  it('asks for approval on a confirm path and deletes only when allowed', async () => {
    const d = deps()
    const home = d.env.home
    mkdirSync(home, { recursive: true })
    const file = join(home, 'old.txt')
    writeFileSync(file, 'x')
    const tools = createTools({ ...d, requestApproval: async () => 'rejected' })
    const denied = await toolOf(tools, 'safe_delete').execute({ path: file })
    expect(denied.ok).toBe(false)
    expect(existsSync(file)).toBe(true)
  })

  it('distinguishes a human rejection from a missing approval channel', async () => {
    const d = deps()
    const home = d.env.home
    mkdirSync(home, { recursive: true })
    const file = join(home, 'old.txt')
    writeFileSync(file, 'x')
    const rejected = await toolOf(createTools({ ...d, requestApproval: async () => 'rejected' }), 'safe_delete').execute({
      path: file,
    })
    const unavailable = await toolOf(
      createTools({ ...d, requestApproval: async () => 'unavailable' }),
      'safe_delete',
    ).execute({ path: file })
    expect(rejected.error).toMatch(/rejected/i)
    expect(unavailable.error).toMatch(/no approval channel|unavailable/i)
    expect(rejected.error).not.toBe(unavailable.error)
  })

  it('ignores force:true and still consults the approval dependency', async () => {
    // 新架构里审批由工具管线的 `ask` 决策统一发起（见 tests/index.test.ts 的
    // "asks for approval when safe_delete targets a dangerous path"）。工具层在这里
    // 只负责：即便调用方塞了 force:true，也必须去问 approval 依赖，而不能自己放行。
    let asked = false
    const d = deps({
      requestApproval: async () => {
        asked = true
        return 'rejected'
      },
    })
    const home = d.env.home
    mkdirSync(home, { recursive: true })
    const file = join(home, 'old.txt')
    writeFileSync(file, 'x')
    const result = await toolOf(createTools(d), 'safe_delete').execute({ path: file, force: true })
    expect(result.ok).toBe(false)
    expect(asked).toBe(true)
    expect(existsSync(file)).toBe(true)
  })

  it('refuses the safe zone itself and the drive root', async () => {
    const d = deps()
    const tools = createTools(d)
    expect((await toolOf(tools, 'safe_delete').execute({ path: d.stateDir })).ok).toBe(false)
    expect((await toolOf(tools, 'safe_delete').execute({ path: 'C:\\' })).ok).toBe(false)
  })

  it('refuses a path that does not exist', async () => {
    const d = deps()
    const result = await toolOf(createTools(d), 'safe_delete').execute({ path: join(d.env.workdir, 'nope') })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/not found/i)
  })
})

describe('safe_delete_status', () => {
  it('reports the recycle-bin destination and the confirmation thresholds', async () => {
    const d = deps({ confirmFileCount: 1234, confirmBytes: 5 * 1024 * 1024 })
    const result = await toolOf(createTools(d), 'safe_delete_status').execute({})
    expect(result.text).toContain('destination: system recycle bin')
    expect(result.text).toMatch(/confirmFileCount: 1234/)
    expect(result.text).toMatch(/confirmBytes: 5\.0 MB/)
  })

  it('reports disabled thresholds as disabled', async () => {
    const d = deps({ confirmFileCount: 0, confirmBytes: 0 })
    const result = await toolOf(createTools(d), 'safe_delete_status').execute({})
    expect(result.text).toMatch(/confirmFileCount: disabled/)
    expect(result.text).toMatch(/confirmBytes: disabled/)
  })
})

describe('safe_delete_check', () => {
  it('is read-only and reports the environment facts', async () => {
    const d = deps()
    const profile = join(d.env.home, '.dsh', 'profiles', 'desktop')
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'p', private: true }))
    const result = await toolOf(createTools(d), 'safe_delete_check').execute({})
    expect(result.text).toContain(`platform: ${process.platform}`)
    expect(result.text).toContain(`workdir: ${d.env.workdir}`)
    expect(result.text).toMatch(/recycler available: (yes|no)/)
    expect(result.text).toMatch(/recycle breaker: (tripped|closed)/)
  })

  it('surfaces leftover v2.x safe-zone data instead of hiding it', async () => {
    const d = deps()
    mkdirSync(join(d.stateDir, 'items', 'abc'), { recursive: true })
    writeFileSync(join(d.stateDir, 'items', 'abc', 'old.txt'), 'x')
    const result = await toolOf(createTools(d), 'safe_delete_check').execute({})
    expect(result.text).toMatch(/legacy v2\.x safe-zone items: 1 leftover/)
  })
})
