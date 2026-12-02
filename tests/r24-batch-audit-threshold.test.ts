/*
 * R24-2 / R24-3 回归（2026-11-04 第 24 次审查）。
 *
 * ## R24-2
 *
 * `recycleManyToSystemBin` 在部分成功时返回 `{ ok:true, recycled, failed }`，
 * 但上一版没有任何调用方读 `failed` —— 99 条成功 + 1 条失败会把 **100 条**
 * 都写进审计并上报成功。
 *
 * ## R24-3
 *
 * README 承诺「回收站模式下条目数/大小确认不生效」，但上一版只有单路径
 * `deletePath` 归零阈值；批量路径与 pre-execute 钩子仍用原始阈值。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createTools } from '../src/tools'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsd-r24-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function deps(overrides: Record<string, unknown> = {}) {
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
    permanentDeleteRisk: { status: 'safe', risky: false },
    requestApproval: async () => 'allowed-once',
    ...overrides,
  }
}

describe('R24-2 部分成功时审计与输出要区分', () => {
  it('失败的条目不该被记成已删除', async () => {
    const files = ['ok1.txt', 'bad.txt', 'ok2.txt'].map((n) => {
      const p = join(root, n)
      writeFileSync(p, 'x')
      return p
    })

    const tool = createTools(
      deps({
        recyclerMany: (paths: readonly string[]) => ({
          ok: true,
          recycled: paths.length - 1,
          failed: [`${files[1]} : denied`],
          /*
           * 2026-11-05 复审 A06：身份必须来自结构化字段。
           * 生产实现（`recycleManyToSystemBin`）一定会给 `failedPaths`；
           * 只给人类可读文案时调用方无法精确对账，只能把未确认的记为 unknown。
           */
          failedPaths: [files[1] as string],
        }),
      }) as never,
    ).find((t) => t.name === 'safe_delete')!

    const result = (await tool.execute({ paths: files } as never)) as { ok: boolean; text: string }

    // 失败的条目必须在输出里被点名
    expect(result.text).toMatch(/bad\.txt/)
    expect(result.text, '不能把失败的说成 success').toMatch(/Failed to recycle/i)
  })

  it('trusts a batch-level ok when the recycler gives no per-path results', async () => {
    /*
     * v3.0.0 的对账规则（`src/tools.ts` 的 succeeded/unknown 分配）：
     *
     *   - `succeededPaths` 命中 → succeeded
     *   - `failedPaths` 命中，或 `ok:false && notAttempted` → failed
     *   - `ok:true` 且两个逐条字段都没给 → 信任批级结论，全部记 succeeded
     *   - 其余 → unknown
     *
     * 旧版本要求"没有逐条结果一律记 unknown"，v3 改成信任批级 ok。
     * 这条钉住当前行为，避免它被无声改动。
     */
    const files = ['u1.txt', 'u2.txt'].map((n) => {
      const p = join(root, n)
      writeFileSync(p, 'x')
      return p
    })

    const tool = createTools(
      deps({
        // 故意不给 failedPaths / succeededPaths —— 只有批级 ok。
        recyclerMany: () => ({ ok: true, recycled: 1, failed: ['something : denied'] }),
      }) as never,
    ).find((t) => t.name === 'safe_delete')!

    const result = (await tool.execute({ paths: files } as never)) as { ok: boolean; text: string }

    expect(result.ok, '批级 ok 时整批视为成功').toBe(true)
    expect(result.text).toMatch(/Moved 2 item\(s\)/)
    expect(result.text).not.toMatch(/unverified status/i)
  })
})

describe('R24-3 v3: 阈值在所有删除路径上都生效', () => {
  it('批量超过 confirmFileCount 时请求审批', async () => {
    /*
     * v3.0.0 取消了「回收站模式下阈值归零」这条取舍：
     * 没有安全区之后，confirmFileCount / confirmBytes 是唯一的规模闸门。
     */
    const files = ['a.txt', 'b.txt', 'c.txt'].map((n) => {
      const p = join(root, n)
      writeFileSync(p, 'x')
      return p
    })

    let asked = false
    const tool = createTools(
      deps({
        confirmFileCount: 1,
        requestApproval: async () => {
          asked = true
          return 'allowed-once'
        },
        recyclerMany: (paths: readonly string[]) => ({ ok: true, recycled: paths.length }),
      }) as never,
    ).find((t) => t.name === 'safe_delete')!

    await tool.execute({ paths: files } as never)

    expect(asked, '超过 confirmFileCount 必须请求审批').toBe(true)
  })

  it('把配置阈值原样透传给 gate，而不是按目的地归零', () => {
    const src = readFileSync('src/index.ts', 'utf8')
    // 不再有 `recycleMode ? 0 :` 这类归零写法。
    expect(src).not.toMatch(/recycleMode \? 0 :/)
    // 阈值来自配置读取，并传给 decideGate / decideHookRisk 的调用点。
    expect(src).toMatch(/confirmFileCount:\s*fileLimit/)
    expect(src).toMatch(/confirmBytes:\s*byteLimit/)
  })
})
