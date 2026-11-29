import { describe, expect, it } from 'vitest'

import { apply } from '../src/index'
import { makeFakeCtx } from './support/fake-ctx'
import { scratchDir } from './support/tmpdir'

function setup() {
  const root = scratchDir('dsd-command-policy-audit-')
  const ctx = makeFakeCtx({ approvalPolicy: 'never' })
  apply(ctx as never, {
    homeDir: root,
    stateDir: `${root}/state`,
    autoPrune: false,
    deleteDestination: 'safe-zone',
  })
  return ctx
}

describe('audit fixes: never policy keeps unverifiable commands usable', () => {
  it('denies an identified delete with a leading environment assignment', async () => {
    const ctx = setup()
    const decision = await ctx.preExecute({
      name: 'bash',
      arguments: { command: 'FOO=1 rm -rf /tmp/x' },
    })
    expect(decision.kind).toBe('deny')
  })

  it.each(['launch_rebuild.bat', 'pwsh -ec UgBlAG0AbwB2AGUALQBJAHQAZQBtAA=='])(
    'allows ordinary unverifiable execution under never: %s',
    async (command) => {
      const ctx = setup()
      const decision = await ctx.preExecute({ name: 'bash', arguments: { command } })
      expect(decision.kind).toBe('allow')
    },
  )
})
