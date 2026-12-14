import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import * as classify from '../src/classify'
import { scratchDir } from './support/tmpdir'

type RealpathHelper = (target: string) => Promise<string>

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(): { root: string; profile: string; link: string; manifest: string } {
  const root = scratchDir('dsd-realpath-audit-')
  roots.push(root)
  const profile = join(root, 'protected', '.dsh', 'profiles', 'desktop')
  const link = join(root, 'alias')
  const manifest = join(profile, 'package.json')
  mkdirSync(profile, { recursive: true })
  writeFileSync(manifest, '{}')
  symlinkSync(profile, link, process.platform === 'win32' ? 'junction' : 'dir')
  return { root, profile, link, manifest }
}

function helper(): RealpathHelper {
  const resolve = (classify as { realpathWithExistingAncestor?: RealpathHelper }).realpathWithExistingAncestor
  expect(resolve).toBeTypeOf('function')
  return resolve!
}

describe('audit fixes: realpath with nearest existing ancestor', () => {
  it('resolves an existing protected file through a symlink or junction', async () => {
    const { root, link, manifest } = fixture()
    const resolved = await helper()(join(link, 'package.json'))
    expect(classify.normalize(resolved)).toBe(classify.normalize(manifest))
    expect(
      classify.classifyPath(resolved, {
        home: join(root, 'home'),
        workdir: root,
        tmpdir: join(root, 'tmp'),
        dshHome: join(root, 'protected', '.dsh'),
      }),
    ).toBe('protected')
  })

  it('resolves a missing descendant through the nearest existing linked ancestor', async () => {
    const { link, profile } = fixture()
    const resolved = await helper()(join(link, 'new', 'nested', 'package.json'))
    expect(classify.normalize(resolved)).toBe(classify.normalize(join(profile, 'new', 'nested', 'package.json')))
  })

  it('rejects a dangling link instead of treating it as an ordinary missing path', async () => {
    const root = scratchDir('dsd-realpath-dangling-')
    roots.push(root)
    const dangling = join(root, 'dangling')
    symlinkSync(join(root, 'missing-target'), dangling, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(helper()(dangling)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
