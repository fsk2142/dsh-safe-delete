import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ensurePageStyles, PAGE_CSS, removePageStyles } from '../src/client/css'
import {
  checkLatestRelease,
  GITHUB_REPO,
  isNewerVersion,
  parseSemver,
  PLUGIN_VERSION,
  RELEASE_API_URL,
  RELEASE_PAGE_URL,
  type CheckUpdateOptions,
} from '../src/client/update-check'

describe('client page styles (src/client/css.ts)', () => {
  it('uses only DSH --dsw-alias-* host tokens with zero hardcoded colors', () => {
    expect(PAGE_CSS).toContain('--dsw-alias-border-l1')
    expect(PAGE_CSS).toContain('--dsw-alias-border-l2')
    expect(PAGE_CSS).toContain('--dsw-alias-label-primary')
    expect(PAGE_CSS).toContain('--dsw-alias-label-tertiary')
    expect(PAGE_CSS).toContain('--dsw-alias-state-business-primary')
    expect(PAGE_CSS).toContain('--dsw-alias-button-primary-fill')
    expect(PAGE_CSS).toContain('--dsw-alias-label-primary-foreground')
    expect(PAGE_CSS).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(PAGE_CSS).not.toMatch(/\brgba?\(/i)

    const clientSrc = readFileSync('src/client/index.tsx', 'utf8')
    expect(clientSrc).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(clientSrc).not.toMatch(/\brgba?\(/i)
  })

  it('gives every DSH alias token a system-color fallback for older hosts', () => {
    const usages = [...PAGE_CSS.matchAll(/var\((--dsw-alias-[a-z0-9-]+)([,)])/g)]
    expect(usages.length).toBeGreaterThan(0)
    const withoutFallback = [...new Set(usages.filter((m) => m[2] !== ',').map((m) => m[1]))]
    expect(withoutFallback).toEqual([])

    const clientSrc = readFileSync('src/client/index.tsx', 'utf8')
    for (const match of clientSrc.matchAll(/var\((--dsw-alias-[a-z0-9-]+)([,)])/g)) {
      expect(match[2], `inline style ${match[1]} should carry a fallback`).toBe(',')
    }
  })

  it('injects the style tag idempotently and cleans up when all mounts release', () => {
    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>')
    try {
      const doc = dom.window.document
      const release1 = ensurePageStyles(doc)
      const release2 = ensurePageStyles(doc)
      const tags = doc.querySelectorAll('style[data-plugin="dsh-safe-delete"][data-plugin-css="dsh-safe-delete/page.css"]')
      expect(tags).toHaveLength(1)
      expect(tags[0]?.textContent).toBe(PAGE_CSS)

      release1()
      expect(doc.querySelectorAll('style[data-plugin="dsh-safe-delete"]')).toHaveLength(1)

      release2()
      expect(doc.querySelectorAll('style[data-plugin="dsh-safe-delete"]')).toHaveLength(0)

      ensurePageStyles(doc)
      removePageStyles(doc)
      expect(doc.querySelectorAll('style[data-plugin="dsh-safe-delete"]')).toHaveLength(0)
    } finally {
      dom.window.close()
    }
  })

  it('degrades safely when document is unavailable or minimal', () => {
    expect(() => ensurePageStyles({} as Document)()).not.toThrow()
    expect(() => removePageStyles({} as Document)).not.toThrow()
  })
})

describe('update check (src/client/update-check.ts)', () => {
  it('exposes repository constants and compares SemVer accurately', () => {
    expect(GITHUB_REPO).toBe('fsk2142/dsh-safe-delete')
    expect(RELEASE_API_URL).toContain(GITHUB_REPO)
    expect(RELEASE_PAGE_URL).toContain(GITHUB_REPO)
    expect(parseSemver(PLUGIN_VERSION)).not.toBeNull()

    expect(parseSemver('v3.1.0-rc.2')).toEqual({ major: 3, minor: 1, patch: 0, pre: ['rc', 2] })
    expect(isNewerVersion('3.0.1', '3.0.0')).toBe(true)
    expect(isNewerVersion('3.0.0', '3.0.0')).toBe(false)
    expect(isNewerVersion('3.0.0', '3.0.0-rc.1')).toBe(true)
    expect(isNewerVersion('3.0.0-rc.2', '3.0.0-rc.1')).toBe(true)
    expect(isNewerVersion('3.0.0-rc.1', '3.0.0')).toBe(false)
  })

  it('degrades safely without throwing when fetch is unavailable', async () => {
    const originalFetch = globalThis.fetch
    // @ts-expect-error simulating host without global fetch
    globalThis.fetch = undefined
    try {
      const res = await checkLatestRelease({ currentVersion: '3.0.0' })
      expect(res.status).toBe('error')
      expect(res.hasUpdate).toBe(false)
      expect(res.releaseUrl).toBe(RELEASE_PAGE_URL)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('detects latest and newer releases from GitHub Releases JSON', async () => {
    const upToDateFetch = (async () =>
      new Response(JSON.stringify({ tag_name: 'v1.0.0', html_url: 'https://github.com/fsk2142/dsh-safe-delete/releases/tag/v1.0.0' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as CheckUpdateOptions['fetchImpl']

    const upToDate = await checkLatestRelease({ currentVersion: '1.0.0', fetchImpl: upToDateFetch })
    expect(upToDate).toMatchObject({ status: 'latest', currentVersion: '1.0.0', latestVersion: '1.0.0', hasUpdate: false })

    const newerFetch = (async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v1.0.1',
          html_url: 'https://github.com/fsk2142/dsh-safe-delete/releases/tag/v1.0.1',
          assets: [{ browser_download_url: 'https://github.com/fsk2142/dsh-safe-delete/releases/download/v1.0.1/dsh-safe-delete.tgz' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as CheckUpdateOptions['fetchImpl']

    const newer = await checkLatestRelease({ currentVersion: '1.0.0', fetchImpl: newerFetch })
    expect(newer).toMatchObject({
      status: 'update',
      currentVersion: '1.0.0',
      latestVersion: '1.0.1',
      hasUpdate: true,
      releaseUrl: 'https://github.com/fsk2142/dsh-safe-delete/releases/download/v1.0.1/dsh-safe-delete.tgz',
    })
  })
})

describe('SafeZoneSettings update row UI and manifest alignment', () => {
  let cleanupDom: (() => void) | undefined

  beforeEach(() => {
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
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    cleanupDom = () => {
      dom.window.close()
      for (const key of ['window', 'document', 'HTMLElement', 'Node', 'Event', 'MouseEvent']) {
        delete globals[key]
      }
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    cleanupDom?.()
    cleanupDom = undefined
  })

  it('renders the version check row and updates badge after checking GitHub Releases', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ tag_name: `v${PLUGIN_VERSION}`, html_url: RELEASE_PAGE_URL }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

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

      expect(container.textContent).toContain('版本检测与快捷更新')
      expect(container.textContent).toContain('GitHub Releases · fsk2142/dsh-safe-delete')
      expect(document.querySelectorAll('style[data-plugin="dsh-safe-delete"][data-plugin-css="dsh-safe-delete/page.css"]')).toHaveLength(1)

      const checkBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '检查更新')
      expect(checkBtn).toBeDefined()
      await act(async () => {
        checkBtn!.click()
        await Promise.resolve()
      })

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(container.textContent).toContain(`✓ v${PLUGIN_VERSION} 已是最新`)
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  })

  it('aligns package.json metadata with dsh-theme-netease-red conventions', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      private?: boolean
      keywords?: string[]
      publishConfig?: { access?: string }
      exports?: Record<string, unknown>
      dsh?: {
        icon?: string
        client?: { immediately?: boolean }
        compatibility?: { dsh?: string; dshReleases?: Record<string, string> }
      }
    }
    expect(pkg.private).toBeUndefined()
    expect(pkg.publishConfig).toEqual({ access: 'public' })
    expect(pkg.keywords).toEqual(expect.arrayContaining(['deepseek-harness', 'dsh', 'dsh-plugin', 'cordis', 'safe-delete', 'recycle-bin']))
    expect(pkg.exports?.['./icon']).toBe('./icon.svg')
    expect(pkg.dsh?.icon).toBe('./icon.svg')
    expect(pkg.dsh?.client?.immediately).toBe(true)
    expect(pkg.dsh?.compatibility?.dsh).toBe('>=0.2.2-rc.1 || >=0.2.2-0 || >=0.2.3-0 || >=0.2.4-0 || >=0.3.0-0 || >=1.0.0-0')
    for (const ver of [
      '0.2.1-rc.2',
      '0.2.1-rc.3',
      '0.2.2-rc.1',
      '0.2.2-rc.2',
      '0.2.2-rc.3',
      '0.2.2-rc.4',
      '0.2.2-rc.5',
      '0.2.3-alpha.1',
      '0.2.3-alpha.2',
      '0.2.3-alpha.3',
    ]) {
      expect(pkg.dsh?.compatibility?.dshReleases?.[ver]).toBe('compatible')
    }
  })
})
