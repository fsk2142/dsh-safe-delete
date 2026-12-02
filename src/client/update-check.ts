/**
 * 插件版本常量与 GitHub Releases 更新检查（纯函数 + 安全降级）。
 */

declare const __DSH_SAFE_DELETE_VERSION__: string | undefined

export const PLUGIN_VERSION: string =
  typeof __DSH_SAFE_DELETE_VERSION__ === 'string' && __DSH_SAFE_DELETE_VERSION__ !== ''
    ? __DSH_SAFE_DELETE_VERSION__
    : '3.1.0'

export const GITHUB_REPO = 'fsk2142/dsh-safe-delete'
export const RELEASE_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`
export const RELEASE_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases/latest`

export interface SemverParts {
  major: number
  minor: number
  patch: number
  pre: Array<number | string>
}

export interface UpdateCheckResult {
  status: 'latest' | 'update' | 'error'
  currentVersion: string
  latestVersion?: string
  hasUpdate: boolean
  releaseUrl: string
  error?: string
}

export interface CheckUpdateOptions {
  currentVersion?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/** 解析标准 SemVer 2.0.0 版本号（支持 prerelease 段与可选 `v` 前缀）。 */
export function parseSemver(version: string): SemverParts | null {
  const cleaned = String(version ?? '')
    .trim()
    .replace(/^v/i, '')
    .split('+')[0] ?? ''
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned)
  if (match === null) return null
  const pre =
    match[4] !== undefined && match[4] !== ''
      ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
      : []
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre,
  }
}

/** 判断 `latest` 是否严格高于 `current`（遵循 SemVer 2.0.0 优先级规则）。 */
export function isNewerVersion(latest: string, current: string): boolean {
  const a = parseSemver(latest)
  const b = parseSemver(current)
  if (a === null || b === null) return false
  if (a.major !== b.major) return a.major > b.major
  if (a.minor !== b.minor) return a.minor > b.minor
  if (a.patch !== b.patch) return a.patch > b.patch
  if (a.pre.length === 0 && b.pre.length === 0) return false
  if (a.pre.length === 0) return true
  if (b.pre.length === 0) return false
  const len = Math.max(a.pre.length, b.pre.length)
  for (let i = 0; i < len; i += 1) {
    const ai = a.pre[i]
    const bi = b.pre[i]
    if (ai === undefined) return false
    if (bi === undefined) return true
    if (ai === bi) continue
    const aNum = typeof ai === 'number'
    const bNum = typeof bi === 'number'
    if (aNum && bNum) return ai > bi
    if (aNum !== bNum) return !aNum
    return String(ai) > String(bi)
  }
  return false
}

function pickReleaseUrl(payload: Record<string, unknown>): string {
  const assets = payload['assets']
  if (Array.isArray(assets)) {
    for (const item of assets) {
      if (item === null || typeof item !== 'object') continue
      const url = (item as Record<string, unknown>)['browser_download_url']
      if (typeof url === 'string' && /^https:\/\/github\.com\//i.test(url) && /\.tgz$/i.test(url)) {
        return url
      }
    }
  }
  const htmlUrl = payload['html_url']
  if (typeof htmlUrl === 'string' && /^https:\/\/github\.com\//i.test(htmlUrl)) {
    return htmlUrl
  }
  return RELEASE_PAGE_URL
}

/**
 * 查询 GitHub Releases 最新版本。
 *
 * 在无 `fetch` 环境、超时、非 2xx 响应或 JSON 异常时安全降级返回 `status: 'error'`，绝不抛错。
 */
export async function checkLatestRelease(options: CheckUpdateOptions = {}): Promise<UpdateCheckResult> {
  const currentVersion = options.currentVersion ?? PLUGIN_VERSION
  const fetchFn = options.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined)
  if (fetchFn === undefined) {
    return {
      status: 'error',
      currentVersion,
      hasUpdate: false,
      releaseUrl: RELEASE_PAGE_URL,
      error: 'fetch unavailable',
    }
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : undefined
  const timeoutMs = options.timeoutMs ?? 8000
  const timer =
    controller !== undefined && timeoutMs > 0
      ? setTimeout(() => {
          controller.abort()
        }, timeoutMs)
      : undefined

  try {
    const response = await fetchFn(RELEASE_API_URL, {
      headers: {
        accept: 'application/vnd.github+json',
      },
      ...(controller === undefined ? {} : { signal: controller.signal }),
    })
    if (!response.ok) {
      return {
        status: 'error',
        currentVersion,
        hasUpdate: false,
        releaseUrl: RELEASE_PAGE_URL,
        error: `HTTP ${response.status}`,
      }
    }
    const raw = (await response.json()) as unknown
    if (raw === null || typeof raw !== 'object') {
      return {
        status: 'error',
        currentVersion,
        hasUpdate: false,
        releaseUrl: RELEASE_PAGE_URL,
        error: 'invalid release payload',
      }
    }
    const record = raw as Record<string, unknown>
    const tag = typeof record['tag_name'] === 'string' ? record['tag_name'].trim().replace(/^v/i, '') : ''
    if (tag === '' || parseSemver(tag) === null) {
      return {
        status: 'error',
        currentVersion,
        hasUpdate: false,
        releaseUrl: RELEASE_PAGE_URL,
        error: 'invalid release tag',
      }
    }
    const hasUpdate = isNewerVersion(tag, currentVersion)
    return {
      status: hasUpdate ? 'update' : 'latest',
      currentVersion,
      latestVersion: tag,
      hasUpdate,
      releaseUrl: pickReleaseUrl(record),
    }
  } catch (error) {
    return {
      status: 'error',
      currentVersion,
      hasUpdate: false,
      releaseUrl: RELEASE_PAGE_URL,
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
