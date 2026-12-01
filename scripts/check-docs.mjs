/**
 * 文档一致性检查（纯回收站架构）：核对 docs/REFERENCE.md 与源码配置、工具、CLI、斜杠命令一致。
 */
import { readFileSync } from 'node:fs'

const ref = readFileSync('docs/REFERENCE.md', 'utf8')
const configSrc = readFileSync('src/config.ts', 'utf8')
const toolsSrc = readFileSync('src/tools.ts', 'utf8')
const commandsSrc = readFileSync('src/commands.ts', 'utf8')
const cliSrc = readFileSync('bin/dsh-safe-delete.mjs', 'utf8')

const problems = []

function check(label, ok) {
  console.log(`${ok ? 'ok   ' : 'FAIL '} ${label}`)
  if (!ok) problems.push(label)
}

console.log('=== REFERENCE 配置表 vs 实现默认值 ===')
for (const [key, docVal, codeRe] of [
  ['confirmFileCount', '5000', /confirmFileCount:\s*z\.number\(\)\.default\(5000\)/],
  ['confirmBytes', '2147483648', /confirmBytes:\s*z\.number\(\)\.default\(2 \* GB\)/],
]) {
  check(`${key} (文档=${docVal})`, ref.includes(`\`${key}\``) && ref.includes(`\`${docVal}\``) && codeRe.test(configSrc))
}

console.log('\n=== schema 的 volatile 字段是否都在 REFERENCE 里 ===')
for (const m of configSrc.matchAll(/(\w+):[^\n]+\.volatile\(\)/g)) {
  const key = m[1]
  check(`volatile ${key}`, ref.includes(`\`${key}\``))
}

console.log('\n=== REFERENCE 提到的工具是否都存在 ===')
for (const name of ['safe_delete', 'safe_delete_status', 'safe_delete_check', 'safe_delete_journal']) {
  check(`tool ${name}`, ref.includes(`\`${name}\``) && toolsSrc.includes(`name: '${name}'`))
}

console.log('\n=== REFERENCE 的 CLI 命令是否都存在 ===')
for (const cmd of ['delete', 'status', 'check', 'journal']) {
  check(`cli ${cmd}`, ref.includes(`\`${cmd}`) && cliSrc.includes(`command === '${cmd}'`))
}

console.log('\n=== 斜杠命令的子命令是否都已实现 ===')
for (const sub of ['config', 'status']) {
  check(`slash ${sub}`, ref.includes(`/safe-delete ${sub}`) && commandsSrc.includes(`'${sub}'`))
}

console.log('\n=== safe_delete 的参数是否都在 REFERENCE 里 ===')
for (const param of ['path', 'paths', 'root', 'match', 'olderThan', 'exclude', 'preview', 'reason', 'force']) {
  check(`param ${param}`, ref.includes(`\`${param}\``) && toolsSrc.includes(`${param}: {`))
}

if (problems.length > 0) {
  console.error(`\n发现 ${problems.length} 处不一致。`)
  process.exit(1)
}
console.log('\n文档与实现一致。')
