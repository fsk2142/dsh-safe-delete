/**
 * v2.3.9 二轮红队复审回归测试（Batch A）：
 *   1. 父目录 symlink 绕过 classifyPath / hardRefusal；
 *   2. 引号外反斜杠转义引号（\' / \"）破坏 shell 词法；
 *   3. isContainerDeleteOnly 短路绕过 + OPAQUE_EXECUTION；
 *   4. rsync -e / 命令替换与 find.exe -exec 绕过；
 *   5. Windows \\.\ / //?/ / //./ 前缀与设备/卷命名空间 fail-closed；
 *   6. realpath 抛 EPERM 时 fail-closed；
 *   7. isReadOnlyExpression 多字面量夹带代码、env -i / command / find -d""elete 降级；
 *   8. env -S / env --split-string 递归解包；
 *   9. matchInTree 平台一致的反斜杠处理；
 *  10. deletePath 快照审批失败文案（第三个参数）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { classifyPath, resolveParentRealpathSync } from '../src/classify'
import { parseCommand } from '../src/command'
import { decideGate, deletePath, hardRefusal } from '../src/delete-core'
import { matchInTree } from '../src/match'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('v2.3.9 red-team regression: command parsing', () => {
  it('blocks unquoted backslash-escaped quotes used to hide command substitution or chained deletes', () => {
    const a = parseCommand(`echo \\'$(rm -rf /tmp/pwn)\\'`)
    expect(a.destructive).toBe(true)

    const b = parseCommand(`echo \\'; rm -rf /tmp/pwn`)
    expect(b.destructive).toBe(true)

    const c = parseCommand(`echo \\"; rm -rf /tmp/pwn`)
    expect(c.destructive).toBe(true)
  })

  it('does not let m.delete(0) short-circuit opaque execution or comma-chained fs deletion', () => {
    const a = parseCommand('powershell -EncodedCommand ZQBjAGgAbwAgADEA m.delete(0)')
    expect(a.destructive).toBe(true)

    const b = parseCommand(`node -e 'm.delete(0), require("fs")["rmSync"]("/tmp/pwn")'`)
    expect(b.destructive).toBe(true)

    // 合法的独立内存容器调用仍然放行。
    const ok = parseCommand(`node -e 'const m=new Map(); m.delete("k")'`)
    expect(ok.destructive).toBe(false)
  })

  it('blocks rsync -e / --rsh / --rsync-path / command substitution and find.exe -exec', () => {
    expect(parseCommand('rsync -e "rm -rf /tmp/pwn" a b').destructive).toBe(true)
    expect(parseCommand('rsync --rsh="rm -rf /tmp/pwn" a b').destructive).toBe(true)
    expect(parseCommand('rsync --rsync-path="rm -rf /tmp/pwn" a b').destructive).toBe(true)
    expect(parseCommand('rsync -a $(git clean -fdx) dst/').destructive).toBe(true)
    expect(parseCommand(`find.exe /tmp/pwn -exec sh -c 'r""m -rf /tmp/pwn' \\;`).destructive).toBe(true)

    // 纯复制 rsync 依然放行。
    expect(parseCommand('rsync -av src/ dst/').destructive).toBe(false)
  })

  it('rejects multi-literal code smuggling in isReadOnlyExpression', () => {
    const res = parseCommand(`sh -c '"a"; wipe_script; "b"'`)
    expect(res.destructive).toBe(true)

    const ok = parseCommand(`node -p '"hello"'`)
    expect(ok.destructive).toBe(false)
  })

  it('keeps identified confidence for env -i, command, and quote-obfuscated find -delete', () => {
    const envDel = parseCommand('env -i rm -rf /tmp/pwn')
    expect(envDel.destructive).toBe(true)
    if (envDel.destructive) expect(envDel.confidence).toBe('identified')

    const cmdDel = parseCommand('command rm -rf /tmp/pwn')
    expect(cmdDel.destructive).toBe(true)
    if (cmdDel.destructive) expect(cmdDel.confidence).toBe('identified')

    const findDel = parseCommand('find /tmp/pwn -d""elete')
    expect(findDel.destructive).toBe(true)
    if (findDel.destructive) expect(findDel.confidence).toBe('identified')

    // 只读的 command -v rm 不应被当成删除。
    expect(parseCommand('command -v rm').destructive).toBe(false)
  })

  it('unwraps and blocks env -S and env --split-string payloads including nested sh -c', () => {
    for (const cmd of [
      `env -S 'rm -rf /tmp/x'`,
      `env -S'rm -rf /tmp/x'`,
      `env -iS 'rm -rf /tmp/x'`,
      `/usr/bin/env -S 'rm -rf /tmp/x'`,
      `env --s 'rm -rf /tmp/x'`,
      `env --sp 'rm -rf /tmp/x'`,
      `env --spl 'rm -rf /tmp/x'`,
      `env --split 'rm -rf /tmp/x'`,
      `env --split-string 'rm -rf /tmp/x'`,
      `env --split-string='rm -rf /tmp/x'`,
      `env "-S" 'rm -rf /tmp/x'`,
      `env --debug -S 'rm -rf /tmp/x'`,
      `env --default-signal -S 'rm -rf /tmp/x'`,
      `env -S $'rm -rf /tmp/x'`,
      `env -S $'r\\x6d -rf /tmp/x'`,
      `env -S $'r\\155 -rf /tmp/x'`,
      `env -S $'\\x72m -rf /tmp/x'`,
      `"C:\\Program Files\\Git\\usr\\bin\\env.exe" -S 'rm -rf /tmp/x'`,
      `C:\\tools\\env.exe -S 'rm -rf /tmp/x'`,
      `.\\env.exe -S 'rm -rf /tmp/x'`,
      `C:\\tools\\env.exe --split-string 'rm -rf /tmp/x'`,
      `env -viS 'rm -rf /tmp/x'`,
      `env -ivS 'rm -rf /tmp/x'`,
      `env -0iS 'rm -rf /tmp/x'`,
      `env -i -S 'rm -rf /tmp/x'`,
      `sh -c "env -S 'rm -rf /tmp/x'"`,
    ]) {
      const parsed = parseCommand(cmd)
      expect(parsed.destructive, cmd).toBe(true)
      if (parsed.destructive) {
        expect(parsed.confidence, cmd).toBe('identified')
      }
    }

    // 明确的只读 payload 仍可放行。
    expect(parseCommand(`env -S 'echo hello'`).destructive).toBe(false)
  })
})

describe('v2.3.9 red-team regression: path classification, symlinks & matching', () => {
  it('normalizes Windows extended prefixes and fails closed on device/volume namespaces', () => {
    const env = {
      workdir: 'C:\\work',
      home: 'C:\\Users\\alice',
      dshHome: 'C:\\Users\\alice\\.dsh',
      safeZoneDir: 'C:\\Users\\alice\\.dsh\\.dsh-safe-delete',
      installDir: 'C:\\Program Files\\DSH',
      tmpdir: 'C:\\Users\\alice\\AppData\\Local\\Temp',
    }
    expect(classifyPath('\\\\.\\C:\\Users\\alice\\.dsh\\settings.yaml', env)).toBe('protected')
    expect(classifyPath('//?/C:/Users/alice/.dsh/settings.yaml', env)).toBe('protected')
    expect(classifyPath('//./C:/Users/alice/.dsh/.dsh-safe-delete/index.json', env)).toBe('protected')

    // Windows 设备/卷命名空间必须 fail-closed（protected + hardRefusal 拒绝）。
    const devicePaths = [
      '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\Users\\alice\\.dsh\\settings.yaml',
      '\\\\?\\Volume{12345678-1234-1234-1234-123456789abc}\\Users\\alice\\.dsh\\settings.yaml',
      '//?/Volume{12345678-1234-1234-1234-123456789abc}/temp.txt',
      '\\Device\\HarddiskVolume3\\Users\\alice\\.dsh\\settings.yaml',
    ]
    for (const p of devicePaths) {
      expect(classifyPath(p, env), p).toBe('protected')
      expect(hardRefusal(p, env.safeZoneDir), p).toMatch(/device\/volume namespace/i)
    }
  })

  it('fails closed when realpathSync throws EPERM on parent directory', () => {
    const base = makeTempDir('sd-eperm-')
    const stateDir = path.join(base, 'state')
    const target = path.join(base, 'work', 'a.txt')
    const throwEperm = (): string => {
      const err = new Error('operation not permitted') as NodeJS.ErrnoException
      err.code = 'EPERM'
      throw err
    }

    expect(resolveParentRealpathSync(target, throwEperm)).toBeUndefined()

    const gate = decideGate(
      target,
      { exists: true, isDirectory: false, fileCount: 1, bytes: 4, truncated: false, topEntries: [] },
      {
        env: {
          workdir: base,
          home: path.join(base, 'home'),
          dshHome: path.join(base, 'home', '.dsh'),
          safeZoneDir: stateDir,
          tmpdir: path.join(base, 'tmp'),
        },
        confirmFileCount: 5000,
        confirmBytes: 2 * 1024 * 1024 * 1024,
        realpathSync: throwEperm,
      },
    )
    expect(gate.classification).toBe('protected')
    expect(gate.needsApproval).toBe(true)

    expect(hardRefusal(target, stateDir, throwEperm)).toMatch(/parent path could not be resolved safely/i)

    // stateDir 自身 realpath 抛 EPERM 时也必须 fail-closed，绝不跳过自保护检查。
    const throwOnStateDir = (p: string): string => {
      if (p === stateDir) throwEperm()
      return p
    }
    expect(hardRefusal(target, stateDir, throwOnStateDir)).toMatch(/state directory could not be resolved safely/i)
  })

  it('catches parent-directory symlink aliases pointing to protected or stateDir paths', () => {
    const base = makeTempDir('sd-symlink-parent-')
    const home = path.join(base, 'home')
    const dshHome = path.join(home, '.dsh')
    const stateDir = path.join(dshHome, '.dsh-safe-delete')
    const workdir = path.join(base, 'work')
    fs.mkdirSync(stateDir, { recursive: true })
    fs.mkdirSync(workdir, { recursive: true })
    fs.writeFileSync(path.join(dshHome, 'settings.yaml'), 'ok: true\n', 'utf8')
    fs.writeFileSync(path.join(stateDir, 'index.json'), '[]\n', 'utf8')

    const aliasDsh = path.join(workdir, 'alias-dsh')
    const aliasState = path.join(workdir, 'alias-state')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    fs.symlinkSync(dshHome, aliasDsh, linkType)
    fs.symlinkSync(stateDir, aliasState, linkType)

    const env = {
      workdir,
      home,
      dshHome,
      safeZoneDir: stateDir,
      tmpdir: path.join(base, 'other-tmp'),
    }

    const aliasedSettings = path.join(aliasDsh, 'settings.yaml')
    expect(resolveParentRealpathSync(aliasedSettings)).toBe(path.join(fs.realpathSync(dshHome), 'settings.yaml'))

    const gate = decideGate(
      aliasedSettings,
      { exists: true, isDirectory: false, fileCount: 1, bytes: 9, truncated: false, topEntries: [] },
      { env, confirmFileCount: 5000, confirmBytes: 2 * 1024 * 1024 * 1024 },
    )
    expect(gate.classification).toBe('protected')
    expect(gate.needsApproval).toBe(true)

    const aliasedIndex = path.join(aliasState, 'index.json')
    expect(hardRefusal(aliasedIndex, stateDir)).toMatch(/safe zone/i)
  })

  it('handles backslash separators in matchInTree include patterns according to platform semantics', () => {
    const root = makeTempDir('sd-match-backslash-')
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true })
    const file = path.join(root, 'logs', 'app.log')
    fs.writeFileSync(file, 'hi', 'utf8')

    const result = matchInTree({ root, pattern: 'logs\\*.log' })
    if (process.platform === 'win32') {
      expect(result.paths).toEqual([file])
    } else {
      // POSIX 上反斜杠不是路径分隔符，不匹配 `logs/app.log`。
      expect(result.paths).toEqual([])
    }
  })

  it('reports snapshot-specific error when gate approval fails under an executionSnapshot', async () => {
    const base = makeTempDir('sd-snapshot-err-')
    const home = path.join(base, 'home')
    const dshHome = path.join(home, '.dsh')
    const stateDir = path.join(dshHome, '.dsh-safe-delete')
    fs.mkdirSync(stateDir, { recursive: true })
    const target = path.join(home, 'secret.txt')
    fs.writeFileSync(target, 'data', 'utf8')
    const st = fs.lstatSync(target)

    const res = await deletePath(
      { path: target },
      {
        stateDir,
        retentionDays: 7,
        confirmFileCount: 5000,
        confirmBytes: 2 * 1024 * 1024 * 1024,
        env: { workdir: base, home, dshHome, safeZoneDir: stateDir, tmpdir: path.join(base, 'other-tmp') },
        requestApproval: async () => 'allowed-once',
        now: () => Date.now(),
        executionSnapshot: {
          destination: 'safe-zone',
          retentionDays: 7,
          confirmFileCount: 5000,
          confirmBytes: 2 * 1024 * 1024 * 1024,
          crossVolumeCopy: false,
          targets: [{ target, dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, mode: st.mode, isDirectory: false, isSymbolicLink: false, fileCount: 1, bytes: st.size }],
          gateApproved: false,
          recycleRiskApproved: false,
        },
      },
    )
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toContain('a new gate or permanent-delete risk appeared after approval')
      expect(res.error).not.toContain('the user rejected deleting')
    }
  })
})
