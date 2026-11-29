import { describe, expect, it } from 'vitest'
import { join } from 'node:path'

import { apply } from '../src/index'
import { makeFakeCtx } from './support/fake-ctx'
import { scratchDir } from './support/tmpdir'

/** 给假 ctx 挂上 settings 快照。 */
function withSettings(ctx: ReturnType<typeof makeFakeCtx>, preference?: string): void {
  ;(ctx as unknown as { settings?: unknown }).settings = {
    describe: () => ({
      namespaces: [
        ...(preference === undefined ? [] : [{ ns: 'locale', value: { preference } }]),
        { ns: 'dsh-safe-delete', value: {}, revision: 1 },
      ],
    }),
  }
}

describe('slash config locale wiring', () => {
  it('uses locale.preference=en and falls back to Chinese when absent', async () => {
    const root = scratchDir('dsd-slash-locale-')
    const ctx = makeFakeCtx({ home: root })
    apply(ctx as never, { stateDir: join(root, 'state'), homeDir: root, autoPrune: false } as never)
    withSettings(ctx, 'en')
    const command = ctx.registeredCommands.find((entry) => entry.name === 'safe-delete')
    if (command?.handler === undefined) throw new Error('slash command was not registered')

    const english = await command.handler({ rawInput: 'config' }) as { kind: string; text: string }
    expect(english.kind).toBe('success')
    expect(english.text).toContain('Configurable items')
    expect(english.text).toContain('Purpose:')
    expect(english.text).not.toContain('可配置项')

    withSettings(ctx)
    const chinese = await command.handler({ rawInput: 'config' }) as { kind: string; text: string }
    expect(chinese.kind).toBe('success')
    expect(chinese.text).toContain('可配置项')
  })
})
