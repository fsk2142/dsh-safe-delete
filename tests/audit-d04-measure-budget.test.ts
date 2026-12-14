/*
 * D04：目录测量的时间预算在**插件加载时**建立，1.5 秒后就永久失效。
 *
 * ## 缺陷
 *
 * `apply()` 里 `createTools({ measureBounded: createSharedMeasure() })` ——
 * 那个闭包在**创建瞬间**就记下 `deadline = Date.now() + 1500`。于是插件活过
 * 1.5 秒之后，工具执行体的每次目录测量都返回 `incomplete`：不是"这批共享
 * 1.5 秒"，而是"整个插件生命周期只测 1.5 秒"。
 *
 * hook 那条路每次调用都新建，所以它是对的 —— 两个入口行为不一致正是缺陷信号。
 *
 * ## 实测
 *
 * ```
 * --- 立刻调用 ---
 * {"kind":"exact","bytes":635816}
 * --- 1.8 秒后（同一闭包）---
 * {"kind":"incomplete","reason":"the measurement budget ... was exhausted"}
 * --- 新建一个闭包 ---
 * {"kind":"exact","bytes":635816}
 * ```
 *
 * ## 修法
 *
 * `ToolDeps` 不再存**带状态的闭包**，而是存工厂 `makeMeasureBounded()`；
 * 每次 `safe_delete` 执行开始时造一个新的，同一批目标共享。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createSharedMeasure } from '../src/describe'
import { createTools } from '../src/tools'

const roots: string[] = []

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsd-d04-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响判定 */
    }
  }
})

describe('D04：预算必须按次调用建立，不能跨调用复用', () => {
  it('createSharedMeasure is still a factory with its own deadline', () => {
    const first = createSharedMeasure(10_000)
    const second = createSharedMeasure(10_000)
    expect(first, '每次调用应当得到独立闭包').not.toBe(second)
  })

  it('the tool deps expose a factory rather than one shared closure', () => {
    /*
     * 静态断言：`createTools` 的依赖里必须传**工厂** `makeMeasureBounded: () => ...`，
     * 而不是一次性求值的闭包；否则预算会被整进程复用。
     *
     * v3 的写法是 `makeMeasureBounded: () => createSharedMeasure()`（P2-8 修复）。
     */
    const src = readFileSync('src/index.ts', 'utf8')
    const factoryCalls = [...src.matchAll(/makeMeasureBounded:\s*\(\)\s*=>\s*createSharedMeasure\(\)/g)]
    expect(factoryCalls.length, 'apply 必须按调用新建预算').toBeGreaterThan(0)

    // createTools 收到的必须是工厂，不能是已经求值的闭包。
    const createToolsAt = src.indexOf('createTools({')
    expect(createToolsAt, '应能找到 createTools 调用').toBeGreaterThan(0)
    const createToolsBlock = src.slice(createToolsAt, src.indexOf('})', createToolsAt))
    expect(createToolsBlock, 'apply 里的 createTools 不该收到一次性闭包').not.toMatch(
      /measureBounded:\s*createSharedMeasure\(\)/,
    )
    expect(createToolsBlock, 'apply 里的 createTools 应收到工厂').toMatch(/makeMeasureBounded:/)
  })

  it.runIf(process.platform === 'win32')('a directory delete still measures after the plugin has been alive a while', async () => {
    const root = scratch()
    const target = path.join(root, 'dir')
    mkdirSync(target, { recursive: true })
    writeFileSync(path.join(target, 'a.bin'), Buffer.alloc(2048, 0x41))
    const stateDir = path.join(root, 'state')
    mkdirSync(stateDir, { recursive: true })

    let measured = 0
    const tool = createTools({
      stateDir,
      env: { home: root, workdir: root, dshHome: root, safeZoneDir: stateDir },
      confirmFileCount: 0,
      confirmBytes: 0,
      destination: 'recycle-bin',
      // 工厂：每次执行都要造一个新的预算。
      makeMeasureBounded: () => (t: string, limit: number) => {
        measured += 1
        return createSharedMeasure(10_000)(t, limit)
      },
      requestApproval: async () => 'allowed-once',
      recyclerMany: () => ({ ok: true, recycled: 1 }),
    } as never).find((t) => t.name === 'safe_delete')

    // 模拟"插件已经跑了很久"。
    await new Promise((r) => setTimeout(r, 1700))

    await tool!.execute({ path: target } as never)
    expect(measured, '过了预算窗口之后仍必须真的去测，不能直接放弃').toBeGreaterThan(0)
  })
})
