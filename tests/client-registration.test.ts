import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

import { apply, inject } from '../src/client/index'
import { makeFakeCtx } from './support/fake-ctx'

/**
 * 客户端半区的注册契约。
 *
 * 这组测试的教训值得留着：我最初按宿主源码里 `rowConfigKey(bundle, rowId)` 的形状
 * 写成了 `plugins.row.config` + `<包名>#<行 id>`，产物、单测、模拟 loader 全绿 ——
 * 但真实插件页里那个「配置」入口**从来不出现**，也不报错。
 *
 * 对照 `dsh-context`（一个真实可用的带配置页插件）才看清真实用法是三个条件同时满足：
 *   1. `ctx.inject(['configForms'], …)` 等配置服务就绪；
 *   2. `configForms.whileServed([ns], …)` 让注册随服务生命周期；
 *   3. 槽位是 `plugins.bundle.config`，key 就是**包名**（`plugins.row.config` 是单行配置用的）。
 *
 * 所以这里的断言不只检查字段值，还检查**注册发生的时机与槽位名** —— 那才是
 * 之前失效的真正原因。
 */
describe('client apply', () => {
  it('keeps the top-level inject minimal', () => {
    // 顶层 inject 缺服务的代价是**整个插件**停在 pending、apply 永不执行。
    // 所以这里只留宿主一定提供的两个；其余服务走 ctx.inject 子插件获取，
    // 缺了只让那一步降级，不影响整体激活。
    expect(inject).toEqual(['slots', 'locale'])
  })

  it('requests the remote service and reads settings from it', () => {
    /*
     * v3.0.0 把服务获取拆成两步 `ctx.inject`：
     * 先 `['remote']`（从中取 `remote.settings`），再 `['configForms', 'slots']`。
     *
     * 这样避免了旧写法的两步属性求值问题
     * （只请求 `remote.settings` 会在第一步抛 "cannot get property remote without inject"）。
     */
    const ctx = makeFakeCtx()
    const requested: string[][] = []
    const original = ctx.inject
    ctx.inject = (services, callback) => {
      requested.push(services)
      return original?.(services, callback)
    }
    apply(ctx as never)
    // 必须单独请求 `remote`（而不是把 `remote.settings` 当成一个服务名）。
    expect(requested.some((s) => s.includes('remote')), '应先注入 remote 服务').toBe(true)
    expect(
      requested.some((s) => s.includes('remote.settings')),
      '不该把 remote.settings 当成独立服务名',
    ).toBe(false)
  })

  it('registers on plugins.bundle.config, keyed by the package name', () => {
    const ctx = makeFakeCtx()
    apply(ctx as never)
    const slot = ctx.registeredSlots.find((s) => s['name'] === 'plugins.bundle.config')
    expect(slot).toBeDefined()
    expect(slot?.['key']).toBe('dsh-safe-delete')
    expect(slot?.['locale']).toBe('dsh-safe-delete')
  })

  it('does not use plugins.row.config (that slot is for single rows)', () => {
    // 写在这里是为了防止回退：曾经正确地"修"过一次 key 格式，但选错了槽位。
    const ctx = makeFakeCtx()
    apply(ctx as never)
    expect(ctx.registeredSlots.filter((s) => s['name'] === 'plugins.row.config')).toHaveLength(0)
  })

  it('registers exactly one config slot', () => {
    const ctx = makeFakeCtx()
    apply(ctx as never)
    expect(ctx.registeredSlots).toHaveLength(1)
  })

  it('waits for the configForms service before registering', () => {
    // 不等待就注册 = 宿主渲染时拿不到表单 = 入口不出现且不报错。
    const ctx = makeFakeCtx()
    let injected: string[] | undefined
    const original = ctx.inject
    ctx.inject = (services, callback) => {
      injected = services
      return original?.(services, callback)
    }

    apply(ctx as never)
    expect(injected).toContain('configForms')
    expect(ctx.registeredSlots).toHaveLength(1)
  })

  it('does nothing harmful when the configForms service never arrives', () => {
    // 服务缺席时不该抛错（那会让整个客户端包被判激活失败）。
    const ctx = makeFakeCtx({ withInject: false })
    delete (ctx as unknown as { configForms?: unknown }).configForms
    expect(() => apply(ctx as never)).not.toThrow()
    expect(ctx.registeredSlots).toHaveLength(0)
  })

  it('retains the exact shared ConfigForm returned by forms.get', async () => {
    const ctx = makeFakeCtx()
    let snapshot = {
      status: 'ready' as const,
      value: { confirmFileCount: 5000, confirmBytes: 2 * 1024 ** 3 },
      revision: 3,
      writable: true,
    }
    const listeners = new Set<() => void>()
    const form = {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      mutate: async () => true,
    }
    const service = (ctx as unknown as { configForms: { get: (ns: string) => unknown } }).configForms
    const original = service.get
    service.get = (ns: string) => {
      expect(ns).toBe('dsh-safe-delete')
      return form
    }
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true })
    const globals = globalThis as Record<string, unknown>
    const previous = Object.fromEntries(['window', 'document', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT'].map((key) => [key, globals[key]]))
    Object.assign(globals, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Node: dom.window.Node,
      Event: dom.window.Event,
      MouseEvent: dom.window.MouseEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    try {
      apply(ctx as never)
      const React = await import('react')
      const { createRoot } = await import('react-dom/client')
      const { act } = await import('react')
      const { SafeZoneSettings } = await import('../src/client/index')
      const container = document.createElement('div')
      document.body.append(container)
      const root = createRoot(container)
      try {
        await act(async () => {
          root.render(React.createElement(SafeZoneSettings as never, { dependencies: { form: form as never } }))
        })
        snapshot = { ...snapshot, value: { ...snapshot.value, confirmFileCount: 7777 } }
        await act(async () => {
          for (const listener of [...listeners]) listener()
        })
        expect(container.querySelector<HTMLInputElement>('#dsd-confirmFileCount')?.value).toBe('7777')
      } finally {
        await act(async () => { root.unmount() })
      }
    } finally {
      service.get = original
      dom.window.close()
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete globals[key]
        else globals[key] = value
      }
    }
  })
})

