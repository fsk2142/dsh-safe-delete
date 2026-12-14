/**
 * 插件配置 Schema（纯回收站模式）。
 */
import z from '@deepseek-ai/schemastery'

const GB = 1024 * 1024 * 1024

export const Config = z.object({
  /** 审计日志存放目录；空串表示默认 `~/.dsh/.dsh-safe-delete`。 */
  stateDir: z.string().default(''),
  /** 单次删除条目数超过此值时弹窗确认；0 表示关闭。 */
  confirmFileCount: z.number().default(5000).volatile(),
  /** 单次删除总大小超过此值时弹窗确认；0 表示关闭。 */
  confirmBytes: z.number().default(2 * GB).volatile(),
  /** 是否拦截裸 shell / run_code / terminal_send 中的删除命令。 */
  blockShellDeletes: z.boolean().default(true),
  /** 是否拦截对 DSH 启动关键文件的写入。 */
  blockProtectedWrites: z.boolean().default(true),
})

export type SafeDeleteConfig = ReturnType<typeof Config>

function isVolatileReference(value: unknown): value is { get(): unknown } {
  return value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function'
}

export function unwrapConfig(config: SafeDeleteConfig): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) {
    result[key] = isVolatileReference(value) ? value.get() : value
  }
  return result
}
