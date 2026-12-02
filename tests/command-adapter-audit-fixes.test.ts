import { describe, expect, it } from 'vitest'

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { runCommand, type CommandDeps } from '../src/commands'
import { deletePath, type DeleteContext } from '../src/delete-core'
import { scratchDir } from './support/tmpdir'

function commandDeps(over: Partial<CommandDeps> = {}): CommandDeps {
  return {
    delete: async () => ({ ok: true, text: 'moved' }),
    readConfig: async () => ({}),
    writeConfig: async () => ({ ok: true }),
    status: async () => 'status',
    ...over,
  }
}

describe('slash command path quoting', () => {
  it.each([
    ['double quotes preserve repeated spaces', '"C:\\My  Files\\report.txt"', 'C:\\My  Files\\report.txt'],
    ['single quotes preserve backslashes', "'C:\\My  Files\\report.txt'", 'C:\\My  Files\\report.txt'],
    ['only one matching outer pair is removed', '""C:\\My Files\\report.txt""', '"C:\\My Files\\report.txt"'],
    ['unmatched quotes are left untouched', '"C:\\My Files\\report.txt', '"C:\\My Files\\report.txt'],
  ])('%s', async (_label, input, expected) => {
    let captured = ''
    await runCommand(input, commandDeps({
      delete: async (path) => {
        captured = path
        return { ok: true, text: 'moved' }
      },
    }))
    expect(captured).toBe(expected)
  })

  it('deletes a real spaced path through the command adapter', async () => {
    const root = scratchDir('dsd-command-spaced-')
    const work = join(root, 'work dir')
    const state = join(root, 'safe zone')
    const file = join(work, 'report  final.txt')
    mkdirSync(work, { recursive: true })
    mkdirSync(state, { recursive: true })
    writeFileSync(file, 'real integration fixture')

    const ctx: DeleteContext = {
      stateDir: state,
      env: {
        home: join(root, 'home'),
        workdir: work,
        dshHome: join(root, 'home', '.dsh'),
        safeZoneDir: state,
        tmpdir: join(root, 'not-the-temp'),
      },
      confirmFileCount: 0,
      confirmBytes: 0,
      requestApproval: async () => 'allowed-once',
      recycler: (targets) => {
        for (const t of targets) rmSync(t, { recursive: true, force: true })
        return { ok: true, recycled: targets.length, succeededPaths: [...targets] }
      },
      permanentDeleteRisk: () => ({ status: 'safe', risky: false }),
      now: () => Date.now(),
    }
    const reply = await runCommand(`"${file}"`, commandDeps({
      delete: async (path, options) => {
        const result = await deletePath({ path, preview: options.preview }, ctx)
        return result.ok ? { ok: true, text: 'moved' } : { ok: false, text: result.error }
      },
    }))

    expect(reply.kind, reply.text).toBe('success')
    // v3 直接送系统回收站：文件不在原路径，且没有安全区索引可断言。
    expect(existsSync(file)).toBe(false)
  })
})

describe('slash command execution context', () => {
  it('forwards the permanent-delete risk provider to the delete adapter', async () => {
    const provider = () => ({ status: 'safe' as const, risky: false })
    let received: unknown
    const invoke = runCommand as unknown as (
      input: string,
      deps: CommandDeps,
      context?: { permanentDeleteRisk?: () => unknown },
    ) => Promise<{ kind: string; text: string }>

    await invoke('C:\\Work\\junk', commandDeps({
      delete: async (_path, _options, context?: { permanentDeleteRisk?: () => unknown }) => {
        received = context
        return { ok: true, text: 'moved' }
      },
    }), { permanentDeleteRisk: provider })

    expect(received).toEqual({ permanentDeleteRisk: provider })
  })
})
