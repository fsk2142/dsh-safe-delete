import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCANNER = join(process.cwd(), 'scripts', 'find-dead-code.mjs')
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsd-dead-code-'))
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'tests'), { recursive: true })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function write(relative: string, content: string): void {
  const file = join(root, relative)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content)
}

function scan() {
  return spawnSync(process.execPath, [SCANNER, root], { encoding: 'utf8' })
}

describe('dead-code scanner TSX contract', () => {
  it('reports dead TS and TSX exports plus orphan TSX files with a failing exit code', () => {
    write('src/index.ts', [
      "import { live } from './live'",
      'export const publicApi = live',
      'console.log(publicApi)',
      '',
    ].join('\n'))
    write('src/live.tsx', 'export function live() { return <span>live</span> }\n')
    write('src/dead.ts', 'export const deadTs = 1\n')
    write('src/dead-view.tsx', 'export function DeadView() { return <div>dead</div> }\n')
    write('src/orphan.tsx', 'export const orphan = 1\n')

    const result = scan()
    const output = `${result.stdout}\n${result.stderr}`
    const [exportSection = '', orphanSection = ''] = output.split('=== 无人导入的文件')

    expect(result.status, output).toBe(1)
    expect(exportSection).toContain('src/dead.ts: deadTs')
    expect(exportSection).toContain('src/dead-view.tsx: DeadView')
    expect(exportSection).not.toContain('src/live.tsx: live')
    expect(orphanSection).toContain('src/orphan.tsx')
    expect(orphanSection).not.toContain('src/live.tsx')
  })

  it('resolves TSX directory indexes and keeps legitimate TSX entry points exempt', () => {
    write('src/index.tsx', [
      "import { Panel } from './panels'",
      'export const App = Panel',
      'console.log(App)',
      '',
    ].join('\n'))
    write('src/panels/index.tsx', 'export function Panel() { return <section>panel</section> }\n')
    write('src/cleanup-worker.ts', "console.log('standalone worker')\n")

    const result = scan()
    const output = `${result.stdout}\n${result.stderr}`

    expect(result.status, output).toBe(0)
    expect(result.stdout).toContain('扫描 3 个源文件')
    expect(output).not.toContain('src/panels/index.tsx')
    expect(output).not.toContain('src/index.tsx')
    expect(output).not.toContain('src/cleanup-worker.ts')
  })
})
