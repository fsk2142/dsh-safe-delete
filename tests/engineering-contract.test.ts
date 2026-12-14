import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as {
  engines: { node: string }
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
}
const pnpmWorkspace = existsSync('pnpm-workspace.yaml') ? readFileSync('pnpm-workspace.yaml', 'utf8') : ''
const lock = readFileSync('pnpm-lock.yaml', 'utf8').replace(/\r\n?/g, '\n')
const importer = lock.slice(0, lock.indexOf('\npackages:'))
const gate = readFileSync('scripts/gate.mjs', 'utf8')
const ciPath = '.github/workflows/ci.yml'
const ci = existsSync(ciPath) ? readFileSync(ciPath, 'utf8') : ''

function lockedDependency(name: string): { specifier: string; version: string } {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`^      '?${escaped}'?:\\n        specifier: ([^\\n]+)\\n        version: ([^\\n]+)`, 'm').exec(importer)
  expect(match, `pnpm-lock.yaml 缺少直接依赖 ${name}`).not.toBeNull()
  return { specifier: match?.[1]?.replace(/^'|'$/g, '') ?? '', version: match?.[2] ?? '' }
}

describe('engineering manifest contract', () => {
  it('pins tsx as a direct devDependency and mirrors it in the lockfile', () => {
    expect(manifest.devDependencies.tsx).toBeDefined()
    expect(manifest.devDependencies.tsx).toMatch(/^\d+\.\d+\.\d+$/)
    expect(lockedDependency('tsx')).toEqual({
      specifier: manifest.devDependencies.tsx,
      version: expect.stringMatching(new RegExp(`^${manifest.devDependencies.tsx.replace(/\./g, '\\.')}(?:\\(|$)`)),
    })
  })

  it('supports React 18 & 19 peer hosts (DSH 0.2.x & 0.3.0-rc.1+) while pinning React 18 dev/test runtime', () => {
    expect(manifest.peerDependencies.react).toBe('^18.3.1 || ^19.0.0')
    expect(manifest.peerDependencies['@deepseek-ai/cordis']).toBe('>=4.0.4 <5.0.0')
    expect(manifest.devDependencies.react).toBe('^18.3.1')
    expect(manifest.devDependencies['react-dom']).toBe('^18.3.1')
    expect(manifest.devDependencies['@types/react']).toMatch(/^\^?18\./)
    expect(manifest.devDependencies['@types/react-dom']).toMatch(/^\^?18\./)
    expect(lockedDependency('react').version).toMatch(/^18\./)
    expect(lockedDependency('react-dom').version).toMatch(/^18\./)
    expect(lockedDependency('@types/react').version).toMatch(/^18\./)
    expect(lockedDependency('@types/react-dom').version).toMatch(/^18\./)
  })

  it('keeps Node types on the declared Node 22 support line', () => {
    expect(manifest.engines.node).toBe('>=22.19.0')
    expect(manifest.devDependencies['@types/node']).toMatch(/^\^?22\./)
    expect(lockedDependency('@types/node').version).toMatch(/^22\./)
  })

  it('invokes tsx through pnpm exec so a frozen install is sufficient', () => {
    expect(gate).toContain("args: ['exec', 'tsx', 'scripts/verify-interception.ts']")
    expect(gate).toContain("args: ['exec', 'tsx', 'scripts/adversarial-probe.ts']")
    expect(gate).toContain("args: ['exec', 'tsx', 'scripts/false-positive-probe.ts']")
    expect(gate).not.toMatch(/['"]npx['"]\s*,\s*args:\s*\[['"]tsx['"]/)
  })
})

describe('GitHub Actions CI contract', () => {
  it('runs the full reproducible gate matrix on Windows and Linux', () => {
    expect(ci).not.toBe('')
    expect(ci).toContain('windows-latest')
    expect(ci).toContain('ubuntu-latest')
    expect(ci).toContain('pnpm install --frozen-lockfile')
    expect(ci).toContain('node-version: 22')
    expect(ci).toContain('run: pnpm gate')
    expect(ci).toContain('run: git diff --exit-code -- lib')
    expect(pnpmWorkspace).toMatch(/onlyBuiltDependencies:[\s\S]*-\s*esbuild/)
  })

  it('always uploads the gate report as an artifact', () => {
    expect(ci).toMatch(/uses:\s*actions\/upload-artifact@v4/)
    expect(ci).toMatch(/if:\s*always\(\)/)
    expect(ci).toContain('name: gate-report')
    expect(ci).toContain('path: gate-report.json')
    expect(ci).toContain('if-no-files-found: error')
  })
})
