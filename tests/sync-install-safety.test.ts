import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SOURCE_SCRIPT = join(process.cwd(), 'scripts', 'sync-install.mjs')
let root: string
let source: string
let script: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsd-sync-safety-'))
  source = join(root, 'source')
  script = join(source, 'scripts', 'sync-install.mjs')
  mkdirSync(join(source, 'scripts'), { recursive: true })
  cpSync(SOURCE_SCRIPT, script)
  writeFileSync(join(source, 'package.json'), JSON.stringify({
    name: 'dsh-safe-delete',
    version: '9.9.9',
    type: 'module',
    files: ['lib/'],
  }))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function writeBuild(): void {
  mkdirSync(join(source, 'lib'), { recursive: true })
  writeFileSync(join(source, 'lib', 'index.js'), 'new build\n')
  // host 只保留 index / tools 两个入口，回收站驱动从 lib/tools.js 取。
  writeFileSync(join(source, 'lib', 'tools.js'), [
    "import { rmSync } from 'node:fs'",
    'export function moveToSystemRecycleBin(path) {',
    '  rmSync(path, { recursive: true, force: true })',
    '  return { ok: true }',
    '}',
    '',
  ].join('\n'))
}

function makeTarget(): string {
  const target = join(root, 'installed')
  mkdirSync(join(target, 'lib'), { recursive: true })
  writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'dsh-safe-delete', version: '1.0.0', files: [] }))
  return target
}

function runSync(target: string) {
  return spawnSync(process.execPath, [script, target], { cwd: source, encoding: 'utf8', timeout: 30_000 })
}

describe('sync-install preflight and recursive cleanup', () => {
  it('reports a friendly build preflight error when the source has no lib directory', () => {
    const target = makeTarget()

    const result = runSync(target)
    const output = `${result.stdout}\n${result.stderr}`

    expect(result.status, output).toBe(1)
    expect(output).toContain('构建产物不存在')
    expect(output).toContain('pnpm build')
    expect(output).not.toContain('ERR_MODULE_NOT_FOUND')
  })

  it('removes the whole nested stale directory after its file is recycled', () => {
    writeBuild()
    const target = makeTarget()
    const stale = join(target, 'lib', 'old', 'a', 'b', 'stale.js')
    mkdirSync(join(stale, '..'), { recursive: true })
    writeFileSync(stale, 'stale\n')

    const result = runSync(target)
    const output = `${result.stdout}\n${result.stderr}`

    expect(result.status, output).toBe(0)
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(join(target, 'lib', 'old'))).toBe(false)
    expect(readFileSync(join(target, 'lib', 'index.js'), 'utf8')).toBe('new build\n')
  })

  it('refuses a linked destination lib before touching an external marker', () => {
    writeBuild()
    const target = join(root, 'installed')
    const outside = join(root, 'outside')
    mkdirSync(target)
    mkdirSync(outside)
    writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'dsh-safe-delete', version: '1.0.0', files: [] }))
    const marker = join(outside, 'OUTSIDE_MARKER.txt')
    writeFileSync(marker, 'must survive\n')
    const dstLib = join(target, 'lib')
    symlinkSync(outside, dstLib, process.platform === 'win32' ? 'junction' : 'dir')

    const result = runSync(target)
    const output = `${result.stdout}\n${result.stderr}`

    expect(existsSync(marker), output).toBe(true)
    expect(readFileSync(marker, 'utf8')).toBe('must survive\n')
    expect(result.status, output).toBe(1)
    expect(output).toMatch(/拒绝|链接|junction|symlink/i)
    expect(existsSync(join(outside, 'index.js'))).toBe(false)
    expect(lstatSync(dstLib).isSymbolicLink()).toBe(true)
  })

  it.runIf(process.platform === 'win32')('compares Windows containment paths case-insensitively', () => {
    writeBuild()
    const target = makeTarget()
    const scriptUrl = pathToFileURL(script).href
    const probe = `
process.argv = [process.execPath, 'sync-import-probe.mjs', ${JSON.stringify(target)}]
const mod = await import(${JSON.stringify(scriptUrl)})
if (typeof mod.isUnder !== 'function') {
  console.error('isUnder is not exported')
  process.exit(3)
}
console.log(JSON.stringify(mod.isUnder('C:\\\\Work\\\\Plugin\\\\Lib\\\\child.js', 'c:\\\\work\\\\plugin\\\\lib')))
`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: source,
      encoding: 'utf8',
      timeout: 30_000,
    })

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(JSON.parse(result.stdout)).toBe(true)
  })
})


