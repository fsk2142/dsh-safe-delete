import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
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
    KeyboardEvent: dom.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return {
    cleanup: () => {
      dom.window.close()
      for (const key of ['window', 'document', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent']) {
        delete globals[key]
      }
    },
  }
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(select), 'value')?.set
  setter?.call(select, value)
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

describe('SafeZoneSettings collapsible grouped card UI', () => {
  let env: ReturnType<typeof setupDom> | undefined

  beforeEach(() => {
    env = setupDom()
  })

  afterEach(() => {
    env?.cleanup()
    env = undefined
  })

  it('toggles cards via click and keyboard, wires aria-controls/region, and sets inert + aria-hidden when collapsed', async () => {
    const React = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { act } = await import('react')
    const { SafeZoneSettings } = await import('../src/client/index')

    const snapshot = {
      status: 'ready' as const,
      value: { confirmFileCount: 5000, confirmBytes: 2 * 1024 ** 3 },
      revision: 1,
      writable: true,
    }
    const form = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      mutate: async () => true,
    }

    const container = document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(React.createElement(SafeZoneSettings as never, { dependencies: { form: form as never } }))
      })

      const hdr = container.querySelector<HTMLElement>('#dsd-thresholds-hdr')!
      const body = container.querySelector<HTMLElement & { inert?: boolean }>('#dsd-thresholds-body')!
      expect(hdr).not.toBeNull()
      expect(body).not.toBeNull()
      expect(hdr.getAttribute('aria-expanded')).toBe('true')
      expect(hdr.getAttribute('aria-controls')).toBe('dsd-thresholds-body')
      expect(body.getAttribute('role')).toBe('region')
      expect(body.getAttribute('aria-labelledby')).toBe('dsd-thresholds-hdr')
      expect(body.getAttribute('aria-hidden')).toBeNull()
      expect(body.inert).toBe(false)

      // Click collapses
      await act(async () => {
        hdr.click()
      })
      expect(hdr.getAttribute('aria-expanded')).toBe('false')
      expect(body.getAttribute('aria-hidden')).toBe('true')
      expect(body.inert).toBe(true)

      // Enter expands
      await act(async () => {
        hdr.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      expect(hdr.getAttribute('aria-expanded')).toBe('true')
      expect(body.getAttribute('aria-hidden')).toBeNull()
      expect(body.inert).toBe(false)

      // Space collapses
      await act(async () => {
        hdr.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
      })
      expect(hdr.getAttribute('aria-expanded')).toBe('false')
      expect(body.getAttribute('aria-hidden')).toBe('true')
      expect(body.inert).toBe(true)
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  })

  it('shows unsavedBadge when dirty, clears stale error/notice on unit change, and auto-expands on validation error', async () => {
    const React = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { act } = await import('react')
    const { SafeZoneSettings } = await import('../src/client/index')

    const snapshot = {
      status: 'ready' as const,
      value: { confirmFileCount: 5000, confirmBytes: 2 * 1024 ** 3 },
      revision: 1,
      writable: true,
    }
    const form = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      mutate: async () => true,
    }

    const container = document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(React.createElement(SafeZoneSettings as never, { dependencies: { form: form as never } }))
      })

      expect(container.textContent).not.toContain('未保存')

      const bytesInput = container.querySelector<HTMLInputElement>('#dsd-confirmBytes')!
      const unitSelect = container.querySelector<HTMLSelectElement>('select')!
      await act(async () => {
        setInputValue(bytesInput, '0.5')
        setSelectValue(unitSelect, 'MB')
      })

      // Dirty badge appears
      expect(container.textContent).toContain('未保存')

      // Collapse thresholds card, then trigger save programmatically
      const hdr = container.querySelector<HTMLElement>('#dsd-thresholds-hdr')!
      await act(async () => {
        hdr.click()
      })
      expect(hdr.getAttribute('aria-expanded')).toBe('false')

      const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '保存')!
      await act(async () => {
        saveBtn.click()
      })

      // Validation error must auto-expand thresholds card, clear inert, move focus, and wire aria-describedby
      expect(hdr.getAttribute('aria-expanded')).toBe('true')
      expect(document.activeElement).toBe(bytesInput)
      expect(bytesInput.getAttribute('aria-invalid')).toBe('true')
      expect(bytesInput.getAttribute('aria-describedby')).toBe('dsd-confirmBytes-err')
      expect(container.querySelector('#dsd-confirmBytes-err')?.textContent).toContain('1 MB')
      expect(container.textContent).toContain('有字段不合法，没有保存。')

      // Switching unit back to GB clears the stale field error and invalidFields notice
      await act(async () => {
        setSelectValue(unitSelect, 'GB')
      })
      expect(bytesInput.getAttribute('aria-invalid')).toBe('false')
      expect(bytesInput.getAttribute('aria-describedby')).toBeNull()
      expect(container.querySelector('#dsd-confirmBytes-err')).toBeNull()
      expect(container.textContent).not.toContain('有字段不合法，没有保存。')
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  })
})
