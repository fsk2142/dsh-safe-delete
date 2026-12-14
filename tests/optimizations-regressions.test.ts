import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scratchDir } from './support/tmpdir'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, symlinkSync } from 'node:fs'
import { commandSubstitutions } from '../src/command/lexer'
import { humanBytes } from '../src/delete-core'
import { describeTarget, measureTreeBounded } from '../src/describe'
import { createPermanentDeleteRiskProvider, createRegReader, detectPermanentDeleteRisk } from '../src/recycle/policy'

import { apply, buildInterceptReason, type PluginContext } from '../src/index'
import { appendAudit, readAudit } from '../src/audit'
import { parseCommand } from '../src/command'
import { decodeAnsiC, stripComments } from '../src/command/lexer'
import { isPureAssignment } from '../src/command/harmless'
import { runCommand } from '../src/commands'
import {
  recordRecycleFailure,
  recycleBreakerRemainingMs,
  resetRecycleBreaker,
} from '../src/recycle'
import { guideOf, parseSetting, settingGuides } from '../src/settings-guide'
import { classifyPath, resolveParentRealpathSync } from '../src/classify'
import { matchInTree } from '../src/match'
import { deletePath } from '../src/delete-core'
import { assessQuota } from '../src/recycle/quota'
import { appliesStop, recordDenial, resetDenials } from '../src/escalate'
import { checkLatestRelease } from '../src/client/update-check'
import { parseRecycleManyOutput } from '../src/recycle/platform'
import { parseDuration } from '../src/match'
import { createTools } from '../src/tools'
import { coerceFieldValue, defaultTranslate, FIELDS, pickNamespace, snapshotValueOf } from '../src/client/protocol'
import { isSingleStringToken } from '../src/command/harmless'
import { containsDeleteCommand } from '../src/command/matchers'
import { targetFromPattern } from '../src/command/parse'
import { recycleBreakerCooldownMs, recycleIsTripped, tryBeginRecycleProbe } from '../src/recycle'

const tmpDirs: string[] = []
function makeTmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsd-opt-'))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('optimization & hardening regressions', () => {
  it('removes no-op force parameter from safe_delete JSON schema', () => {
    const tools = createTools({
      stateDir: () => makeTmp(),
      env: () => ({ home: os.homedir(), workdir: process.cwd(), dshHome: path.join(os.homedir(), '.dsh') }),
      requestApproval: async () => 'allowed-once',
    })
    const safeDelete = tools.find((t) => t.name === 'safe_delete')!
    const props = (safeDelete.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect('force' in props).toBe(false)
    expect('path' in props).toBe(true)
    expect('paths' in props).toBe(true)
  })

  it('provides actionable safe_delete call hints in buildInterceptReason', () => {
    const single = buildInterceptReason({ toolName: 'bash', target: 'dist/app.js', confidence: 'identified', count: 1 })
    expect(single).toContain('safe_delete({ path: "dist/app.js" })')

    const glob = buildInterceptReason({ toolName: 'bash', target: 'dist/*.log', confidence: 'identified', count: 1 })
    expect(glob).toContain('safe_delete({ root, match })')
  })

  it('adds glob hint when deletePath receives a non-existent wildcard path', async () => {
    const dir = makeTmp()
    const res = await deletePath(
      { path: path.join(dir, '*.tmp') },
      {
        stateDir: path.join(dir, 'state'),
        env: { home: os.homedir(), workdir: dir, dshHome: path.join(dir, '.dsh') },
        confirmFileCount: 5000,
        confirmBytes: 2 * 1024 ** 3,
        requestApproval: async () => 'allowed-once',
        now: () => Date.now(),
      },
    )
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain('root + match')
  })

  it('blocks apply_patch targeting a protected DSH boot file', async () => {
    const dir = makeTmp()
    const dshHome = path.join(os.homedir(), '.dsh')
    const prevEnv = process.env['DSH_HOME']
    process.env['DSH_HOME'] = dshHome
    try {
      let hook: ((exec: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
      const ctx: PluginContext = {
        get: () => undefined,
        on: (event, listener) => {
          if (event === 'tools/pre-execute') {
            hook = listener as typeof hook
          }
          return () => {}
        },
      }
      apply(ctx, { stateDir: path.join(dir, 'state') })
      expect(hook).toBeDefined()

      const protectedFile = path.join(dshHome, 'profiles', 'default', 'cordis.patch.yml')
      const res = (await hook!(
        {
          name: 'apply_patch',
          arguments: {
            patch: `*** Begin Patch\n*** Update File: ${protectedFile}\n@@\n-foo\n+bar\n*** End Patch`,
          },
        },
        async () => ({ kind: 'allow' }),
      )) as { kind?: string; reason?: string }

      expect(res.kind).toBe('deny')
      expect(res.reason).toContain('Blocked write to protected path')
    } finally {
      if (prevEnv === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = prevEnv
    }
  })

  it('reads blockShellDeletes dynamically from volatile config getters', async () => {
    const dir = makeTmp()
    let blockEnabled = true
    let hook: ((exec: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const ctx: PluginContext = {
      get: () => undefined,
      on: (event, listener) => {
        if (event === 'tools/pre-execute') hook = listener as typeof hook
        return () => {}
      },
    }
    apply(ctx, {
      stateDir: path.join(dir, 'state'),
      homeDir: dir,
      blockShellDeletes: { get: () => blockEnabled } as unknown as boolean,
    })

    const blocked = (await hook!(
      { name: 'bash', arguments: { command: 'rm -rf ./tmp-file' } },
      async () => ({ kind: 'allow' }),
    )) as { kind?: string }
    expect(blocked.kind).toBe('deny')

    blockEnabled = false
    const allowed = (await hook!(
      { name: 'bash', arguments: { command: 'rm -rf ./tmp-file' } },
      async () => ({ kind: 'allow' }),
    )) as { kind?: string }
    expect(allowed.kind).toBe('allow')
  })

  it('handles out-of-range \U code points in decodeAnsiC without throwing', () => {
    expect(() => decodeAnsiC('a\\UFFFFFFFFb')).not.toThrow()
    expect(decodeAnsiC('a\\UFFFFFFFFb')).toBe('a�b')
    expect(decodeAnsiC('r\\x6d')).toBe('rm')
  })

  it('allows URL query & inside quoted pure assignments while rejecting chained commands', () => {
    expect(isPureAssignment('const url = "https://example.com?a=1&b=2"')).toBe(true)
    expect(isPureAssignment('const note = "a; b"')).toBe(true)
    expect(isPureAssignment('x = 1; rm -rf /tmp/demo')).toBe(false)
    expect(isPureAssignment('x = "a" && rm -rf /tmp/demo')).toBe(false)
  })

  it('does not treat backslash as escape inside POSIX shell single quotes in stripComments', () => {
    const cmd = "echo 'foo\' ; rm -rf /tmp/evil # comment"
    const stripped = stripComments(cmd)
    expect(stripped).toContain('rm -rf /tmp/evil')
    expect(stripped).not.toContain('# comment')
    expect(parseCommand(cmd).destructive).toBe(true)
  })

  it('drops leading partial line when readAudit reads tail of a large journal', () => {
    const dir = makeTmp()
    for (let i = 0; i < 600; i += 1) {
      appendAudit(dir, { event: 'delete', target: `/tmp/file-${i}-${'x'.repeat(80)}`, detail: 'recycle-bin' })
    }
    const tail = readAudit(dir, 5)
    expect(tail).toHaveLength(5)
    expect(tail[0]?.target).toContain('file-599-')
    expect(tail[4]?.target).toContain('file-595-')
  })

  it('reports actual remaining cooldown milliseconds in recycleBreakerRemainingMs', () => {
    resetRecycleBreaker()
    const t0 = 1_000_000
    recordRecycleFailure(t0)
    recordRecycleFailure(t0 + 100)
    recordRecycleFailure(t0 + 200)
    expect(recycleBreakerRemainingMs(t0 + 200)).toBe(30_000)
    expect(recycleBreakerRemainingMs(t0 + 10_200)).toBe(20_000)
    expect(recycleBreakerRemainingMs(t0 + 40_200)).toBe(0)
    resetRecycleBreaker()
  })

  it('returns cached reference for English settingGuides and localized English help in /safe-delete', async () => {
    expect(settingGuides('en')).toBe(settingGuides('en-US'))
    const reply = await runCommand(
      'help',
      {
        delete: async () => ({ ok: true, text: '' }),
        readConfig: async () => ({}),
        writeConfig: async () => ({ ok: true }),
        status: async () => '',
      },
      { locale: 'en-US' },
    )
    expect(reply.kind).toBe('success')
    expect(reply.text).toContain('Usage:')
  })

  it('keeps dshHome and profile manifests protected even when dshHome resides under tmpdir', () => {
    const tmpRoot = scratchDir('dsd-tmp-dsh-')
    const dshHome = join(tmpRoot, '.dsh')
    const bootFile = join(dshHome, 'profiles', 'default', 'cordis.patch.yml')
    const settingsFile = join(dshHome, 'settings.json')
    const env = { home: tmpRoot, workdir: tmpRoot, dshHome, tmpdir: tmpRoot }
    expect(classifyPath(bootFile, env)).toBe('protected')
    expect(classifyPath(dshHome, env)).toBe('protected')
    expect(classifyPath(settingsFile, env)).toBe('confirm')
    expect(classifyPath(join(dshHome, 'random.txt'), env)).toBe('confirm')
  })

  it('flags negative or non-integer ok/fail counts as inconsistent in parseRecycleManyOutput', () => {
    const neg = parseRecycleManyOutput('{"ok":-1,"fail":-2,"moved":[],"errors":[]}')
    expect(neg.ok).toBe(0)
    expect(neg.fail).toBe(0)
    expect(neg.inconsistent).toBe(true)

    const frac = parseRecycleManyOutput('{"ok":1.5,"fail":0,"moved":["/a"],"errors":[]}')
    expect(frac.ok).toBe(0)
    expect(frac.inconsistent).toBe(true)
  })

  it('rejects zero or overflow durations in parseDuration', () => {
    expect(parseDuration('0d')).toBeUndefined()
    expect(parseDuration('0m')).toBeUndefined()
    expect(parseDuration('0')).toBeUndefined()
    expect(parseDuration('999999999999999999999d')).toBeUndefined()
    expect(parseDuration('7d')).toBe(7 * 86_400_000)
  })

  it('reports explicit error when pattern root is a file or does not exist', async () => {
    const root = scratchDir('dsd-pat-root-')
    const file = join(root, 'single.txt')
    writeFileSync(file, 'data')
    const tool = createTools({
      stateDir: join(root, 'state'),
      env: { home: join(root, 'home'), workdir: root, tmpdir: root },
      requestApproval: async () => 'allowed-once',
      confirmFileCount: 0,
      confirmBytes: 0,
      permanentDeleteRisk: { status: 'safe', risky: false },
    }).find((t) => t.name === 'safe_delete')!

    const rFile = await tool.execute({ root: file, preview: true })
    expect(rFile.ok).toBe(false)
    expect(rFile.error ?? '').toContain('must be a directory')

    const rMissing = await tool.execute({ root: join(root, 'nope-dir'), preview: true })
    expect(rMissing.ok).toBe(false)
    expect(rMissing.error ?? '').toContain('no files matched')
  })

  it('catches recycler exceptions in batch deleteMany instead of unhandled rejection', async () => {
    const root = scratchDir('dsd-batch-throw-')
    const f1 = join(root, 'a.txt')
    const f2 = join(root, 'b.txt')
    writeFileSync(f1, '1')
    writeFileSync(f2, '2')
    const tool = createTools({
      stateDir: join(root, 'state'),
      env: { home: join(root, 'home'), workdir: root, tmpdir: root },
      requestApproval: async () => 'allowed-once',
      confirmFileCount: 0,
      confirmBytes: 0,
      permanentDeleteRisk: { status: 'safe', risky: false },
      recyclerMany: async () => {
        throw new Error('simulated recycler crash')
      },
    }).find((t) => t.name === 'safe_delete')!

    const r = await tool.execute({ paths: [f1, f2] })
    expect(r.ok).toBe(false)
    expect(r.error ?? '').toContain('simulated recycler crash')
  })

  it('rejects NaN revision in pickNamespace and unsafe integer overflows in coerceFieldValue & parseSetting', () => {
    const ns = pickNamespace({ ns: 'dsh-safe-delete', value: { confirmFileCount: 10 }, revision: Number.NaN })
    expect(ns.revision).toBeUndefined()

    const t = (k: string) => k
    const countSpec = FIELDS.find((f) => f.key === 'confirmFileCount')!
    const bytesSpec = FIELDS.find((f) => f.key === 'confirmBytes')!
    expect(coerceFieldValue(countSpec, '1e30', 'GB', t).ok).toBe(false)
    expect(coerceFieldValue(bytesSpec, '1e300', 'GB', t).ok).toBe(false)

    const bytesGuide = guideOf('confirmBytes', 'en')!
    const countGuide = guideOf('confirmFileCount', 'en')!
    expect(parseSetting(bytesGuide, '999999999999999999999999999999TB', 'en').ok).toBe(false)
    expect(parseSetting(countGuide, '999999999999999999999999', 'en').ok).toBe(false)
  })

  it('fails closed on NUL bytes in classifyPath', () => {
    expect(classifyPath('/tmp/foo\0bar', { home: '/home/u', workdir: '/work', tmpdir: '/tmp' })).toBe('protected')
  })

  it('blocks apply_patch Move to and unified-diff deletions targeting protected boot files', async () => {
    /*
     * 清掉宿主注入的 `DSH_HOME`：`resolveDshHome()` 优先读它，
     * 否则这里注入的 `homeDir` 会被忽略，`dshHome` 指向真实用户目录，
     * 待测的 `<base>/.dsh/profiles/...` 就判不成 protected（同 write-guard 系列）。
     */
    const prevDshHome = process.env['DSH_HOME']
    delete process.env['DSH_HOME']
    try {
      const base = scratchDir('dsd-patch-move-')
      const dshHome = join(base, '.dsh')
      const bootFile = join(dshHome, 'profiles', 'default', 'cordis.patch.yml')
      let preExec: ((exec: Record<string, unknown>) => Promise<{ kind: string; reason?: string }>) | undefined
      const ctx = {
        on(ev: string, fn: (exec: Record<string, unknown>) => Promise<{ kind: string; reason?: string }>) {
          if (ev === 'tools/pre-execute') preExec = fn
          return () => {}
        },
        tools: { register: () => () => {} },
        commands: { register: () => () => {} },
        effect: () => () => {},
        inject: (_d: unknown, cb: (c: unknown) => void) => cb(ctx),
      }
      const { apply } = await import('../src/index')
      apply(ctx as never, { homeDir: base, stateDir: join(base, 'state') } as never)

      const moveRes = await preExec!({
        name: 'apply_patch',
        arguments: { input: `*** Begin Patch\n*** Update File: ${join(base, 'a.txt')}\n*** Move to: ${bootFile}\n@@\n-1\n+2\n*** End Patch` },
        agent: { session: { approvalPolicy: 'ask' } },
      })
      expect(moveRes.kind).toBe('deny')

      const diffRes = await preExec!({
        name: 'apply_patch',
        arguments: { diff: `--- a/${bootFile}\n+++ /dev/null\n@@ -1 +0,0 @@\n-plugins: {}` },
        agent: { session: { approvalPolicy: 'ask' } },
      })
      expect(diffRes.kind).toBe('deny')
    } finally {
      if (prevDshHome === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = prevDshHome
    }
  })

  it('catches async dep errors cleanly in /safe-delete slash commands', async () => {
    const reply = await runCommand(
      'status',
      {
        delete: async () => ({ ok: true, text: '' }),
        readConfig: async () => ({}),
        writeConfig: async () => ({ ok: true }),
        status: async () => {
          throw new Error('status backend offline')
        },
      },
      { locale: 'en-US' },
    )
    expect(reply.kind).toBe('error')
    expect(reply.text).toContain('status backend offline')
  })

  it('rejects NUL bytes in resolveParentRealpathSync and normalizes escalate keys across slash variants', () => {
    expect(resolveParentRealpathSync('/tmp/bad\0path')).toBeUndefined()
    resetDenials()
    /*
     * 夹具固定用 `alice`：隐私审计把 `C:\Users\<非白名单词>\` 当作真实用户名泄露，
     * 只有 `alice` / `<user>` / `%USERNAME%` 是允许的占位名。
     */
    recordDenial('C:\\Users\\alice\\.dsh\\settings.yaml')
    recordDenial('c:/users/alice/.dsh/settings.yaml/')
    recordDenial('  C:\\USERS\\ALICE\\.DSH\\SETTINGS.YAML  ')
    expect(appliesStop('c:/users/alice/.dsh/settings.yaml')).toBe(true)
    resetDenials()
  })

  it('strips leading ./ in matchInTree patterns and catches recycler throws in single deletePath', async () => {
    const base = scratchDir('dsd-r4-r5-')
    const f = join(base, 'a.log')
    writeFileSync(f, 'x')
    const matched = matchInTree({ root: base, pattern: './*.log' })
    expect(matched.paths).toEqual([f])

    const res = await deletePath(
      { path: f },
      {
        stateDir: join(base, 'state'),
        env: { home: join(base, 'home'), workdir: base, tmpdir: base },
        confirmFileCount: 0,
        confirmBytes: 0,
        permanentDeleteRisk: { status: 'safe', risky: false },
        requestApproval: async () => 'allowed-once',
        now: () => Date.now(),
        recycler: async () => {
          throw new Error('single recycler boom')
        },
      },
    )
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain('single recycler boom')
  })

  it('fails closed when assessQuota measureBounded throws and rejects cross-repo GitHub release URLs', async () => {
    const q = assessQuota(10, {
      platform: 'win32',
      listVolumeKeys: () => ['VOL1'],
      readCapacityMb: () => 100,
      sizeIsLowerBound: true,
      measureBounded: () => {
        throw new Error('measure crashed')
      },
    })
    expect(q.status).toBe('unknown')
    if (q.status === 'unknown') expect(q.reason).toContain('measure crashed')

    const r = await checkLatestRelease({
      currentVersion: '3.1.0',
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v3.2.0',
          html_url: 'https://github.com/evil-attacker/dsh-safe-delete/releases/v3.2.0',
          assets: [{ browser_download_url: 'https://github.com/evil-attacker/dsh-safe-delete/releases/download/v3.2.0/evil.tgz' }],
        }),
      })) as unknown as typeof fetch,
    })
    expect(r.status).toBe('update')
    expect(r.releaseUrl).toBe('https://github.com/fsk2142/dsh-safe-delete/releases/latest')
  })

  it('blocks double-quoted backticks, escaped-backslash quote breakouts, quoted rsync targets, and deep command recursion', () => {
    expect(isSingleStringToken('"`rm -rf /tmp/x`"')).toBe(false)
    expect(isPureAssignment('const s = "a\\" + require("fs").rmSync("/tmp/x") + "b"')).toBe(false)
    expect(targetFromPattern('rsync -a --delete /src "/tmp/my dir"', 'rsync --delete')).toBe('/tmp/my dir')
    expect(targetFromPattern('find "/tmp/my dir" -delete', 'find -delete')).toBe('/tmp/my dir')
    expect(containsDeleteCommand('echo hi', 9)).toBe(true)
  })

  it('rejects JSON array recycle output and keeps recycle breaker safe under clock rollback and probe failures', () => {
    const arr = parseRecycleManyOutput('[]')
    expect(arr.fail).toBe(1)
    expect(arr.errors[0]).toContain('could not parse')

    resetRecycleBreaker()
    const t0 = 1_000_000
    recordRecycleFailure(t0)
    recordRecycleFailure(t0)
    recordRecycleFailure(t0)
    expect(recycleIsTripped(t0 + 1000)).toBe(true)
    // Backward clock skew must not inflate remainingMs past cooldown or wedge indefinitely
    expect(recycleBreakerRemainingMs(t0 - 5000)).toBeLessThanOrEqual(recycleBreakerCooldownMs())
    expect(recycleIsTripped(t0 - 120_000)).toBe(false)
    // Probe failure must clear probeInFlight even if endRecycleProbe was not called
    expect(tryBeginRecycleProbe(t0 + recycleBreakerCooldownMs() + 1)).toBe(true)
    recordRecycleFailure(t0 + recycleBreakerCooldownMs() + 2)
    expect(tryBeginRecycleProbe(t0 + 2 * recycleBreakerCooldownMs() + 10)).toBe(true)
    resetRecycleBreaker()
  })

  it('rejects tiny positive bytes rounding to 0, count units/decimals, empty quoted slash paths, and skips unused readConfig', async () => {
    const bytesSpec = FIELDS.find((f) => f.key === 'confirmBytes')!
    expect(coerceFieldValue(bytesSpec, '0.00000001', 'MB', defaultTranslate).ok).toBe(false)
    expect(snapshotValueOf({ value: ['not', 'a', 'record'] as unknown as Record<string, unknown> })).toBeUndefined()

    const bytesGuide = guideOf('confirmBytes', 'en')!
    const countGuide = guideOf('confirmFileCount', 'en')!
    expect(parseSetting(bytesGuide, '0.1B', 'en').ok).toBe(false)
    expect(parseSetting(countGuide, '100MB', 'en').ok).toBe(false)
    expect(parseSetting(countGuide, '1.5', 'en').ok).toBe(false)

    let readCount = 0
    let deleteCalled = false
    const deps = {
      delete: async () => {
        deleteCalled = true
        return { ok: true, text: 'ok' }
      },
      readConfig: async () => {
        readCount += 1
        return {}
      },
      writeConfig: async () => ({ ok: true }),
      status: async () => 'ok',
    }
    const emptyQuoted = await runCommand('""', deps, { locale: 'en' })
    expect(emptyQuoted.kind).toBe('error')
    expect(deleteCalled).toBe(false)

    const setReply = await runCommand('config confirmFileCount 100', deps, { locale: 'en' })
    expect(setReply.kind).toBe('success')
    expect(readCount).toBe(0)
  })
})

describe('deep audit rounds 1-10 regressions (pass 5)', () => {
  it('R1: commandSubstitutions ignores escaped $(...) / backticks and handles quotes inside $(...)', () => {
    expect(commandSubstitutions('echo \\$(rm -rf /tmp/x)')).toEqual([])
    expect(commandSubstitutions('echo \\`rm -rf /tmp/x\\`')).toEqual([])
    const subs = commandSubstitutions('echo $(echo ")"; rm -rf /tmp/x)')
    expect(subs).toEqual(['echo ")"; rm -rf /tmp/x'])
    expect(parseCommand('echo $(echo ")"; rm -rf /tmp/x)').destructive).toBe(true)
  })

  it('R2: deletePath handles ENAMETOOLONG lstat errors gracefully and humanBytes guards non-finite/negative', async () => {
    const dir = makeTmp()
    const res = await deletePath(
      { path: path.join(dir, 'a'.repeat(400)) },
      {
        stateDir: path.join(dir, 'state'),
        env: { home: os.homedir(), workdir: dir, dshHome: path.join(dir, '.dsh') },
        confirmFileCount: 5000,
        confirmBytes: 2 * 1024 ** 3,
        requestApproval: async () => 'allowed-once',
        now: () => Date.now(),
      },
    )
    expect(res.ok).toBe(false)
    /*
     * Windows 上 `lstatSync(name, { throwIfNoEntry: false })` 对 400 字符的非法名
     * 会返回 `undefined`（而不是抛 ENAMETOOLONG），于是走的是 not-found 分支。
     * 两个分支都是「干净失败、不崩溃」，这里都接受。
     */
    if (!res.ok) expect(res.error).toMatch(/cannot inspect target|not found/)
    expect(humanBytes(Number.NaN)).toBe('0 B')
    expect(humanBytes(Number.POSITIVE_INFINITY)).toBe('0 B')
    expect(humanBytes(-512)).toBe('0 B')
    // `Number(value.toFixed(2))` 会去掉尾随零：1024 B = 1 KB。
    expect(humanBytes(1024)).toBe('1 KB')
    expect(humanBytes(1.25 * 1024 ** 3)).toBe('1.25 GB')
  })

  it('R3: safe_delete catches throwing singleRecycler and invalid NUL path in batch mode', async () => {
    const dir = makeTmp()
    const f1 = path.join(dir, 'a.txt')
    writeFileSync(f1, 'ok')
    const tools = createTools({
      stateDir: () => path.join(dir, 'state'),
      env: () => ({ home: os.homedir(), workdir: dir, dshHome: path.join(dir, '.dsh') }),
      requestApproval: async () => 'allowed-once',
      /*
       * 批量路径主用的是 `deps.recyclerMany`（`deps.recycler` 只在批级结果
       * 报 unsupported 时作为回落）。要验证「批量回收器抛错被接住」，
       * 必须注入 `recyclerMany`。
       */
      recyclerMany: () => {
        throw new Error('simulated recycler crash')
      },
    })
    const safeDelete = tools.find((t) => t.name === 'safe_delete')!
    const res = await safeDelete.execute({ paths: [f1, `${dir}/bad\0path`] })
    expect(res.ok).toBe(false)
    expect(res.text).toContain('simulated recycler crash')
  })

  it('R4: measureTreeBounded rejects invalid limitBytes and describeTarget top-20 matches full sort on large dir', () => {
    const dir = makeTmp()
    expect(measureTreeBounded(dir, -1).kind).toBe('incomplete')
    expect(measureTreeBounded(dir, Number.NaN).kind).toBe('incomplete')
    expect(measureTreeBounded(dir, Number.POSITIVE_INFINITY).kind).toBe('incomplete')
    for (let i = 0; i < 80; i += 1) {
      writeFileSync(path.join(dir, `f-${String(79 - i).padStart(3, '0')}.txt`), 'x')
    }
    const desc = describeTarget(dir, { stats: false })
    expect(desc.truncated).toBe(true)
    expect(desc.topEntries).toHaveLength(20)
    expect(desc.topEntries[0]).toBe('f-000.txt')
    expect(desc.topEntries[19]).toBe('f-019.txt')
  })

  it('R5: matchInTree strips leading ./ from exclude patterns so ./keep/ is properly excluded', () => {
    const dir = makeTmp()
    mkdirSync(path.join(dir, 'keep'), { recursive: true })
    mkdirSync(path.join(dir, 'drop'), { recursive: true })
    writeFileSync(path.join(dir, 'keep', 'a.log'), '1')
    writeFileSync(path.join(dir, 'drop', 'b.log'), '2')
    const res = matchInTree({ root: dir, pattern: '**/*.log', exclude: ['./keep/'] })
    expect(res.paths).toEqual([path.join(dir, 'drop', 'b.log')])
  })

  it('R6: readAudit tolerates malformed non-string target/detail fields in JSONL without crashing', () => {
    const dir = makeTmp()
    writeFileSync(
      path.join(dir, 'journal.jsonl'),
      JSON.stringify({ at: '2026-01-01T00:00:00.000Z', event: 'delete', target: 12345, detail: { bad: 'x=1' } }) +
        '\n' +
        JSON.stringify({ at: '2026-01-01T00:00:01.000Z', event: 'delete', target: '/tmp/ok.txt', detail: 'ok' }) +
        '\n',
    )
    const records = readAudit(dir, 10)
    expect(records).toHaveLength(2)
    expect(records[0]?.target).toBe('/tmp/ok.txt')
    expect(records[1]?.target).toBeUndefined()
    expect(records[1]?.detail).toBeUndefined()
  })

  it('R7: policy parseValueLine is case-insensitive, supports padded hex, short-circuits HKCU risky, and handles clock skew', () => {
    const reader = createRegReader(() => ({
      status: 0,
      stdout: 'HKEY_CURRENT_USER\\...\r\n    norecyclefiles    reg_dword    0x00000001\r\n',
    }))
    let calls = 0
    const res = detectPermanentDeleteRisk({
      platform: 'win32',
      readRegistry: (key, name) => {
        calls += 1
        return reader(key, name)
      },
    })
    expect(res.status).toBe('risky')
    expect(calls).toBe(1)

    let nowVal = 100_000
    let detectCalls = 0
    const provider = createPermanentDeleteRiskProvider({
      now: () => nowVal,
      ttlMs: 60_000,
      detect: () => {
        detectCalls += 1
        return { status: 'safe', risky: false }
      },
    })
    provider()
    expect(detectCalls).toBe(1)
    nowVal = 50_000 // clock jumped backwards
    provider()
    expect(detectCalls).toBe(2)
  })

  it('R9: checkLatestRelease rejects path traversal in asset URL and handles Infinity timeout safely', async () => {
    const res = await checkLatestRelease({
      currentVersion: '3.0.0',
      timeoutMs: Number.POSITIVE_INFINITY,
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v3.2.0',
          html_url: 'https://github.com/fsk2142/dsh-safe-delete/../../evil/repo/releases/tag/v3.2.0',
          assets: [
            {
              browser_download_url:
                'https://github.com/fsk2142/dsh-safe-delete/../../evil/repo/releases/download/v3.2.0/evil.tgz',
            },
          ],
        }),
      })) as unknown as typeof fetch,
    })
    expect(res.status).toBe('update')
    expect(res.releaseUrl).toBe('https://github.com/fsk2142/dsh-safe-delete/releases/latest')
  })

  it('R10: CLI executes cleanly when invoked through a symlink and rejects unknown delete flags', () => {
    const dir = makeTmp()
    const binReal = path.resolve('bin/dsh-safe-delete.mjs')
    const binLink = path.join(dir, 'dsh-safe-delete-link.mjs')
    /*
     * Windows 上创建 symlink 需要管理员权限或开发者模式，否则抛 EPERM。
     * 那是环境限制，不是产物缺陷 —— 跳过符号链接那半段，保留下面的退出码校验。
     */
    let symlinkOk = true
    try {
      symlinkSync(binReal, binLink)
    } catch (err) {
      if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') {
        symlinkOk = false
      } else {
        throw err
      }
    }
    if (symlinkOk) {
      const verOut = execFileSync(process.execPath, [binLink, '--version'], { encoding: 'utf8' }).trim()
      expect(verOut).toMatch(/^\d+\.\d+\.\d+/)
    }

    let exitCode = 0
    try {
      execFileSync(process.execPath, [binReal, 'delete', '--unknown-flag', 'foo.txt'], {
        encoding: 'utf8',
        stdio: 'pipe',
      })
    } catch (err) {
      exitCode = (err as { status?: number }).status ?? 1
    }
    expect(exitCode).toBe(2)
  })
})


