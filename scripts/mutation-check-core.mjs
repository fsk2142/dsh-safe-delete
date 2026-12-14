/**
 * 变异检验：故意改坏 delete-core 的关键判断，确认测试会红。
 *
 * 为什么必须做：新写的 13 个测试如果「无论代码怎么改都通过」，那它们只是装饰。
 * 这份脚本逐个破坏保护点，跑测试，再还原。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const TARGET = 'src/delete-core.ts'
const original = readFileSync(TARGET, 'utf8')

const mutations = [
  {
    label: '去掉盘符根检查',
    // v3 起同时校验目标与父目录的真实路径（防 `C:\..` 之类的绕行）。
    from: 'if (isDriveRoot(target) || isDriveRoot(realParentTarget)) {',
    to: 'if (false) {',
  },
  {
    label: '去掉安全区自身检查',
    /*
     * v3 的判定扩成六项（目标/父目录 × 配置路径/真实路径），六个条件是**互相
     * 兜底**的：只关掉其中一个，其余仍会拦住同一次删除，测试自然还是绿的。
     * 所以这里必须把整块条件一起短路，才能验证"这段逻辑有人看着"。
     */
    from: `  if (
    isInsideStateDir(target, stateDir) ||
    isInsideStateDir(stateDir, target) ||
    isInsideStateDir(realParentTarget, stateDir) ||
    isInsideStateDir(stateDir, realParentTarget) ||
    isInsideStateDir(realParentTarget, realStateDir) ||
    isInsideStateDir(realStateDir, realParentTarget)
  ) {`,
    to: '  if (false) {',
  },
  {
    label: '去掉存在性检查',
    // v3 起 lstat 改成 try/catch + `targetStat` 变量（为了区分 ENAMETOOLONG 之类的
    // 检查失败与真正的 not found），旧的单行早退锚点已不存在。
    from: 'if (targetStat === undefined) {',
    to: 'if (false) {',
  },
  {
    label: '去掉审批环节（危险路径直接放行）',
    // 锚点曾因重构漂移导致整条变异被 SKIP（第十五轮 N-s）：
    // 审批条件从 `gate.needsApproval` 扩成 `gate.needsApproval || risks.length > 0`，
    // 后来又随死变量 `risks` 一起收回成 `gate.needsApproval`。锚点必须跟着改，
    // 否则这条断言会静默失效。
    from: 'if (gate.needsApproval) {',
    to: 'if (false) {',
  },
  {
    label: '忽略审批结果（拒绝也继续删）',
    from: "if (outcome !== 'allowed-once') {",
    to: 'if (false) {',
  },
  {
    label: '去掉条目数阈值判断',
    from: 'if (countLimit > 0 && description.fileCount > countLimit) {',
    to: 'if (false) {',
  },
  {
    label: '去掉字节阈值判断',
    from: 'if (bytesLimit > 0 && description.bytes > bytesLimit) {',
    to: 'if (false) {',
  },
]

let caught = 0
let missed = 0
let skipped = 0

for (const m of mutations) {
  if (!original.includes(m.from)) {
    skipped += 1
    console.log(`SKIP  ${m.label}  —— 找不到锚点文本`)
    continue
  }
  const mutated = original.replace(m.from, m.to)
  writeFileSync(TARGET, mutated, 'utf8')
  let failed = false
  try {
    execFileSync('pnpm', ['exec', 'vitest', 'run', 'tests/delete-core.test.ts'], {
      stdio: 'pipe',
      encoding: 'utf8',
      timeout: 120_000,
      shell: process.platform === 'win32',
    })
  } catch {
    failed = true
  }
  writeFileSync(TARGET, original, 'utf8')

  if (failed) {
    caught += 1
    console.log(`ok    ${m.label}  —— 测试变红（有保护）`)
  } else {
    missed += 1
    console.log(`MISS  ${m.label}  —— 测试仍全绿（这段没被保护）`)
  }
}

writeFileSync(TARGET, original, 'utf8')
console.log(`\n抓到 ${caught} 个，漏掉 ${missed} 个，跳过 ${skipped} 个`)
process.exitCode = missed === 0 && skipped === 0 ? 0 : 1
