import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import en from '../locale/en.json'
import zh from '../locale/zh.json'

type LocaleKey = Exclude<keyof typeof en, 'meta'>

function translator(dictionary: Record<string, unknown>) {
  return (key: LocaleKey): string => {
    const value = dictionary[key]
    return typeof value === 'string' ? value : key
  }
}

function setupDom() {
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

async function renderSettings(t: ReturnType<typeof translator>) {
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { act } = await import('react')
  const { SafeZoneSettings } = await import('../src/client/index')
  const snapshot = {
    status: 'ready' as const,
    value: { retentionDays: 1, confirmFileCount: 5000, confirmBytes: 2 * 1024 ** 3 },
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
  await act(async () => {
    root.render(React.createElement(SafeZoneSettings as never, {
      t,
      dependencies: { form: form as never },
    }))
  })
  return {
    container,
    unmount: async () => { await act(async () => { root.unmount() }) },
  }
}

describe('settings form fields', () => {
  let environment: ReturnType<typeof setupDom> | undefined

  beforeEach(() => { environment = setupDom() })
  afterEach(() => { environment?.cleanup(); environment = undefined })

  it('offers the delete destination as two buttons, not a dropdown', async () => {
    const chinese = await renderSettings(translator(zh))
    try {
      const labels = [...chinese.container.querySelectorAll('button')]
        .map((button) => (button.textContent ?? '').trim())
        .filter((label) => label === '放入安全区' || label === '直接进回收站')
      expect(labels).toEqual(['放入安全区', '直接进回收站'])
      expect(chinese.container.querySelectorAll('select')).toHaveLength(1)
    } finally {
      await chinese.unmount()
    }

    const english = await renderSettings(translator(en))
    try {
      expect(english.container.textContent).toContain('Move to safe zone')
      expect(english.container.textContent).toContain('Send directly to Recycle Bin')
    } finally {
      await english.unmount()
    }
  })

  it('keeps the safety-relevant trade-off in the hint', async () => {
    const view = await renderSettings(translator(zh))
    try {
      const hint = zh.destinationHint
      expect(hint, '必须说明取回要去哪儿').toMatch(/回收站/)
      expect(hint, '必须说明还能不能取回').toMatch(/取回/)
      expect(hint, '必须说明会失去额外确认').toMatch(/确认/)
      expect(view.container.textContent).toContain(hint)
    } finally {
      await view.unmount()
    }
  })

  it('keeps the numeric fields working', async () => {
    const view = await renderSettings(translator(zh))
    try {
      expect(view.container.querySelector('#dsd-retentionDays')).not.toBeNull()
      expect(view.container.querySelector('#dsd-confirmFileCount')).not.toBeNull()
      expect(view.container.querySelector('#dsd-confirmBytes')).not.toBeNull()
      expect(view.container.querySelectorAll('select')).toHaveLength(1)
    } finally {
      await view.unmount()
    }
  })
})
