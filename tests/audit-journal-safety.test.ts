import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

import { appendAuditBatch, journalPath, readAudit } from '../src/audit'
import { scratchDir } from './support/tmpdir'

const fakeSecret = ['abc', '123', 'def', '456'].join('')
const fakePassword = ['p4ss', 'word'].join('')

describe('audit fix: one redaction policy covers writes and reads', () => {
  it('redacts URL userinfo and credential fields before writing', () => {
    const state = scratchDir('dsd-audit-redact-write-')
    appendAuditBatch(state, [
      {
        event: 'delete',
        target: `https://user:${fakePassword}@example.invalid/file`,
        tool: `safe_delete token=${fakeSecret}`,
        detail: `Authorization: Bearer ${fakeSecret}; password=${fakePassword}`,
      },
    ])

    const raw = readFileSync(journalPath(state), 'utf8')
    expect(raw).not.toContain(fakeSecret)
    expect(raw).not.toContain(fakePassword)
    expect(raw).not.toContain('user:')
    expect(raw).toContain('example.invalid/file')
    const [record] = readAudit(state)
    expect(record?.target).toContain('[redacted]')
    expect(record?.tool).toContain('[redacted]')
    expect(record?.detail).toContain('[redacted]')
  })

  it('redacts quoted JSON credentials plus auth and sig fields on write and read', () => {
    const state = scratchDir('dsd-audit-redact-json-')
    const detail = `{"password":"${fakePassword}","token":"${fakeSecret}"}; {'auth':'${fakeSecret}','sig':'${fakePassword}'}`
    appendAuditBatch(state, [{ event: 'delete', target: 'C:\\ordinary.txt', tool: 'safe_delete', detail }])

    const raw = readFileSync(journalPath(state), 'utf8')
    expect(raw).not.toContain(fakeSecret)
    expect(raw).not.toContain(fakePassword)
    expect((readAudit(state)[0]?.detail ?? '').match(/\[redacted\]/g)?.length).toBeGreaterThanOrEqual(4)

    const legacy = scratchDir('dsd-audit-redact-json-legacy-')
    appendFileSync(
      journalPath(legacy),
      `${JSON.stringify({ at: '2026-01-01T00:00:00.000Z', event: 'delete', detail })}\n`,
      'utf8',
    )
    expect(JSON.stringify(readAudit(legacy))).not.toContain(fakeSecret)
    expect(JSON.stringify(readAudit(legacy))).not.toContain(fakePassword)
  })

  it('redacts legacy unredacted records when reading them back', () => {
    const state = scratchDir('dsd-audit-redact-read-')
    mkdirSync(state, { recursive: true })
    appendFileSync(
      journalPath(state),
      `${JSON.stringify({
        at: '2026-01-01T00:00:00.000Z',
        event: 'delete',
        target: `C:\\files\\token=${fakeSecret}.txt`,
        tool: 'safe_delete',
        detail: `access_token=${fakeSecret}`,
      })}\n`,
      'utf8',
    )

    const [record] = readAudit(state)
    expect(JSON.stringify(record)).not.toContain(fakeSecret)
    expect(record?.detail).toContain('[redacted]')
  })
})

describe('review Important 4: stale journal locks recover only after owner death', () => {
  it('recovers a stale lock whose owner pid is confirmed dead', () => {
    const state = scratchDir('dsd-audit-stale-lock-')
    mkdirSync(state, { recursive: true })
    writeFileSync(
      path.join(state, 'journal.lock'),
      JSON.stringify({ pid: 999_999_999, at: Date.now() - 60_000, token: 'dead-owner' }),
      'utf8',
    )

    appendAuditBatch(state, [{ event: 'delete', target: 'C:\\after-stale-lock.txt' }])

    expect(readAudit(state).map((record) => record.target)).toEqual(['C:\\after-stale-lock.txt'])
    expect(existsSync(path.join(state, 'journal.lock'))).toBe(false)
  })

  it('never takes over a live owner lock, even after the wait budget', () => {
    const state = scratchDir('dsd-audit-live-lock-')
    mkdirSync(state, { recursive: true })
    const lock = path.join(state, 'journal.lock')
    const payload = JSON.stringify({ pid: process.pid, at: Date.now(), token: 'live-owner' })
    writeFileSync(lock, payload, 'utf8')

    appendAuditBatch(state, [{ event: 'delete', target: 'C:\\must-not-write.txt' }])

    expect(existsSync(journalPath(state))).toBe(false)
    expect(readFileSync(lock, 'utf8')).toBe(payload)
  }, 5000)
})

describe('review Important 3: reads span rotated journals newest-first', () => {
  it('fills the requested limit from current, then .1, then .2', () => {
    const state = scratchDir('dsd-audit-read-archives-')
    mkdirSync(state, { recursive: true })
    const files = [
      [journalPath(state), ['current-2', 'current-1']],
      [`${journalPath(state)}.1`, ['archive-3', 'archive-2', 'archive-1']],
      [`${journalPath(state)}.2`, ['older-4', 'older-3', 'older-2', 'older-1']],
    ] as const
    for (const [file, targets] of files) {
      writeFileSync(
        file,
        targets.map((target, index) => `${JSON.stringify({ at: `2026-01-01T00:00:0${String(index)}.000Z`, event: 'delete', target })}\n`).join(''),
        'utf8',
      )
    }

    expect(readAudit(state, 5).map((record) => record.target)).toEqual([
      'current-1',
      'current-2',
      'archive-1',
      'archive-2',
      'archive-3',
    ])
    expect(readAudit(state, 20)).toHaveLength(9)
  })
})

describe('review Important 5: oversized audit batches cannot bypass the current-file cap', () => {
  it('isolates a single oversized record in an archive instead of leaving current over cap', () => {
    const state = scratchDir('dsd-audit-oversized-record-')
    appendAuditBatch(state, [{ event: 'delete', target: 'C:\\huge-record.txt', detail: 'x'.repeat(1024 * 1024 + 1) }])

    const current = journalPath(state)
    expect(existsSync(current) ? statSync(current).size : 0).toBeLessThanOrEqual(1024 * 1024)
    expect(readAudit(state, 5).map((record) => record.target)).toEqual(['C:\\huge-record.txt'])
  })

  it('splits an oversized batch on JSONL boundaries and keeps current at or below 1 MiB', () => {
    const state = scratchDir('dsd-audit-oversized-batch-')
    const records = Array.from({ length: 400 }, (_, index) => ({
      event: 'delete' as const,
      target: `C:\\oversized-${index}.txt`,
      detail: 'x'.repeat(4096),
    }))

    appendAuditBatch(state, records)

    const current = journalPath(state)
    expect(statSync(current).size).toBeLessThanOrEqual(1024 * 1024)
    expect(existsSync(`${current}.1`)).toBe(true)
    const retained = [current, `${current}.1`, `${current}.2`]
      .filter((file) => existsSync(file))
      .flatMap((file) => readFileSync(file, 'utf8').trim().split('\n'))
      .map((line) => (JSON.parse(line) as { target: string }).target)
    expect(new Set(retained).size).toBe(records.length)
  })
})

describe('audit fix: journal rotation is bounded', () => {
  it('rotates large journals and keeps only a bounded number of archives', () => {
    const state = scratchDir('dsd-audit-rotate-')
    for (let batch = 0; batch < 4; batch += 1) {
      appendAuditBatch(
        state,
        Array.from({ length: 300 }, (_, index) => ({
          event: 'delete' as const,
          target: `C:\\batch-${batch}-${index}.txt`,
          detail: 'x'.repeat(2048),
        })),
      )
    }

    const archives = readdirSync(state)
      .filter((name) => /^journal\.jsonl\.\d+$/.test(name))
      .sort()
    expect(archives.length).toBeGreaterThan(0)
    expect(archives.length).toBeLessThanOrEqual(2)
    expect(existsSync(journalPath(state))).toBe(true)
    expect(statSync(journalPath(state)).size).toBeLessThanOrEqual(1024 * 1024)
  })
})

describe('audit fix: concurrent appends remain complete JSONL', () => {
  it('serializes real child-process appends without malformed or lost lines', async () => {
    const state = scratchDir('dsd-audit-concurrent-')
    const auditModule = path.resolve(fileURLToPath(new URL('../src/audit.ts', import.meta.url)))
    const script = `
      const { appendAuditBatch } = await import(${JSON.stringify(pathToFileURL(auditModule).href)});
      const worker = process.argv[1];
      const records = Array.from({ length: 40 }, (_, index) => ({
        event: 'delete',
        target: 'C:\\\\worker-' + worker + '-' + index,
        detail: 'payload-' + worker + '-' + index
      }));
      const { writeFileSync } = await import('node:fs');
      appendAuditBatch(${JSON.stringify(state)}, records);
      writeFileSync(${JSON.stringify(state)} + '/done-' + worker, 'done', 'utf8');
    `
    const children = Array.from({ length: 4 }, (_, index) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, String(index)], {
          stdio: 'ignore',
          windowsHide: true,
        })
        child.once('error', reject)
        child.once('exit', (code) => {
          if (code === 0) resolve()
          else reject(new Error(`audit child exited with ${String(code)}`))
        })
      }),
    )
    await Promise.all(children)

    expect(existsSync(`${journalPath(state)}.1`), 'this no-loss case must not rotate').toBe(false)
    const lines = readFileSync(journalPath(state), 'utf8').trim().split('\n')
    expect(readdirSync(state).filter((name) => name.startsWith('done-')).sort()).toEqual(['done-0', 'done-1', 'done-2', 'done-3'])
    expect(lines).toHaveLength(160)
    const ids = new Set(lines.map((line) => (JSON.parse(line) as { target: string }).target))
    const expected = new Set(
      Array.from({ length: 4 }, (_, worker) =>
        Array.from({ length: 40 }, (_, index) => `C:\\worker-${worker}-${index}`),
      ).flat(),
    )
    expect(ids).toEqual(expected)
  }, 20_000)
})
