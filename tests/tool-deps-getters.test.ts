import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/cleanup', async () => {
  const actual = await vi.importActual<typeof import('../src/cleanup')>('../src/cleanup')
  return { ...actual, requestCleanup: vi.fn(async () => ({ started: true })) }
})

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createTools, type ToolDeps } from '../src/tools'
import { scratchDir } from './support/tmpdir'

function setup(over: Partial<ToolDeps> = {}) {
  const root = scratchDir('dsd-tool-getters-')
  const work = join(root, 'work')
  const state = join(root, 'state')
  mkdirSync(work, { recursive: true })
  const tools = createTools({
    stateDir: state,
    env: {
      home: join(root, 'home'),
      workdir: work,
      dshHome: join(root, 'home', '.dsh'),
      safeZoneDir: state,
      tmpdir: join(root, 'not-the-temp'),
    },
    retentionDays: 1,
    autoPrune: false,
    requestApproval: async () => 'allowed-once',
    ...over,
  })
  return {
    root,
    work,
    state,
    tools,
    safeDelete: tools.find((tool) => tool.name === 'safe_delete')!,
    status: tools.find((tool) => tool.name === 'safe_zone_status')!,
  }
}

describe('ToolDeps volatile getters', () => {
  it('resolves destination and retention getters for description and execution after creation', async () => {
    let destination: 'safe-zone' | 'recycle-bin' = 'safe-zone'
    let retentionDays = 1
    const { safeDelete, work } = setup({
      destination: () => destination,
      retentionDays: () => retentionDays,
      permanentDeleteRisk: { status: 'safe', risky: false },
      recyclerMany: () => ({ ok: true, recycled: 1 }),
    })

    expect(safeDelete.description).toContain('safe zone')
    const safeFile = join(work, 'safe.txt')
    writeFileSync(safeFile, 'x')
    const safeResult = await safeDelete.execute({ path: safeFile })
    expect(safeResult.ok, safeResult.error).toBe(true)
    expect(safeResult.text).toContain('(1d)')

    destination = 'recycle-bin'
    retentionDays = 9
    expect(safeDelete.description).toContain('system recycle bin')
    const recycledFile = join(work, 'recycled.txt')
    writeFileSync(recycledFile, 'x')
    const result = await safeDelete.execute({ path: recycledFile })

    expect(result.ok, result.error).toBe(true)
    expect(result.text).toContain('system recycle bin')
  })

  it('resolves confirmation getters on every execution', async () => {
    let confirmBytes = 0
    const approvals: string[] = []
    const { safeDelete, work } = setup({
      confirmBytes: () => confirmBytes,
      requestApproval: async (reason) => {
        approvals.push(reason)
        return 'rejected'
      },
    })
    const file = join(work, 'threshold.txt')
    writeFileSync(file, 'xx')

    const first = await safeDelete.execute({ path: file, preview: true })
    expect(first.ok).toBe(true)
    confirmBytes = 1
    const second = await safeDelete.execute({ path: file })

    expect(second.ok).toBe(false)
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatch(/2 bytes exceeds the limit of 1/)
  })

  it('resolves autoPrune and crossVolumeCopy getters at execution time', async () => {
    const autoPrune = vi.fn(() => false)
    const crossVolumeCopy = vi.fn(() => false)
    const { safeDelete, work } = setup({
      autoPrune,
      crossVolumeCopy,
    })
    const file = join(work, 'volatile.txt')
    writeFileSync(file, 'x')

    const result = await safeDelete.execute({ path: file })

    expect(result.ok, result.error).toBe(true)
    expect(autoPrune).toHaveBeenCalled()
    expect(crossVolumeCopy).toHaveBeenCalled()
  })

  it('resolves status getters each time the same tool instance is used', async () => {
    let retentionDays = 2
    let autoPrune = true
    let confirmFileCount = 0
    let confirmBytes = 0
    const { status } = setup({
      retentionDays: () => retentionDays,
      autoPrune: () => autoPrune,
      confirmFileCount: () => confirmFileCount,
      confirmBytes: () => confirmBytes,
    })

    const first = await status.execute({})
    retentionDays = 8
    autoPrune = false
    confirmFileCount = 3
    confirmBytes = 4096
    const second = await status.execute({})

    expect(first.text).toContain('retention: 2d')
    expect(first.text).toContain('auto prune: on')
    expect(second.text).toContain('retention: 8d')
    expect(second.text).toContain('auto prune: off (manual only)')
    expect(second.text).toContain('3 entries')
    expect(second.text).toContain('4.0 KB')
  })
})
