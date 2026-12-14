import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { decideGate, deletePath, describeApprovalRequest, type DeleteContext } from '../src/delete-core'
import { describeTarget } from '../src/describe'
import { scratchDir } from './support/tmpdir'

/**
 * `delete-core` 的直接测试。
 *
 * 为什么必须有：它是三条入口（模型工具 / 斜杠命令 / CLI）共用的删除核心。
 * 只测上层就够了吗？不够 —— 上层各自有权重不同的适配，核心本身的行为
 * （禁区判定、阈值、审批、移入顺序）必须有独立证据。
 */

function makeEnv() {
  const root = scratchDir('dsd-core-')
  const home = join(root, 'home')
  const state = join(root, 'state')
  const work = join(root, 'work')
  mkdirSync(home, { recursive: true })
  mkdirSync(work, { recursive: true })
  mkdirSync(state, { recursive: true })
  return {
    root,
    home,
    state,
    work,
    env: {
      home,
      workdir: work,
      dshHome: join(home, '.dsh'),
      safeZoneDir: state,
      // 必须隔离：系统临时目录被豁免为 free，不隔离就测不到 confirm 分支。
      tmpdir: join(root, 'not-the-temp'),
    },
  }
}

function makeCtx(over: Partial<DeleteContext> = {}): DeleteContext {
  const { state, env } = makeEnv()
  return {
    stateDir: state,
    env,
    confirmFileCount: 0,
    confirmBytes: 0,
    requestApproval: async () => 'allowed-once',
    now: () => Date.now(),
    ...over,
  }
}

describe('deletePath refuses what must never be deleted', () => {
  it('refuses a filesystem root', async () => {
    const roots = process.platform === 'win32' ? ['C:\\', 'C:/', '/'] : ['/']
    for (const root of roots) {
      const result = await deletePath({ path: root }, makeCtx())
      expect(result.ok, root).toBe(false)
      if (!result.ok) expect(result.error).toMatch(/filesystem root/)
    }
  })

  it('refuses the safe zone state directory and anything inside it', async () => {
    const ctx = makeCtx()
    const inside = join(ctx.stateDir, 'index.json')
    writeFileSync(inside, '[]')

    for (const target of [ctx.stateDir, inside]) {
      const result = await deletePath({ path: target }, ctx)
      expect(result.ok, target).toBe(false)
      if (!result.ok) expect(result.error).toMatch(/safe zone/)
    }
  })

  it('reports a missing path instead of creating anything', async () => {
    const ctx = makeCtx()
    const result = await deletePath({ path: join(ctx.env.workdir, 'nope') }, ctx)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatch(/not found/)
  })

  it('never reports a missing path as recycled', async () => {
    /*
     * 这条专门钉住「存在性检查」：如果去掉 `lstatSync(...) === undefined` 那道
     * 早退，`describeTarget` 会返回 `exists: false` 但继续往下走，
     * 待替身回收器返回 ok 时就会得到 `{ ok: true, kind: 'recycled' }` ——
     * 对着一个从未存在的文件谎报"已移入回收站"。
     *
     * 变异检查（`scripts/mutation-check-core.mjs`）靠这条判断该分支有没有被保护。
     */
    let recycledCalls = 0
    const ctx = makeCtx({
      permanentDeleteRisk: { status: 'safe', risky: false },
      recycler: async (paths) => {
        recycledCalls += 1
        return { ok: true, recycled: paths.length, succeededPaths: [...paths] }
      },
    })
    const missing = join(ctx.env.workdir, 'definitely-does-not-exist')

    const result = await deletePath({ path: missing }, ctx)

    // 失败分支没有 `kind` 字段；成功分支有。用类型收窄验证它确实落在失败分支。
    expect(result.ok, '不存在的路径不能报成功').toBe(false)
    if (!result.ok) {
      expect(result.error).toMatch(/not found/)
      expect(Object.prototype.hasOwnProperty.call(result, 'kind'), '不该带 kind:recycled').toBe(false)
    }
    expect(recycledCalls, '不存在的路径根本不该走到回收器').toBe(0)
  })

  it('refuses an empty path', async () => {
    const result = await deletePath({ path: '   ' }, makeCtx())
    expect(result.ok).toBe(false)
  })
})

describe('deletePath preview', () => {
  it('changes nothing and reports the gate', async () => {
    const ctx = makeCtx()
    const file = join(ctx.env.workdir, 'a.txt')
    writeFileSync(file, 'hello')

    const result = await deletePath({ path: file, preview: true }, ctx)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.kind).toBe('preview')
      expect(result.gate.classification).toBe('free')
    }
    expect(existsSync(file)).toBe(true)
  })
})

describe('deletePath sends files to the system recycle bin', () => {
  it('recycles a file and reports it as recycled', async () => {
    let recycledTarget: string | undefined
    const ctx = makeCtx({
      permanentDeleteRisk: { status: 'safe', risky: false },
      recycler: async (paths) => {
        recycledTarget = paths[0]
        unlinkSync(paths[0] as string)
        return { ok: true, recycled: paths.length, succeededPaths: [...paths] }
      },
    })
    const file = join(ctx.env.workdir, 'a.txt')
    writeFileSync(file, 'hello')

    const result = await deletePath({ path: file }, ctx)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.kind).toBe('recycled')
    expect(recycledTarget).toBe(file)
    expect(existsSync(file)).toBe(false)
  })

  it('asks for approval on a dangerous path and honours a rejection', async () => {
    let asked = 0
    const base = makeCtx({
      permanentDeleteRisk: { status: 'safe', risky: false },
      recycler: async (paths) => {
        for (const p of paths) unlinkSync(p)
        return { ok: true, recycled: paths.length, succeededPaths: [...paths] }
      },
    })
    const ctx: DeleteContext = {
      ...base,
      requestApproval: async () => {
        asked += 1
        return 'rejected'
      },
    }
    const file = join(base.env.home, 'important.txt')
    writeFileSync(file, 'keep me')

    const result = await deletePath({ path: file }, ctx)
    expect(asked).toBe(1)
    expect(result.ok).toBe(false)
    // 被拒绝时必须原样留着。
    expect(existsSync(file)).toBe(true)
  })
})

describe('deletePath recycle-bin reconciliation', () => {
  it('treats a missing permanent-delete risk provider as unknown and refuses without approval', async () => {
    let asked = 0
    let recycled = 0
    const ctx = makeCtx({
      requestApproval: async () => {
        asked += 1
        return 'rejected'
      },
      recycler: async () => {
        recycled += 1
        return { ok: true, recycled: 1 }
      },
    })
    const file = join(ctx.env.workdir, 'unknown-policy.txt')
    writeFileSync(file, 'keep me')

    const result = await deletePath({ path: file }, ctx)

    expect(result.ok).toBe(false)
    expect(asked, 'missing policy must fail closed through approval').toBe(1)
    expect(recycled, 'an unapproved unknown risk must not reach the recycler').toBe(0)
    expect(existsSync(file)).toBe(true)
  })

  it('trusts a per-path success even when the batch-level result is failure', async () => {
    const ctx = makeCtx({
      permanentDeleteRisk: { status: 'safe', risky: false },
      recycler: async (paths) => {
        const target = paths[0] as string
        // 模拟 SHFileOperation 已经移走目标，但脚本汇总因计数不一致返回 ok:false。
        unlinkSync(target)
        return {
          ok: false,
          recycled: 0,
          reason: 'the recycle script report is inconsistent',
          succeededPaths: [target],
          failedPaths: [],
        }
      },
    })
    const file = join(ctx.env.workdir, 'already-recycled.txt')
    writeFileSync(file, 'x')

    const result = await deletePath({ path: file }, ctx)

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.kind).toBe('recycled')
    expect(existsSync(file)).toBe(false)
  })
})

describe('decideGate', () => {
  it('does not ask when nothing is dangerous and no threshold is crossed', () => {
    const ctx = makeCtx()
    const file = join(ctx.env.workdir, 'a.txt')
    writeFileSync(file, 'x')
    const gate = decideGate(file, describeTarget(file), ctx)
    expect(gate.needsApproval).toBe(false)
    expect(gate.reasons).toHaveLength(0)
  })

  it('states which limit was crossed', () => {
    const ctx = makeCtx({ confirmFileCount: 1 })
    const dir = join(ctx.env.workdir, 'two')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'a.txt'), 'x')
    writeFileSync(join(dir, 'b.txt'), 'x')

    const gate = decideGate(dir, describeTarget(dir), ctx)
    expect(gate.needsApproval).toBe(true)
    expect(gate.reasons.join(' ')).toMatch(/2 entries exceeds the limit of 1/)
  })

  it('reports both a dangerous path and a crossed threshold', () => {
    const ctx = makeCtx({ confirmBytes: 1 })
    const file = join(ctx.env.home, 'x.txt')
    mkdirSync(ctx.env.home, { recursive: true })
    writeFileSync(file, 'xx')

    const gate = decideGate(file, describeTarget(file), ctx)
    expect(gate.classification).toBe('confirm')
    expect(gate.reasons).toHaveLength(2)
    expect(gate.reasons.join(' ')).toMatch(/confirm path/)
    // 体积与阈值都以人类可读格式出现，不再打印原始字节数。
    expect(gate.reasons.join(' ')).toMatch(/exceeds the limit of/)
    expect(gate.reasons.join(' ')).not.toMatch(/\d{6,} bytes/)
  })

  it('treats a threshold of 0 as disabled', () => {
    const ctx = makeCtx({ confirmFileCount: 0, confirmBytes: 0 })
    const dir = join(ctx.env.workdir, 'many')
    mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 5; i += 1) writeFileSync(join(dir, `f${i}.txt`), 'x')
    expect(decideGate(dir, describeTarget(dir), ctx).needsApproval).toBe(false)
  })
})

describe('describeApprovalRequest', () => {
  it('asks a question and explains why the user is being asked', () => {
    const ctx = makeCtx({ confirmFileCount: 1 })
    const dir = join(ctx.env.workdir, 'many')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'a'), 'x')
    writeFileSync(join(dir, 'b'), 'x')

    const text = describeApprovalRequest(dir, describeTarget(dir), decideGate(dir, describeTarget(dir), ctx))
    expect(text).toMatch(/^Delete "/)
    expect(text).toMatch(/Why this needs your OK/)
    expect(text).toMatch(/exceeds the limit/)
    // 说明之后能取回，用户才知道自己在签什么。
    expect(text).toMatch(/recycle bin/i)
  })
})
