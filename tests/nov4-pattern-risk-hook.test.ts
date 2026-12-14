import { expect, it, vi } from 'vitest'

vi.mock('../src/recycle', async () => ({
  ...await vi.importActual<typeof import('../src/recycle')>('../src/recycle'),
  // v3 用三态 status 判定；只给 risky 会让 undefined 被当成 unknown 风险。
  detectPermanentDeleteRisk: () => ({
    status: 'risky' as const,
    risky: true,
    reason: 'NoRecycleFiles is enabled',
  }),
}))

import { apply } from '../src/index'
import { makeFakeCtx } from './support/fake-ctx'

function setup(policy: 'ask' | 'never') {
  const ctx = makeFakeCtx({ approvalPolicy: policy })
  apply(ctx as never, {
    homeDir: 'C:/integration-home',
    stateDir: process.platform === 'win32' ? 'C:/integration-home/state' : '/tmp/dsd-integration-state',
  })
  return ctx
}

const PATTERN = { name: 'safe_delete', arguments: { root: 'C:/integration-work', match: '*.tmp' } }

it('blocks unrecoverable pattern deletion when approval is never', async () => {
  const ctx = setup('never')
  const verdict = await ctx.preExecute(PATTERN)
  expect(verdict.kind).toBe('deny')
})

it('explains that the destination is the recycle bin and the policy may delete permanently', async () => {
  const ctx = setup('ask')
  const verdict = await ctx.preExecute(PATTERN)
  expect(verdict.kind).toBe('ask')
  expect(verdict.reason).toMatch(/recycle bin/i)
  expect(verdict.reason).toMatch(/NoRecycleFiles|permanently/i)
  expect(verdict.reason).not.toMatch(/move into the safe zone/i)
})
