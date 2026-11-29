import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const MB = 1024 * 1024
const GB = 1024 * MB

type FormOp = { op: 'set'; path: readonly string[]; value: unknown }
type Remote = {
  describe: () => Promise<unknown>
  mutate: (ns: string, ops: readonly FormOp[], revision?: number) => Promise<unknown>
}
type Form = {
  getSnapshot: () => {
    status: 'ready'
    value: Record<string, unknown>
    revision: number
    writable: boolean
  }
  subscribe: (listener: () => void) => () => void
  mutate: (ops: readonly FormOp[], revision?: number) => Promise<boolean>
}

function setupDom(): { cleanup: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
  })
  const globals = globalThis as Record<string, unknown>
  Object.assign(globals, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return {
    cleanup: () => {
      dom.window.close()
      for (const key of ['window', 'document', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT']) {
        delete globals[key]
      }
    },
  }
}

function makeForm(initial: Record<string, unknown>, gate?: Promise<void>) {
  let snapshot = {
    status: 'ready' as const,
    value: { ...initial },
    revision: 1,
    writable: true,
  }
  const listeners = new Set<() => void>()
  const calls: Array<{ ops: readonly FormOp[]; revision: number | undefined }> = []
  const form: Form = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    mutate: async (ops, expectedRevision) => {
      calls.push({ ops, revision: expectedRevision })
      if (gate !== undefined) await gate
      if (expectedRevision !== snapshot.revision) return false
      const value = { ...snapshot.value }
      for (const op of ops) value[op.path[0]!] = op.value
      snapshot = { ...snapshot, value, revision: snapshot.revision + 1 }
      for (const listener of [...listeners]) listener()
      return true
    },
  }
  return { form, calls }
}

async function changeValue(
  act: (callback: () => Promise<void>) => Promise<void>,
  element: HTMLInputElement | HTMLSelectElement,
  value: string,
): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set
    setter?.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

async function mountWith(
  dependencies: { remote?: Remote; form?: Form },
  t?: (key: string, params?: Record<string, string>) => string,
) {
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { act } = await import('react')
  const { SafeZoneSettings } = await import('../src/client/index')
  const container = document.getElementById('root')
  if (container === null) throw new Error('missing root')
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(SafeZoneSettings as never, {
      dependencies: dependencies as never,
      ...(t === undefined ? {} : { t: t as never }),
    }))
  })
  return {
    act,
    root,
    container,
    unmount: async () => { await act(async () => { root.unmount() }) },
  }
}

function saveButton(container: HTMLElement): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')]
    .find((candidate) => (candidate.textContent ?? '').trim() === '保存')
  if (button === undefined) throw new Error('save button is absent')
  return button
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')]
    .find((candidate) => (candidate.textContent ?? '').trim() === label)
  if (found === undefined) throw new Error(`button is absent: ${label}`)
  return found
}

describe('client audit regressions', () => {
  let environment: ReturnType<typeof setupDom> | undefined

  beforeEach(() => { environment = setupDom() })
  afterEach(() => {
    vi.useRealTimers()
    environment?.cleanup()
    environment = undefined
  })

  it('reports a newly edited field as pending when an earlier field is saved', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { form } = makeForm({ retentionDays: 1, confirmFileCount: 5000, confirmBytes: 2 * GB }, gate)
    const view = await mountWith({ form })
    try {
      await changeValue(view.act, document.querySelector<HTMLInputElement>('#dsd-retentionDays')!, '3')
      await view.act(async () => {
        saveButton(view.container).click()
        await Promise.resolve()
      })
      await changeValue(view.act, document.querySelector<HTMLInputElement>('#dsd-confirmFileCount')!, '777')
      await view.act(async () => { release() })

      expect(document.querySelector<HTMLInputElement>('#dsd-confirmFileCount')?.value).toBe('777')
      expect(view.container.textContent).toContain('保存期间还有新的修改尚未提交')
    } finally {
      release()
      await view.unmount()
    }
  })

  it('submits a unit change and save issued in the same batch', async () => {
    const { form, calls } = makeForm({ retentionDays: 1, confirmFileCount: 5000, confirmBytes: 2 * GB })
    const view = await mountWith({ form })
    try {
      const input = document.querySelector<HTMLInputElement>('#dsd-confirmBytes')!
      const unit = document.querySelector<HTMLSelectElement>('select')!
      // 先让保存按钮出现；随后只在同一批里改单位并保存，隔离 ref 同步问题。
      await changeValue(view.act, input, '512')
      const { unstable_batchedUpdates } = await import('react-dom')
      const unitSetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(unit), 'value')?.set
      await view.act(async () => {
        unstable_batchedUpdates(() => {
          unitSetter?.call(unit, 'MB')
          unit.dispatchEvent(new Event('change', { bubbles: true }))
          saveButton(view.container).click()
        })
      })

      expect(calls).toHaveLength(1)
      expect(calls[0]?.ops.find((op) => op.path[0] === 'confirmBytes')?.value).toBe(512 * MB)
      expect(document.querySelector<HTMLInputElement>('#dsd-confirmBytes')?.value).toBe('512')
      expect(document.querySelector<HTMLSelectElement>('select')?.value).toBe('MB')
    } finally {
      await view.unmount()
    }
  })

  it('does not let an old clean timeout close a re-armed confirmation', async () => {
    vi.useFakeTimers()
    const { form } = makeForm({ retentionDays: 1, confirmFileCount: 5000, confirmBytes: 2 * GB })
    const view = await mountWith({ form })
    try {
      await view.act(async () => { button(view.container, '立即清理安全区').click() })
      await view.act(async () => { button(view.container, '取消').click() })
      await view.act(async () => { vi.advanceTimersByTime(4_000) })
      await view.act(async () => { button(view.container, '立即清理安全区').click() })
      await view.act(async () => { vi.advanceTimersByTime(4_000) })

      expect(view.container.textContent).toContain('确定要清空安全区？')
      await view.act(async () => { vi.advanceTimersByTime(4_000) })
      expect(view.container.textContent).not.toContain('确定要清空安全区？')
    } finally {
      await view.unmount()
    }
  })

  it('clears the clean confirmation timeout on unmount', async () => {
    vi.useFakeTimers()
    const { form } = makeForm({ retentionDays: 1, confirmFileCount: 5000, confirmBytes: 2 * GB })
    const view = await mountWith({ form })
    await view.act(async () => { button(view.container, '立即清理安全区').click() })
    expect(vi.getTimerCount()).toBeGreaterThan(0)

    await view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the settings page usable with a localized render-error fallback', async () => {
    const React = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { act } = await import('react')
    const { apply } = await import('../src/client/index')
    const { makeFakeCtx } = await import('./support/fake-ctx')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    let registered: ((props: { t: (key: string) => string; view: 'page' }) => unknown) | undefined
    const slots = {
      inject: (_name: string, factory: () => unknown) => factory(),
      register: (_spec: Record<string, unknown>, component: unknown) => {
        registered = component as typeof registered
        return () => {}
      },
    }
    const form = makeForm({ retentionDays: 1, confirmFileCount: 5000, confirmBytes: 2 * GB }).form
    const ctx = makeFakeCtx()
    ;(ctx as unknown as { slots: unknown }).slots = slots
    ;(ctx as unknown as { configForms: unknown }).configForms = {
      get: () => form,
      whileServed: (_namespaces: string[], register: () => void) => register(),
    }
    apply(ctx as never)
    if (registered === undefined) throw new Error('settings slot was not registered')
    const container = document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(React.createElement(registered! as never, {
          view: 'page',
          t: (key: string) => {
            if (key === 'loading') throw new Error('forced child render failure')
            return key === 'renderError' ? 'Settings could not be rendered.' : key
          },
        }))
      })
      expect(container.textContent).toContain('Settings could not be rendered.')
      expect(container.querySelector('[role="alert"]')).not.toBeNull()
    } finally {
      await act(async () => { root.unmount() })
      consoleError.mockRestore()
    }
  })

  it('shows a computed visible outline on keyboard-focused inputs and selects', async () => {
    const { form } = makeForm({ retentionDays: 1, confirmFileCount: 5000, confirmBytes: 2 * GB })
    const view = await mountWith({ form })
    try {
      const input = view.container.querySelector<HTMLInputElement>('input')!
      const select = view.container.querySelector<HTMLSelectElement>('select')!
      const window = view.container.ownerDocument.defaultView!
      for (const control of [input, select]) {
        await view.act(async () => {
          control.focus()
          control.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }))
        })
        expect(control.matches(':focus-visible'), `${control.tagName} should match :focus-visible`).toBe(true)
        expect(control.style.outline, `${control.tagName} focus outline must be visible`).toContain('2px solid')
      }
    } finally {
      await view.unmount()
    }
  })
})
