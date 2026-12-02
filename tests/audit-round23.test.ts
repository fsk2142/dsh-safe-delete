import { describe, expect, it } from 'vitest'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { classifyPath, type ClassifyEnv } from '../src/classify'
import { scratchDir } from './support/tmpdir'

/**
 * P2-03：TEMP 豁免排在安装目录与 node_modules 保护之前。
 *
 * 同批报告里的 P2-06（斜杠入口漏传 crossVolumeCopy）与 P2-07（CLI 写死保留期）
 * 随 v3.0.0 移除安全区一并失效，对应用例已删除。
 */
describe('P2-03: protection wins over the temp-dir exemption', () => {
  /**
   * 造一个"安装目录位于 TEMP 之下"的环境。
   *
   * @returns 分类器环境与路径。
   */
  function tempEnv(): { env: ClassifyEnv; tmpRoot: string; installDir: string } {
    const root = scratchDir('dsd-p203-')
    const tmpRoot = join(root, 'temp')
    const installDir = join(tmpRoot, 'DeepSeek Harness')
    const home = join(root, 'home')
    mkdirSync(installDir, { recursive: true })
    mkdirSync(home, { recursive: true })
    return {
      env: { home, workdir: root, tmpdir: tmpRoot, installDir, dshHome: join(home, '.dsh') },
      tmpRoot,
      installDir,
    }
  }

  it('classifies an install dir under TEMP as protected, not free', () => {
    const { env, installDir } = tempEnv()
    const result = classifyPath(join(installDir, 'resources', 'app.asar'), env)
    expect(result, '安装目录即使在 TEMP 下也必须是 protected').toBe('protected')
  })

  it('classifies a node_modules under TEMP as protected, not free', () => {
    const { env, tmpRoot } = tempEnv()
    const result = classifyPath(join(tmpRoot, 'someproj', 'node_modules', 'pkg', 'index.js'), env)
    expect(result, 'TEMP 下的 node_modules 也必须是 protected').toBe('protected')
  })

  it('still treats an ordinary file in TEMP as free', () => {
    // 防过度收紧：普通临时文件仍应免确认，否则每删一个都弹卡。
    const { env, tmpRoot } = tempEnv()
    const result = classifyPath(join(tmpRoot, 'scratch-abc', 'build.log'), env)
    expect(result, '普通临时文件仍应是 free').toBe('free')
  })
})
