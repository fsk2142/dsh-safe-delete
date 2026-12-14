import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext, type Context } from 'node:vm'
import { describe, expect, it } from 'vitest'

function productionClientExports(): Record<string, unknown> {
  const source = readFileSync('lib/client.js', 'utf8')
  let exported: Record<string, unknown> | undefined
  const context: Context = {
    window: {
      __ModuleLoader__: {
        load: ({ factory }: { factory: (require: ReturnType<typeof createRequire>) => Record<string, unknown> }) => {
          exported = factory(createRequire(import.meta.url))
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
  }
  runInNewContext(source, context)
  if (exported === undefined) throw new Error('production client bundle did not execute its loader factory')
  return exported
}

describe('production client bundle contract', () => {
  it('exports only the host entry and settings component, not test hooks', () => {
    const exported = productionClientExports()
    expect(Object.keys(exported).sort()).toEqual(['SafeZoneSettings', 'apply', 'inject'])
    expect(exported['apply']).toEqual(expect.any(Function))
    expect(exported['inject']).toEqual(['slots', 'locale'])
    expect(exported['SafeZoneSettings']).toEqual(expect.any(Function))
    expect(Object.keys(exported).filter((key) => key.startsWith('__'))).toEqual([])
  })

  it('ships localized guide behavior without obsolete duration or percent units', () => {
    const source = readFileSync('src/settings-guide.ts', 'utf8')
    const executableSource = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
    expect(executableSource).not.toMatch(/'milliseconds'|'percent'/)
    expect(executableSource).not.toMatch(/\bhumanDuration\b/)
    expect(executableSource).toMatch(/\blocale\b/)
  })
})
