import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { apply } from '../src/index'
import { makeFakeCtx } from './support/fake-ctx'

/*
 * `resolveDshHome()` 优先读宿主注入的 `DSH_HOME`，那会让本文件注入的 `homeDir`
 * 失效、`dshHome` 指向真实用户目录，junction 保护就没法按预期判定。
 * 在模块加载期清掉它，让 `dshHome` 跟随 `homeDir` 派生。
 */
delete process.env['DSH_HOME']

/** 建目录联结；本机不支持时返回假。 */
function junction(link: string, target: string): boolean {
  try {
    symlinkSync(target, link, 'junction')
    return true
  } catch {
    return false
  }
}

describe('protected writes through filesystem aliases', () => {
  it('blocks a workspace junction that points at a profile manifest', async () => {
    const root = mkdtempSync(join(homedir(), '.dsd-write-realpath-'))
    try {
      const home = join(root, 'home')
      const profile = join(home, '.dsh', 'profiles', 'desktop')
      const work = join(root, 'work')
      mkdirSync(profile, { recursive: true })
      mkdirSync(work)
      writeFileSync(join(profile, 'package.json'), '{}')
      const alias = join(work, 'profile-alias')
      expect(junction(alias, profile), '测试需要真实 junction 才能验证 realpath 防绕过').toBe(true)

      const ctx = makeFakeCtx({ home })
      apply(ctx as never, { homeDir: home, stateDir: join(root, 'state') } as never)
      const decision = await ctx.preExecute({
        name: 'write',
        arguments: { file_path: join(alias, 'package.json'), content: '{}' },
      })

      expect(decision.kind).toBe('deny')
      expect(decision.reason).toMatch(/protected path|boot|启动/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
