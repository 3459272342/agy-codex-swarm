import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeLiveUpdater } from './swarm.mjs';
import { loadRecordedSessionIds } from './storage.mjs';

const cli = fileURLToPath(new URL('./swarm.mjs', import.meta.url));
const repo = path.dirname(path.dirname(cli));

function temp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-integration-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(t, args, cwd = repo, env = process.env, bin = process.execPath) {
  // Capture to a file: the Windows sandbox can deny anonymous pipes (EPERM).
  const output = path.join(temp(t), 'stdout');
  const fd = fs.openSync(output, 'wx');
  try {
    const result = spawnSync(bin, args, {
      cwd, env, stdio: ['ignore', fd, 'inherit'], windowsHide: true, timeout: 15000
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, args.join(' '));
  } finally { fs.closeSync(fd); }
  return fs.readFileSync(output, 'utf8');
}

function gitFixture(t) {
  const root = temp(t), home = temp(t);
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Swarm Test', GIT_COMMITTER_NAME: 'Swarm Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid'
  };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'OMB_SWARM_GOCACHE']) delete env[key];
  const git = (...args) => run(t, args, root, env, 'git').trim();
  git('init', '-q', '-b', 'main');
  const tree = git('write-tree');
  git('update-ref', 'refs/heads/main', git('commit-tree', tree, '-m', 'fixture'));
  const swarm = path.join(root, '.codex-swarm');
  const stateFile = path.join(swarm, 'state.json');
  fs.mkdirSync(swarm);
  const save = state => fs.writeFileSync(stateFile, JSON.stringify(state));
  const load = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  function worktree(id) {
    const dir = path.join(swarm, 'worktrees', id);
    git('worktree', 'add', '-q', '-b', 'swarm/' + id, dir, 'main');
    return dir;
  }
  const invoke = (...args) => JSON.parse(run(t, [cli, ...args], root, env));
  return { root, home, env, swarm, git, save, load, worktree, invoke };
}

test('CLI uses the shared verification module without legacy inline implementations', () => {
  const source = fs.readFileSync(cli, 'utf8');
  const imports = source.match(/import\s*\{([^}]+)\}\s*from ['"]\.\/verify\.mjs['"]/);
  assert.ok(imports);
  for (const name of ['matchesPrefixRule', 'classifyCommand', 'analyzeJsonlTrace', 'runFallbackTests', 'checkScope', 'precheckManifestPathRules']) {
    assert.ok(imports[1].split(',').map(s => s.trim()).includes(name), name);
  }
  assert.doesNotMatch(source, /\bfunction (?:matchesPrefixRule|analyzeJsonlTrace|runFallbackTest|checkScope|normRel|extractCommandInfo|extractUsage)\b/);
  assert.doesNotMatch(source, /\bconst (?:DEFAULT_TEST_RE|READONLY_CMD_RE)\b/);
});

test('accept snapshots dirty work once, preserving the original failure and finish time', t => {
  const { worktree, git, save, load, invoke } = gitFixture(t);
  const dir = worktree('red');
  fs.writeFileSync(path.join(dir, 'reviewed.txt'), 'line\r\n');
  fs.writeFileSync(path.join(dir, '核验 记录.txt'), 'ok');
  const finished = '2025-01-01T00:00:00.000Z';
  save({ tasks: { red: {
    mode: 'write', status: 'failed', model: 'demo', worktree: dir, base_branch: 'main',
    test_verification: { status: 'FALLBACK_FAIL' }, finished_at: finished, commit_sha: 'old'
  } } });
  const result = invoke('accept', '--task', 'red', '--commit', '--reason', '人工核验通过');
  assert.equal(result.accepted, true);
  assert.equal(result.committed, true);
  assert.equal(result.model, 'demo');
  assert.equal(result.commit_sha, git('-C', dir, 'rev-parse', '--short', 'HEAD'));
  assert.notEqual(result.commit_sha, git('rev-parse', '--short', 'main'));
  assert.match(result.diff_stat, /reviewed\.txt/);
  assert.equal(typeof result.storage.combined_bytes, 'number');
  const rec = load().tasks.red;
  assert.equal(rec.status, 'accepted');
  assert.equal(rec.phase, 'done');
  assert.equal(rec.progress, 100);
  assert.equal(rec.finished_at, finished);
  assert.ok(Number.isFinite(Date.parse(rec.accepted_at)));
  assert.equal(rec.acceptance_reason, '人工核验通过');
  assert.equal(rec.test_verification.status, 'FALLBACK_FAIL');
  assert.equal(rec.files_changed_count, 2);
  assert.equal(rec.untracked_or_dirty, '');
  assert.equal(rec.commit_sha, result.commit_sha);
  const again = invoke('accept', '--task', 'red', '--commit');
  assert.equal(again.committed, false);
  assert.equal(again.commit_sha, result.commit_sha);
  assert.equal(again.acceptance_reason, '人工核验放行');
});

test('accept rejects an unknown ID and never snapshots a readonly task', t => {
  const { root, env, save, invoke, git } = gitFixture(t);
  save({ tasks: { audit: { mode: 'readonly', worktree: root, status: 'failed' } } });
  const sha = git('rev-parse', 'HEAD');
  assert.equal(invoke('accept', '--task', 'audit', '--commit').committed, false);
  assert.equal(git('rev-parse', 'HEAD'), sha);
  const file = path.join(root, 'err');
  const fd = fs.openSync(file, 'wx');
  try {
    const res = spawnSync(process.execPath, [cli, 'accept', '--task', 'missing'], {
      cwd: root, env, stdio: ['ignore', 'ignore', fd], windowsHide: true
    });
    assert.equal(res.status, 1);
  } finally { fs.closeSync(fd); }
  assert.match(JSON.parse(fs.readFileSync(file, 'utf8')).error, /missing/);
});

for (const flags of [[], ['--prune-orphans']]) {
  test(`cleanup (${flags[0] || 'default'}) removes orphan worktrees and branches with empty state`, t => {
    const { git, worktree, invoke, save, swarm } = gitFixture(t);
    git('branch', '-m', 'swarm/current');
    git('branch', 'main');
    git('branch', 'swarm/branch-only');
    const dir = worktree('lost');
    const leftover = path.join(swarm, 'worktrees', 'unregistered');
    fs.mkdirSync(leftover);
    fs.writeFileSync(path.join(dir, 'dirty.txt'), 'pending');
    save({ tasks: {} });
    const result = invoke('cleanup', ...flags);
    assert.deepEqual(result.pruned_orphans.worktrees.sort(), ['lost', 'unregistered']);
    assert.deepEqual(result.pruned_orphans.branches.sort(), ['swarm/branch-only', 'swarm/lost']);
    assert.equal(fs.existsSync(dir) || fs.existsSync(leftover), false);
    assert.equal(git('branch', '--format=%(refname:strip=2)').split(/\r?\n/).sort().join(','), 'main,swarm/current');
    assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
  });
}

test('cleanup protects active local tasks with or without a state record', t => {
  const { root, home, git, worktree, save, load, invoke } = gitFixture(t);
  const slots = path.join(home, '.gemini', 'config', 'codex-swarm-slots');
  fs.mkdirSync(slots, { recursive: true });
  const dir = worktree('live');
  const alias = path.join(home, 'repo-alias');
  fs.symlinkSync(root, alias, 'junction');
  const lock = path.join(slots, 'slot-0.lock');
  fs.writeFileSync(lock, JSON.stringify({ repo_root: alias, task_id: 'live', pid: process.pid }));
  save({ wave: 2, tasks: { live: { branch: 'swarm/live', worktree: dir, status: 'running' } } });
  assert.deepEqual(invoke('cleanup').removed, []);
  assert.equal(load().tasks.live.status, 'running');
  save({ tasks: {} });
  assert.deepEqual(invoke('cleanup').pruned_orphans, { worktrees: [], branches: [] });
  assert.ok(fs.existsSync(dir));
  assert.equal(git('branch', '--list', 'swarm/live', '--format=%(refname:strip=2)'), 'swarm/live');
});

// Keep the CLI, Git, verification commands and state real. Substitute only the
// external Codex process and dashboard handshake, without starting a daemon.
function workerFixture(t) {
  const fixture = gitFixture(t);
  const { root, home, env } = fixture;
  const preload = path.join(home, 'worker.mjs');
  fs.writeFileSync(preload, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { EventEmitter } from 'node:events';
    import { PassThrough } from 'node:stream';
    import fs from 'node:fs';
    import path from 'node:path';
    globalThis.fetch = async () => Response.json({ ok: true });
    const spawn = cp.spawn;
    cp.spawn = (bin, args, options) => {
      if (bin !== process.execPath || args[0] !== 'exec') return spawn(bin, args, options);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
      });
      let prompt = '';
      child.stdin.setEncoding('utf8').on('data', chunk => { prompt += chunk; });
      child.stdin.on('finish', () => {
        const cache = options.env.GOCACHE;
        fs.writeFileSync(path.join(options.env.GOTMPDIR, 'exec.json'), JSON.stringify({ args, cache, prompt }));
        if (!options.env.SWARM_FIXTURE_NO_REPLY) {
          fs.writeFileSync(args[args.indexOf('-o') + 1], options.env.SWARM_FIXTURE_REPLY ?? 'done');
        }
        const events = [{ type: 'thread.started', thread_id: 'worker-fixture' }];
        for (const command of JSON.parse(options.env.SWARM_FIXTURE_COMMANDS || '[]')) {
          const item = { type: 'command_execution', command };
          events.push({ type: 'item.started', item },
            { type: 'item.completed', item: { ...item, status: 'completed', exit_code: 0 } });
        }
        events.push({ type: 'turn.completed' });
        child.stdout.end(events.map(event => JSON.stringify(event)).join('\\n') + '\\n');
        child.emit('close', 0);
      });
      return child;
    };
    syncBuiltinESMExports();
  `);
  env.CODEX_BIN = process.execPath;
  fs.writeFileSync(path.join(root, 'spec.md'), 'fixture');
  const invoke = (...args) => JSON.parse(run(t, ['--import', pathToFileURL(preload).href, cli, ...args], root, env));
  const capture = id => JSON.parse(fs.readFileSync(path.join(fixture.swarm, 'tmp', id, 'exec.json'), 'utf8'));
  return { ...fixture, invoke, capture };
}

test('run and resume propagate model, cache and fallback details across waves', t => {
  const { invoke, root, home, env, swarm, load, save, capture } = workerFixture(t);
  const manifest = path.join(root, 'manifest.json');
  const config = path.join(home, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(config));
  fs.writeFileSync(config, 'model = "default-model" # local\r\n[profiles.other]\r\nmodel = "ignored"');
  save({ wave: 1, tasks: { old: { status: 'completed' } } });
  fs.writeFileSync(path.join(root, 'foo_bar.go'), '');
  const check = `node -e "const fs=require('node:fs'),p=process.env;require('node:assert').equal(p.GOCACHE,JSON.parse(fs.readFileSync(require('node:path').join(p.GOTMPDIR,'exec.json'))).cache);fs.statSync(p.GOCACHE)"`;
  const fail = `node -e "console.error('ENOTFOUND');process.exitCode=7"`;
  const task = { id: 'worker', spec: 'spec.md', allowed_paths: ['foo_'], test_cmd: 'legacy', test_cmds: [check, fail] };
  const audit = { id: 'audit', mode: 'readonly', spec: 'spec.md', model: 'task-model' };
  fs.writeFileSync(manifest, JSON.stringify({ wave: 2, model: 'manifest-model', tasks: [task, audit] }));
  const runResult = invoke('run', '--manifest', manifest, '--model', 'cli-model');
  assert.equal(runResult.path_warnings[0].suggestion, 'foo_*');
  assert.deepEqual(runResult.results.map(r => r.model), ['cli-model', 'task-model']);
  const { tasks } = load();
  assert.equal(tasks.old.wave, 1);
  assert.equal(tasks.worker.wave, 2);
  assert.equal(tasks.worker.explicit_model, 'cli-model');
  assert.deepEqual(tasks.worker.test_cmds, [check, fail]);
  const verify = tasks.worker.test_verification;
  assert.equal(verify.status, 'FALLBACK_FAIL');
  assert.equal(verify.failed_cmd, fail, verify.tail);
  assert.equal(verify.failed_index, 1);
  assert.equal(verify.passed_cmds, 1);
  assert.equal(verify.total_cmds, 2);
  assert.equal(verify.exit_code, 7);
  assert.match(verify.tail, /ENOTFOUND/);
  assert.equal(verify.hint, 'offline_dependency_missing');
  assert.ok(verify.duration_ms >= 0);
  const exec = capture('worker');
  assert.equal(exec.cache, path.join(swarm, 'tmp', 'worker', 'go-build'));
  assert.equal(exec.args[exec.args.indexOf('-m') + 1], 'cli-model');
  env.OMB_SWARM_GOCACHE = path.join(home, 'shared');
  const resume = ['resume', '--task', 'worker', '--prompt-file', 'spec.md'];
  const resumed = invoke(...resume);
  assert.equal(resumed.model, 'cli-model');
  assert.equal(resumed.test_verification.passed_cmds, 1);
  const retry = capture('worker');
  assert.equal(retry.cache, env.OMB_SWARM_GOCACHE);
  assert.deepEqual(retry.args.slice(0, 2), ['exec', 'resume']);
  assert.equal(retry.args[retry.args.indexOf('-m') + 1], 'cli-model');
  assert.equal(invoke(...resume, '--model', 'override').model, 'override');
  assert.equal(load().tasks.worker.explicit_model, 'override');
  fs.writeFileSync(manifest, JSON.stringify({ wave: 3, tasks: [{ ...audit, model: null }] }));
  assert.equal(invoke('run', '--manifest', manifest, '--reset').results[0].model, 'default-model');
  assert.deepEqual(Object.keys(load().tasks), ['audit']);
  assert.equal(load().tasks.audit.explicit_model, null);
  assert.equal(capture('audit').args.includes('-m'), false);
  fs.writeFileSync(config, '[profiles.other]\nmodel = "ignored"');
  assert.equal(invoke('run', '--manifest', manifest).results[0].model, null);
});

test('run and resume verify PowerShell test traces directly without host fallback', t => {
  const { root, env, invoke, load } = workerFixture(t);
  const task = { id: 'win', spec: 'spec.md', test_cmd: 'node -e "process.exit(17)"' };
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ tasks: [task] }));
  const shell = '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command ';
  const go = shell + `"go -C backend test -run 'TestA|TestB'"`;
  const node = shell + `"$env:NODE_OPTIONS='--test-isolation=none'\r\nnode --test scripts/verify.test.mjs"`;
  function check(command, run) {
    env.SWARM_FIXTURE_COMMANDS = JSON.stringify([command, shell + '"git status\r\ngit diff --check"']);
    const expected = { status: 'TEST_VERIFIED', cmd: command };
    assert.deepEqual(run().test_verification, expected);
    assert.deepEqual(load().tasks.win.test_verification, expected);
  }
  check(go, () => invoke('run', '--manifest', 'manifest.json').results[0]);
  check(node, () => invoke('resume', '--task', task.id, '--prompt-file', 'spec.md'));
  // A later wave reusing this ID must not accept the previous round's test.
  env.SWARM_FIXTURE_COMMANDS = JSON.stringify(['Write-Host "node --test"']);
  invoke('run', '--manifest', 'manifest.json');
  const retry = invoke('resume', '--task', task.id, '--prompt-file', 'spec.md');
  assert.equal(retry.test_verification.reason, 'no_test_command_found');
  assert.equal(retry.test_verification.exit_code, 17);
});

test('readonly review needs a fresh nonempty report on every run and resume', t => {
  const { root, env, invoke, load } = workerFixture(t);
  const task = { id: 'review', mode: 'readonly', spec: 'spec.md' };
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ tasks: [task] }));
  const run = () => invoke('run', '--manifest', 'manifest.json').results[0];
  const resume = () => invoke('resume', '--task', task.id, '--prompt-file', 'spec.md');
  assert.equal(run().test_verification.status, 'REPORT_READY');
  env.SWARM_FIXTURE_NO_REPLY = '1';
  assert.equal(resume().test_verification.status, 'AUDIT_FAILED');
  assert.equal(load().tasks.review.status, 'failed');
  delete env.SWARM_FIXTURE_NO_REPLY;
  env.SWARM_FIXTURE_REPLY = '   ';
  assert.equal(resume().test_verification.status, 'AUDIT_FAILED');
});

test('write run and resume require risk reports and replace findings with the latest reply', t => {
  const { root, env, invoke, capture, load } = workerFixture(t);
  const task = { id: 'writer', spec: 'spec.md', allowed_paths: ['src/'] };
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ tasks: [task] }));
  const heading = '## Out-of-Scope Risks & Broken Assumptions';
  function checkReport(result, expected) {
    const { prompt } = capture(task.id);
    assert.match(prompt, /\[Swarm Runtime Note\].*Do NOT run .*`git commit`.*`git merge`/);
    assert.match(prompt, /allowed_paths.*src\//);
    assert.match(prompt, /MUST include .*## Out-of-Scope Risks & Broken Assumptions.*None/);
    assert.equal(result.out_of_scope_risks, expected);
    assert.equal(load().tasks.writer.out_of_scope_risks, expected);
  }
  const finding = '- api.test.js: checkStatus expects 200 instead of 204.';
  env.SWARM_FIXTURE_REPLY = ['x'.repeat(700), heading, '', finding, '## Tests', 'passed'].join('\r\n');
  const result = invoke('run', '--manifest', 'manifest.json').results[0];
  assert.equal(result.worker_summary, 'x'.repeat(600));
  checkReport(result, finding);

  const resume = ['resume', '--task', task.id, '--prompt-file', 'spec.md'];
  const revised = '- client.js: decode 仍依赖旧字段。';
  env.SWARM_FIXTURE_REPLY = '## 范围外隐患与隐含前提质疑\n' + revised;
  checkReport(invoke(...resume), revised);
  env.SWARM_FIXTURE_REPLY = '### Out-of-Scope Risks\nNone\n\n### Tests\npassed';
  checkReport(invoke(...resume), '');
});

test('integrate forwards only selected worker risks and falls back to the latest round for legacy state', t => {
  const { git, swarm, save, invoke, capture } = workerFixture(t);
  const api = 'api.js: send may omit the status.';
  const client = 'client.js: parse expects the old payload.';
  const tasks = {
    server: { branch: 'swarm/api', out_of_scope_risks: api },
    client: { branch: 'swarm/client', rework_rounds: 1 },
    clear: { branch: 'swarm/clear' },
    clean: { branch: 'swarm/clean' },
    empty: { branch: 'swarm/empty', out_of_scope_risks: '  None  ' },
    unrelated: { branch: 'swarm/other', out_of_scope_risks: 'unselected' }
  };
  save({ wave: 2, tasks });
  for (const rec of Object.values(tasks)) git('branch', rec.branch);
  const logs = path.join(swarm, 'logs');
  fs.mkdirSync(logs);
  for (const [id, text] of Object.entries({ client: 'superseded', 'client-r1': client, clear: '- 无。', clean: 'N/A' })) {
    fs.writeFileSync(path.join(logs, id + '-last.txt'), '### Out-of-Scope Risks\n' + text);
  }
  const integrate = branches => invoke('integrate', '--spec', 'spec.md', '--branches', branches);
  const spec = () => fs.readFileSync(path.join(swarm, 'specs', '__integrator__-effective.md'), 'utf8');
  const out = integrate('swarm/api,swarm/client,swarm/clear,swarm/clean');
  assert.deepEqual(out.worker_risks, [{ task_id: 'server', risks: api }, { task_id: 'client', risks: client }]);
  const effective = spec();
  assert.match(effective, /## Worker-Reported Out-of-Scope Risks & Broken Assumptions\nVerify every finding/);
  for (const { task_id, risks } of out.worker_risks) {
    assert.ok(effective.includes(`### ${task_id}\n\n> ${risks}`));
  }
  assert.doesNotMatch(effective, /superseded|unselected/);
  assert.ok(capture('__integrator__').prompt.startsWith(effective));
  assert.deepEqual(integrate('swarm/clear,swarm/clean,swarm/empty').worker_risks, []);
  assert.doesNotMatch(spec(), /Worker-Reported|api\.js|client\.js/);
});

test('integrate accepts JSON and double-semicolon test lists in the current wave', t => {
  const { invoke, load, save, capture } = workerFixture(t);
  save({ wave: 3, tasks: {} });
  const cmds = ['node --version', 'node -v'];
  for (const raw of [JSON.stringify(cmds), cmds.join(' ;; ')]) {
    const out = invoke('integrate', '--spec', 'spec.md', '--model', 'integration', '--test-cmds', raw);
    assert.equal(out.model, 'integration');
    assert.equal(out.result.model, 'integration');
    assert.equal(out.result.test_verification.passed_cmds, 2);
    const rec = load().tasks.__integrator__;
    assert.equal(rec.wave, 3);
    assert.deepEqual(rec.test_cmds, cmds);
    const { args } = capture('__integrator__');
    assert.equal(args[args.indexOf('-m') + 1], 'integration');
  }
});

test('CLI entry point parses, imports both modules, and config --check returns JSON', t => {
  run(t, ['--check', cli]);
  const config = JSON.parse(run(t, [cli, 'config', '--check']));
  assert.equal(typeof config.configured, 'boolean');
  assert.ok(config.codex_bin);
});

test('storage reports the current repository, including when invoked from scripts/', t => {
  const report = JSON.parse(run(t, [cli, 'storage'], path.dirname(cli)));
  assert.equal(path.resolve(report.swarm_dir.dir), path.join(repo, '.codex-swarm'));
  assert.equal(report.combined_bytes, report.codex_sessions.swarm_matched_bytes + report.swarm_dir.total_bytes);
  assert.equal(typeof report.combined_mb, 'number');
  assert.match(report.summary_zh, /codex-swarm 留存/);
});

test('one shared guard wraps run, resume and integrate; no legacy inline dashboard', () => {
  const source = fs.readFileSync(cli, 'utf8');
  assert.doesNotMatch(source, /\bfunction (?:renderDashboardHtml|readTaskLogTail|handleServe|ensureDashboardServer)\b/);
  for (const name of ['startDashboardGuard', 'collectStorageReport', 'recordSessionIds', 'purgeSwarmSessions', 'purgeSwarmLogs']) {
    assert.match(source, new RegExp(`\\b${name}\\s*\\(`));
  }
  for (const name of ['Run', 'Resume', 'Integrate']) {
    const handler = source.split(`async function handle${name}(`)[1].split('\n}\n')[0];
    assert.match(handler, /await withDashboard\(/);
  }
});

test('live updater records the session, updates memory on every event and flushes the final quiet heartbeat', async t => {
  const root = temp(t);
  const rec = { progress: 0 };
  const updater = makeLiveUpdater(root, { tasks: { demo: rec } }, 'demo');
  const emit = ev => updater.onLine(JSON.stringify(ev));
  updater.onLine('incomplete');
  assert.equal(rec.last_event_at, undefined);
  emit({ type: 'thread.started', thread_id: 'example-thread' });
  assert.deepEqual(loadRecordedSessionIds(root), ['example-thread']);
  emit({ type: 'item.started', item: { type: 'reasoning' } });
  assert.match(rec.last_action, /思考/);
  emit({ type: 'item.updated', item: { type: 'reasoning', summary: [{ text: '比较\n  两条路径' }] } });
  assert.match(rec.last_action, /思考中: 比较 两条路径/);
  emit({ type: 'item.completed', item: { type: 'agent_message', text: '检查完成' } });
  assert.match(rec.last_action, /检查完成/);
  const start = command => emit({ type: 'item.started', item: { type: 'command_execution', command } });
  start('pwsh -c \'Write-Host "node --test"\'');
  assert.match(rec.last_action, /执行命令/);
  start('pwsh -c "Set-Location src\r\ngo -C backend test -run \'TestA|TestB\'"');
  assert.equal(rec.phase, 'testing');
  rec.last_event_at = null;
  emit({ type: 'future.event' });
  assert.ok(Number.isFinite(Date.parse(rec.last_event_at)));
  await delay(450);
  const disk = JSON.parse(fs.readFileSync(path.join(root, '.codex-swarm', 'state.json'), 'utf8'));
  assert.deepEqual(disk.tasks.demo, rec);
});

test('cleanup retains history by default; each purge flag affects only its own files', t => {
  const root = temp(t), home = temp(t);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const init = spawnSync('git', ['init', '--quiet'], { cwd: root, stdio: 'inherit', windowsHide: true });
  if (init.error) throw init.error;
  assert.equal(init.status, 0);
  const invoke = (...args) => JSON.parse(run(t, [cli, ...args], root, env));
  const swarm = path.join(root, '.codex-swarm'), logs = path.join(swarm, 'logs');
  const sessions = path.join(home, '.codex', 'sessions');
  assert.equal(invoke('storage').codex_sessions.dir, sessions);
  const id = randomUUID();
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(swarm, 'state.json'), JSON.stringify({ tasks: { old: { thread_id: id } } }));
  fs.writeFileSync(path.join(sessions, `rollout-${id}.jsonl`), 'match');
  fs.writeFileSync(path.join(sessions, 'unrelated.jsonl'), 'keep');
  fs.writeFileSync(path.join(logs, 'old.jsonl'), 'log');
  const kept = invoke('cleanup');
  assert.equal(kept.purged_sessions, undefined);
  assert.equal(kept.purged_logs, undefined);
  assert.equal(kept.storage.codex_sessions.swarm_matched_files, 1);
  assert.equal(kept.storage.swarm_dir.breakdown_bytes.logs, 3);
  const logOnly = invoke('cleanup', '--purge-logs');
  assert.equal(logOnly.purged_logs.freed_bytes, 3);
  assert.equal(logOnly.storage.swarm_dir.breakdown_bytes.logs, 0);
  assert.equal(logOnly.storage.codex_sessions.swarm_matched_files, 1);
  fs.writeFileSync(path.join(logs, 'new.jsonl'), 'new');
  const sessionOnly = invoke('cleanup', '--purge-sessions');
  assert.equal(sessionOnly.purged_sessions.freed_bytes, 5);
  assert.equal(sessionOnly.storage.codex_sessions.total_files, 1);
  assert.equal(sessionOnly.storage.swarm_dir.breakdown_bytes.logs, 3);
  assert.equal(fs.readFileSync(path.join(sessions, 'unrelated.jsonl'), 'utf8'), 'keep');
});
