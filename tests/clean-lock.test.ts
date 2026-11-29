import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { acquireCleanLock } from '../src/index'
import { scratchDir } from './support/tmpdir'

/**
 * 跨代「立即清理」锁。
 *
 * 契约与 `docs/BOUNDARIES.md` 第 3 节一致：
 *   - `wx` 独占创建，持锁期间第二次必然失败；
 *   - 陈旧锁不自动接管，崩溃后由用户手动删除；
 *   - 锁带 owner token，旧 owner 的释放不能删掉后来创建的新锁。
 */
const CLEAN_LOCK = 'clean.lock'

describe('cross-generation clean lock', () => {
  it('is exclusive: a second acquire fails while held', async () => {
    const dir = scratchDir('dsd-lock-')
    const first = await acquireCleanLock(dir)
    expect(first, '第一次应拿到锁').toBeDefined()

    const second = await acquireCleanLock(dir)
    expect(second, '持锁期间第二次必须失败').toBeUndefined()

    first?.()
  })

  it('can be acquired again after release', async () => {
    const dir = scratchDir('dsd-lock2-')
    const first = await acquireCleanLock(dir)
    first?.()
    expect(existsSync(join(dir, CLEAN_LOCK)), '释放后锁文件应消失').toBe(false)

    const second = await acquireCleanLock(dir)
    expect(second, '释放后应能再次获取').toBeDefined()
    second?.()
  })

  it('refuses a stale lock and leaves it untouched', async () => {
    const dir = scratchDir('dsd-lock3-')
    mkdirSync(dir, { recursive: true })
    const lockPath = join(dir, CLEAN_LOCK)
    writeFileSync(lockPath, '{"pid":99999,"token":"crashed-owner"}', 'utf8')
    const old = new Date(Date.now() - 10 * 60 * 1000)
    utimesSync(lockPath, old, old)
    const before = readFileSync(lockPath, 'utf8')

    const taken = await acquireCleanLock(dir)
    expect(taken, '陈旧锁不得被接管').toBeUndefined()
    expect(readFileSync(lockPath, 'utf8')).toBe(before)
  })

  it('does not let an old owner delete a newer lock', async () => {
    const dir = scratchDir('dsd-lock4-')
    const oldOwner = await acquireCleanLock(dir)
    expect(oldOwner).toBeDefined()
    const lockPath = join(dir, CLEAN_LOCK)

    // 模拟用户手动移除崩溃锁后，新一代拿到同一路径。
    rmSync(lockPath)
    writeFileSync(lockPath, '{"pid":22222,"token":"new-owner"}', 'utf8')
    oldOwner?.()

    expect(readFileSync(lockPath, 'utf8')).toContain('new-owner')
  })

  it('refuses a malformed lock without rewriting it', async () => {
    const dir = scratchDir('dsd-lock5-')
    mkdirSync(dir, { recursive: true })
    const lockPath = join(dir, CLEAN_LOCK)
    writeFileSync(lockPath, '{ not json', 'utf8')

    expect(await acquireCleanLock(dir)).toBeUndefined()
    expect(readFileSync(lockPath, 'utf8')).toBe('{ not json')
  })
})
