import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SOURCE = join(process.cwd(), 'scripts')
let root: string
let repo: string
let bin: string
let remote: string
let commandLog: string
let environment: NodeJS.ProcessEnv

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsd-release-preflight-'))
  repo = join(root, 'repo')
  bin = join(root, 'bin')
  commandLog = join(root, 'commands.jsonl')
  mkdirSync(repo)
  mkdirSync(bin)

  for (const name of ['release.mjs', 'release-stage.mjs', 'next-version.mjs']) {
    cpSync(join(SOURCE, name), join(repo, 'scripts', name), { recursive: true })
  }
  writeFileSync(join(repo, 'package.json'), `${JSON.stringify({
    name: 'dsh-safe-delete',
    version: '1.0.0',
    repository: { url: 'https://github.com/example/dsh-safe-delete.git' },
  }, null, 2)}\n`)
  mkdirSync(join(repo, 'lib'))
  writeFileSync(join(repo, 'lib', 'index.js'), 'old build\n')
  writeFileSync(join(repo, 'note.txt'), 'base\n')

  git(['init', '--quiet', '--initial-branch=main'])
  git(['config', 'user.email', 'release-test@localhost'])
  git(['config', 'user.name', 'Release Test'])
  git(['add', '.'])
  git(['commit', '--quiet', '-m', 'chore: base'])
  writeFileSync(join(repo, 'note.txt'), 'fix\n')
  git(['add', 'note.txt'])
  git(['commit', '--quiet', '-m', 'fix: release fixture'])

  remote = join(root, 'origin.git')
  execFileSync('git', ['init', '--bare', '--quiet', remote], { encoding: 'utf8' })
  git(['remote', 'add', 'origin', remote])
  git(['push', '--quiet', 'origin', 'main:main'])

const shim = `
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.COMMAND_LOG, JSON.stringify(args) + '\\n')
if (args[0] === 'build') {
  fs.writeFileSync('lib/index.js', 'new build\\n')
}
if (args[0] === 'gate') {
  const status = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()
  if (status !== '') {
    console.error('shim gate refused dirty tree: ' + status)
    process.exit(1)
  }
  if (process.env.FAIL_GATE === '1') process.exit(1)
}
`
  writeFileSync(join(bin, 'pnpm.cjs'), shim)
  writeFileSync(join(bin, 'pnpm'), `#!/usr/bin/env node\nrequire('./pnpm.cjs')\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'pnpm.cmd'), `@"${process.execPath}" "%~dp0pnpm.cjs" %*\r\n`)

  environment = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    COMMAND_LOG: commandLog,
    GITHUB_TOKEN: '',
    GH_TOKEN: '',
  }
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function release(extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, [join(repo, 'scripts', 'release.mjs'), '--note', 'test release'], {
    cwd: repo,
    env: { ...environment, ...extra },
    encoding: 'utf8',
    timeout: 30_000,
  })
}

function expectUntouched(): void {
  expect(JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version).toBe('1.0.0')
  expect(readFileSync(join(repo, 'lib', 'index.js'), 'utf8')).toBe('old build\n')
  expect(existsSync(commandLog)).toBe(false)
  expect(git(['tag', '--list'])).toBe('')
}

describe('release preflight and transactional gate', () => {
  it('refuses a dirty worktree before writing the version or running gate', () => {
    writeFileSync(join(repo, 'untracked.txt'), 'dirty\n')

    const result = release()
    const output = `${result.stdout}\n${result.stderr}`

    expect(result.status, output).not.toBe(0)
    expect(output).toMatch(/工作区|未提交|dirty/i)
    expectUntouched()
  })

  it('refuses a non-main branch before writing the version or running gate', () => {
    git(['checkout', '--quiet', '-b', 'feature/release-test'])

    const result = release()
    const output = `${result.stdout}\n${result.stderr}`

    expect(result.status, output).not.toBe(0)
    expect(output).toContain('main')
    expectUntouched()
  })

  it('refuses an existing target tag before writing the version or running gate', () => {
    git(['tag', 'v1.0.1'])

    const result = release()
    const output = `${result.stdout}\n${result.stderr}`

    expect(result.status, output).not.toBe(0)
    expect(output).toMatch(/tag.*存在|存在.*tag/i)
    expect(JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version).toBe('1.0.0')
    expect(readFileSync(join(repo, 'lib', 'index.js'), 'utf8').replace(/\r\n/g, '\n')).toBe('old build\n')
    expect(existsSync(commandLog)).toBe(false)
  })

  it('refuses a tag that already exists on origin without changing local or remote main', () => {
    const head = git(['rev-parse', 'HEAD'])
    const remoteMain = execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/main'], {
      encoding: 'utf8',
    }).trim()
    git(['tag', 'v1.0.1'])
    git(['push', '--quiet', 'origin', 'refs/tags/v1.0.1:refs/tags/v1.0.1'])
    git(['tag', '-d', 'v1.0.1'])

    const result = release()
    const output = `${result.stdout}\n${result.stderr}`

    expect(result.status, output).not.toBe(0)
    expect(output).toMatch(/远端.*tag.*存在|tag.*远端.*存在/i)
    expectUntouched()
    expect(git(['rev-parse', 'HEAD'])).toBe(head)
    expect(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/main'], {
      encoding: 'utf8',
    }).trim()).toBe(remoteMain)
  })

  it('aborts before writing when the remote tag query fails', () => {
    const head = git(['rev-parse', 'HEAD'])
    const remoteMain = execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/main'], {
      encoding: 'utf8',
    }).trim()
    git(['remote', 'set-url', 'origin', join(root, 'missing-origin.git')])

    const result = release()
    const output = `${result.stdout}\n${result.stderr}`

    expect(result.status, output).not.toBe(0)
    expect(output).toMatch(/无法查询远端|ls-remote/i)
    expectUntouched()
    expect(git(['rev-parse', 'HEAD'])).toBe(head)
    expect(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/main'], {
      encoding: 'utf8',
    }).trim()).toBe(remoteMain)
  })

  it('rolls package.json and lib back when gate fails after rebuilding', () => {
    const result = release({ FAIL_GATE: '1' })
    const output = `${result.stdout}\n${result.stderr}`

    expect(result.status, output).not.toBe(0)
    expect(output).toMatch(/gate|回滚|rollback/i)
    expect(JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version).toBe('1.0.0')
    expect(readFileSync(join(repo, 'lib', 'index.js'), 'utf8').replace(/\r\n/g, '\n')).toBe('old build\n')
    expect(git(['status', '--porcelain'])).toBe('')
    expect(git(['tag', '--list'])).toBe('')
  })

  it('builds explicit push arguments for main and only the target tag', () => {
    const scriptUrl = pathToFileURL(join(repo, 'scripts', 'release.mjs')).href
    const probe = `
process.argv = [process.execPath, 'release-import-probe.mjs', '--dry-run']
const mod = await import(${JSON.stringify(scriptUrl)})
if (typeof mod.releasePushArgs !== 'function') {
  console.error('releasePushArgs is not exported')
  process.exit(3)
}
console.log(JSON.stringify(mod.releasePushArgs('v1.2.3')))
`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: repo,
      env: environment,
      encoding: 'utf8',
      timeout: 30_000,
    })

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual([
      'git',
      'push',
      'origin',
      'main:main',
      'refs/tags/v1.2.3:refs/tags/v1.2.3',
    ])
  })

  it('pushes main and the new tag without publishing unrelated local tags', () => {
    git(['tag', 'v9.9.9'])

    const result = release()
    const output = `${result.stdout}\n${result.stderr}`

    expect(result.status, output).toBe(0)
    const refs = execFileSync('git', ['--git-dir', remote, 'for-each-ref', '--format=%(refname)'], {
      encoding: 'utf8',
    }).trim().split('\n')
    expect(refs).toContain('refs/heads/main')
    expect(refs).toContain('refs/tags/v1.0.1')
    expect(refs).not.toContain('refs/tags/v9.9.9')
    expect(readFileSync(commandLog, 'utf8')).toContain('["gate"]')
    expect(git(['status', '--porcelain'])).toBe('')
    expect(git(['log', '-1', '--pretty=%s'])).toBe('chore(release): v1.0.1')
    expect(readFileSync(join(repo, 'lib', 'index.js'), 'utf8')).toBe('new build\n')
    expect(execFileSync('git', ['cat-file', '-t', 'v1.0.1'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('tag')

    const commands = readFileSync(commandLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[])
    expect(commands.map((command) => command[0])).toEqual(['build', 'gate'])
  })
})
