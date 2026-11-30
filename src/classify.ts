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
const PROTECTED_PROFILE_FILES = [
  'package.json',
  'cordis.patch.yml',
  'cordis.yml',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
] as const

/** 受保护的 home 级文件名。 */
const PROTECTED_HOME_FILES = ['cordis.patch.yml', 'settings.yaml'] as const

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
 * 路径规范化 + Windows/APFS 风格的大小写归一。
 *
 * 这是"两个路径是否指同一位置"的唯一正确实现。`store.ts` 与
 * `delete-core.ts` 都需要它（2026-11-01 审查 SD-06：它们此前各自用
 * 区分大小写的 `startsWith`，在 Windows 上能被大写路径绕过）。
 *
 * @param p 任意路径。
 * @returns 规范化后的绝对路径（Windows 与默认 APFS 语义下统一小写）。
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
function isUnder(child: string, parent: string): boolean {
  const c = normalize(child)
  const p = normalize(parent)
  if (c === p) return true
  /*
   * ## 盘根要去掉重复的分隔符（2026-11-01 审查 SD-23 时发现）
   *
   * `path.resolve('C:\\')` 是 `C:\`（**已带**尾分隔符）。直接拼
   * `p + path.sep` 得到 `C:\\`，于是 `C:\home-dir` 不以它开头 ——
   * 盘根被判成"不包含任何东西"。
   *
   * 实测：`isUnder('C:\home-dir', 'C:\')` 为 false，
   * 所以删整个 C 盘不会被判为包含安装目录/家目录。
   *
   * 现在先归一化尾分隔符再拼。
   */
  const prefix = /[\\/]$/.test(p) ? p : p + (p.includes('\\') ? '\\' : '/')
  return c.startsWith(prefix)
}

/**
 * 路径中是否含名为 `node_modules` 的目录段。
 */
function hasNodeModulesSegment(p: string): boolean {
  return normalize(p)
    .split(/[\\/]/)
    .includes('node_modules')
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
  if (isWindowsDeviceNamespace(target)) return undefined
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
  if (isWindowsDeviceNamespace(target)) return undefined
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
  if (isWindowsDeviceNamespace(absPath)) return 'protected'
  const windowsSyntax = process.platform === 'win32' || isWindowsPathSyntax(absPath)
  const target = normalize(windowsSyntax ? stripNtfsAds(stripWindowsPrefix(absPath)) : absPath)
  const home = normalize(env.home)
  const dshHome = normalize(env.dshHome ?? joinLike(env.home, '.dsh'))
  // 安全区可能被配置到任意位置（`stateDir`），所以由调用方显式告知，
  // 不能只按 `<dshHome>/.dsh-safe-delete` 猜 —— 猜错就等于让插件自己的状态目录
  // 暴露在写入/删除通道下。
  const safeZone = normalize(env.safeZoneDir ?? joinLike(env.dshHome ?? joinLike(env.home, '.dsh'), '.dsh-safe-delete'))

  // 1. 安全区自身：永不允许被删除；删除其祖先也会一并抹掉可恢复条目。
  if (isUnder(target, safeZone) || isUnder(safeZone, target)) return 'protected'

  /*
   * 2. 安装目录与 node_modules：**必须在临时目录豁免之前**。
   *
   * 原来的顺序是"临时目录 → 安装目录 → node_modules"，于是只要安装目录或
   * 某个 `node_modules` 恰好位于 `%TEMP%` 之下（便携安装、CI 容器、
   * `npm install` 到临时目录都很常见），就会被前面的豁免短路成 `free`，
   * 一次误删就能让 DSH 起不来。
   *
   * 保护规则优先于便利规则 —— 这个顺序没有取舍空间。
   */
  /*
   * ## 祖先也要保护（2026-11-01 审查 SD-23）
   *
   * 第一版只判断 `isUnder(target, installDir)` —— 即目标**在**安装目录里。
   * 但反过来同样危险：目标是安装目录的**祖先**时，移动它会把整个安装内容
   * 一起搬走。
   *
   * 隔离验证：`installDir = <workspace>/application/bin`，目标
   * `<workspace>/application` 被判为 `free` —— 而移动它会把 `bin/` 连同
   * DSH 一起搬走。
   */
  if (env.installDir !== undefined && env.installDir !== '') {
    if (isUnder(target, env.installDir)) return 'protected'
    // 反方向：目标包含安装目录 → 移动它等于移动安装内容。
    if (isUnder(env.installDir, target)) return 'protected'
  }
  /*
   * 安全区根同理：目标是 `dshHome` 的祖先时，移动它会连安全区一起搬走 ——
   * 那会让所有可恢复的条目一起消失。
   */
  if (isUnder(dshHome, target)) return 'protected'
  if (hasNodeModulesSegment(target)) return 'protected'

  // 3. 系统临时目录：豁免。
  //
  // Windows 上 `%TEMP%` 在 `C:\Users\<user>\AppData\Local\Temp`，也就是在家目录
  // 内部。它是"可丢弃"区域的语义，不是"用户的东西"；不豁免就会让每次删临时文件
  // 都弹卡。这一条仍然排在家目录 → confirm 之前。
  const tmp = normalize(env.tmpdir ?? os.tmpdir())
  if (isUnder(target, tmp)) return 'free'

  // 4. profile 下的清单类文件。
  const profilesRoot = joinLike(dshHome, 'profiles')
  if (isUnder(target, profilesRoot)) {
    const api = pathApiFor(target)
    const base = api.basename(target)
    const parent = api.basename(api.dirname(target))
    // `<dshHome>/profiles/<name>/<file>` 或更深层同名的清单文件都不许删。
    if ((PROTECTED_PROFILE_FILES as readonly string[]).includes(base)) {
      return 'protected'
    }
    // profile 根目录本身（`<dshHome>/profiles/<name>`）算 confirm：它是插件源码的家，
    // 删它需要人点头，但不至于像清单文件那样「一改就起不来」。
    if (parent === 'profiles') return 'confirm'
  }

  // 6. home 级清单/设置。
  if (isUnder(target, dshHome)) {
    const base = pathApiFor(target).basename(target)
    if ((PROTECTED_HOME_FILES as readonly string[]).includes(base)) return 'protected'
    // `<dshHome>` 下的其他内容（sessions / storages / 插件数据）视为 confirm。
    return 'confirm'
  }

  // 7. 家目录下其余内容。
  if (isUnder(target, home)) return 'confirm'

  // 8. 其余：自由。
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
