import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { apply } from '../src/index'
import { makeFakeCtx, type FakeRegisteredTool } from './support/fake-ctx'
import { scratchDir } from './support/tmpdir'

/** 取已注册工具。 */
function tool(ctx: ReturnType<typeof makeFakeCtx>, name: string): FakeRegisteredTool {
  const found = ctx.registeredTools.find((entry) => entry.name === name)
  if (found === undefined) throw new Error(`tool ${name} was not registered`)
  return found
}

/** 执行工具并传宿主执行对象（快照按它绑定）。 */
async function execute(
  ctx: ReturnType<typeof makeFakeCtx>,
  name: string,
  args: Record<string, unknown>,
  context: object,
): Promise<{ ok: boolean; text: string; error?: string }> {
  const registered = tool(ctx, name) as FakeRegisteredTool & {
    execute: (args: Record<string, unknown>, context?: unknown) => Promise<{ ok: boolean; text: string; error?: string }>
  }
  return registered.execute(args, context)
}

describe('host wiring for volatile config and call-bound snapshots', () => {
  it('uses live volatile values in registered tools and the hook without remounting', async () => {
    const root = scratchDir('dsd-index-volatile-')
    const stateDir = join(root, 'state')
    const work = join(root, 'work')
    mkdirSync(work)
    const file = join(work, 'a.log')
    writeFileSync(file, 'x')
    const values: Record<string, unknown> = {
      stateDir,
      retentionDays: 1,
      autoPrune: true,
      confirmFileCount: 5000,
      confirmBytes: 2 * 1024 ** 3,
      crossVolumeCopy: false,
      deleteDestination: 'safe-zone',
      cleanRequestedAt: 0,
    }
    const config = Object.fromEntries(Object.keys(values).map((key) => [key, { get: () => values[key] }]))
    const ctx = makeFakeCtx({ home: root, approvalPolicy: 'ask' })
    apply(ctx as never, config as never)

    const before = await execute(ctx, 'safe_zone_status', {}, {})
    expect(before.text).toMatch(/retention[^\n]*1/i)

    values['retentionDays'] = 7
    values['autoPrune'] = false
    values['confirmFileCount'] = 1
    values['deleteDestination'] = 'recycle-bin'

    const after = await execute(ctx, 'safe_zone_status', {}, {})
    expect(after.text).toMatch(/retention[^\n]*7/i)

    const exec = { name: 'safe_delete', arguments: { path: file, preview: true } }
    const preview = await execute(ctx, 'safe_delete', exec.arguments, exec)
    expect(preview.ok).toBe(true)
    expect(preview.text).toMatch(/recycle bin/i)
  })

  it('freezes pattern selectors and consumes the approval snapshot once', async () => {
    const root = scratchDir('dsd-index-pattern-')
    const stateDir = join(root, 'state')
    const work = join(root, 'work')
    mkdirSync(work)
    writeFileSync(join(work, 'a.log'), 'x')
    writeFileSync(join(work, 'a.txt'), 'x')
    const ctx = makeFakeCtx({ home: root, approvalPolicy: 'ask' })
    apply(ctx as never, { stateDir, homeDir: root, autoPrune: false } as never)

    const args: Record<string, unknown> = { root: work, match: '*.log', exclude: ['keep/**'] }
    const exec = { name: 'safe_delete', arguments: args }
    expect((await ctx.preExecute(exec)).kind).toBe('ask')

    args['match'] = '*.txt'
    const changed = await execute(ctx, 'safe_delete', args, exec)
    expect(changed.ok).toBe(false)
    expect(changed.error).toMatch(/selector|match|changed|approval/i)

    const replay = await execute(ctx, 'safe_delete', args, exec)
    expect(replay.ok).toBe(false)
    expect(replay.error).toMatch(/snapshot|approval/i)
  })

  it('fails closed when the approved pattern root did not exist and later becomes a junction', async () => {
    const root = scratchDir('dsd-index-root-missing-')
    const stateDir = join(root, 'state')
    const outside = join(root, 'outside')
    const missingRoot = join(root, 'later-root')
    mkdirSync(outside)
    writeFileSync(join(outside, 'important.log'), 'outside')
    const ctx = makeFakeCtx({ home: root, approvalPolicy: 'ask' })
    apply(ctx as never, { stateDir, homeDir: root, autoPrune: false } as never)

    const args: Record<string, unknown> = { root: missingRoot, match: '*.log' }
    const exec = { name: 'safe_delete', arguments: args }
    expect((await ctx.preExecute(exec)).kind).toBe('ask')
    symlinkSync(outside, missingRoot, 'junction')

    const result = await execute(ctx, 'safe_delete', args, exec)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/root|snapshot|approval/i)
    expect(await import('node:fs').then(({ readFileSync }) => readFileSync(join(outside, 'important.log'), 'utf8'))).toBe('outside')
  })
})
