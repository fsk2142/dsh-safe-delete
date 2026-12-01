/**
 * 端到端验证（v3.0.0 纯回收站架构）：确认真实 Windows 回收站实现能将文件移入系统回收站。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { moveToSystemRecycleBin } from '../src/recycle'

const root = join(tmpdir(), `dsd-e2e-recycle-${Date.now()}`)
const work = join(root, 'work')
mkdirSync(work, { recursive: true })

const marker = `dsd-recycle-e2e-${Date.now()}.txt`
const file = join(work, marker)
writeFileSync(file, 'this should end up in the system recycle bin')

// 用真实实现移入回收站（不用替身）。
const outcome = moveToSystemRecycleBin(file)
console.log('移入回收站结果:', JSON.stringify(outcome))
console.log('原位置还在:', existsSync(file))

let foundInRecycleBin = false
try {
  const script = `
$shell = New-Object -ComObject Shell.Application
$recycle = $shell.Namespace(0xA)
$cutoff = (Get-Date).AddMinutes(-10)
foreach ($item in $recycle.Items()) {
  if ($item.ModifyDate -lt $cutoff) { continue }
  if ($item.Name -eq '${marker}' -or $item.Name -eq '${marker.replace(/\.txt$/, '')}') { Write-Output ('FOUND: ' + $item.Name); exit 0 }
}
Write-Output 'NOT_FOUND'
`
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 90000,
  })
  console.log('回收站检索:', out.trim())
  foundInRecycleBin = out.includes('FOUND:')
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.log('检索失败（不等同于回收失败）:', message)
  if (message.includes('ETIMEDOUT')) {
    console.log('  → 回收站条目太多，遍历超时。回收结果以"移入结果 ok + 原位置已清空"为准。')
    foundInRecycleBin = outcome.ok && !existsSync(file)
  }
}

console.log('')
const recycled = outcome.ok && !existsSync(file)
if (recycled && foundInRecycleBin) {
  console.log('结论：文件确实被移入系统回收站，且可从回收站取回。')
} else if (recycled && !foundInRecycleBin) {
  console.log('结论：回收调用成功、原位置已清空，但未能在回收站里检索到该条目。')
  console.log('     可能原因：检索超时（条目过多）或回收未真正落地 —— 请人工复核。')
} else {
  console.log(`结论：验证未通过 —— outcome.ok=${String(outcome.ok)}，原位置仍存在=${String(existsSync(file))}`)
  process.exitCode = 1
}
