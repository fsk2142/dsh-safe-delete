/**
 * v2.3.9 二轮红队复审回归测试（Batch B）：
 *   1. cleanup-run 遵循 store.ts 条目级 entry claim，且 claim 持有到批次提交/回滚完毕；
 *   2. 崩溃 worker 遗留的死 pid + 超时 entry claim 可被自动接管并正常回收；
 *   3. recoverResidualBatches 清理残留批次中死 pid 的 entry claim（且不碰活 claim）；
 *   4. claim 目录发生 I/O 错误时写入 blockedReason 与审计；
 *   5. cleanup-run 遇到全局策略阻断时在 staging 之前早退，不搬动 items/；
 *   6. cleanup.ts tryAcquireLock 在全新 stateDir 下自动建目录；
 *   7. CLI list/status/prune 在索引损坏时报错退出，不假报 safe zone is empty；
 *   8. CLI prune 持有 cleanup.lock，活跃锁与陈旧锁文案区分，真实 CLI 进程被中断时释放锁不永久毒化；
 *   9. CLI undo 写入 restore 审计日志。
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { readAudit } from '../src/audit'
import { writeManifest } from '../src/batch-manifest'
import { releaseCleanupLock, tryAcquireLock } from '../src/cleanup'
import { pruneNowForWorker, recoverResidualBatches } from '../src/cleanup-run'
import { destroyEntry, listSafeZone, moveToSafeZone, tryAcquireEntryClaim } from '../src/store'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('v2.3.9 red-team regression: cleanup claims, pre-gate & lock', () => {
  it('skips entries whose store entry claim is held by a live concurrent restore/destroy', async () => {
    const base = makeTempDir('sd-claim-race-')
    const stateDir = path.join(base, 'state')
    const file = path.join(base, 'sample.txt')
    fs.writeFileSync(file, 'important data', 'utf8')

    const entry = await moveToSafeZone(stateDir, file, {
      retentionDays: 1,
      now: Date.now() - 10 * 24 * 60 * 60 * 1000,
    })

    const claim = tryAcquireEntryClaim(stateDir, entry.id)
    expect(claim.status).toBe('acquired')
    try {
      const recycledPaths: string[] = []
      const res = await pruneNowForWorker(
        stateDir,
        10,
        (p) => {
          recycledPaths.push(p)
          return { ok: true }
        },
        () => Date.now(),
        'expired',
        {
          detectPermanentDeleteRisk: () => ({ status: 'safe', risky: false }),
          assessQuota: () => ({ status: 'within' as const }),
        },
      )
      expect(res.recycled).toBe(0)
      expect(res.skipped).toBe(1)
      expect(recycledPaths).toEqual([])
      expect(fs.existsSync(path.join(stateDir, 'items', entry.id))).toBe(true)
    } finally {
      if (claim.status === 'acquired') claim.release()
    }
  })

  it('keeps entry claim held while batch is recycling so concurrent destroyEntry cannot orphan it on rollback', async () => {
    const base = makeTempDir('sd-claim-hold-')
    const stateDir = path.join(base, 'state')
    const file = path.join(base, 'keep-claim.txt')
    fs.writeFileSync(file, 'hold me', 'utf8')

    const entry = await moveToSafeZone(stateDir, file, {
      retentionDays: 1,
      now: Date.now() - 10 * 24 * 60 * 60 * 1000,
    })

    let claimDuringRecycle: string | undefined
    const res = await pruneNowForWorker(
      stateDir,
      10,
      () => {
        // 回收进行期间，同一条目的 claim 必须仍然处于 busy 状态。
        const probe = tryAcquireEntryClaim(stateDir, entry.id)
        claimDuringRecycle = probe.status
        if (probe.status === 'acquired') probe.release()
        // 模拟回收失败，触发回滚搬回 items/。
        return { ok: false, reason: 'simulated recycle failure' }
      },
      () => Date.now(),
      'expired',
      {
        detectPermanentDeleteRisk: () => ({ status: 'safe', risky: false }),
        assessQuota: () => ({ status: 'within' as const }),
      },
    )

    expect(claimDuringRecycle).toBe('busy')
    expect(res.recycled).toBe(0)
    expect(res.skipped).toBe(1)
    // 回滚后条目已回到 items/，且 claim 必须已释放。
    expect(fs.existsSync(path.join(stateDir, 'items', entry.id))).toBe(true)
    const after = tryAcquireEntryClaim(stateDir, entry.id)
    expect(after.status).toBe('acquired')
    if (after.status === 'acquired') after.release()
  })

  it('refuses destroyEntry index removal when entry content is still in a residual batch after occupied rollback', async () => {
    const base = makeTempDir('sd-destroy-residual-')
    const stateDir = path.join(base, 'state')
    const file = path.join(base, 'important.txt')
    fs.writeFileSync(file, 'do not orphan me', 'utf8')

    const entry = await moveToSafeZone(stateDir, file, {
      retentionDays: 1,
      now: Date.now() - 10 * 24 * 60 * 60 * 1000,
    })

    // 模拟回收失败且回滚目标被占用后：items/<id> 缺失，内容仍停留在 batches/<id>/items/<id>。
    const batchId = 'batch-occupied-rollback'
    const stagedDir = path.join(stateDir, 'batches', batchId, 'items', entry.id)
    fs.mkdirSync(path.dirname(stagedDir), { recursive: true })
    fs.renameSync(path.join(stateDir, 'items', entry.id), stagedDir)
    writeManifest(stateDir, {
      schemaVersion: 1,
      batchId,
      createdAt: Date.now(),
      status: 'staging',
      entries: [{ id: entry.id, originalPath: entry.originalPath, bytes: entry.bytes }],
    })

    const destroyed = await destroyEntry(stateDir, entry.id)
    expect(destroyed.ok).toBe(false)
    if (!destroyed.ok) {
      expect(destroyed.reason).toMatch(/pending cleanup batch/i)
    }

    // 索引必须保持完整，后续 recoverResidualBatches 恢复后仍可正常列出与还原。
    const beforeRecover = await listSafeZone(stateDir)
    expect(beforeRecover.some((e) => e.id === entry.id)).toBe(true)

    await recoverResidualBatches(stateDir)
    expect(fs.existsSync(path.join(stateDir, 'items', entry.id))).toBe(true)
    const afterRecover = await listSafeZone(stateDir)
    expect(afterRecover.some((e) => e.id === entry.id)).toBe(true)
  })

  it('recovers a stale entry claim from a dead PID and recycles the entry', async () => {
    const base = makeTempDir('sd-claim-stale-')
    const stateDir = path.join(base, 'state')
    const file = path.join(base, 'stale.txt')
    fs.writeFileSync(file, 'stale payload', 'utf8')

    const entry = await moveToSafeZone(stateDir, file, {
      retentionDays: 1,
      now: Date.now() - 10 * 24 * 60 * 60 * 1000,
    })

    // 模拟崩溃进程留下的过期 claim（死 PID + 超过 30s）。
    const claimsDir = path.join(stateDir, '.claims')
    fs.mkdirSync(claimsDir, { recursive: true })
    const digest = createHash('sha256').update(entry.id).digest('hex')
    const claimFile = path.join(claimsDir, `entry-${digest}.lock`)
    fs.writeFileSync(
      claimFile,
      JSON.stringify({ pid: 999_999_999, at: Date.now() - 120_000, token: 'dead-worker-token' }),
      'utf8',
    )

    const res = await pruneNowForWorker(
      stateDir,
      10,
      (batchItems) => {
        fs.rmSync(batchItems, { recursive: true, force: true })
        return { ok: true }
      },
      () => Date.now(),
      'expired',
      {
        detectPermanentDeleteRisk: () => ({ status: 'safe', risky: false }),
        assessQuota: () => ({ status: 'within' as const }),
      },
    )

    expect(res.recycled).toBe(1)
    expect(res.skipped).toBe(0)
    expect(fs.existsSync(claimFile)).toBe(false)
  })

  it('cleans up dead-PID entry claims during recoverResidualBatches while keeping live claims', async () => {
    const base = makeTempDir('sd-recover-claims-')
    const stateDir = path.join(base, 'state')
    const batchId = 'batch-dead-claim-test'
    const deadId = '20261130-120000-dead001'
    const liveId = '20261130-120000-live002'

    const batchItems = path.join(stateDir, 'batches', batchId, 'items')
    fs.mkdirSync(path.join(batchItems, deadId), { recursive: true })
    fs.mkdirSync(path.join(batchItems, liveId), { recursive: true })
    fs.mkdirSync(path.join(stateDir, 'items'), { recursive: true })
    fs.writeFileSync(path.join(batchItems, deadId, 'a.txt'), 'a', 'utf8')
    fs.writeFileSync(path.join(batchItems, liveId, 'b.txt'), 'b', 'utf8')

    writeManifest(stateDir, {
      schemaVersion: 1,
      batchId,
      createdAt: Date.now(),
      status: 'staging',
      entries: [
        { id: deadId, originalPath: '/tmp/a.txt', bytes: 1 },
        { id: liveId, originalPath: '/tmp/b.txt', bytes: 1 },
      ],
    })

    const claimsDir = path.join(stateDir, '.claims')
    fs.mkdirSync(claimsDir, { recursive: true })
    const deadClaim = path.join(claimsDir, `entry-${createHash('sha256').update(deadId).digest('hex')}.lock`)
    const liveClaim = path.join(claimsDir, `entry-${createHash('sha256').update(liveId).digest('hex')}.lock`)
    // 死 PID 的 claim 即使时间戳很新（未满 30s），recoverResidualBatches 也应立刻清理。
    fs.writeFileSync(deadClaim, JSON.stringify({ pid: 999_999_999, at: Date.now(), token: 'dead-tok' }), 'utf8')
    // 活 PID（当前进程）的 claim 必须保留。
    fs.writeFileSync(liveClaim, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'live-tok' }), 'utf8')

    const recovered = await recoverResidualBatches(stateDir)
    expect(recovered).toBe(1)
    expect(fs.existsSync(deadClaim)).toBe(false)
    expect(fs.existsSync(liveClaim)).toBe(true)
    expect(fs.existsSync(path.join(stateDir, 'items', deadId, 'a.txt'))).toBe(true)
  })

  it('reports blockedReason and writes audit when entry claim fails with an I/O error', async () => {
    const base = makeTempDir('sd-claim-ioerr-')
    const stateDir = path.join(base, 'state')
    const file = path.join(base, 'ioerr.txt')
    fs.writeFileSync(file, 'payload', 'utf8')

    await moveToSafeZone(stateDir, file, {
      retentionDays: 1,
      now: Date.now() - 10 * 24 * 60 * 60 * 1000,
    })

    // 用普通文件替换 .claims 目录制造真实 mkdirSync I/O 错误。
    const claimsPath = path.join(stateDir, '.claims')
    fs.rmSync(claimsPath, { recursive: true, force: true })
    fs.writeFileSync(claimsPath, 'not-a-directory', 'utf8')

    const res = await pruneNowForWorker(
      stateDir,
      10,
      () => ({ ok: true }),
      () => Date.now(),
      'expired',
      {
        detectPermanentDeleteRisk: () => ({ status: 'safe', risky: false }),
        assessQuota: () => ({ status: 'within' as const }),
      },
    )

    expect(res.recycled).toBe(0)
    expect(res.skipped).toBe(1)
    expect(res.blockedReason).toMatch(/cannot create claims directory/i)

    const audit = readAudit(stateDir, 10)
    expect(audit.some((a) => a.event === 'prune' && a.detail?.includes('blocked:'))).toBe(true)
  })

  it('short-circuits before staging when global recycle policy blocks recycling', async () => {
    const base = makeTempDir('sd-pregate-')
    const stateDir = path.join(base, 'state')
    const file = path.join(base, 'sample.txt')
    fs.writeFileSync(file, 'hello', 'utf8')

    const entry = await moveToSafeZone(stateDir, file, {
      retentionDays: 1,
      now: Date.now() - 10 * 24 * 60 * 60 * 1000,
    })

    const res = await pruneNowForWorker(
      stateDir,
      10,
      () => ({ ok: true }),
      () => Date.now(),
      'expired',
      {
        detectPermanentDeleteRisk: () => ({
          status: 'risky',
          risky: true,
          reason: 'NoRecycleFiles is enabled',
        }),
        assessQuota: () => ({ status: 'within' as const }),
      },
    )

    expect(res.recycled).toBe(0)
    expect(res.skipped).toBe(1)
    expect(res.blockedReason).toMatch(/NoRecycleFiles/)
    // 早退路径不应创建 batches/ 目录。
    expect(fs.existsSync(path.join(stateDir, 'batches'))).toBe(false)
    expect(fs.existsSync(path.join(stateDir, 'items', entry.id))).toBe(true)
  })

  it('creates missing stateDir in tryAcquireLock instead of failing with ENOENT', () => {
    const base = makeTempDir('sd-lock-mkdir-')
    const freshState = path.join(base, 'nested', 'fresh-state')
    expect(fs.existsSync(freshState)).toBe(false)

    const token = 'test-token-1'
    expect(tryAcquireLock(freshState, 60_000, token)).toBe(true)
    expect(fs.existsSync(path.join(freshState, 'cleanup.lock'))).toBe(true)
    releaseCleanupLock(freshState, token)
    expect(fs.existsSync(path.join(freshState, 'cleanup.lock'))).toBe(false)
  })
})

describe('v2.3.9 red-team regression: CLI corrupt index, lock & audit', () => {
  const cliPath = path.resolve(process.cwd(), 'bin/dsh-safe-delete.mjs')

  it('fails non-zero on corrupt index instead of reporting empty safe zone', () => {
    const base = makeTempDir('sd-cli-corrupt-')
    const stateDir = path.join(base, 'state')
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(path.join(stateDir, 'index.json'), '{not-valid-json', 'utf8')

    for (const cmd of ['list', 'status', 'prune']) {
      let exitCode = 0
      let stderr = ''
      try {
        execFileSync(process.execPath, [cliPath, '--state-dir', stateDir, cmd], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (err) {
        const e = err as { status?: number; stderr?: string }
        exitCode = e.status ?? 1
        stderr = String(e.stderr ?? '')
      }
      expect(exitCode).toBe(1)
      expect(stderr).toMatch(/error:/i)
    }
  })

  it('distinguishes active lock vs stale lock messaging in CLI prune', async () => {
    const base = makeTempDir('sd-cli-prune-lock-')
    const stateDir = path.join(base, 'state')
    const file = path.join(base, 'expired.txt')
    fs.writeFileSync(file, 'old', 'utf8')

    await moveToSafeZone(stateDir, file, {
      retentionDays: 1,
      now: Date.now() - 10 * 24 * 60 * 60 * 1000,
    })

    // 1. 活跃锁：提示 another cleanup is already running。
    const token = 'active-worker-token'
    expect(tryAcquireLock(stateDir, 60_000, token)).toBe(true)
    try {
      let exitCode = 0
      let stderr = ''
      try {
        execFileSync(process.execPath, [cliPath, '--state-dir', stateDir, 'prune'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (err) {
        const e = err as { status?: number; stderr?: string }
        exitCode = e.status ?? 1
        stderr = String(e.stderr ?? '')
      }
      expect(exitCode).toBe(1)
      expect(stderr).toMatch(/another cleanup is already running/i)
    } finally {
      releaseCleanupLock(stateDir, token)
    }

    // 2. 陈旧死锁：不得误报 another cleanup is already running。
    fs.writeFileSync(
      path.join(stateDir, 'cleanup.lock'),
      JSON.stringify({ pid: 999_999_999, at: Date.now() - 20 * 60 * 1000, token: 'stale-cli-token' }),
      'utf8',
    )
    let staleExit = 0
    let staleStderr = ''
    try {
      execFileSync(process.execPath, [cliPath, '--state-dir', stateDir, 'prune'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      const e = err as { status?: number; stderr?: string }
      staleExit = e.status ?? 1
      staleStderr = String(e.stderr ?? '')
    }
    expect(staleExit).toBe(1)
    expect(staleStderr).toMatch(/cleanup cannot start/i)
    expect(staleStderr).not.toMatch(/another cleanup is already running/i)
  })

  it('releases cleanup.lock when the real CLI prune process is interrupted', async () => {
    const base = makeTempDir('sd-cli-real-sigterm-')
    const stateDir = path.join(base, 'state')
    const file = path.join(base, 'expired.txt')
    fs.writeFileSync(file, 'old', 'utf8')

    await moveToSafeZone(stateDir, file, {
      retentionDays: 1,
      now: Date.now() - 10 * 24 * 60 * 60 * 1000,
    })

    // 放一个已缺失条目的残留批次，使真实 CLI 进入 pruneNowForWorker -> recoverResidualBatches ->
    // writeIndexFiltered 时异步等待 index.lock（事件循环保持活跃，可立即响应 SIGTERM/SIGINT）。
    writeManifest(stateDir, {
      schemaVersion: 1,
      batchId: 'batch-pause-for-signal',
      createdAt: Date.now(),
      status: 'recycling',
      entries: [{ id: '20261130-120000-pause01', originalPath: '/tmp/missing.txt', bytes: 1 }],
    })
    const indexLockFile = path.join(stateDir, 'index.lock')
    const preloadPath = path.join(base, 'pause-after-lock.mjs')
    fs.writeFileSync(
      preloadPath,
      `
      import fs from 'node:fs';
      const origWrite = process.stdout.write.bind(process.stdout);
      const lockFile = ${JSON.stringify(indexLockFile)};
      process.stdin.resume();
      process.stdin.on('data', () => { process.emit('SIGINT'); });
      process.stdout.write = (chunk, ...rest) => {
        if (String(chunk).includes('recycling ')) {
          fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'test-pause' }), 'utf8');
        }
        return origWrite(chunk, ...rest);
      };
      `,
      'utf8',
    )

    const lockFile = path.join(stateDir, 'cleanup.lock')
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(preloadPath).href, cliPath, '--state-dir', stateDir, 'prune'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for real CLI recycling output')), 5000)
        child.stdout.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('recycling ')) {
            clearTimeout(timer)
            resolve()
          }
        })
        child.once('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        child.once('exit', (code) => {
          clearTimeout(timer)
          reject(new Error(`CLI exited early with code ${code}`))
        })
      })

      // 此时真实 CLI 已持有 cleanup.lock。
      expect(fs.existsSync(lockFile)).toBe(true)

      if (process.platform === 'win32') {
        child.stdin.write('stop\n')
      } else {
        child.kill('SIGTERM')
      }

      const exitCode = await new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code))
      })
      // Windows 上真实子进程收不到 SIGTERM（kill 即 TerminateProcess），
      // 这里驱动的实际是 SIGINT 处理链；POSIX 才真正走 SIGTERM。
      expect(exitCode === 130 || exitCode === 143).toBe(true)

      // 真实 CLI 进程中断后必须已释放 cleanup.lock，后续清理可立即拿锁。
      expect(fs.existsSync(lockFile)).toBe(false)
      const nextToken = 'next-cleanup-token'
      expect(tryAcquireLock(stateDir, 60_000, nextToken)).toBe(true)
      releaseCleanupLock(stateDir, nextToken)
    } finally {
      // 断言失败时也必须收掉子进程，否则它继续持锁会让临时目录在 Windows 上 EBUSY。
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      try {
        fs.rmSync(indexLockFile, { force: true })
      } catch {
        /* ignore */
      }
    }
  })

  it('writes restore audit record on CLI undo', async () => {
    const base = makeTempDir('sd-cli-undo-audit-')
    const stateDir = path.join(base, 'state')
    const file = path.join(base, 'restore-me.txt')
    fs.writeFileSync(file, 'payload', 'utf8')

    const entry = await moveToSafeZone(stateDir, file, {
      retentionDays: 7,
      now: Date.now(),
    })

    const out = execFileSync(process.execPath, [cliPath, '--state-dir', stateDir, 'undo', entry.id], {
      encoding: 'utf8',
    })
    expect(out).toMatch(/restored to:/)
    expect(fs.readFileSync(file, 'utf8')).toBe('payload')

    const audit = readAudit(stateDir, 10)
    expect(audit.some((a) => a.event === 'restore' && a.tool === 'cli' && a.detail === `id=${entry.id}`)).toBe(true)
  })
})
