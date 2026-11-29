/*
 * 一把跑完全部门禁。
 *
 * ## 为什么要这个脚本（2026-11-04 第 24 次审查 R24-5/6/7）
 *
 * 那三条 P3 的根因是同一个：`verify-interception.ts`、
 * `verify-settings-contract.mjs`、`mutation-check-core.mjs` **不在任何 gate 里**。
 * 于是重构一改代码，它们就静默失效——而提交信息仍写着「full gate clean」。
 *
 * 变异检查尤其危险：锚点漂移会让它**静默 SKIP**，报告出「5 抓 0 漏」
 * 这种看起来完美的结果，实际已失去覆盖。
 *
 * 这个脚本把全部检查串起来，任何一项红就非零退出。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'

const checks = [
  { name: 'typecheck', cmd: 'pnpm', args: ['typecheck'] },
  { name: '测试', cmd: 'pnpm', args: ['test'] },
  { name: '构建', cmd: 'pnpm', args: ['build'] },
  { name: '隐私审计', cmd: 'node', args: ['scripts/privacy-audit.mjs'] },
  { name: '文档一致', cmd: 'node', args: ['scripts/check-docs.mjs'] },
  { name: '死代码', cmd: 'node', args: ['scripts/find-dead-code.mjs', '.'] },
  { name: '拦截链', cmd: 'pnpm', args: ['exec', 'tsx', 'scripts/verify-interception.ts'] },
  { name: '设置契约', cmd: 'node', args: ['scripts/verify-settings-contract.mjs'] },
  { name: '变异检查', cmd: 'node', args: ['scripts/mutation-check-core.mjs'] },
  { name: '对抗探针', cmd: 'pnpm', args: ['exec', 'tsx', 'scripts/adversarial-probe.ts'] },
  { name: '误伤探针', cmd: 'pnpm', args: ['exec', 'tsx', 'scripts/false-positive-probe.ts'] },
  { name: '客户端渲染', cmd: 'node', args: ['scripts/verify-client-render.mjs'] },
  {
    name: '回收站端到端（Windows）',
    cmd: 'pnpm',
    args: ['exec', 'tsx', 'scripts/verify-recycle-e2e.ts'],
    platforms: ['win32'],
  },
]

/*
 * ## 结果必须与提交 SHA 一起留下（2026-11-05 第二轮复审 R06）
 *
 * 提交说明里写「gate 12/12 通过」是一句**无法核实**的断言：读的人不知道
 * 它对应哪个 SHA、哪台机器、什么时候。复审报告因此只能把它当作"待验证"。
 *
 * 这里把 SHA、时间、平台与逐项结果写进 `gate-report.json`：
 *
 * - 它由**脚本自己**生成，不是人写的总结；
 * - 它可以被 CI 归档、被下一个审阅者直接读；
 * - 它明确记录 `dirty`（工作区是否有未提交改动）—— 一次跑在脏工作区上的
 *   gate 不能代表那个 SHA。
 *
 * 文件不提交（见 .gitignore），因为它是**每次运行的产物**，不是源码。
 */
const reportPath = 'gate-report.json'
const runId = randomUUID()
try {
  // 先删旧报告，避免检查失败/进程中断时把上一轮的成功产物误当成本次结果。
  rmSync(reportPath, { force: true })
} catch (error) {
  console.error(`无法清理旧 ${reportPath}：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

/**
 * 取一个 git 值，失败时返回空串（gate 不能因为 git 不可用而崩）。
 *
 * @param {string[]} args git 参数。
 * @returns {string} 输出（已 trim）。
 */
function gitValue(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

const results = []
for (const check of checks) {
  process.stdout.write(`\n=== ${check.name} ===\n`)
  if (check.platforms !== undefined && !check.platforms.includes(process.platform)) {
    const reason = `仅支持 ${check.platforms.join(' / ')}；当前平台为 ${process.platform}，未运行平台专属探针。`
    results.push({ name: check.name, ok: true, skipped: true, reason })
    process.stdout.write(`  - SKIP ${reason}\n`)
    continue
  }
  const run = spawnSync(check.cmd, check.args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  const ok = run.status === 0
  results.push({ name: check.name, ok })
  if (!ok) {
    /*
     * 不提前退出：一次跑完能看清有几处红，比逐条重跑快。
     */
    process.stdout.write(`  ✗ ${check.name} 失败\n`)
  }
}

const failed = results.filter((r) => !r.ok)
process.stdout.write('\n==================== gate 汇总 ====================\n')
for (const r of results) {
  process.stdout.write(`  ${r.skipped === true ? '- SKIP' : r.ok ? '✓' : '✗'} ${r.name}`)
  if (r.skipped === true) process.stdout.write(` — ${r.reason}`)
  process.stdout.write('\n')
}

/*
 * 把结果写进 gate-report.json，与本次 runId / SHA / 时间 / 平台 / 脏标记绑定。
 * 写完后必须重新读取并校验；缺失、陈旧、脏报告或失败报告都让 gate 失败。
 */
const report = {
  runId,
  sha: gitValue(['rev-parse', 'HEAD']),
  branch: gitValue(['rev-parse', '--abbrev-ref', 'HEAD']),
  dirty: gitValue(['status', '--porcelain']) !== '',
  at: new Date().toISOString(),
  platform: process.platform,
  node: process.version,
  checks: results.map((r) => ({ ...r })),
  ok: failed.length === 0,
}
try {
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
} catch (error) {
  process.stdout.write(`\n${reportPath} 写入失败：${error instanceof Error ? error.message : String(error)}\n`)
}

const reportProblems = []
let checkedReport
try {
  checkedReport = JSON.parse(readFileSync(reportPath, 'utf8'))
} catch (error) {
  reportProblems.push(`报告缺失或无法解析：${error instanceof Error ? error.message : String(error)}`)
}
if (checkedReport !== undefined) {
  const expectedSha = gitValue(['rev-parse', 'HEAD'])
  if (expectedSha === '') reportProblems.push('无法读取当前 Git SHA')
  else if (checkedReport.sha !== expectedSha) reportProblems.push('SHA 与当前 HEAD 不一致')
  if (checkedReport.platform !== process.platform) reportProblems.push('平台与当前进程不一致')
  if (checkedReport.dirty !== false) reportProblems.push('工作区不干净')
  if (checkedReport.ok !== true) reportProblems.push('报告 ok 不是 true')
  if (checkedReport.runId !== runId) reportProblems.push('不是本次 gate 运行的新报告')
  if (!Array.isArray(checkedReport.checks) || checkedReport.checks.length !== checks.length) {
    reportProblems.push('检查项列表缺失或不完整')
  }
}

if (reportProblems.length > 0) {
  process.stderr.write(`\n${reportPath} 校验失败：${reportProblems.join('；')}\n`)
} else {
  process.stdout.write(
    `\n结果已写入 ${reportPath}（sha=${report.sha.slice(0, 12) || 'unknown'}${report.dirty ? ', 工作区有未提交改动' : ''}）\n`,
  )
}

if (failed.length > 0) {
  process.stdout.write(`\n${failed.length} 项失败：${failed.map((f) => f.name).join('、')}\n`)
}
if (failed.length > 0 || reportProblems.length > 0) process.exit(1)
process.stdout.write('\n全部通过。\n')
