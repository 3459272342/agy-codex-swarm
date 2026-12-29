import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChildProcess } from 'node:child_process';
import {
  DEFAULT_TEST_RE, normRel, matchesPathRule, matchesPrefixRule, checkScope, precheckManifestPathRules,
  extractCommandInfo, extractUsage, isReadonlyCommand, analyzeJsonlTrace,
  detectOfflineDependencyHint, normalizeTestCommands, runFallbackTests
} from './verify.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-verify-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('literal files and directory prefixes match only on path boundaries', () => {
  assert.equal(matchesPrefixRule, matchesPathRule);
  const dir = 'backend/internal/service';
  assert.equal(normRel('.\\backend\\internal\\service'), dir);
  for (const rule of [dir, dir + '/']) {
    assert.equal(matchesPathRule(dir + '/sub/foo.go', rule), true);
    assert.equal(matchesPathRule(dir + 's/foo.go', rule), false);
  }
  const file = dir + '/foo.go';
  assert.equal(matchesPathRule(file, file), true);
  assert.equal(matchesPathRule(file + '.bak', file), false);
  assert.equal(matchesPathRule(file.toUpperCase(), file), false);
  assert.equal(matchesPathRule(file, ''), false);
});

test('glob stars and question marks have distinct separator semantics', () => {
  const cases = [
    ['backend/internal/service/openai_codex_*.go', 'backend/internal/service/openai_codex_a.go', true],
    ['backend/internal/service/openai_codex_*.go', 'backend/internal/service/openai_codex_.go', true],
    ['backend/internal/service/openai_codex_*.go', 'backend/internal/service/openai_codex_a/b.go', false],
    ['backend/internal/service/openai_codex_*.go', 'backend/internal/service/sub/openai_codex_a.go', false],
    ['backend/**/openai_*.go', 'backend/openai_a.go', true],
    ['backend/**/openai_*.go', '.\\backend\\internal\\service\\openai_a.go', true],
    ['backend/**/openai_*.go', 'backend/internal/openai_aXgo', false],
    ['**/a/**/b', 'a/b', true],
    ['**/a/**/b', 'x/a/y/z/b', true],
    ['src/*', 'src/x/y', false],
    ['src\\**', 'src/x/y', true],
    ['src/?.js', 'src/例.js', true],
    ['src/?.js', 'src/a1.js', false],
    ['src/?.js', 'src//.js', false],
    ['src/?.js', 'src/.js', false]
  ];
  for (const [rule, file, expected] of cases) assert.equal(matchesPathRule(file, rule), expected, rule + ' vs ' + file);
});

test('glob literals escape regexp metacharacters', () => {
  const literal = 'a.+^$()[]{}|';
  assert.equal(matchesPathRule(literal + '-file.go', literal + '-*.go'), true);
  assert.equal(matchesPathRule('axb.go', 'a.b.*'), false);
  assert.equal(matchesPathRule('a.go', '[ab].*'), false);
});

test('scope gives forbidden rules priority, ignores only the configured metadata directory', () => {
  assert.deepEqual(checkScope(['.codex-swarm\\state.json', 'src/a.js', 'src/private/b.js', 'lib/c.js'],
    ['src/**/*.js'], ['**/private/?.js']), {
    scope_ok: false,
    scope_violations: [
      { file: 'src/private/b.js', reason: 'forbidden_path' },
      { file: 'lib/c.js', reason: 'outside_allowed_paths' }
    ]
  });
  assert.deepEqual(checkScope(['.meta/log', 'lib/a'], [], ['.meta/'], '.meta'), { scope_ok: true, scope_violations: [] });
  assert.equal(checkScope(['.codex-swarm-other/a'], ['src']).scope_ok, false);
});

test('precheck suggests * for file prefixes only and skips readonly, existing and explicit rules', t => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, 'src', 'folder'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'foo_bar.go'), '');
  const warnings = precheckManifestPathRules(root, [
    { id: 'skip', mode: 'readonly', allowed_paths: ['missing'], forbidden_paths: ['src/foo_'] },
    { id: 'a', allowed_paths: ['src', 'src/foo_bar.go', 'new/', 'new\\', 'src/*.go', 'a?', 'src/foo_'] },
    { id: 'b', mode: 'write', forbidden_paths: ['src/fol', 'not/yet.go'] }
  ]);
  assert.deepEqual(warnings.map(({ message, ...w }) => w), [
    { task_id: 'a', field: 'allowed_paths', rule: 'src/foo_', suggestion: 'src/foo_*' },
    { task_id: 'b', field: 'forbidden_paths', rule: 'src/fol', suggestion: null },
    { task_id: 'b', field: 'forbidden_paths', rule: 'not/yet.go', suggestion: null }
  ]);
  assert.match(warnings[0].message, /src\/foo_\*/);
  assert.match(warnings[1].message, /不存在/);
});

test('readonly wrappers, pipelines, comparisons, and checks', () => {
  for (const command of [
    '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "git status --short; git diff --stat"',
    "pwsh.exe -c 'Get-ChildItem src | Select-Object -First 10'",
    'cmd /c "git status && git log -1"', 'cmd.exe /C git show HEAD',
    'bash -lc "pwd && git rev-parse HEAD"', "/bin/sh -c 'cat a | head -n 2'",
    'bash -c "git branch --show-current"', 'git ls-files | wc -l',
    'powershell -Command "Get-Content a 2>&1 | Measure-Object"',
    'git status 2>&1', 'Get-Item a | Format-List', 'Test-Path a',
    'Get-ChildItem | Where-Object { $_.Length -gt 0 } | Sort-Object Length | Format-Table',
    'Where-Object Count -lt 2', 'Where-Object Count -le 2', 'Where-Object Count -ge 2',
    'go vet ./...', 'tsc --noEmit', 'pnpm typecheck', 'pnpm run typecheck',
    'npm run typecheck', 'cargo check --workspace', 'node --check scripts/verify.mjs',
    'ls', 'dir', 'tail a', 'Select-String abc a', 'rg "a|b" src', 'grep a src',
    'findstr test file', 'echo ok', 'Write-Host ok', 'sha256sum file', 'Get-FileHash file'
  ]) assert.equal(isReadonlyCommand(command), true, command);
});

test('read-only inspections allow literal directories and explicitly safe Git config', () => {
  for (const cmd of [
    'git -c core.safecrlf=false diff --check', 'git --no-optional-locks diff --check',
    'git --no-pager grep -n foo', 'git --no-lazy-fetch -C "repo dir" -c CORE.QuotePath=false status',
    'git -c core.safecrlf="false" -c "color.ui=never" log -SFOO',
    "git -C 'C:\\work tree' --no-pager -c diff.algorithm=histogram -c diff.renames=true log",
    'git -c core.autocrlf=input -c core.filemode=false rev-parse HEAD',
    'git -c color.diff.meta=blue -c status.short=true -c grep.lineNumber=true -c i18n.logOutputEncoding=UTF-8 show',
    'go -C backend vet ./...', 'go.exe -C "backend dir" vet ./...', 'go.exe vet ./...',
    'Get-Process -Name go', 'Get-Process | Select-Object Id,Name',
    'node --check file.mjs', 'node --check "some dir/file.mjs"', "node.exe --check 'file.js'"
  ]) assert.equal(isReadonlyCommand(cmd), true, cmd);
});

test('Git globals and inspection pipelines cannot hide writes or external helpers', () => {
  for (const cmd of [
    'git -c core.fsmonitor=evil status', 'git -c diff.external=evil diff',
    'git -c alias.status=!evil status', 'git -c core.pager=evil log',
    ...['core.sshCommand', 'CORE.HOOKSPATH', 'credential.helper', 'filter.foo.clean',
      'diff.foo.textconv', 'color.foo.textconv', 'unknown.key']
      .map(key => 'git --no-pager -c color.ui=false -c ' + key + '=evil status'),
    'git -c core.safecrlf diff', 'git -c core.safecrlf=false add x', 'git -C "bad;path" status',
    'git -C repo extra diff', 'git --exec-path=bin log', 'git --git-dir .git status',
    'git --no-pager grep --open-files-in-pager=evil foo', 'git grep -Oevil foo', 'git grep "-nOevil" foo',
    'git -C repo diff --ext-diff', 'git -c core.safecrlf=false diff "--output=patch"',
    'git --no-pager grep foo > file', 'git -C repo status | Out-File log',
    'go -C backend vet -vettool=evil ./...', 'go.exe vet --vettool evil', 'go vet -o out ./...',
    'go -C backend vet -toolexec=evil', 'go -C "bad|path" vet', 'go -C backend build vet',
    'Get-Process | Stop-Process', 'Get-Process | ForEach-Object Stop-Process', 'Get-Process | Out-File log'
  ]) assert.equal(isReadonlyCommand(cmd), false, cmd);
});

test('unknown or mutating segments and redirections invalidate a complete wrapper', () => {
  for (const command of [
    '', 'git status | unknown', 'git status || git diff', 'git status & git diff', 'git status &&',
    'git status\nrm file', 'git status | tee log', 'git diff --output=patch', 'git branch new-name',
    'git diff "--output=patch"', "cmd /c \"echo 'ok & del file'\"",
    "cmd /c \"echo 'ok\ndel file'\"", 'echo "ok\\"; del file; echo \\"done"',
    'cmd /s /c "git status" && del file && "git status"',
    'git branch -D dev', 'rg --pre tool pattern', 'tsc --noEmit false', 'node --check -e code',
    'pwsh -c "echo $(Set-Content a b)"', "sh -c 'echo $(touch x)'", 'echo ' + '\x60touch x\x60',
    'powershell -Command "git status; npm install"', 'cmd /c "git diff && pnpm install"',
    'bash -lc "go vet ./... | tee output"', 'pwsh -c "git status', 'pwsh -c "git status" ; unknown',
    'echo ok; python -c pass', 'node -e "1"', 'cargo add thing', 'sed -i s/a/b/ file',
    ...['>', '>>', '1>', '2>', '*>', '2>&1 >', '12>&1'].map(op => 'cmd.exe /c "git status ' + op + ' out"'),
    ...['Set-Content', 'Add-Content', 'Out-File', 'Remove-Item', 'Move-Item', 'Copy-Item', 'New-Item']
      .map(cmd => 'pwsh -NoProfile -Command "git status | ' + cmd + ' file"'),
    ...['rm', 'mv', 'cp', 'touch', 'mkdir'].map(cmd => "bash -c 'ls && " + cmd + " file'"),
    ...['add', 'commit', 'checkout', 'switch', 'reset', 'apply', 'clean', 'rm', 'mv', 'merge', 'rebase']
      .map(cmd => 'powershell.exe -c "git status; git ' + cmd + ' x"')
  ]) assert.equal(isReadonlyCommand(command), false, command);
});

const completed = { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 } };
function executed(command, exit_code = 0) {
  return { type: 'item.completed', item: {
    type: 'command_execution', command, exit_code, status: exit_code ? 'failed' : 'completed'
  } };
}

function makeTrace(t) {
  const file = path.join(tempDir(t), 'trace.jsonl');
  return (events, pattern) => {
    const lines = events.map(e => JSON.stringify(e));
    fs.writeFileSync(file, ['{broken', ...lines, ''].join('\r\n'));
    return analyzeJsonlTrace(file, pattern);
  };
}

test('extracts current and legacy command and token events', () => {
  assert.deepEqual(extractCommandInfo(executed('npm test')), {
    isCommand: true, command: 'npm test', status: 'completed', exitCode: 0, phase: 'end'
  });
  assert.equal(extractCommandInfo({ ...executed('a'), type: 'item.started' }).phase, 'start');
  assert.equal(extractCommandInfo({ type: 'exec_command_begin', command: ['git', 'status'] }).phase, 'start');
  assert.deepEqual(extractCommandInfo(completed), { isCommand: false });
  assert.deepEqual(extractUsage({ turn: { usage: { input_tokens: '3' } } }),
    { input_tokens: 3, cached_input_tokens: 0, output_tokens: 0 });
  assert.equal(extractUsage({}), null);
  for (const name of ['vitest', 'jest', 'pytest', 'go test', 'cargo test', 'npm test', 'pnpm test', 'node --test']) {
    assert.match(name, DEFAULT_TEST_RE);
  }
});

test('successful test remains verified after wrapped readonly checks; accumulates usage and ignores damaged lines', t => {
  const trace = makeTrace(t);
  const pass = { type: 'exec_command_end', command: ['bash', '-lc', 'go test ./...'], exit_code: 0 };
  const result = trace([
    { type: 'thread.started', thread_id: 'tid', token_usage: { output_tokens: 3 } },
    { item: { type: 'file_change' } }, pass, executed('powershell -Command "git status --short"'),
    executed('go vet ./...'), executed('pwsh -c "tsc --noEmit"'), completed
  ]);
  assert.deepEqual(result, {
    thread_id: 'tid', verified: true, reason: 'ok', last_pass_cmd: 'bash -lc go test ./...', events_parsed: 7,
    usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 5 }
  });
});

test('post-test Git checks and process inspection keep the original passing evidence', t => {
  const trace = makeTrace(t);
  const pass = executed('go test ./...');
  const checks = [executed('git -c core.safecrlf=false diff --check'), executed('Get-Process -Name go')];
  const result = trace([pass, ...checks, completed]);
  assert.equal(result.verified, true);
  assert.equal(result.last_pass_cmd, 'go test ./...');
  assert.equal(trace([pass, ...checks, executed('Get-Process | Stop-Process'), completed]).verified, false);
});

test('streaming trace handles split UTF-8, oversized events, CRLF, damage and an unterminated final event', t => {
  const file = path.join(tempDir(t), 'trace.jsonl');
  assert.deepEqual(analyzeJsonlTrace(file), {
    thread_id: null, verified: false, reason: 'turn_incomplete', last_pass_cmd: null, events_parsed: 0,
    usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 }
  });
  const chunk = 64 * 1024;
  const start = '{"padding":"';
  const middle = '","thread_id":"';
  // Place byte one of a four-byte code point at the very end of the first read.
  const prefix = start + 'x'.repeat(chunk - 1 - start.length - middle.length) + middle;
  const first = prefix + '🚀测试","token_usage":{"input_tokens":7}}';
  const oversized = JSON.stringify({ text: 'y'.repeat(3 * chunk), item: { type: 'file_change' } });
  const pass = JSON.stringify(executed('node --test'));
  fs.writeFileSync(file, [first, pass, '{bad', '', 'null', oversized, pass, JSON.stringify(completed)].join('\r\n'));
  t.mock.method(fs, 'readFileSync', () => assert.fail('whole trace read'));
  const reads = t.mock.method(fs, 'readSync');
  const result = analyzeJsonlTrace(file);
  assert.deepEqual(result, {
    thread_id: '🚀测试', verified: true, reason: 'ok', last_pass_cmd: 'node --test', events_parsed: 5,
    usage: { input_tokens: 17, cached_input_tokens: 4, output_tokens: 2 }
  });
  assert.ok(reads.mock.callCount() >= 5);
  for (const { arguments: args } of reads.mock.calls) assert.ok(args[3] <= chunk);
  fs.appendFileSync(file, '\n' + JSON.stringify(executed('touch changed')) + '\n{"partial":');
  assert.equal(analyzeJsonlTrace(file).reason, 'commands_run_after_last_passing_test');
});

test('trace requires passing evidence after all modifications and a completed turn', t => {
  const trace = makeTrace(t);
  const pass = executed('node --test scripts/verify.test.mjs');
  for (const cmd of ['pwsh -c "git status > file"', 'git status; touch src', 'npm test; rm file', 'git add .']) {
    const result = trace([pass, executed(cmd), completed]);
    assert.equal(result.verified, false, cmd);
    assert.equal(result.reason, 'commands_run_after_last_passing_test');
  }
  assert.equal(trace([pass, { item: { type: 'apply_patch' } }, completed]).reason, 'files_modified_after_last_passing_test');
  assert.equal(trace([pass]).reason, 'turn_incomplete');
  assert.equal(trace([executed('echo "npm test"'), completed]).reason, 'no_test_command_found');
  assert.match(trace([pass, executed('npm test', 1), completed]).reason, /^test_failed:/);
  assert.equal(trace([executed('npm test', 1), pass, completed]).verified, true);
  assert.equal(trace([executed('make check'), completed], '^make check$').verified, true);
});

const powershell = '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command ';

test('trace recognizes test runners with directory and project options', t => {
  const trace = makeTrace(t);
  for (const cmd of [
    'go -C backend test -count=1 ./internal/service -run "TestOpenAIWS|TestCodexOAuthWS"',
    "go.exe -C 'backend dir' test ./... -run 'TestA|TestB'",
    'cargo --offline --manifest-path "backend dir/Cargo.toml" test',
    'pnpm --dir frontend test', 'pnpm.cmd -C apps/web run test',
    'npm --prefix ./client test', 'npm.cmd --prefix="client app" run test'
  ]) {
    assert.match(cmd, DEFAULT_TEST_RE);
    assert.equal(trace([executed(cmd), completed]).verified, true, cmd);
  }
});

test('trace unwraps Windows shell scripts with multiline setup and quoted test patterns', t => {
  const trace = makeTrace(t);
  for (const cmd of [
    powershell + "'Set-Location backend\r\n\r\ngo test ./... -run \"TestA|TestB\"'",
    powershell + '"$env:NODE_OPTIONS=\'--test-isolation=none\'\nnode --test scripts/verify.test.mjs"',
    powershell + "'$env:NODE_OPTIONS='--test-isolation=none'\nnode --test scripts/verify.test.mjs'",
    powershell + '"go -C backend test -run \\"TestA|TestB\\" ./internal/service"',
    powershell + "'go -C backend test -run \\\"TestA|TestB\\\"; git status;'",
    powershell + "'go -C backend test -run ''TestA|TestB''; git status'",
    'pwsh.exe -NoProfile -c "Set-Location backend; go test ./...; git status"',
    'pwsh -c \'go test ./...\n git diff --stat\n git status\'',
    'cmd.exe /d /s /c "go -C backend test -run \\"TestA|TestB\\" && git status"',
    'cmd.exe /d /s /c "go -C backend test -run "TestA|TestB" && git status"',
    'bash -lc \'cd backend && go test ./... -run "TestA|TestB" && git diff --stat\'',
    'bash -lc "pwsh -c \'go -C backend test; git status\'"',
    'Set-Location backend; go test ./...; git status'
  ]) {
    const result = trace([executed(cmd), completed]);
    assert.equal(result.verified, true, cmd);
    assert.equal(result.last_pass_cmd, cmd);
    assert.match(trace([executed(cmd, 7), completed]).reason, /^test_failed:/, cmd);
  }
});

test('printed commands, option values and non-test subcommands are not evidence', t => {
  const trace = makeTrace(t);
  for (const cmd of [
    'echo "go test"', 'Write-Host "npm test"', powershell + "'Write-Host \"go -C backend test\"'",
    'bash -lc \'echo "ignored; go test"\'', 'pwsh -c "Write-Host \\"ok; npm test\\""',
    'git status; echo "npm test"', 'npm install test', 'npm --prefix "dir test" install',
    'go -C test build ./...', 'cargo --manifest-path test check', 'pnpm --dir web add test',
    'echo ok # ; go test', 'echo ok \\; go test', 'git status || go test',
    'cmd /c "echo ok; go test"', 'cmd /c "echo "go test""'
  ]) assert.equal(trace([executed(cmd), completed]).reason, 'no_test_command_found', cmd);
  assert.equal(trace([executed('echo "npm test"'), completed], 'npm test').verified, false);
});

test('only read-only checks may follow a passing test inside or outside a wrapper', t => {
  const trace = makeTrace(t);
  const pass = executed('go -C backend test ./...');
  const readonly = powershell + "'git status\r\ngit diff --stat'";
  assert.equal(isReadonlyCommand(readonly), true);
  assert.equal(trace([pass, executed(readonly), completed]).verified, true);
  for (const tail of [
    'Set-Content src.go changed', 'git add .', 'git status > status.txt', 'unknown-tool',
    'git status | Out-File log', 'git diff --output=patch', 'npm install', 'git status\nRemove-Item src.go'
  ]) {
    const after = powershell + "'git status; " + tail + "'";
    const same = powershell + "'go -C backend test -run \"TestA|TestB\"\n" + tail + "; git status'";
    assert.equal(isReadonlyCommand(after), false, tail);
    assert.equal(trace([pass, executed(after), completed]).verified, false, tail);
    assert.equal(trace([executed(same), completed]).verified, false, same);
  }
  const compound = executed(powershell + "'go test ./...; git status'");
  assert.equal(trace([compound, { item: { type: 'file_change' } }, completed]).reason,
    'files_modified_after_last_passing_test');
});

test('offline dependency signatures distinguish package/network failures from code failures', () => {
  for (const msg of [
    'error: failed to select a version for foo', 'error: no matching package named xyz found',
    'ERR_PNPM_FETCH_403', 'ERR_PNPM_META_FETCH_FAIL', 'ERR_PNPM_NO_OFFLINE_TARBALL',
    'Get "https://proxy.golang.org/pkg": read error', 'dial tcp: lookup pkg: no such host',
    'Could not resolve host: example.org', 'failed to download crate', 'getaddrinfo EAI_AGAIN',
    'ENOTFOUND', 'network access is disabled', 'module lookup disabled by GOPROXY=off'
  ]) assert.equal(detectOfflineDependencyHint(msg), 'offline_dependency_missing', msg);
  for (const msg of ['error[E0308]: mismatched types', 'AssertionError: 1 !== 2', 'undefined: Foo', '']) {
    assert.equal(detectOfflineDependencyHint(msg), null);
  }
});

test('test_cmds takes precedence, falling back to nonblank test_cmd', async () => {
  assert.deepEqual(normalizeTestCommands('legacy', [' a ', null, 42, '', 'b']), ['a', 'b']);
  assert.deepEqual(normalizeTestCommands(' legacy ', [' ']), ['legacy']);
  assert.deepEqual(normalizeTestCommands(null), []);
  assert.deepEqual(await runFallbackTests('.', ' '), { status: 'NO_TEST_CMD', exit_code: null, tail: '', duration_ms: 0 });
});

const node = code => 'node -e "' + code + '"';
const mark = node("require('node:fs').writeFileSync('marker', 'yes')");

test('fallback passes quoted pipes, spaces and the Go cache to a native child unchanged', async t => {
  const dir = tempDir(t);
  const check = node("require('node:assert/strict').deepEqual(process.argv.slice(1),['-C','backend dir','test','-run','TestOpenAIWS|TestCodexOAuthWS']);require('node:assert/strict').equal(process.env.GOCACHE,process.cwd())");
  const result = await runFallbackTests(dir, [
    node("console.log('A|B')"),
    check + " -- -C 'backend dir' test -run 'TestOpenAIWS|TestCodexOAuthWS'",
    check + ' -- -C "backend dir" test -run "TestOpenAIWS|TestCodexOAuthWS"'
  ], { env: { GOCACHE: path.resolve(dir) } });
  assert.equal(result.status, 'FALLBACK_PASS', result.tail);
  assert.equal(result.passed_cmds, 3);
});

test('fallback preserves quoted arguments and native exit codes across command chains', async t => {
  const dir = tempDir(t);
  for (const op of ['&&', ';']) {
    const cmd = mark + ' ' + op + ' node -e \'console.log("A|B",process.argv[1]);process.exitCode=17\' -- "TestA|TestB"';
    const result = await runFallbackTests(dir, cmd);
    assert.equal(result.status, 'FALLBACK_FAIL');
    assert.equal(result.exit_code, 17, result.tail);
    assert.match(result.tail, /A\|B TestA\|TestB/);
    assert.equal(fs.readFileSync(path.join(dir, 'marker'), 'utf8'), 'yes');
    fs.unlinkSync(path.join(dir, 'marker'));
  }
  const result = await runFallbackTests(dir, node("console.log('A|B');process.exitCode=19") + ' && ' + mark);
  assert.equal(result.exit_code, 19, result.tail);
  assert.equal(fs.existsSync(path.join(dir, 'marker')), false);
});

test('fallback executes in order with cwd and merged environment', async t => {
  const dir = tempDir(t);
  const check = node("require('node:assert/strict').equal(require('node:fs').readFileSync('marker','utf8'), process.env.SWARM_VERIFY_VALUE)");
  const result = await runFallbackTests(dir, [mark, check], { env: { SWARM_VERIFY_VALUE: 'yes' } });
  assert.equal(result.status, 'FALLBACK_PASS', result.tail);
  assert.equal(result.exit_code, 0);
  assert.equal(result.passed_cmds, 2);
  assert.equal(result.total_cmds, 2);
  assert.ok(result.duration_ms >= 0);
});

test('second failure stops execution and preserves a hint even when the error scrolls out of the tail', async t => {
  const dir = tempDir(t);
  const fail = node("console.error('ERR_PNPM_FETCH_404'); console.error('x'.repeat(20000)); console.error('end of output'); process.exitCode=7");
  const result = await runFallbackTests(dir, ['node --version', fail, mark]);
  assert.equal(result.status, 'FALLBACK_FAIL');
  assert.equal(result.exit_code, 7);
  assert.equal(result.failed_index, 1);
  assert.equal(result.failed_cmd, fail);
  assert.equal(result.passed_cmds, 1);
  assert.equal(result.total_cmds, 3);
  assert.equal(result.hint, 'offline_dependency_missing');
  assert.match(result.tail, /end of output$/);
  assert.ok(result.tail.length <= 1800);
  assert.equal(fs.existsSync(path.join(dir, 'marker')), false);
});

test('single command reports ordinary errors without an offline hint', async t => {
  const result = await runFallbackTests(tempDir(t), node("console.error('AssertionError'); process.exitCode=1"));
  assert.equal(result.status, 'FALLBACK_FAIL');
  assert.equal(result.failed_index, 0);
  assert.equal(result.total_cmds, 1);
  assert.match(result.tail, /AssertionError/);
  assert.equal(result.hint, undefined);
});

test('post-kill deadline releases a child that never emits close', async t => {
  const dir = tempDir(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kill = t.mock.fn(), unref = t.mock.fn();
  t.mock.method(ChildProcess.prototype, 'spawn', function () {
    this.kill = kill;
    this.unref = unref;
    // No close event: simulate inherited stdio remaining open.
  });
  const killTree = t.mock.fn();
  const pending = runFallbackTests(dir, 'node --version', { timeoutSec: 1, killProcessTree: killTree });
  t.mock.timers.tick(1000);
  assert.equal(killTree.mock.callCount(), 1);
  assert.deepEqual(kill.mock.calls[0].arguments, ['SIGKILL']);
  assert.equal(unref.mock.callCount(), 0);
  t.mock.timers.tick(5000);
  assert.equal(unref.mock.callCount(), 1);
  const result = await pending;
  assert.equal(result.status, 'FALLBACK_TIMEOUT');
  assert.equal(result.exit_code, 124);
  assert.match(result.tail, /TIMEOUT 1s/);
});

test('clean Windows pass deletes its output without reading it', { skip: process.platform !== 'win32' }, async t => {
  const dir = tempDir(t);
  const open = fs.openSync, read = fs.readSync;
  let output, fd, reads = 0;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const handle = open(file, ...args);
    if (/^swarm-test-.*\.log$/.test(path.basename(file))) {
      output = file;
      fd = handle;
    }
    return handle;
  });
  t.mock.method(fs, 'readSync', (handle, ...args) => {
    if (handle === fd) reads++;
    return read(handle, ...args);
  });
  const result = await runFallbackTests(dir, node("console.log('x'.repeat(200000))"));
  assert.equal(result.status, 'FALLBACK_PASS', result.tail);
  assert.equal(result.tail, '');
  assert.ok(output);
  assert.equal(reads, 0);
  assert.equal(fs.existsSync(output), false);
});

test('timeout terminates the running command and skips remaining commands', async t => {
  const dir = tempDir(t);
  const wait = node('setTimeout(function(){}, 5000)');
  const result = await runFallbackTests(dir, [wait, mark], { timeoutSec: 0.3 });
  assert.equal(result.status, 'FALLBACK_TIMEOUT', result.tail);
  assert.equal(result.exit_code, 124);
  assert.equal(result.failed_cmd, wait);
  assert.equal(result.failed_index, 0);
  assert.equal(result.passed_cmds, 0);
  assert.equal(result.total_cmds, 2);
  assert.match(result.tail, /TIMEOUT/);
  assert.equal(fs.existsSync(path.join(dir, 'marker')), false);
});
