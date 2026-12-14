import { describe, expect, it } from 'vitest'

import { parseCommand } from '../src/command'

describe('audit fixes: container deletes do not hide execution APIs', () => {
  it.each(['exec', 'spawn', 'execFile', 'execSync', 'spawnSync', 'execFileSync', 'fork'])(
    'rejects child_process.%s inside a container delete',
    (api) => {
      const command = `node -e 'const m = new Map(); m.delete(require("node:child_process").${api}("rm -rf /tmp/x"))'`
      expect(parseCommand(command).destructive).toBe(true)
    },
  )

  it.each([
    `node -e 'const m = new Map(); m.delete(require("child_process").exec("rm -rf /tmp/x"))'`,
    `python -c 'import os; m.delete(os.system("rm -rf /tmp/x"))'`,
    `python -c 'import subprocess; m.delete(subprocess.run("rm -rf /tmp/x", shell=True))'`,
  ])('rejects equivalent execution APIs in embedded code: %s', (command) => {
    expect(parseCommand(command).destructive).toBe(true)
  })

  it.each([
    `node -e 'const m = new Map(); m.delete("k")'`,
    `node -e 'set.delete(1)'`,
    `node -e 'cache.delete(key)'`,
  ])('keeps a pure container delete harmless: %s', (command) => {
    expect(parseCommand(command)).toEqual({ destructive: false })
  })
})

describe('audit fixes: context-aware comments', () => {
  it.each([
    ['curl https://example.test/docs; rm -rf /tmp/x', '/tmp/x'],
    ['FOO=1 curl https://example.test/docs; rm -rf /tmp/assigned', '/tmp/assigned'],
    ['rm -rf //server/share/build', '//server/share/build'],
    ['echo /tmp/*; rm -rf /tmp/x */', '/tmp/x'],
    ['FOO=1 echo /tmp/*; rm -rf /tmp/assigned-glob */', '/tmp/assigned-glob'],
    ['$url = https://example.test/docs; Remove-Item C:\\Temp\\url', 'C:\\Temp\\url'],
  ])('does not truncate a real delete after URL/UNC/glob-like markers: %s', (command, target) => {
    expect(parseCommand(command)).toMatchObject({
      destructive: true,
      confidence: 'identified',
      target,
    })
  })

  it('ignores a PowerShell block comment before a real delete', () => {
    expect(parseCommand('<# rm -rf /tmp/comment #>; Remove-Item C:\\Temp\\x')).toMatchObject({
      destructive: true,
      confidence: 'identified',
      target: 'C:\\Temp\\x',
    })
  })

  it.each([
    '<# rm -rf /tmp/comment #>',
    '# rm -rf /tmp/comment',
    '// rm -rf /tmp/comment',
    '/* rm -rf /tmp/comment */',
  ])('keeps genuine comments harmless: %s', (command) => {
    expect(parseCommand(command)).toEqual({ destructive: false })
  })
})

describe('audit fixes: only strictly read-only commands are harmless', () => {
  it.each(['echo hi > out.txt', 'echo hi >> out.txt', 'echo hi >| out.txt', 'printf x 2> err.log'])(
    'rejects output redirection outside quotes: %s',
    (command) => {
      expect(parseCommand(command).destructive).toBe(true)
    },
  )

  it.each(['echo "a > b"', "echo 'a > b'", 'find . -name "*.log"', 'sort input.txt', 'sort -t, input.txt'])(
    'keeps quoted redirection and read-only queries harmless: %s',
    (command) => {
      expect(parseCommand(command)).toEqual({ destructive: false })
    },
  )

  it.each(['cp source.txt target.txt', 'copy source.txt target.txt'])(
    'does not call a write command read-only: %s',
    (command) => {
      expect(parseCommand(command).destructive).toBe(true)
    },
  )

  it.each([
    'sort -o output.txt input.txt',
    'sort -uo output.txt input.txt',
    'sort --output=output.txt input.txt',
    'sort --output output.txt input.txt',
    'sort -T /tmp input.txt',
    'sort --temporary-directory=/tmp input.txt',
    'sort --compress-program=sh input.txt',
  ])('rejects sort options that write or execute: %s', (command) => {
    expect(parseCommand(command).destructive).toBe(true)
  })

  it.each(['-exec', '-execdir', '-ok', '-okdir'])(
    'rejects find execution predicate %s even without a delete verb',
    (flag) => {
      expect(parseCommand(`find . ${flag} touch {} \\;`).destructive).toBe(true)
    },
  )

  it.each(['pytest', 'unittest', 'compileall'])(
    'does not treat project-code module %s as read-only',
    (module) => {
      expect(parseCommand(`python -m ${module}`).destructive).toBe(true)
    },
  )
})

describe('audit fixes: environment assignments and launcher flags', () => {
  it.each([
    ['FOO=1 rm -rf /tmp/x', '/tmp/x'],
    ['FOO="a b" BAR=2 rm -rf /tmp/y', '/tmp/y'],
    ['env FOO=1 rm -rf /tmp/z', '/tmp/z'],
  ])('unwraps leading environment assignments: %s', (command, target) => {
    expect(parseCommand(command)).toMatchObject({ destructive: true, confidence: 'identified', target })
  })

  it.each([
    ['pwsh -NoProfile -Command "Remove-Item C:\\Temp\\x"', 'C:\\Temp\\x'],
    ['powershell -NoLogo -NonInteractive -Command "Remove-Item C:\\Temp\\y"', 'C:\\Temp\\y'],
    ['bash -l -c "rm -rf /tmp/x"', '/tmp/x'],
    ['bash --login -c "rm -rf /tmp/y"', '/tmp/y'],
    ['bash -lc "rm -rf /tmp/z"', '/tmp/z'],
    ['pwsh -ExecutionPolicy Bypass -NoProfile -Command "Remove-Item C:\\Temp\\z"', 'C:\\Temp\\z'],
  ])('unwraps common launcher flags: %s', (command, target) => {
    expect(parseCommand(command)).toMatchObject({ destructive: true, confidence: 'identified', target })
  })

  it.each(['pwsh -ec UgBlAG0AbwB2AGUALQBJAHQAZQBtAA==', 'powershell -en UgBlAG0AbwB2AGUALQBJAHQAZQBtAA=='])(
    'keeps opaque PowerShell execution unverifiable: %s',
    (command) => {
      expect(parseCommand(command)).toMatchObject({
        destructive: true,
        confidence: 'unverifiable',
        target: null,
      })
    },
  )

  it('routes -ec through opaque execution and preserves visible recursion metadata', () => {
    expect(parseCommand('pwsh -ec "Remove-Item -Recurse C:\\Temp\\x"')).toMatchObject({
      destructive: true,
      confidence: 'unverifiable',
      recursive: true,
      target: null,
    })
  })

  it('keeps an ordinary unverifiable command distinct from an identified delete', () => {
    expect(parseCommand('launch_rebuild.bat')).toMatchObject({
      destructive: true,
      confidence: 'unverifiable',
      target: null,
    })
  })

  it('keeps a read-only command with a leading assignment harmless', () => {
    expect(parseCommand('FOO=1 echo hello')).toEqual({ destructive: false })
  })

  it.each([
    'FOO=$(rm -rf /tmp/substitution) echo hi',
    'FOO="$(rm -rf /tmp/double-quoted)" echo hi',
    'FOO=`rm -rf /tmp/backtick` echo hi',
  ])('does not hide a delete inside an environment assignment substitution: %s', (command) => {
    expect(parseCommand(command)).toMatchObject({
      destructive: true,
      confidence: 'identified',
      target: null,
    })
  })

  it('still identifies the command after a harmless assignment substitution', () => {
    expect(parseCommand('FOO=$(date) rm -rf /tmp/after-substitution')).toMatchObject({
      destructive: true,
      confidence: 'identified',
      target: '/tmp/after-substitution',
    })
  })

  it('does not mistake JS/TS arrow functions for shell output redirection', () => {
    expect(parseCommand("test('deletes files', () => {})")).toEqual({ destructive: false })
  })

  it('still treats unspaced => outside parentheses as shell output redirection', () => {
    expect(parseCommand('echo a=>target.txt')).toMatchObject({
      destructive: true,
      confidence: 'unverifiable',
      target: null,
    })
  })
})
