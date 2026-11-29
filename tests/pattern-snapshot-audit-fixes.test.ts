import { describe, expect, it, vi } from 'vitest'

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { captureTargetSnapshot } from '../src/delete-core'
import * as matching from '../src/match'
import { createTools, type ToolDeps } from '../src/tools'
import type { DeleteExecutionSnapshot } from '../src/types'
import { scratchDir } from './support/tmpdir'

const APPROVAL_CONFIG = {
  retentionDays: 1,
  confirmFileCount: 0,
  confirmBytes: 0,
  crossVolumeCopy: false,
}

function setup(over: Partial<ToolDeps> = {}) {
  const root = scratchDir('dsd-pattern-snapshot-')
  const work = join(root, 'work')
  const state = join(root, 'state')
  mkdirSync(work, { recursive: true })
  const tool = createTools({
    stateDir: state,
    env: {
      home: join(root, 'home'),
      workdir: work,
      dshHome: join(root, 'home', '.dsh'),
      safeZoneDir: state,
      tmpdir: join(root, 'not-the-temp'),
    },
    retentionDays: 1,
    confirmFileCount: 0,
    confirmBytes: 0,
    autoPrune: false,
    requestApproval: async () => 'allowed-once',
    ...over,
  }).find((entry) => entry.name === 'safe_delete')
  if (tool === undefined) throw new Error('missing safe_delete')
  return { root, work, state, tool }
}

describe('pattern execution snapshot audit fixes', () => {
  it('fails closed before enumeration when a pattern snapshot has no root identity', async () => {
    const { work } = setup()
    writeFileSync(join(work, 'a.log'), 'x')
    let providerCalls = 0
    const snapshot: DeleteExecutionSnapshot = {
      destination: 'safe-zone',
      ...APPROVAL_CONFIG,
      targets: [],
      pattern: true,
      gateApproved: true,
      recycleRiskApproved: false,
    }
    const { tool } = setup({
      executionSnapshot: () => {
        providerCalls += 1
        return snapshot
      },
    })

    const result = await tool.execute({ root: work, match: '*.log' }, {})

    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/root.*identity|identity.*root|missing.*root/i)
    expect(providerCalls).toBe(1)
    expect(existsSync(join(work, 'a.log'))).toBe(true)
  })

  it('consumes a snapshot once and calls the provider only once per execution', async () => {
    const { work } = setup()
    writeFileSync(join(work, 'a.log'), 'x')
    let providerCalls = 0
    const snapshot: DeleteExecutionSnapshot = {
      destination: 'safe-zone',
      ...APPROVAL_CONFIG,
      targets: [],
      pattern: true,
      root: captureTargetSnapshot(work),
      match: '*.log',
      exclude: [],
      gateApproved: true,
      recycleRiskApproved: false,
    }
    const { tool } = setup({
      executionSnapshot: () => {
        providerCalls += 1
        return snapshot
      },
    })
    const context = {}

    const first = await tool.execute({ root: work, match: '*.log' }, context)
    const second = await tool.execute({ root: work, match: '*.log' }, context)

    expect(first.ok, first.error).toBe(true)
    expect(second.ok).toBe(false)
    expect(second.error).toMatch(/already.*consumed|snapshot.*once/i)
    expect(providerCalls).toBe(2)
  })

  it.each([
    ['match', { match: '*.txt' }],
    ['olderThan', { olderThan: '7d' }],
    ['exclude', { exclude: ['keep/**'] }],
  ])('rejects changed %s selectors before enumeration', async (_label, changed) => {
    const { work } = setup()
    writeFileSync(join(work, 'a.log'), 'x')
    const enumerate = vi.spyOn(matching, 'matchInTree')
    const snapshot: DeleteExecutionSnapshot = {
      destination: 'safe-zone',
      ...APPROVAL_CONFIG,
      targets: [],
      pattern: true,
      root: captureTargetSnapshot(work),
      match: '*.log',
      olderThan: '1d',
      exclude: [],
      gateApproved: true,
      recycleRiskApproved: false,
    }
    const { tool } = setup({
      executionSnapshot: () => snapshot,
    })
    const args = { root: work, match: '*.log', olderThan: '1d', exclude: [], ...changed }

    try {
      const result = await tool.execute(args, {})

      expect(result.ok).toBe(false)
      expect(result.error).toMatch(/selector|changed|differs|approval/i)
      expect(enumerate).not.toHaveBeenCalled()
      expect(existsSync(join(work, 'a.log'))).toBe(true)
    } finally {
      enumerate.mockRestore()
    }
  })

  it.each([
    ['retentionDays', { retentionDays: 9 }],
    ['confirmFileCount', { confirmFileCount: 9 }],
    ['confirmBytes', { confirmBytes: 9 }],
    ['crossVolumeCopy', { crossVolumeCopy: true }],
  ])('rejects a live %s change before enumeration', async (_label, changed) => {
    const { work } = setup()
    writeFileSync(join(work, 'a.log'), 'x')
    const enumerate = vi.spyOn(matching, 'matchInTree')
    const snapshot: DeleteExecutionSnapshot = {
      destination: 'safe-zone',
      retentionDays: 1,
      confirmFileCount: 0,
      confirmBytes: 0,
      crossVolumeCopy: false,
      targets: [],
      pattern: true,
      root: captureTargetSnapshot(work),
      match: '*.log',
      gateApproved: true,
      recycleRiskApproved: false,
    }
    const { tool } = setup({
      ...changed,
      executionSnapshot: () => snapshot,
    })

    try {
      const result = await tool.execute({ root: work, match: '*.log' }, {})

      expect(result.ok).toBe(false)
      expect(result.error).toMatch(/config|changed|approval/i)
      expect(enumerate).not.toHaveBeenCalled()
      expect(existsSync(join(work, 'a.log'))).toBe(true)
    } finally {
      enumerate.mockRestore()
    }
  })

  it('copies exclude selectors so later array mutation cannot alter the approval', async () => {
    const { work } = setup()
    writeFileSync(join(work, 'a.log'), 'x')
    const exclude = ['keep/**']
    const snapshot: DeleteExecutionSnapshot = {
      destination: 'safe-zone',
      ...APPROVAL_CONFIG,
      targets: [],
      pattern: true,
      root: captureTargetSnapshot(work),
      match: '*.log',
      exclude,
      gateApproved: true,
      recycleRiskApproved: false,
    }
    const { tool } = setup({ executionSnapshot: () => snapshot })

    exclude.push('*.log')
    const result = await tool.execute({ root: work, match: '*.log', exclude: ['keep/**'] }, {})

    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/selector|changed|differs|approval/i)
  })
})
