/**
 * 把绝对路径分成三级：`free` / `confirm` / `protected`。
 *
 * 纯函数，不碰文件系统。分级决定两件事：要不要弹审批卡，以及是否允许走安全删除。
 *
 * 两条必须守住的正确性约束（都在测试里钉死）：
 *   1. 判定前先规范化 —— `C:\Work\..\Users\alice\...` 必须被认成家目录下的路径，
 *      否则保护规则可以被写法绕开。
 *   2. 包含关系必须按分隔符边界判断 —— `C:\Users\alice2` 不在 `C:\Users\alice` 内。
 */

import os from 'node:os'
import path from 'node:path'
import { realpathSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'

import type { Classification } from './types'

/** 分类所需的路径事实。 */
export interface ClassifyEnv {
  /** 用户主目录（`os.homedir()`）。 */
  home: string
  /** 当前会话工作目录。 */
  workdir: string
  /** DSH 安装目录；提供时其下所有内容受保护。 */
  installDir?: string
  /** DSH_HOME；默认 `<home>/.dsh`。 */
  dshHome?: string
  /**
   * 系统临时目录。默认取 `os.tmpdir()`。
   *
   * 必须单独豁免：Windows 上 `%TEMP%` 位于 `C:\Users\<user>\AppData\Local\Temp`，
   * 也就是**在家目录里面**。若不豁免，删任何一个临时文件都会弹审批卡 ——
   * 真实使用中这正是被抱怨的那类打扰。
   */
  tmpdir?: string
  /**
   * 安全区状态目录的实际位置。
   *
   * 默认按 `<dshHome>/.dsh-safe-delete` 推导，但 `stateDir` 是可配置的 ——
   * 配到别处时若不显式告知，安全区自身就会失去保护。
   */
  safeZoneDir?: string
}

/** profile 目录下受保护的清单文件名。 */
const PROTECTED_PROFILE_FILES: ReadonlySet<string> = new Set([
  'package.json',
  'cordis.patch.yml',
  'cordis.yml',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
])

/** 受保护的 home 级文件名。 */
const PROTECTED_HOME_FILES: ReadonlySet<string> = new Set(['cordis.patch.yml', 'settings.yaml'])

/** 零分配检测路径段中是否包含 node_modules。 */
const NODE_MODULES_SEGMENT_RE = /(?:^|[\\/])node_modules(?:[\\/]|$)/i

/** 路径是否使用 Windows 语法（驱动器、UNC、NT 扩展前缀或 Win32 设备命名空间）。 */
function isWindowsPathSyntax(p: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(p) ||
    p.startsWith('\\\\') ||
    p.startsWith('\\??\\') ||
    /^\/\/[?.]\//.test(p)
  )
}

/**
 * 是否为无法安全映射到普通盘符或 UNC 的 Windows 设备/卷命名空间路径
 * （例如 \\?\Volume{...}、\\?\GLOBALROOT\...、\Device\...、//?/Volume{...}）。
 * 这类路径可能指向任意受保护目录或状态目录，必须 fail-closed。
 */
export function isWindowsDeviceNamespace(p: string): boolean {
  const normalized = p.replace(/\//g, '\\')
  if (/^\\device\\/i.test(normalized)) return true
  const prefixMatch = /^(?:\\\\[?.]|\\\?\?)\\(.*)$/.exec(normalized)
  if (prefixMatch === null) return false
  const rest = prefixMatch[1] ?? ''
  if (/^[A-Za-z]:(?:\\|$)/.test(rest)) return false
  if (/^unc\\/i.test(rest)) return false
  return true
}

/** 去掉 Windows 扩展/设备前缀；扩展 UNC 转回普通 UNC。 */
function stripWindowsPrefix(p: string): string {
  const lead = p.replace(/^\/\//, '\\\\').replace(/^(\\\\[?.])\//, '$1\\')
  if (lead.slice(0, 8).toLowerCase() === '\\\\?\\unc\\') return `\\\\${lead.slice(8)}`
  if (lead.slice(0, 8).toLowerCase() === '\\\\.\\unc\\') return `\\\\${lead.slice(8)}`
  if (lead.startsWith('\\\\?\\') || lead.startsWith('\\\\.\\') || lead.startsWith('\\??\\')) {
    return lead.slice(4)
  }
  return p
}

/** Windows 会忽略每个路径段末尾的点和空格。 */
function trimWindowsSegments(p: string): string {
  return p.replace(/[ .]+(?=[\\/]|$)/g, '').replace(/[\\/]{2,}/g, (match) =>
    match.startsWith('\\\\') ? '\\\\' : path.win32.sep,
  )
}

/** ADS 属于其基础文件；分级时必须保护 `file:stream` 与 `file::$DATA` 的 `file`。 */
function stripNtfsAds(p: string): string {
  const root = path.win32.parse(p).root
  const rest = p.slice(root.length)
  const colon = rest.indexOf(':')
  return colon === -1 ? p : root + rest.slice(0, colon)
}

/** 按路径形态选择 path API，避免在 Linux 上误用 Windows 分隔符（或反之）。 */
function pathApiFor(p: string): typeof path.win32 {
  return process.platform === 'win32' || isWindowsPathSyntax(p) ? path.win32 : path.posix
}

/** 用与给定路径一致的语法拼接子路径。 */
function joinLike(parent: string, child: string): string {
  return pathApiFor(parent).join(parent, child)
}

/**
 * 路径规范化与大小写归一（Windows / APFS 语义统一小写，供全项目路径边界比较复用）。
 */
export function normalize(p: string): string {
  const windowsSyntax = process.platform === 'win32' || isWindowsPathSyntax(p)
  const input = windowsSyntax ? stripWindowsPrefix(p) : p
  const api = pathApiFor(input)
  let resolved = api.resolve(input)
  if (windowsSyntax) resolved = trimWindowsSegments(resolved)
  return windowsSyntax || process.platform === 'darwin' ? resolved.toLowerCase() : resolved
}

/**
 * 解析写入目标的真实路径；目标尚不存在时，解析最近已存在祖先并补回缺失后缀。
 *
 * `index.ts` 的写保护必须在分类前调用它，否则 `alias/package.json` 会绕过
 * 指向 profile 的 symlink/junction。只有 `ENOENT`/`ENOTDIR` 才向上回溯；
 * 权限等错误继续抛出，让调用方 fail-closed。
 */
export async function realpathWithExistingAncestor(target: string): Promise<string> {
  if (target.includes('\0') || isWindowsDeviceNamespace(target)) {
    throw new Error('refusing to resolve invalid or device-namespace path')
  }
  const api = pathApiFor(target)
  let current = api.resolve(target)
  const missing: string[] = []

  while (true) {
    try {
      const resolved = await realpath(current)
      return missing.length === 0 ? resolved : api.join(resolved, ...missing)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      let link: Awaited<ReturnType<typeof lstat>> | undefined
      try {
        link = await lstat(current)
      } catch (statError) {
        const statCode = (statError as NodeJS.ErrnoException).code
        if (statCode !== 'ENOENT' && statCode !== 'ENOTDIR') throw statError
      }
      if (link?.isSymbolicLink() === true) throw error
      const parent = api.dirname(current)
      if (parent === current) throw error
      missing.unshift(api.basename(current))
      current = parent
    }
  }
}

/**
 * `child` 是否在 `parent` 之内（含相等）。
 *
 * 按分隔符边界判断，避免 `C:\Users\alice2` 被误认为在 `C:\Users\alice` 下。
 */
function isUnderNormalized(c: string, p: string): boolean {
  if (c === p) return true
  const last = p.charCodeAt(p.length - 1)
  // 盘根路径本身已带尾分隔符（如 `C:\`），避免拼出重复分隔符导致 `startsWith` 失配。
  const prefix = last === 47 || last === 92 ? p : p + (p.includes('\\') ? '\\' : '/')
  return c.startsWith(prefix)
}

interface NormalizedClassifyEnv {
  home: string
  dshHome: string
  safeZone: string
  installDir: string | undefined
  tmp: string
  profilesRoot: string
}

const normalizedEnvCache = new WeakMap<ClassifyEnv, NormalizedClassifyEnv>()

function normalizeEnv(env: ClassifyEnv): NormalizedClassifyEnv {
  const cached = normalizedEnvCache.get(env)
  if (cached !== undefined) return cached
  const rawDshHome = env.dshHome ?? joinLike(env.home, '.dsh')
  const dshHome = normalize(rawDshHome)
  const entry: NormalizedClassifyEnv = {
    home: normalize(env.home),
    dshHome,
    safeZone: normalize(env.safeZoneDir ?? joinLike(rawDshHome, '.dsh-safe-delete')),
    installDir: env.installDir !== undefined && env.installDir !== '' ? normalize(env.installDir) : undefined,
    tmp: normalize(env.tmpdir ?? os.tmpdir()),
    profilesRoot: normalize(joinLike(dshHome, 'profiles')),
  }
  normalizedEnvCache.set(env, entry)
  return entry
}

const CLASSIFICATION_RANK: Record<Classification, number> = {
  free: 0,
  confirm: 1,
  protected: 2,
}

/** 取两个路径分级中更严格的一档（protected > confirm > free）。 */
export function strictestClassification(a: Classification, b: Classification): Classification {
  return CLASSIFICATION_RANK[a] >= CLASSIFICATION_RANK[b] ? a : b
}

/**
 * 同步解析目标**父目录**的真实路径并拼回末段名，不跟随叶节点自身 symlink。
 *
 * 删除一个指向受保护文件的叶节点 symlink 只会取消链接本身；但通过指向受保护目录的
 * 父目录 symlink（如 `alias-dsh/settings.yaml`）删除子项会真正删掉受保护目标。
 * 遇到不存在的祖先时向上回溯；其它错误静默回退为 `resolve` 结果。
 */
export function resolveParentRealpathSync(
  target: string,
  realpathFn: (p: string) => string = realpathSync,
): string | undefined {
  if (target.includes('\0') || isWindowsDeviceNamespace(target)) return undefined
  const api = pathApiFor(target)
  const resolved = api.resolve(target)
  const parent = api.dirname(resolved)
  if (parent === resolved) return resolved
  const base = api.basename(resolved)
  let current = parent
  const missing: string[] = []
  while (true) {
    try {
      const real = realpathFn(current)
      return missing.length === 0 ? api.join(real, base) : api.join(real, ...missing, base)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // 非 ENOENT/ENOTDIR（如 EPERM/EACCES/ELOOP）必须 fail-closed，返回 undefined 由调用方按受保护/拒绝处理。
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
      const nextParent = api.dirname(current)
      if (nextParent === current) return resolved
      missing.unshift(api.basename(current))
      current = nextParent
    }
  }
}

/**
 * 同步解析路径自身（或最近已存在祖先）的真实路径，用于目录根与状态目录比较。
 * 遇到非 ENOENT/ENOTDIR 错误时返回 undefined（fail-closed）。
 */
export function resolveExistingRealpathSync(
  target: string,
  realpathFn: (p: string) => string = realpathSync,
): string | undefined {
  if (target.includes('\0') || isWindowsDeviceNamespace(target)) return undefined
  const api = pathApiFor(target)
  let current = api.resolve(target)
  const missing: string[] = []
  while (true) {
    try {
      const real = realpathFn(current)
      return missing.length === 0 ? real : api.join(real, ...missing)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
      const nextParent = api.dirname(current)
      if (nextParent === current) return api.resolve(target)
      missing.unshift(api.basename(current))
      current = nextParent
    }
  }
}

/**
 * 判断一个路径的分级。
 *
 * @param absPath 待判定路径（会被规范化）。
 * @param env 分类事实。
 */
export function classifyPath(absPath: string, env: ClassifyEnv): Classification {
  if (absPath.includes('\0') || isWindowsDeviceNamespace(absPath)) return 'protected'
  const windowsSyntax = process.platform === 'win32' || isWindowsPathSyntax(absPath)
  const target = normalize(windowsSyntax ? stripNtfsAds(stripWindowsPrefix(absPath)) : absPath)
  const { home, dshHome, safeZone, installDir, tmp, profilesRoot } = normalizeEnv(env)

  // 1. 安全区自身：永不允许被删除；删除其祖先也会一并抹掉可恢复条目。
  if (isUnderNormalized(target, safeZone) || isUnderNormalized(safeZone, target)) return 'protected'

  // 2. 安装目录、`dshHome` 祖先与 `node_modules` 必须在临时目录豁免之前判定；
  // 含安装目录或 `dshHome` 的祖先路径一并归入 `protected`，避免整目录搬移破坏运行环境。
  if (installDir !== undefined) {
    if (isUnderNormalized(target, installDir) || isUnderNormalized(installDir, target)) return 'protected'
  }
  if (isUnderNormalized(dshHome, target)) return 'protected'
  if (NODE_MODULES_SEGMENT_RE.test(target)) return 'protected'

  // 3. profile 下的清单类文件（必须在临时目录豁免之前，避免便携/沙箱 DSH_HOME 落入 tmpdir 时降级为 free）。
  if (isUnderNormalized(target, profilesRoot)) {
    const api = pathApiFor(target)
    const base = api.basename(target)
    const parent = api.basename(api.dirname(target))
    if (PROTECTED_PROFILE_FILES.has(base)) {
      return 'protected'
    }
    if (parent === 'profiles') return 'confirm'
  }

  // 4. home 级清单/设置（同样优先于临时目录豁免）。
  if (isUnderNormalized(target, dshHome)) {
    const base = pathApiFor(target).basename(target)
    if (PROTECTED_HOME_FILES.has(base)) return 'protected'
    return 'confirm'
  }

  // 5. 系统临时目录：豁免。
  if (isUnderNormalized(target, tmp)) return 'free'

  // 6. 家目录下其余内容。
  if (isUnderNormalized(target, home)) return 'confirm'

  // 7. 其余：自由。
  return 'free'
}

/**
 * 该分级是否需要在界面里获得用户授权。
 *
 * 用户已明确：只有危险路径弹卡，普通工作区文件直接进安全区不打扰。
 */
export function requiresApproval(classification: Classification): boolean {
  return classification === 'confirm' || classification === 'protected'
}
