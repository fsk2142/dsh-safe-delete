import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const detect = vi.hoisted(() => vi.fn(() => ({ status: 'risky' as const, risky: true, reason: 'test policy permanently deletes' })))
const recycleMany = vi.hoisted(() => vi.fn(async (paths: readonly string[]) => ({
  ok: true,
  recycled: paths.length,
  succeededPaths: [...paths],
})))

vi.mock('../src/recycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/recycle')>()
  return { ...actual, detectPermanentDeleteRisk: detect, recycleManyToSystemBin: recycleMany }
})

const { apply } = await import('../src/index')
const { makeFakeCtx } = await import('./support/fake-ctx')
const { scratchDir } = await import('./support/tmpdir')

describe('slash command permanent-delete risk wiring', () => {
  it('reads the real policy provider and refuses before recycling', async () => {
    detect.mockClear()
    recycleMany.mockClear()
    const root = scratchDir('dsd-slash-risk-')
    const stateDir = join(root, 'state')
    const work = join(root, 'work')
    mkdirSync(work)
    const file = join(work, 'a.txt')
    writeFileSync(file, 'x')
    const ctx = makeFakeCtx({ home: root })
    apply(ctx as never, { stateDir, homeDir: root, deleteDestination: 'recycle-bin', autoPrune: false } as never)
    const command = ctx.registeredCommands.find((entry) => entry.name === 'safe-delete')
    if (command?.handler === undefined) throw new Error('slash command was not registered')

    const reply = await command.handler({ rawInput: file }) as { kind: string; text: string }

    expect(detect).toHaveBeenCalled()
    expect(recycleMany).not.toHaveBeenCalled()
    expect(reply.kind).toBe('error')
    expect(reply.text).toMatch(/rejected|拒绝|approval/i)
  })
})
