import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  previous: null as null | { requestedAt: number; startedAt: number | null },
  writes: [] as Array<Record<string, unknown>>,
  result: { recycled: 0, skipped: 1, blockedReason: 'policy unknown' },
}))

vi.mock('../src/cleanup', () => ({
  bindWorkerPid: () => true,
  readCleanupJob: () => mocks.previous,
  releaseCleanupLock: vi.fn(),
  writeCleanupJobState: (_stateDir: string, state: Record<string, unknown>) => mocks.writes.push(state),
}))

vi.mock('../src/cleanup-run', () => ({
  pruneNowForWorker: async () => mocks.result,
}))

const originalArgv = process.argv

describe('audit fix: worker terminal state is complete and stable', () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.writes.length = 0
    mocks.previous = { requestedAt: 100, startedAt: null }
    process.argv = ['node', 'cleanup-worker.js', 'C:\\state', '10', 'request-1', 'owner-token', 'expired']
    let now = 1000
    vi.spyOn(Date, 'now').mockImplementation(() => {
      now += 1
      return now
    })
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  })

  afterEach(() => {
    process.argv = originalArgv
    vi.restoreAllMocks()
  })

  it('persists blockedReason and keeps the first observed startedAt', async () => {
    await import('../src/cleanup-worker')
    await vi.waitFor(() => {
      expect(mocks.writes.some((write) => write.outcome === 'completed'), JSON.stringify(mocks.writes)).toBe(true)
    })

    const running = mocks.writes.find((write) => write.outcome === 'running')
    const completed = mocks.writes.find((write) => write.outcome === 'completed')
    expect(completed?.blockedReason).toBe('policy unknown')
    expect(completed?.startedAt).toBe(running?.startedAt)
  })
})
