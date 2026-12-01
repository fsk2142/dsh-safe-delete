/**
 * 跨模块共享的核心类型定义（纯回收站架构）。
 */

export type Classification = 'free' | 'confirm' | 'protected'

export interface DeleteIntent {
  kind: 'delete'
  recursive: boolean
  target: string | null
  confidence: 'identified' | 'unverifiable'
}

export type CommandVerdict = { destructive: false } | ({ destructive: true } & DeleteIntent)

export interface TargetDescription {
  exists: boolean
  isDirectory: boolean
  bytes: number
  fileCount: number
  topEntries: string[]
  truncated: boolean
  statsIncomplete?: boolean
  statsOmitted?: boolean
}

export type BoundedMeasure =
  | { kind: 'exact'; bytes: number }
  | { kind: 'over'; bytes: number }
  | { kind: 'incomplete'; reason: string }

export interface DeleteTargetSnapshot {
  target: string
  dev: number
  ino: number
  size: number
  mtimeMs: number
  ctimeMs: number
  mode: number
  isDirectory: boolean
  isSymbolicLink: boolean
  fileCount: number
  bytes: number
  statsChecked?: boolean
}

export interface DeleteExecutionSnapshot {
  destination?: 'recycle-bin' | 'safe-zone'
  retentionDays?: number
  crossVolumeCopy?: boolean
  confirmFileCount: number
  confirmBytes: number
  targets: DeleteTargetSnapshot[]
  pattern?: boolean
  root?: DeleteTargetSnapshot
  match?: string
  olderThan?: string
  exclude?: readonly string[]
  gateApproved: boolean
  recycleRiskApproved: boolean
}
