import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { fixture, run, node, tool, append, model, win } from './support.mjs'
import { layout } from '../src/manager.js'
import { context } from '../src/context.js'
import { telemetry, TAIL } from '../src/telemetry.js'
import { digest, json, update } from '../src/storage.js'
import { economics, SessionEstimators, resolvePriceRates, resolvePricingCliff, registerOffload, observeRecall, observeInvocation, configure, worthOffloading } from '../src/penro-policy.js'
import { stage } from '../src/receipts.js'
import { handle } from '../src/hook-cli.js'
import { wrap, shouldSkipWrap } from '../src/shell-runner.js'
import { failedCalls, readTargets, fileTargets } from '../src/penro-read-targets.js'
import { get } from '../src/shadow.js'

test('root manifest, flat vs grouped hooks and Windows layout', () => {
  const unix = layout('darwin')
  assert.deepEqual(json('hooks.json'), unix.hooks)
  assert.deepEqual(json('mcp_config.json'), unix.mcp)
  const windows = layout('win32')
  assert.equal(windows.mcp.mcpServers['live-compact'].command, 'node')
  assert.equal(windows.hooks['live-compact'].PreToolUse[0].hooks[0].command, 'node ./src/hook-cli.js')
  assert.deepEqual(Object.keys(json('plugin.json')).sort(),
    'author description displayName homepage logo name repository suggestedPrompts version'.split(' '))
  assert.ok(fs.readFileSync('rules/AGENTS.md', 'utf8').trim().split('\n').length < 18)
})

test('lifecycle, strict output, error fallback, receipt expiry and cleanup', t => {
  const { root, input, env, hook, state } = fixture(t)
  assert.deepEqual(hook('SessionStart'), {})
  assert.equal(json(join(root, 'active-session.json')).conversationId, input.conversationId)
  assert.equal(state().latestModel, input.modelName)
  const bad = run(node, ['src/hook-cli.js'], { input: '{', env })
  assert.deepEqual(JSON.parse(bad.stdout), {})
  assert.equal(json(join(root, 'last-error.json')).code, 'SyntaxError')
  assert.deepEqual(hook('PreToolUse', { conversationId: '../escape', toolCall: tool('ls') }), {})
  assert.deepEqual(hook('PostToolUse', { toolCall: tool('ls') }), {})
  stage(root, input.conversationId, 'call/1', 'old', 0)
  stage(root, input.conversationId, 'new', 'new', 0)
  const receipt = id => join(root, 'staging', digest(id) + '.json')
  fs.utimesSync(receipt('call/1'), 1, 1)
  assert.deepEqual(hook('Stop'), {})
  assert.ok(state().lastStoppedAt)
  assert.ok(!fs.existsSync(receipt('call/1')))
  assert.ok(fs.existsSync(receipt('new')))
  assert.deepEqual(hook('PostToolUse', { conversationId: 'other', toolCall: tool('ls', 'new') }), {})
  assert.deepEqual(hook('PostToolUse', { toolCall: tool('ls', 'new') }), { overwriteResult: 'new' })
})

test('skip trivial commands, daemon, wrong tool, missing command and recursion', t => {
  const { root, input } = fixture(t)
  const pre = toolCall => handle(root, { ...input, hookEventName: 'PreToolUse', toolCall })
  for (const cmd of 'pwd true false sleep mkdir rmdir touch chmod mv cp rm ln'.split(' ')) {
    assert.deepEqual(pre(tool(cmd + ' x')), {})
  }
  for (const call of [tool('./shell-runner.js'), { ...tool('ls'), name: 'other' },
    tool(1), tool(''), { ...tool('ls'), args: { IsDaemon: true, CommandLine: 'seq 10' } }]) {
    assert.deepEqual(pre(call), {})
  }
  assert.match(pre(tool('pwd && seq 10000')).overwrite.CommandLine, /shell-runner/)
})

test('skip Antigravity plugin/auth CLIs, plugin script paths, AGY_ACCOUNT and AGY_LIVE_COMPACT_SKIP_COMMANDS', t => {
  const { root, input } = fixture(t)
  const pre = (cmd, env) => wrap({ ...input, hookEventName: 'PreToolUse', toolCall: tool(cmd) }, root, env)
  const skipped = [
    String.raw`& "C:\Test Profile\.gemini\config\plugins\github\skills\github\scripts\gh.cmd" auth status`,
    String.raw`& 'C:\Test Profile\.gemini\config\plugins\custom\bin\helper.ps1' list`,
    'gh auth status',
    'gh.cmd api repos/MerkyorLynn/agy-live-compact/issues/3',
    'cd repo && /usr/local/bin/gh pr list',
    'gdrive readonly ls --max 3',
    'gdocs read 12345',
    'gsheets get 12345',
    'gslides export 12345',
    'gmail list --max 5',
    'gcalendar list',
    'gcal today',
    'gworkspace status',
    'gws drive ls',
    'agy --version',
    'AGY_ACCOUNT=work custom-cli list',
    'env FOO=1 AGY_ACCOUNT=personal mytool run',
    "$env:AGY_ACCOUNT='work'; custom-cli list",
    'set AGY_ACCOUNT=work && custom-cli list',
    String.raw`cmd /c "C:\Test Profile\.gemini\config\plugins\custom\run.cmd" --json`,
    'node /tmp/profile/.gemini/config/plugins/my-plugin/cli.js status',
    'FOO=1 env -u BAR command gh issue view 3 2>&1',
    String.raw`& 'C:\Program Files\GitHub CLI\GH.EXE' status`,
    String.raw`& "\\host\share\bin\GMAIL.BAT" list`,
    String.raw`& 'C:\test''s folder\gh.cmd' status`,
    '& "C:\\bin\\g`h.cmd" api user',
    'g`h.cmd auth status',
    'Write-Host "a`"b"; & gh.cmd status',
    'Write-Host ok; `\r\n  & gdocs read 1',
    String.raw`cmd /c "C:\Program Files\bin\gh.cmd" api "repos/mock/project"`,
    'cmd /c gh.cmd auth status',
    String.raw`cmd /c ""C:\Program Files (x86)\bin\gh.cmd" status"`,
    String.raw`cmd /d /s /c ""C:\My & Your\bin\gh.cmd" api user 2>&1"`,
    "cmd /c 'gh.cmd auth status'",
    'cmd /C"gh.cmd auth status"',
    'cmd /c "C:\\bin\\gh.cmd auth status"',
    'cmd /c "`"C:\\Program Files\\bin\\gh.cmd`" status"',
    'pwsh -command "& `"C:\\Program Files\\bin\\gh.cmd`" status"',
    '& {gh.cmd auth status}',
    '$result = gh api user',
    '${env:AGY_ACCOUNT} = "work"; custom list',
    'node .gemini\\config\\plugins\\custom\\tool.js',
    'py ~\\.gemini\\config\\plugins\\x\\tool.py',
    'node --import .gemini/config/plugins/x/auth.js main.js',
    'python -O .gemini/config/plugins/x/auth.py',
    'sh -e -c "gh status"',
    'env -S "FOO=1" gh status',
    'echo "`gh api user`"',
    'echo `gh api user` | head',
    'echo `pwd`; gh status',
    'cat <<EOF\n$(gh api user)\nEOF',
    'cmd.exe /d /s /C "echo ready && gdrive ls"',
    String.raw`cmd /c ""C:\Program Files\bin\gh.cmd" auth status"`,
    String.raw`cmd /c "C:\Program Files\bin\gh.cmd" auth status`,
    'cmd /c "set AGY_ACCOUNT=work && custom status"',
    'cmd /C set "AGY_ACCOUNT=work" && custom status',
    'cmd /c call g^h.cmd status',
    'set "AGY_ACCOUNT=work" & custom status',
    '$Env:AGY_ACCOUNT = "work"; custom status',
    "powershell.exe -NoProfile -Command \"& 'C:\\bin\\gdocs.ps1' read 1\"",
    'pwsh -c "gh auth status"',
    'pwsh -ExecutionPolicy Bypass -File .gemini/config/plugins/x/tool.ps1',
    'bash -lc "cd work && gh status"',
    'sh -c \'gdrive ls | head\'',
    'env -S "gh auth status"',
    'sudo -u build env --chdir work -- FOO=bar command -p gh auth status',
    'export A=1 AGY_ACCOUNT=work; custom status',
    'env "AGY_ACCOUNT=test name" custom status',
    'if gh auth status; then echo ok; fi',
    'true && (gh)',
    '(cd work; (FOO=1 gh api user)) | cat',
    'cat <(gh api user)',
    'echo "$(gh api user)"',
    'echo `gh api user`',
    'echo prefix`gh api user`',
    'echo before |& gh>out',
    'gh&>out',
    '2>&1 gh api user',
    '<in 2>out gh api user',
    'gh.cmd 2>&1 | cat',
    'echo ok &>out; gcalendar list',
    'g\\h api user',
    'g\\\nh status',
    '/opt/Program\\ Files/bin/gh auth status',
    'node --require helpers.js ~/.gemini/config/plugins/x/cli.js',
    'python3.12 -u .gemini/config/plugins/x/cli.py',
    'node .gemini/config/plugins/x/cli.js>out'
  ]
  for (const cmd of skipped) {
    assert.equal(shouldSkipWrap(cmd, {}), true, cmd)
    assert.deepEqual(pre(cmd, {}), {}, cmd)
  }
  const wrapped = [
    'cat gh.txt',
    'cat agy-live-compact.log',
    'grep gmail app.log',
    'echo "gh auth status"',
    'cat "a; gh.txt"',
    'node scripts/build.mjs --plugin gh',
    'git status && npm test',
    'cat ".gemini/config/plugins/github/README.md"',
    'echo AGY_ACCOUNT=work',
    'set -- AGY_ACCOUNT=fake',
    'echo C:\\temp; echo x\\; gh status',
    'cmd /c "echo ok ^& gh.cmd"',
    'cmd /c "echo ok; gh.cmd"',
    'cat <<EOF\ngh status\nEOF',
    'cat <<\\EOF\n$(gh status)\nEOF',
    'echo "foo AGY_ACCOUNT=work"',
    'echo "$env:AGY_ACCOUNT=work"',
    'grep "set AGY_ACCOUNT=work" log',
    'echo "x; gh auth status | gmail"',
    'echo a\\; gh status',
    'echo a\\| gdrive',
    'echo "`" | gh`""',
    'echo "${AGY_ACCOUNT}"',
    'echo \'$(gh auth status)\'',
    'echo gh # example ; gh',
    'cat <<\'EOF\'\ngh auth status\nEOF',
    'cat file 2>&1 | grep gh',
    'echo foo &>gh',
    'echo bar 2> gh.cmd',
    'command -v gh',
    'env -u AGY_ACCOUNT echo gh',
    'cmd /c "echo gh auth status"',
    String.raw`cmd /c "echo C:\Program Files (x86)\bin\gh.cmd"`,
    'cmd /c echo ok ^& gh',
    'sh -c "echo gh" gh',
    'node build.js .gemini/config/plugins/x/cli.js',
    'node -e "console.log(1)" .gemini/config/plugins/x/cli.js',
    'python -c "print(1)" .gemini/config/plugins/x/cli.py',
    'node not.gemini/config/plugins/x/cli.js',
    'node .gemini/config/plugins-backup/x/cli.js',
    'gh-helper status',
    'cat shell-runner.js.log'
  ]
  for (const cmd of wrapped) {
    assert.equal(shouldSkipWrap(cmd, {}), false, cmd)
    assert.match(pre(cmd, {}).overwrite.CommandLine, /shell-runner/, cmd)
  }
  const customEnv = { AGY_LIVE_COMPACT_SKIP_COMMANDS: 'glab, linear.exe;  aws.cmd ' }
  for (const cmd of ['glab mr list', 'linear issue view 1', String.raw`& "C:\bin\aws.cmd" s3 ls`]) {
    assert.equal(shouldSkipWrap(cmd, customEnv), true, cmd)
    assert.deepEqual(pre(cmd, customEnv), {}, cmd)
  }
  assert.equal(shouldSkipWrap('cat glab.log', customEnv), false)
  assert.equal(shouldSkipWrap('cmd /c "GLAB.EXE issue list"', customEnv), true)
  assert.equal(shouldSkipWrap('gh auth status', customEnv), true)
  assert.equal(shouldSkipWrap('glab status', { AGY_LIVE_COMPACT_SKIP_COMMANDS: ' ,; ' }), false)
  assert.equal(shouldSkipWrap('glab status', {}), false)
})

function checkCommands(skipped, wrapped) {
  for (const cmd of skipped) assert.equal(shouldSkipWrap(cmd, {}), true, cmd)
  for (const cmd of wrapped) assert.equal(shouldSkipWrap(cmd, {}), false, cmd)
}

test('PowerShell assignment spacing preserves executable positions', () => {
  checkCommands([
    '$result=gh auth status', '$result= gh api user', '$result =gh auth status',
    '$env:GH_TOKEN=gh auth token', '$script:result =gh api user',
    'pwsh -Command "$r=gh.cmd issue list"', '$r=Get-Content ids | gh api user'
  ], ['$result="gh auth status"', "$result='gh'", '$env:GH_TOKEN="gh auth token"',
    '$r=Write-Output gh', 'echo $result=gh'])
})

test('braced PowerShell assignments distinguish commands from string values', () => {
  for (const equals of ['=', '= ', ' =', ' = ']) {
    checkCommands([
      '${env:GH_TOKEN}' + equals + 'gh auth token',
      '${script:result-name}' + equals + 'gdrive ls',
      '${result with spaces}' + equals + 'node .gemini/plugins/x/tool.js',
      '${env:AGY_ACCOUNT}' + equals + '"work"'
    ], ['${env:GH_TOKEN}' + equals + '"gh auth token"', '${result}' + equals + "'gh'",
      '${result}' + equals + 'Write-Output gh', 'echo ${result}' + equals + 'gh'])
  }
})

test('PowerShell pipeline script blocks contain commands even without a shell prefix', () => {
  checkCommands([
    'Get-Content ids | ForEach-Object { gh issue view $_ }',
    'Get-Content ids | %{gh issue view $_}', '$x=ForEach-Object {gh status}',
    'Get-Content ids | ForEach-Object { ${env:AGY_ACCOUNT} = "work"; custom list }',
    '1..3 | % {gh api user}', 'Get-Item x | Where-Object {gh auth status}',
    'if (Test-Path .git) {gh pr list}', 'if ($ok) {echo yes} else {gh status}',
    'ForEach-Object { if ($_) {gh auth status} }'
  ], ['ForEach-Object { Write-Output gh }', 'Write-Output "ForEach-Object { gh status }"',
    'if (Test-Path .git) {Write-Output gh}'])
})

test('PowerShell script blocks follow balanced expressions at any nesting level', () => {
  const deep = 'if ' + '('.repeat(128) + 'Test-Path .git' + ')'.repeat(128)
  checkCommands([
    deep + ' {gh pr list}',
    'if ((Test-Path .git) -and $ok) {gh pr list}',
    'if (Test-Path (Join-Path $PWD ".git")) {gh pr list}',
    'while (((Test-Path (Join-Path $PWD ")")))) {if ($ok) {${token}=gh auth token}}',
    'if (($ok)) {${env:AGY_ACCOUNT} = "work"}',
    'if (($ok)) {node .gemini/plugins/x/tool.js}'
  ], [deep + ' {Write-Output gh}', 'if ((Test-Path .git) -and $ok) {Write-Output gh}',
    'if (Test-Path (Join-Path $PWD ".git")) {Write-Output "{gh pr list}"}'])
})

test('cmd switch quoting stays local to the payload, including after wrappers', () => {
  const prefix = 'env cmd.exe /d /s /c '
  checkCommands([
    prefix + String.raw`""C:\Program Files (x86)\bin\gh.cmd" status"`,
    "echo `gh search repos 'cmd /c powershell'`"
  ], [
    prefix + String.raw`""C:\Program Files (x86)\bin\echo.cmd" gh status"`,
    prefix + 'echo ok ^& gh'
  ])
})

for (const flag of ['/c', '/k']) {
  test(`cmd ${flag} keeps separately quoted executables and arguments intact`, () => {
    const executables = [
      'gh.exe', String.raw`bin\gh.exe`, String.raw`C:\gh.exe`,
      String.raw`tools\GitHub CLI\gh.exe`, String.raw`C:\Program Files\GitHub CLI\gh.exe`
    ]
    checkCommands(executables.map(exe => `cmd ${flag} "${exe}" issue list --search "is:open bug"`), [
      `cmd ${flag} "echo" "gh auth status"`,
      `cmd ${flag} "echo" "a & gh auth status"`
    ])
  })

  test(`cmd ${flag} distinguishes a quoted command body from a lone quoted path`, () => {
    checkCommands([
      `cmd ${flag} "echo "a b" && gh api user" 2>&1`,
      `cmd ${flag} "C:\\Program Files\\GitHub CLI\\gh.exe"`,
      'cmd ' + flag + ' "`"C:\\Program Files\\bin\\gh.cmd`" status"'
    ], [`cmd ${flag} "echo "a & gh auth status""`])
  })
}

test('cmd /c and /k parse the whole payload with quoted executables and arguments', () => {
  checkCommands([
    String.raw`cmd /d /s /c ""C:\Program Files\GitHub CLI\gh.exe" issue list --search "is:open bug""`,
    String.raw`env cmd.exe /d /s /K ""C:\Program Files (x86)\bin\gh.cmd" issue list --search "a b""`,
    'cmd /c "gh api user" # note',
    'cmd /c "echo "a b"" && gh api user'
  ], [
    'cmd /c "echo "gh auth status""',
    'cmd /c "echo "a b" && echo "c d""',
    'cmd /k "echo "a & gh auth status" && echo "c d""'
  ])
})

test('cmd payloads treat apostrophes as ordinary characters and respect caret escapes', () => {
  checkCommands([
    "cmd /c \"echo it's OK && gh api user\"",
    "cmd.exe /d /s /c \"echo it's OK | gdrive ls\"",
    "cmd /c \"echo 'one & gh auth status & two'\""
  ], ["cmd /c \"echo it's OK ^& gh api user\"", "cmd /c \"echo it's gh auth status\""])
})

test('literal directory changes follow the command chain and stay within their scope', () => {
  const dir = '.gemini/config/plugins/foo'
  checkCommands([
    'cd ' + dir + ' && node cli.js', 'cd .gemini; cd config/plugins/foo; ./cli',
    'cd ' + dir + ' || exit; node cli.js',
    'Set-Location -Path "' + dir + ' bar"; node cli.js',
    'Set-Location .gemini; Set-Location config\\plugins\\foo; node cli.js',
    'cd .gemini && cd config\\plugins\\foo && node cli.js',
    'cd .gemini; Push-Location -Path config\\plugins\\foo; node cli.js',
    'Push-Location .gemini/plugins/x; pwsh -File run.ps1',
    'env -C ' + dir + ' node cli.js', 'env --chdir ' + dir + ' node cli.js',
    'env --chdir=' + dir + ' sh -c "node cli.js"', 'env -C' + dir + ' node cli.js',
    'cd ' + dir + ' && (node cli.js)', 'cd ' + dir + ' && sh -c "node cli.js"',
    'cmd /c "cd /d .gemini\\plugins\\foo && node cli.js"'
  ], [
    'cd ' + dir + ' && cat cli.js', 'cd ' + dir + ' && node ../../outside.js',
    'cd ' + dir + ' || node cli.js',
    'cd ' + dir + ' && cd ../../.. && node cli.js',
    'Push-Location ' + dir + '; Pop-Location; node cli.js',
    'cd .gemini; Push-Location config\\plugins\\foo; Pop-Location; node cli.js',
    'env -C ' + dir + ' echo ok; node cli.js', '(cd ' + dir + '); node cli.js',
    'echo "$(cd ' + dir + ')"; node cli.js', 'cd ' + dir + ' | cat; node cli.js',
    'env --chdir=' + dir + ' node /tmp/cli.js', 'echo cd ' + dir + ' && node cli.js'
  ])
})

test('paired POSIX backticks allow leading whitespace inside substitutions', () => {
  checkCommands([
    'echo ` gh search repos powershell `', 'echo "` gh search repos pwsh `"',
    'echo ` gh auth status `', 'echo "`  gdrive ls `"', 'echo `\tgh api user`'
  ], ["echo '` gh auth status `'", 'echo ` echo gh `', 'Write-Host "a` b"'])
})

test('POSIX substitutions and PowerShell escapes are independent of words in arguments', () => {
  checkCommands([
    "echo `gh search repos 'tools (PowerShell module)'`",
    "echo `AGY_ACCOUNT=work tool 'tools (PowerShell module)'`",
    "echo `node .gemini/plugins/x/tool.js 'tools (PowerShell module)'`",
    'echo "prefix`gh auth status`" \'$env:PATH\'',
    'g`d`rive ls', 'Write-Host "one`ntwo"; g`h auth token'
  ], ['cat gh.txt', 'echo "gh auth"', "echo '`gh auth` (PowerShell module)'",
    "echo `echo gh 'tools (PowerShell module)'`", 'Write-Host "one`ngh auth"',
    'Write-Output g`d`rive', 'Write-Host "one`ntwo"'])
})

test('shell declarations with flags detect account assignments only', () => {
  checkCommands([
    'export AGY_ACCOUNT+=work; custom list', 'AGY_ACCOUNT+=work custom list'
  ], ['echo AGY_ACCOUNT+=work', 'export OTHER=AGY_ACCOUNT+=work'])
  for (const name of ['typeset', 'declare', 'export', 'local', 'readonly']) {
    checkCommands([
      name + ' -x AGY_ACCOUNT=work; custom list',
      name + ' -r A=1 AGY_ACCOUNT="my account"; custom list'
    ], [name + ' -p AGY_ACCOUNT', name + ' OTHER=AGY_ACCOUNT=work', 'echo ' + name + ' AGY_ACCOUNT=work'])
  }
})

test('timeout, deno run and Node option operands expose the real script or executable', () => {
  const script = '.gemini/plugins/x/app.js'
  checkCommands([
    'timeout 30 gh auth status', 'timeout -k 5 -s TERM 30s env FOO=1 gh api user',
    'timeout --signal TERM --kill-after=1s -- 5s gh status',
    'deno run ' + script, 'deno run --allow-read ' + script, 'node --env-file .env ' + script,
    'deno run --env-file .env ' + script,
    'deno run --conditions dev ' + script, 'deno run --env-file=.env ' + script,
    'node --require=' + script + ' app.js', 'node --loader ' + script + ' app.js'
  ], [
    'timeout 30 echo gh', 'timeout -s gh 3 echo ok', 'deno run app.js ' + script,
    'deno run --conditions dev app.js ' + script,
    'deno run --env-file .gemini/plugins/x/.env app.js',
    'node --env-file ' + script + ' app.js', 'node -C ' + script + ' app.js'
  ])
  for (const ext of ['js', 'ts', 'mjs', 'cjs']) {
    checkCommands(['deno run --env-file .gemini/plugins/x/app.' + ext],
      ['deno run --env-file app.' + ext + ' ' + script])
  }
  for (const flag of ['--env-file', '--env-file-if-exists', '-r', '--require', '--import', '--loader',
    '--experimental-loader', '--conditions', '-C', '--input-type', '--max-old-space-size']) {
    checkCommands(['node ' + flag + ' value ' + script], ['node ' + flag + ' value main.js ' + script])
  }
})

test('auth command basenames and extensions match only in executable positions', () => {
  const env = { AGY_LIVE_COMPACT_SKIP_COMMANDS: 'mocktool.cmd' }
  const names = ['gh', 'gdrive', 'gdocs', 'gsheets', 'gslides', 'gmail', 'gcalendar', 'gcal',
    'gworkspace', 'gws', 'agy', 'mocktool']
  for (const name of names) {
    for (const ext of ['', '.cmd', '.exe', '.bat', '.ps1', '.com']) {
      const exe = name.toUpperCase() + ext
      for (const cmd of ['bin\\' + exe, '& "C:\\mock bin\\' + exe + '"', 'cmd /c "' + exe + ' status"']) {
        assert.equal(shouldSkipWrap(cmd, env), true, cmd)
      }
      for (const cmd of ['echo bin\\' + exe, 'cat >' + exe, 'command -v ' + exe, exe + '.log']) {
        assert.equal(shouldSkipWrap(cmd, env), false, cmd)
      }
    }
  }
})

test('PreToolUse leaves auth commands untouched and respects the hook environment', t => {
  const { hook, env } = fixture(t)
  const pre = command => hook('PreToolUse', { toolCall: tool(command) })
  assert.deepEqual(pre('cmd.exe /c "gh.cmd auth status"'), {})
  assert.ok(pre('glab mr list').overwrite)
  env.AGY_LIVE_COMPACT_SKIP_COMMANDS = 'linear, GLAB.cmd'
  assert.deepEqual(pre('glab mr list'), {})
  assert.ok(pre('cat glab.log').overwrite)
})

test('relative plugin scripts respect Cwd and WorkingDirectory while data reads still wrap', t => {
  const { root, input } = fixture(t)
  for (const key of ['Cwd', 'WorkingDirectory']) {
    const pre = command => {
      const call = tool(command)
      call.args[key] = join('.gemini', 'config', 'plugins', 'example')
      return wrap({ ...input, toolCall: call }, root, {})
    }
    for (const cmd of ['node ./helper.js', 'pwsh -File helper.ps1', './helper', 'python bin/auth.py']) {
      assert.deepEqual(pre(cmd), {}, cmd)
    }
    for (const cmd of ['cat helper.js', 'node ../../outside.js', 'node --version', 'git status']) {
      assert.ok(pre(cmd).overwrite, cmd)
    }
  }
  assert.equal(shouldSkipWrap('node .gemini/config/plugins/../../outside.js', {}), false)
})

test('the host can invoke a local auth shim in a spaced path without a wrapper', t => {
  const { base, hook, env } = fixture(t)
  const dir = join(base, 'mock bin')
  fs.mkdirSync(dir)
  const shim = join(dir, 'gh.cmd')
  const command = win ? "& '.\\mock bin\\gh.cmd' auth status" : '"./mock bin/gh.cmd" auth status'
  fs.writeFileSync(shim, win ? '@echo %TEST_AUTH_MARKER% %*\r\n' :
    '#!/bin/sh\necho "$TEST_AUTH_MARKER $*"\n', { mode: 0o755 })
  const result = hook('PreToolUse', { cwd: base, toolCall: tool(command) })
  assert.deepEqual(result, {})
  const proc = run(win ? 'powershell.exe' : '/bin/sh',
    win ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command],
    { cwd: base, env: { ...env, TEST_AUTH_MARKER: 'fixture' } })
  assert.equal(proc.status, 0, proc.stderr)
  assert.equal(proc.stdout.trim(), 'fixture auth status')
})

test('tail reads at most 256 KiB from 50 MiB and tolerates fragments', t => {
  const { input } = fixture(t)
  append(input, { type: 'CHECKPOINT', step_index: 100 })
  fs.truncateSync(input.transcriptPath, 50 << 20)
  fs.appendFileSync(input.transcriptPath, '\n')
  append(input, model(9014, 1, 2), model(9015))
  fs.appendFileSync(input.transcriptPath, '{"partial":')
  const original = fs.readSync
  const reads = []
  t.mock.method(fs, 'readSync', (...args) => { reads.push(args.slice(3)); return original(...args) })
  const sample = telemetry(input.transcriptPath)
  assert.deepEqual(reads, [[TAIL, fs.statSync(input.transcriptPath).size - TAIL]])
  assert.equal(sample.lastCheckpointStep, undefined)
  assert.equal(sample.promptTokens, 451302)
  assert.equal(sample.cacheReadTokens, 443571)
  assert.equal(sample.cacheHitRate, 443571 / 451302)
})

test('watermark once per generation, checkpoint bridge once even mid-turn', t => {
  const { root, input, hook, state } = fixture(t)
  hook('SessionStart')
  const invoke = invocationNum => hook('PreInvocation', { invocationNum })
  append(input, model(9015))
  assert.deepEqual(invoke(1), {})
  const first = invoke(0).injectSteps[0].systemMessage
  assert.match(first.systemMessage, /live_compact_notice/)
  assert.match(first.metadata.user_markdown, /98.3%/)
  assert.deepEqual(invoke(0), {})
  context(root, input.conversationId, { action: 'checkpoint', summary: 'done </penro_directory>',
    decisions: ['Keep logs'], files: ['a.js'], next: ['Test'] })
  append(input, { type: 'CHECKPOINT', step_index: 9041 })
  const recovery = invoke(3).injectSteps[0].systemMessage.systemMessage
  assert.match(recovery, /<penro_directory>.*Keep logs.*a\.js/s)
  assert.equal(recovery.match(/<\/penro_directory>/g).length, 1)
  assert.deepEqual(invoke(0), {})
  assert.equal(state().lastCheckpointStep, 9041)
  append(input, model(9042))
  assert.match(JSON.stringify(invoke(0)), /live_compact_notice/)
})

test('badge is one user-only step per turn, honors opt-out and warning override', t => {
  const { root, env, input, hook } = fixture(t)
  const invoke = invocationNum => hook('PreInvocation', { invocationNum })
  const add = () => update(root, input.conversationId, s => s.archivedOutputs++)
  append(input, model(1, 100, 100))
  add()
  assert.deepEqual(invoke(2), {})
  const badge = invoke(0).injectSteps[0].systemMessage
  assert.equal(badge.systemMessage, '')
  assert.match(badge.metadata.user_markdown, /1 archived/)
  assert.deepEqual(invoke(0), {})
  add()
  env.AGY_LIVE_COMPACT_USER_BADGE = '0'
  assert.deepEqual(invoke(0), {})
  env.AGY_LIVE_COMPACT_WARN_TOKENS = '200'
  assert.deepEqual(invoke(0), {})
  append(input, model(2, 323999, 0))
  assert.deepEqual(invoke(0), {})
  append(input, model(3, 324000, 0))
  assert.match(JSON.stringify(invoke(0)), /live_compact_notice/)
  assert.deepEqual(invoke(0), {})
})

test('empty telemetry and checkpoint-only generation do not invent warnings', t => {
  const { input, hook, state } = fixture(t)
  assert.deepEqual(hook('PreInvocation', { invocationNum: 0 }), {})
  append(input, { type: 'CHECKPOINT', step_index: 0 })
  assert.deepEqual(hook('PreInvocation', { invocationNum: 0 }), {})
  assert.equal(state().lastCheckpointStep, 0)
  append(input, { ...model(1, 0, 0), model: '' })
  assert.deepEqual(hook('PreInvocation', { invocationNum: 0 }), {})
  assert.equal(state().cacheHitRate, 0)
  assert.equal(state().latestModel, input.modelName)
})

test('exact cards, model aliases, cliffs, threshold and measured preview cost', () => {
  assert.deepEqual(resolvePriceRates('vendor/GPT-5.4-2026-12-01[1m]'), [2.5, 0.25, 15])
  assert.deepEqual(resolvePriceRates('claude-opus-4-7'), [5, 0.5, 25])
  assert.deepEqual(resolvePriceRates('deepseek-v4.1-flash'), [0.15, 0.003, 0.6])
  assert.equal(resolvePricingCliff('gpt-5.4'), 272000)
  assert.equal(resolvePricingCliff('gemini-2.5-pro'), 200000)
  assert.equal(resolvePricingCliff('gpt-5.4-mini'), undefined)
  assert.deepEqual(resolvePriceRates('unknown', [3, 1, 6]), [3, 1, 6])
  assert.throws(() => resolvePriceRates('unknown', [1, 0, 6]))
  const names = ['gemini-4-carbon-high', 'gemini-4-neon', 'gemini-4-hydrogen', 'claude-x', 'gpt-x']
  assert.deepEqual(names.map(latestModel => economics({ latestModel, promptTokens: 200000 }).thresholdTokens),
    [1858, 1788, 1823, 1806, 2097])
  assert.equal(economics().thresholdTokens, 1300)
  assert.equal(economics({ promptTokens: 9000000 }).thresholdTokens, 12000)
  const cost = savedTokens => worthOffloading({}, { tokens: 2000, savedTokens, bodyTokens: 150 })
  assert.equal(cost(249), false)
  assert.equal(cost(999), false)
  assert.equal(cost(1700), true)
})

test('preset-specific fold ratio, adaptive beta bank, late success, miss decay and quiet turns', () => {
  for (const mode of ['latest', 'vnext', 'paper-v1', 'experimental']) {
    const est = new SessionEstimators(mode)
    assert.equal(est.getOffloadPrior(), 0.1)
    est.observeReuse(10000)
    assert.equal(est.getTau(), 18)
    for (let i = 0; i < 100; i++) est.observeReuse(1)
    assert.equal(est.getTau(), 4)
    est.observeCompaction({ kind: 'fold', removedTokens: 5000, summaryTokens: 4300 })
    assert.equal(est.getCompactOut(), mode === 'paper-v1' ? 1990 : 1000)
    for (let i = 0; i < 200; i++) est.observeOffload(false)
    assert.ok(Math.abs(est.getOffloadPrior() - 1 / 22) < Number.EPSILON)
    for (let i = 0; i < 200; i++) est.observeOffload(true)
    assert.equal(est.getOffloadPrior(), 0.85)
  }
  const e = new SessionEstimators('experimental')
  const at = e.registerOffload()
  for (let i = 0; i < 10; i++) e.registerOffload()
  const prior = e.offloadAlpha
  e.registerReread(at)
  assert.equal(e.offloadAlpha, prior + 0.95)
  assert.equal(e.offloadAlpha + e.offloadBeta, 20)
  e.observeReuse(10, true)
  assert.equal(e.observeReuse(10, true), false)
  e.onUserTurn()
  const boosted = e.getTau()
  e.onUserTurn()
  assert.equal(e.getTau(), 10 + (boosted - 10) * 0.9)
  assert.equal(e.getDoneMissRate(), 0.81)
  for (let i = 0; i < 50; i++) e.observeStep(i * 100000, 12000)
  assert.equal(e.deltas.length, 20)
  assert.equal(e.getBrakingMargin(450000, 12000), 24000)
  assert.equal(e.getBrakingMargin(10000, 12000), 3500)
  e.observeCompaction({ kind: 'delete', removedTokens: 200, summaryTokens: 0 })
  assert.equal(e.getCarrySteps(), 22)
})

test('256 tracked offloads survive serialization, credit once and settle by preset', () => {
  let s = { preset: 'experimental', calls: 1, recallHits: 0, recentReads: [] }
  for (let i = 0; i < 300; i++) registerOffload(s, String(i))
  assert.equal(s.pendingOffloads.length, 256)
  assert.equal(s.pendingOffloads[0].target, '44')
  s = JSON.parse(JSON.stringify(s))
  observeInvocation(s, {}, true, true)
  assert.equal(s.pendingOffloads.length, 256)
  observeRecall(s, { target: '299', calls: 1 })
  const q = economics(s).q
  assert.ok(q > 1 / 22)
  observeRecall(s, { target: '299', calls: 1 })
  assert.equal(economics(s).q, q)
  assert.equal(s.reused, 1)
  configure(s, { preset: 'latest' })
  registerOffload(s, 'new')
  observeInvocation(s, {}, true, false)
  assert.ok(!s.pendingOffloads.some(t => t.target === 'new'))
  const switched = { calls: 1, preset: 'experimental', recentReads: [], recallHits: 0 }
  registerOffload(switched, 'late')
  configure(switched, { preset: 'latest' })
  observeRecall(switched, { target: 'late', calls: 1 })
  assert.equal(economics(switched).q, 2 / 11)
  const normal = { calls: 0 }
  registerOffload(normal, 'a')
  normal.calls = 10
  observeInvocation(normal, {}, false, false)
  assert.equal(economics(normal).q, 1 / 11)
})

test('real model deltas advance physical watermark once per sample and freeze suppresses warnings', t => {
  const f = fixture(t)
  const call = () => f.hook('PreInvocation', { invocationNum: 0 })
  const config = settings => context(f.root, f.input.conversationId, { action: 'configure', ...settings })
  append(f.input, model(1, 421000, 0))
  assert.deepEqual(call(), {})
  assert.equal(f.state().checkpointWarnTokens, 438000)
  config({ frozen: true, preset: 'experimental' })
  append(f.input, model(2, 431000, 0))
  assert.deepEqual(call(), {})
  assert.equal(f.state().p90, 10000)
  assert.equal(f.state().brakingMargin, 20400)
  assert.equal(f.state().checkpointWarnTokens, 429600)
  assert.deepEqual(f.hook('PreToolUse', { toolCall: tool('cat file') }), {})
  config({ frozen: false })
  assert.match(JSON.stringify(call()), /live_compact_notice/)
  assert.equal(f.state().estimators.deltas.length, 5)
  assert.ok(f.hook('PreToolUse', { toolCall: tool('cat file') }).overwrite)
})

test('literal shell operands, program arguments, redirections and Windows roots', () => {
  const parse = (command, root) => readTargets('run_command', JSON.stringify({ CommandLine: command }), root)
  const out = 'tool-out/t01.txt'
  for (const command of [
    'grep -A 2 token ' + out, 'rg -g "*.txt" pattern ' + out, 'sed -n "1,3p" ' + out,
    'awk -F : "{print}" ' + out, 'jq --arg k name . ' + out,
    'env KEY=value command cat <' + out, 'cat ' + out + ' 2>tool-out/log',
    String.raw`cat C:\work\.penro\own\tool-out\t01.txt`,
    String.raw`cat "\\server\share\tool-out\t01.txt"`
  ]) assert.deepEqual(parse(command), [out], command)
  for (const command of ['rg ' + out + ' src', 'sed -i x ' + out, 'echo ' + out,
    'false && cat ' + out, 'cat x > ' + out, 'jq --arg key ' + out + ' .', 'rm ' + out]) {
    assert.deepEqual(parse(command), [], command)
  }
  assert.deepEqual(parse(String.raw`cat \\server\share\tool-out\t01.txt`, String.raw`\\server\share`), [out])
  assert.deepEqual(parse('cat /work/.penro/else/tool-out/t01.txt', '/work/.penro/own'), [])
  assert.deepEqual(fileTargets('run_command', { CommandLine: "grep -e token 'sub/a file.txt'" }, '/work'),
    ['/work/sub/a file.txt'])
  assert.deepEqual(readTargets('grep_search', { Query: out, SearchPath: 'src' }), [])
  assert.deepEqual([...failedCalls([{ isError: true, resultFor: 'a' }, { resultErrors: { b: true, c: false } }])], ['a', 'b'])
})

test('wildcard native reads count successful completions across tools, never failed calls or queries', t => {
  for (const name of ['PreToolUse', 'PostToolUse']) assert.equal(layout('win32').hooks['live-compact'][name][0].matcher, '*')
  const f = fixture(t)
  const id = f.input.conversationId
  function pair(name, args, step, error) {
    update(f.root, id, s => { s.calls = step })
    const input = { ...f.input, toolCall: { name, args, id: 'step-' + step } }
    const response = handle(f.root, { ...input, hookEventName: 'PreToolUse' })
    assert.equal(!!response.overwrite, name === 'run_command')
    handle(f.root, { ...input, hookEventName: 'PostToolUse', error })
  }
  pair('read_file', { path: 'private-name.txt' }, 1)
  pair('view_file', { AbsolutePath: join(f.input.cwd, 'private-name.txt') }, 2, 'failed')
  pair('grep_search', { Query: 'private-name.txt', SearchPath: 'src' }, 3)
  const bare = { ...f.input, toolCall: { name: 'view_file', args: { path: 'private-name.txt' } } }
  handle(f.root, { ...bare, hookEventName: 'PreToolUse' })
  handle(f.root, { ...bare, hookEventName: 'PostToolUse', error: true })
  assert.equal(f.state().tau, 10)
  pair('run_command', { CommandLine: 'cat private-name.txt' }, 5)
  assert.equal(f.state().tau, 7.5 + 1 / Math.LN2)
  assert.ok(!JSON.stringify(f.state()).includes('private-name'))
  assert.deepEqual(f.state().pendingReads, [])
})

test('external MCP uses only flushed, matching, successful text and preserves exact bytes', t => {
  const f = fixture(t)
  const full = join(f.base, 'transcript_full.jsonl')
  const toolCall = { name: 'call_mcp_tool', id: 'c', args: { ToolName: 'lookup' } }
  const post = extra => handle(f.root, { ...f.input, hookEventName: 'PostToolUse', stepIdx: 7, toolCall, ...extra })
  const output = JSON.stringify([{ id: 7, text: 'Ω\n'.repeat(18000) }]) + '\r\n'
  const row = { type: 'MCP_TOOL', step_index: 7, tool_call_id: 'c', result: output }
  const write = r => fs.writeFileSync(full, JSON.stringify(r) + '\n')
  assert.deepEqual(post(), {})
  fs.writeFileSync(full, '{"step_index":7,"result":"partial')
  assert.deepEqual(post(), {})
  for (const variant of [{ step_index: 6 }, { step_index: 8 }, { error: true }, { source: 'MODEL' },
    { tool_call_id: 'other' }, { result: 'abc' }, { status: 'RUNNING' },
    { result: { content: [{ type: 'image', data: output }] } }]) {
    write({ ...row, ...variant })
    assert.deepEqual(post(), {})
  }
  write(row)
  for (const name of ['live_compact_context', 'mcp_live_compact_context', 'mcp__live-compact__live_compact_app_inspect',
    'view_file', 'write_file']) assert.deepEqual(post({ toolCall: { ...toolCall, name } }), {})
  assert.deepEqual(post({ toolCall: { ...toolCall, args: { ToolName: 'live_compact_dashboard' } } }), {})
  assert.deepEqual(post({ error: 'failed' }), {})
  assert.equal(f.state().archivedOutputs, 0)
  const card = post()
  assert.deepEqual(post(), {})
  assert.match(card.overwriteResult, /JSON array \(1\) keys: id, text/)
  assert.equal(get(f.root, f.input.conversationId, f.state().recent[0].target, false).data.toString(), output)
  write({ step_index: 7, mcp_tool: { result: { content: [{ type: 'text', text: output }] } } })
  assert.match(post({ toolCall: { ...toolCall, name: 'mcp_data_query' } }).overwriteResult, /shadow:ingress:/)
  context(f.root, f.input.conversationId, { action: 'configure', frozen: true })
  assert.deepEqual(post(), {})
  assert.equal(f.state().archivedOutputs, 2)
})

test('read observations survive a writer interruption, are folded once and stay private', t => {
  const f = fixture(t)
  const id = f.input.conversationId
  const args = { toolCall: { name: 'view_file', id: 'observe-a', args: { AbsolutePath: 'sensitive.txt' } } }
  for (const calls of [1, 5]) {
    update(f.root, id, s => { s.calls = calls })
    f.hook('PreToolUse', args)
    f.hook('PostToolUse', args)
  }
  const path = join(f.root, 'sessions', id + '.reads')
  const saved = fs.readFileSync(path)
  assert.ok(!saved.includes('sensitive.txt'))
  assert.throws(() => update(f.root, id, () => { throw Error('interrupted') }))
  const tau = 7.5 + 1 / Math.LN2
  assert.equal(f.state().tau, tau)
  update(f.root, id, s => { s.calls++ })
  fs.writeFileSync(path + '.batch', saved)
  update(f.root, id, () => {})
  assert.equal(f.state().tau, tau)
  assert.ok(!fs.existsSync(path + '.batch'))
  assert.ok(!JSON.stringify(context(f.root, id, { action: 'stats' })).includes('pendingReads'))
})

test('external MCP honors physical pressure, preset, session disable and duplicate protection', t => {
  const f = fixture(t)
  const id = f.input.conversationId
  const full = join(f.base, 'transcript_full.jsonl')
  const body = 'x'.repeat(8000)
  const toolCall = { name: 'mcp_data_lookup', id: 'lookup' }
  const post = () => handle(f.root, { ...f.input, hookEventName: 'PostToolUse', stepIdx: 11, toolCall })
  const change = (action, preset) => context(f.root, id, { action, preset })
  fs.writeFileSync(full, JSON.stringify({ type: 'MCP_TOOL', step_index: 11, tool_call_id: 'lookup', result: body }))
  update(f.root, id, s => { s.promptTokens = 435999 })
  assert.deepEqual(post(), {})
  update(f.root, id, s => { s.promptTokens++ })
  for (const preset of ['paper-v1', 'experimental']) {
    change('configure', preset)
    assert.deepEqual(post(), {})
  }
  change('configure', 'latest')
  change('disable')
  const open = fs.openSync
  const probe = t.mock.method(fs, 'openSync', (...args) => open(...args))
  assert.deepEqual(post(), {})
  assert.ok(!probe.mock.calls.some(({ arguments: args }) => args[0] === full))
  probe.mock.restore()
  assert.equal(f.state().archivedOutputs, 0)
  change('enable')
  assert.match(post().overwriteResult, /shadow:ingress:/)
  assert.deepEqual(post(), {})
  assert.equal(f.state().archivedOutputs, 1)
  assert.equal(get(f.root, id, f.state().recent[0].target, false).data.toString(), body)
})

test('disabled hooks keep telemetry but suppress wrapping, badges, notices and automatic recovery', t => {
  const f = fixture(t)
  const id = f.input.conversationId
  const ctx = (action, extra) => context(f.root, id, { action, ...extra })
  const invoke = () => f.hook('PreInvocation', { invocationNum: 0 })
  const toolCall = tool('cat text')
  f.hook('SessionStart')
  ctx('checkpoint', { summary: 'kept' })
  ctx('disable')
  assert.deepEqual(f.hook('PreToolUse', { toolCall }), {})
  assert.ok(f.hook('PreToolUse', { toolCall, conversationId: 'another' }).overwrite)
  stage(f.root, id, toolCall.id, 'stale', 0)
  assert.deepEqual(f.hook('PostToolUse', { toolCall }), {})
  update(f.root, id, s => { s.archivedOutputs++ })
  append(f.input, model(1, 4000, 0))
  assert.deepEqual(invoke(), {})
  append(f.input, model(2))
  assert.deepEqual(invoke(), {})
  append(f.input, { type: 'CHECKPOINT', step_index: 3 })
  assert.deepEqual(invoke(), {})
  assert.equal(ctx('stats').compactions, 1)
  assert.equal(ctx('stats').promptTokens, 451302)
  ctx('enable')
  assert.deepEqual(f.hook('PostToolUse', { toolCall }), {})
  assert.deepEqual(invoke(), {})
  assert.ok(f.hook('PreToolUse', { toolCall }).overwrite)
  append(f.input, model(4))
  assert.match(JSON.stringify(invoke()), /live_compact_notice/)
  append(f.input, { type: 'CHECKPOINT', step_index: 5 })
  assert.match(JSON.stringify(invoke()), /penro_directory.*kept/)
})

test('native catalog views and failed archive reads never earn miss or reuse credit', t => {
  const f = fixture(t)
  const target = 'ingress:' + 'b'.repeat(32)
  update(f.root, f.input.conversationId, s => { s.recent = [{ target, calls: 0 }] })
  function pair(path, result) {
    const toolCall = { name: 'view_file', id: 'view', args: { path } }
    const event = { ...f.input, toolCall }
    handle(f.root, { ...event, hookEventName: 'PreToolUse' })
    handle(f.root, { ...event, hookEventName: 'PostToolUse', toolResult: result })
  }
  for (const path of ['.penro/catalog', '.penro/own/catalog/index.json']) pair(path, {})
  for (const result of [{ isError: true }, { error: 'unavailable' }, { status: 'FAILED' },
    { success: false }, { exitCode: 2 }]) pair(target, result)
  assert.equal(f.state().estimators.archiveMisses, 0)
  assert.equal(f.state().recallHits, 0)
  assert.equal(f.state().tau, 10)
  pair(target, { exitCode: 0 })
  pair(target + '#L2-L5', { exitCode: 0 })
  assert.equal(f.state().estimators.archiveMisses, 1)
  assert.equal(f.state().recallHits, 1)
})
