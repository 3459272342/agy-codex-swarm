import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildLeanRuntimeArgs, makeLiveUpdater, readCodexUserConfig, resolveRipgrepDir, resolveRuntimePolicy,
  sandboxBrowserGuardEnv, sanitizeCustomEnv, taskEnvironment, windowsSandboxRuntimeNote,
  resolveTaskTimeoutSec, isActiveBuildOrTestCommand
} from './swarm.mjs';
import { runServeCommand } from './dashboard.mjs';
import { loadRecordedSessionIds, recordSessionIds } from './storage.mjs';

const cli = fileURLToPath(new URL('./swarm.mjs', import.meta.url));
const repo = path.dirname(path.dirname(cli));

function temp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-integration-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('ripgrep prefers explicit files and directories, then PATH, then the Codex sibling', t => {
  const [bin, dir, onPath, sibling] = Array.from({ length: 4 }, () => temp(t));
  for (const root of [bin, dir, onPath, sibling]) fs.writeFileSync(path.join(root, 'rg.exe'), '');
  const baseEnv = { Path: onPath, SWARM_RG_BIN: path.join(bin, 'rg.exe'), SWARM_RG_DIR: dir };
  const options = { baseEnv, platform: 'win32', codexBin: path.join(sibling, 'codex.exe') };
  assert.equal(resolveRipgrepDir(options), bin);
  fs.unlinkSync(baseEnv.SWARM_RG_BIN);
  assert.equal(resolveRipgrepDir(options), dir, 'a deleted cached file must be rediscovered');
  delete baseEnv.SWARM_RG_DIR;
  assert.equal(resolveRipgrepDir(options), onPath, 'an existing PATH hit returns its directory');
  baseEnv.Path = bin;
  assert.equal(resolveRipgrepDir(options), sibling);
  fs.writeFileSync(baseEnv.SWARM_RG_BIN, '');
  assert.equal(resolveRipgrepDir(options), sibling, 'reuse a still-valid cached hit');
  assert.equal(resolveRipgrepDir({ ...options, force: true }), bin);
});

test('ripgrep selects the newest Codex bundle and appends it once using Windows Path casing', t => {
  const local = temp(t), tmp = temp(t);
  const root = path.join(local, 'OpenAI', 'Codex', 'bin');
  const newest = path.join(root, 'a');
  for (const [dir, time] of [[newest, 2000], [path.join(root, 'z'), 1000]]) {
    fs.mkdirSync(dir, { recursive: true });
    const exe = path.join(dir, 'rg.exe');
    fs.writeFileSync(exe, '');
    fs.utimesSync(exe, time, time);
  }
  const baseEnv = { LOCALAPPDATA: local, Path: tmp };
  const build = customEnv => taskEnvironment(tmp, 'readonly', { baseEnv, platform: 'win32', customEnv });
  const child = build();
  assert.equal(child.Path, tmp + ';' + newest);
  assert.equal(Object.hasOwn(child, 'PATH'), false);
  assert.equal(baseEnv.Path, tmp);
  const existing = build({ PATH: child.Path, SWARM_RG_DIR: newest });
  assert.equal(existing.Path, child.Path);
  assert.equal(Object.hasOwn(existing, 'PATH'), false);
  const mixed = child.Path.toUpperCase();
  assert.equal(build({ Path: mixed, SWARM_RG_DIR: newest }).Path, mixed);
});

test('custom env merges primitives into strings and rejects invalid names, values and containers', () => {
  assert.deepEqual(sanitizeCustomEnv(), {});
  assert.deepEqual(sanitizeCustomEnv({ A: 'default', _B: 3, C1: false }, { A: true, D: 0 }),
    { A: 'true', _B: '3', C1: 'false', D: '0' });
  for (const key of ['', '1a', 'A-B', 'A=B']) {
    assert.throws(() => sanitizeCustomEnv({ [key]: 'value' }), /invalid env key/i);
  }
  assert.throws(() => sanitizeCustomEnv({}, { A: 'bad\0value' }), /null byte/i);
  for (const value of [null, undefined, Infinity, NaN, [], {}]) {
    assert.throws(() => sanitizeCustomEnv({}, { A: value }), /env\.A/);
  }
  for (const input of [null, 'no', [], new Date()]) {
    assert.throws(() => sanitizeCustomEnv(input), /plain object/i);
  }
});

test('Codex config reads top-level model and direct MCP tables, refreshing on file changes', t => {
  const configPath = path.join(temp(t), 'config.toml');
  const read = () => readCodexUserConfig({ configPath });
  assert.deepEqual(read(), { model: null, mcpServers: [] });
  const config = [
    "model = 'first' # global", '[profiles.local]', 'model = "ignored"',
    '[mcp_servers.bare-key]', '[mcp_servers.other.env]', '[mcp_servers."my.srv"] # quoted',
    "[ mcp_servers . 'my-srv' ]", '# [mcp_servers.comment]', '[mcp_servers."nested".env]'
  ].join('\r\n');
  fs.writeFileSync(configPath, config);
  const initial = read();
  assert.deepEqual(initial, { model: 'first', mcpServers: ['bare-key', 'my.srv', 'my-srv'] });
  assert.equal(read(), initial);
  fs.writeFileSync(configPath, config.replace('first', 'later'));
  fs.utimesSync(configPath, 1000, 1000);
  assert.equal(read().model, 'later');
  fs.appendFileSync(configPath, '\n[mcp_servers.extra]');
  fs.utimesSync(configPath, 1000, 1000);
  assert.equal(read().mcpServers.at(-1), 'extra');
  fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace('later', 'final'));
  fs.utimesSync(configPath, 1000, 1000);
  assert.equal(read().model, 'later');
  assert.equal(readCodexUserConfig({ configPath, force: true }).model, 'final');
});

test('lean overrides individual MCP servers and optional features while preserving shell support', () => {
  const servers = ['local', 'a.b', 'other-srv'];
  const defaults = resolveRuntimePolicy(undefined, undefined, {});
  assert.equal(defaults.profile, 'lean');
  const args = buildLeanRuntimeArgs(defaults, servers);
  const features = [
    'plugins', 'apps', 'skill_mcp_dependency_install', 'tool_suggest', 'browser_use',
    'browser_use_external', 'browser_use_full_cdp_access', 'in_app_browser', 'computer_use',
    'memories', 'multi_agent', 'hooks'
  ];
  assert.deepEqual(args, [
    '-c', 'mcp_servers.local.enabled=false', '-c', 'mcp_servers."a.b".enabled=false',
    '-c', 'mcp_servers.other-srv.enabled=false', '-c', 'notify=[]',
    ...features.flatMap(name => ['--disable', name])
  ]);
  for (const forbidden of ['code_mode_host', 'shell_snapshot', '--ignore-user-config', '--ephemeral', '--ignore-rules']) {
    assert.ok(!args.includes(forbidden));
  }
  const manifest = { mcp: ['local'], plugins: true, browser: true, notify: true };
  const task = { mcp: ['a.b'], memories: true, multi_agent: true, hooks: 'inherit' };
  assert.deepEqual(buildLeanRuntimeArgs(resolveRuntimePolicy(manifest, task, {}), servers),
    ['-c', 'mcp_servers.local.enabled=false', '-c', 'mcp_servers.other-srv.enabled=false']);
  const keepHooks = resolveRuntimePolicy(manifest, { plugins: false }, { SWARM_KEEP_HOOKS: '1' });
  assert.equal(keepHooks.plugins, false);
  assert.equal(buildLeanRuntimeArgs(keepHooks, servers).includes('hooks'), false);
  for (const policy of [
    resolveRuntimePolicy({ profile: 'inherit' }, {}, {}),
    resolveRuntimePolicy({}, { profile: 'lean' }, { SWARM_RUNTIME_PROFILE: 'inherit' })
  ]) assert.deepEqual(buildLeanRuntimeArgs(policy, servers), []);
});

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

function cliError(t, cwd, env, ...args) {
  const file = path.join(temp(t), 'stderr');
  const fd = fs.openSync(file, 'wx');
  try {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd, env, stdio: ['ignore', 'ignore', fd], windowsHide: true, timeout: 15000
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 1, args.join(' '));
  } finally { fs.closeSync(fd); }
  return JSON.parse(fs.readFileSync(file, 'utf8')).error;
}

function gitFixture(t) {
  const root = temp(t), home = temp(t);
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Swarm Test', GIT_COMMITTER_NAME: 'Swarm Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid'
  };
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'OMB_SWARM_GOCACHE', 'CODEX_HOME',
    'SWARM_RUNTIME_PROFILE', 'SWARM_KEEP_HOOKS', 'SWARM_MEM_RESERVE_GB', 'SWARM_MAX_TEST_CONCURRENCY',
    'SWARM_CPU_BUDGET', 'GOMAXPROCS', 'CARGO_BUILD_JOBS', 'RAYON_NUM_THREADS', 'CMAKE_BUILD_PARALLEL_LEVEL',
    'SWARM_NETWORK_FAIL_SEC', 'SWARM_IDLE_TIMEOUT_SEC', 'SWARM_TIMEOUT_GRACE_SEC', 'SWARM_RG_BIN', 'SWARM_RG_DIR'
  ]) delete env[key];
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
  assert.match(cliError(t, root, env, 'accept', '--task', 'missing'), /missing/);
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
  const testSlots = path.join(home, '.gemini', 'config', 'codex-swarm-test-slots');
  fs.mkdirSync(testSlots);
  fs.renameSync(lock, path.join(testSlots, 'slot-1.lock'));
  save({ tasks: {} });
  assert.deepEqual(invoke('cleanup').pruned_orphans, { worktrees: [], branches: [] });
  assert.ok(fs.existsSync(dir));
  assert.equal(git('branch', '--list', 'swarm/live', '--format=%(refname:strip=2)'), 'swarm/live');
});

test('cleanup prunes logs by count and age while protecting worker and host-test attempts', t => {
  const { root, home, swarm, invoke, save, load } = gitFixture(t);
  for (const [pool, task_id] of [['codex-swarm-slots', 'live'], ['codex-swarm-test-slots', 'testing']]) {
    const slots = path.join(home, '.gemini', 'config', pool);
    fs.mkdirSync(slots, { recursive: true });
    fs.writeFileSync(path.join(slots, 'slot-0.lock'), JSON.stringify({ repo_root: root, task_id, pid: process.pid }));
  }
  save({ tasks: { live: { status: 'running' }, old: { status: 'completed' } } });
  const logs = path.join(swarm, 'logs');
  fs.mkdirSync(logs);
  const protectedLogs = ['live.jsonl', 'live-r2-last.txt', 'testing-r1.jsonl'];
  function writeLog(name, hoursAgo) {
    const file = path.join(logs, name);
    const time = new Date(Date.now() - hoursAgo * 3600000);
    fs.writeFileSync(file, 'log');
    fs.utimesSync(file, time, time);
  }
  for (const name of protectedLogs) writeLog(name, 96);
  writeLog('old.jsonl', 72);
  writeLog('mid-last.txt', 18);
  writeLog('fresh.jsonl', 1);

  const count = invoke('cleanup', '--keep-logs', '2');
  assert.deepEqual(count.pruned_logs, { deleted_files: 1, freed_bytes: 3, freed_mb: 0, kept_files: 5 });
  assert.equal(count.storage.swarm_dir.breakdown_bytes.logs, 15);
  assert.equal(fs.existsSync(path.join(logs, 'old.jsonl')), false);
  assert.equal(load().tasks.live.status, 'running');
  const age = invoke('cleanup', '--prune-logs-days', '0.5');
  assert.equal(age.pruned_logs.deleted_files, 1);
  assert.equal(fs.existsSync(path.join(logs, 'mid-last.txt')), false);
  assert.ok(fs.existsSync(path.join(logs, 'fresh.jsonl')));
  const both = invoke('cleanup', '--keep-logs=0', '--prune-logs-days=2');
  assert.equal(both.pruned_logs.deleted_files, 1);
  assert.deepEqual(fs.readdirSync(logs).sort(), protectedLogs.sort());
});

test('cleanup rejects invalid or conflicting retention flags before changing state or logs', t => {
  const { root, env, swarm, save, load } = gitFixture(t);
  const state = { tasks: { old: { status: 'completed' } } };
  save(state);
  const logs = path.join(swarm, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'old.jsonl'), 'keep');
  for (const [flag, values] of [
    ['--keep-logs', ['-1', '1.5', '2x', '']],
    ['--prune-logs-days', ['-1', '0', 'bad', 'Infinity']]
  ]) {
    for (const value of values) assert.ok(cliError(t, root, env, 'cleanup', flag + '=' + value).includes(flag));
    assert.ok(cliError(t, root, env, 'cleanup', flag).includes(flag));
  }
  assert.match(cliError(t, root, env, 'cleanup', '--purge-logs', '--keep-logs', '1'), /--purge-logs/);
  assert.deepEqual(load(), state);
  assert.equal(fs.readFileSync(path.join(logs, 'old.jsonl'), 'utf8'), 'keep');
});

// Keep the CLI, Git, verification commands and state real. Substitute only the
// external Codex process and dashboard handshake, without starting a daemon.
const browserKeys = [
  'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD', 'PUPPETEER_SKIP_DOWNLOAD', 'PLAYWRIGHT_BROWSERS_PATH',
  'PUPPETEER_CACHE_DIR', 'PUPPETEER_EXECUTABLE_PATH'
];

test('Windows browser guards are platform specific and never create sentinel paths', t => {
  assert.equal(windowsSandboxRuntimeNote('linux'), '');
  const note = windowsSandboxRuntimeNote('win32');
  for (const part of ['[Windows Sandbox Constraint]', 'Do NOT launch', 'Mojo', '0x80000003',
    'chrome-headless-shell.exe', 'Playwright', 'Puppeteer', 'Electron', 'always_host',
    'forward slashes', 'PowerShell', 'node --test --test-isolation=none', 'spawn EPERM']) {
    assert.ok(note.includes(part), part);
  }
  const dir = temp(t);
  assert.deepEqual(sandboxBrowserGuardEnv(dir, { platform: 'linux', baseEnv: {} }), {});
  assert.deepEqual(sandboxBrowserGuardEnv(dir, {
    platform: 'win32', baseEnv: { SWARM_ALLOW_SANDBOX_BROWSER: '1' }
  }), {});
  assert.deepEqual(sandboxBrowserGuardEnv(dir, { platform: 'win32', baseEnv: {} }), {
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    PUPPETEER_SKIP_DOWNLOAD: '1',
    PLAYWRIGHT_BROWSERS_PATH: path.join(dir, 'playwright-disabled-in-windows-sandbox'),
    PUPPETEER_CACHE_DIR: path.join(dir, 'puppeteer-disabled-in-windows-sandbox'),
    PUPPETEER_EXECUTABLE_PATH: path.join(dir, 'chromium-disabled-in-windows-sandbox.exe')
  });
  assert.deepEqual(fs.readdirSync(dir), []);
});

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
    // Timed streams must be stopped by the runner, without signalling a real PID.
    const fakeChildren = new Map();
    const { spawnSync } = cp, { kill } = process;
    cp.spawnSync = (bin, args, options) => {
      const child = bin === 'taskkill' && fakeChildren.get(Number(args[1]));
      if (!child) return spawnSync(bin, args, options);
      child.kill();
      return { status: 0 };
    };
    process.kill = (pid, signal) => fakeChildren.get(-pid)?.kill() ?? kill(pid, signal);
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
        const browser = Object.fromEntries(${JSON.stringify(browserKeys)}.map(key => [key, options.env[key]]));
        const cpu = ['GOMAXPROCS', 'CARGO_BUILD_JOBS', 'RAYON_NUM_THREADS', 'CMAKE_BUILD_PARALLEL_LEVEL'].map(k => options.env[k]);
        const tmp = ['TEMP', 'TMP', 'TMPDIR', 'GOTMPDIR'].map(k => options.env[k]);
        const { CGO_ENABLED, SWARM_TEST_LABEL, SWARM_TEST_BOOL } = options.env;
        const custom = { CGO_ENABLED, SWARM_TEST_LABEL, SWARM_TEST_BOOL };
        fs.writeFileSync(path.join(options.env.GOTMPDIR, 'exec.json'), JSON.stringify({ args, cache, prompt, browser, cpu, tmp, custom }));
        if (options.env.SWARM_FIXTURE_WRITE) {
          fs.writeFileSync(path.join(options.cwd, 'change.txt'), options.env.SWARM_FIXTURE_WRITE);
        }
        if (!options.env.SWARM_FIXTURE_NO_REPLY) {
          fs.writeFileSync(args[args.indexOf('-o') + 1], options.env.SWARM_FIXTURE_REPLY ?? 'done');
        }
        const events = [{ type: 'thread.started', thread_id: 'worker-fixture' }];
        for (const command of JSON.parse(options.env.SWARM_FIXTURE_COMMANDS || '[]')) {
          const item = { type: 'command_execution', command };
          events.push({ type: 'item.started', item },
            { type: 'item.completed', item: { ...item, status: 'completed', exit_code: 0 } });
        }
        child.stdout.once('end', () => child.emit('close', 0));
        if (options.env.SWARM_FIXTURE_EVENTS) {
          const steps = [...events, ...JSON.parse(options.env.SWARM_FIXTURE_EVENTS)];
          let timer;
          child.pid = 90000000 + fakeChildren.size;
          fakeChildren.set(child.pid, child);
          child.kill = () => {
            clearTimeout(timer);
            if (!child.stdout.writableEnded) child.stdout.end();
            return true;
          };
          function send() {
            while (steps.length && !child.stdout.writableEnded) {
              const step = steps.shift();
              if (typeof step === 'number') {
                timer = setTimeout(send, step);
                return;
              }
              child.stdout.write(JSON.stringify(step) + '\\n');
            }
            if (!child.stdout.writableEnded) child.stdout.end();
          }
          send();
          return;
        }
        events.push({ type: 'turn.completed', usage: { input_tokens: 31, cached_input_tokens: 12, output_tokens: 5 } });
        if (options.env.SWARM_FIXTURE_STREAM) {
          const first = Buffer.from(JSON.stringify({ type: 'thread.started', thread_id: 'split-界' }) + '\\n');
          const cut = first.indexOf('界') + 1;
          child.stdout.write(first.subarray(0, cut));
          child.stdout.write(first.subarray(cut));
          events.shift();
          const huge = JSON.stringify({ item: { type: 'file_change', path: 'x'.repeat(4 * 1024 * 1024) } });
          child.stdout.write(huge + '\\n');
          events.unshift({ item: { type: 'file_change', path: 'small' } });
        }
        child.stdout.end(events.map(event => JSON.stringify(event)).join('\\n'));
      });
      return child;
    };
    syncBuiltinESMExports();
  `);
  env.CODEX_BIN = process.execPath;
  fs.writeFileSync(path.join(root, 'spec.md'), 'fixture');
  const invoke = (...args) => JSON.parse(run(t, ['--import', pathToFileURL(preload).href, cli, ...args], root, env));
  const capture = id => JSON.parse(fs.readFileSync(path.join(fixture.swarm, 'tmp', id, 'exec.json'), 'utf8'));
  return { ...fixture, invoke, capture, preload };
}

test('task deadlines take priority; only strict manifests can shorten effort defaults', () => {
  for (const effort of ['high', 'xhigh', 'ultra', 'max']) {
    const opts = { effort, manifestTimeoutSec: 1200 };
    assert.equal(resolveTaskTimeoutSec({ effort }), 1800);
    assert.equal(resolveTaskTimeoutSec(opts), 1800);
    assert.equal(resolveTaskTimeoutSec({ ...opts, strictTimeout: true }), 1200);
    assert.equal(resolveTaskTimeoutSec({ ...opts, taskTimeoutSec: '0.5', strictTimeout: true }), 0.5);
    assert.equal(resolveTaskTimeoutSec({ ...opts, taskTimeoutSec: 0, manifestTimeoutSec: 1900 }), 1900);
  }
  assert.equal(resolveTaskTimeoutSec({ effort: 'low', manifestTimeoutSec: Infinity }), 1200);
  assert.equal(resolveTaskTimeoutSec({ effort: 'medium', taskTimeoutSec: -1 }), 1200);
});

test('active builds and tests match runners inside shells, not mentions in readonly arguments', () => {
  for (const cmd of [
    'go test ./...', 'go -C backend build ./...', 'cargo build', 'tsc --noEmit', 'vite build',
    'powershell.exe -NoProfile -Command "npm run build"', "bash -lc 'pnpm run build'",
    'yarn run build', 'npx webpack', 'esbuild index.ts', 'cmake --build out', 'dotnet build', 'mvn package', './gradlew assemble'
  ]) assert.equal(isActiveBuildOrTestCommand(cmd), true, cmd);
  assert.equal(isActiveBuildOrTestCommand('audit-suite run', '^audit-suite run'), true);
  for (const cmd of ['', 'rg "go build"', 'Get-Content test.log', 'git status', 'echo npm run build', 'npm install', 'node app.js', 'tsc --version']) {
    assert.equal(isActiveBuildOrTestCommand(cmd), false, cmd);
  }
});

test('run scales default timeouts by effort and respects strict manifest and task overrides', t => {
  const { root, invoke, load } = workerFixture(t);
  const manifest = path.join(root, 'manifest.json');
  const efforts = ['low', 'medium', 'high', 'xhigh', 'ultra', 'max'];
  const tasks = efforts.map(effort => ({ id: effort, effort, mode: 'readonly', spec: 'spec.md' }));
  fs.writeFileSync(manifest, JSON.stringify({ tasks }));
  invoke('run', '--manifest', manifest);
  const records = load().tasks;
  assert.deepEqual(efforts.map(id => records[id].timeout_sec), [1200, 1200, 1800, 1800, 1800, 1800]);
  assert.equal(records.high.network_fail_sec, 60);
  assert.equal(records.high.idle_timeout_sec, 420);
  assert.equal(records.high.timeout_grace_sec, 180);
  fs.writeFileSync(manifest, JSON.stringify({
    timeout_sec: 777, strict_timeout: true,
    tasks: [tasks[2], { ...tasks[1], timeout_sec: 42 }, { ...tasks[5], strict_timeout: false, timeout_sec: 0 }]
  }));
  invoke('run', '--manifest', manifest);
  const updated = load().tasks;
  assert.deepEqual([updated.high.timeout_sec, updated.medium.timeout_sec, updated.max.timeout_sec], [777, 42, 1800]);
});

test('run and resume share persisted custom env with host fallback, keeping browser guards child-only', t => {
  const { root, swarm, env, invoke, load, capture } = workerFixture(t);
  delete env.SWARM_ALLOW_SANDBOX_BROWSER;
  env.GOMAXPROCS = '8';
  const defaults = { SWARM_TEST_LABEL: 'shared', SWARM_TEST_BOOL: false, CGO_ENABLED: 1, PLAYWRIGHT_BROWSERS_PATH: 'custom-cache' };
  const overrides = { CGO_ENABLED: 0, GOMAXPROCS: 4, CARGO_BUILD_JOBS: 2 };
  const expected = { ...defaults, SWARM_TEST_BOOL: 'false', CGO_ENABLED: '0', GOMAXPROCS: '4', CARGO_BUILD_JOBS: '2' };
  const check = Object.entries(expected).map(([key, value]) => `a.equal(p.${key},'${value}')`).join(';');
  const task = {
    id: 'env', spec: 'spec.md', env: overrides, verify_mode: 'always_host',
    test_cmd: `node -e "const p=process.env,a=require('node:assert/strict');${check}"`
  };
  const manifest = path.join(root, 'manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ env: defaults, resources: { cpu_budget: 3 }, tasks: [task] }));
  function verify(result) {
    assert.equal(result.test_verification.status, 'FALLBACK_PASS', result.test_verification.tail);
    assert.deepEqual(load().tasks.env.env, expected);
    const { custom, cpu, browser } = capture('env');
    assert.deepEqual(custom, { CGO_ENABLED: '0', SWARM_TEST_LABEL: 'shared', SWARM_TEST_BOOL: 'false' });
    assert.deepEqual(cpu.slice(0, 2), ['4', '2']);
    const guard = sandboxBrowserGuardEnv(path.join(swarm, 'tmp', task.id), { baseEnv: env });
    assert.equal(browser.PLAYWRIGHT_BROWSERS_PATH, guard.PLAYWRIGHT_BROWSERS_PATH ?? 'custom-cache');
  }
  verify(invoke('run', '--manifest', manifest).results[0]);
  fs.unlinkSync(manifest);
  env.SWARM_TEST_LABEL = 'changed';
  env.SWARM_CPU_BUDGET = '9';
  verify(invoke('resume', '--task', task.id, '--prompt-file', 'spec.md'));
});

const retries = ['Reconnecting 1/5', 'Waiting for network', 'Connection failed', 'error sending request', 'Reconnecting 5/5']
  .map(message => ({ type: 'error', message }));

test('sustained reconnects abort write and audit runs and resumes, without verifying partial work', t => {
  const { invoke, root, env, load } = workerFixture(t);
  const tasks = [
    { id: 'writer', spec: 'spec.md', verify_mode: 'always_host', test_cmd: 'node -e "process.exit(9)"' },
    { id: 'audit', spec: 'spec.md', mode: 'readonly', network_fail_sec: 0.04 }
  ];
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ network_fail_sec: 0.05, timeout_sec: 3, tasks }));
  env.SWARM_FIXTURE_EVENTS = JSON.stringify([...retries.slice(0, 4), 90, retries[4], 30000]);
  function check(result) {
    const rec = load().tasks[result.id];
    assert.equal(rec.status, 'failed');
    assert.equal(rec.network_disconnected, true);
    assert.equal(rec.network_fail_sec, result.id === 'audit' ? 0.04 : 0.05);
    assert.equal(result.codex_exit, 125);
    assert.equal(result.network_disconnected, true);
    assert.equal(result.timed_out, false);
    assert.match(result.disconnected_reason, /Reconnecting 5/);
    assert.equal(result.resumable, true);
    assert.ok(result.resume_hint.includes('resume --task ' + result.id + ' --prompt-file'));
    assert.deepEqual(result.test_verification, rec.test_verification);
    if (result.id === 'audit') {
      assert.equal(rec.test_verification.status, 'AUDIT_FAILED');
      assert.equal(rec.test_verification.reason, 'network_disconnected');
    } else {
      assert.equal(rec.test_verification.status, 'NETWORK_DISCONNECTED');
      assert.equal(rec.commit_sha, null);
    }
  }
  for (const result of invoke('run', '--manifest', 'manifest.json').results) check(result);
  // A fifth retry followed by silence also trips the breaker at the deadline.
  env.SWARM_FIXTURE_EVENTS = JSON.stringify([...retries, 30000]);
  for (const { id } of tasks) check(invoke('resume', '--task', id, '--prompt-file', 'spec.md'));

  env.SWARM_NETWORK_FAIL_SEC = '0';
  env.SWARM_FIXTURE_EVENTS = JSON.stringify([...retries, 90, retries[0]]);
  const recovered = invoke('resume', '--task', 'audit', '--prompt-file', 'spec.md');
  assert.equal(recovered.test_verification.status, 'REPORT_READY');
  assert.equal(recovered.network_disconnected, false);
  assert.equal(recovered.resume_hint, undefined);
  assert.equal(load().tasks.audit.disconnected_reason, undefined);
});

test('progress resets the retry count and clock; short bursts and disabled breakers do not abort', t => {
  const { root, invoke, env, load } = workerFixture(t);
  const steps = [];
  for (const type of ['item.started', 'item.updated', 'item.completed', 'turn.completed']) {
    steps.push(...retries.slice(0, 4), 90, { type }, ...retries, { type: 'turn.completed' });
  }
  const task = { id: 'progress', mode: 'readonly', spec: 'spec.md' };
  const disabled = { ...task, id: 'disabled', network_fail_sec: 0 };
  const manifest = path.join(root, 'manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ network_fail_sec: 0.05, tasks: [task, disabled] }));
  env.SWARM_FIXTURE_EVENTS = JSON.stringify(steps);
  const result = invoke('run', '--manifest', manifest).results[0];
  assert.equal(result.test_verification.status, 'REPORT_READY');
  assert.equal(result.network_disconnected, false);
  assert.equal(load().tasks.disabled.network_fail_sec, 0);
  env.SWARM_FIXTURE_EVENTS = JSON.stringify([...retries.slice(0, 4), 90, retries[4]]);
  assert.equal(invoke('resume', '--task', 'disabled', '--prompt-file', 'spec.md').codex_exit, 0);
});

test('timed out runs and resumes include a usable resume hint for the captured thread', t => {
  const { root, invoke, env, capture, load } = workerFixture(t);
  const tasks = [{ id: 'slow', mode: 'readonly', spec: 'spec.md', timeout_sec: 0.08 }];
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ tasks }));
  env.SWARM_FIXTURE_NO_REPLY = '1';
  const message = text => ({ type: 'item.completed', item: { type: 'agent_message', text } });
  const partial = 'Latest finding: ' + '界'.repeat(4000);
  env.SWARM_FIXTURE_EVENTS = JSON.stringify([message('earlier'), message(partial), message('   '), 1000]);
  const run = invoke('run', '--manifest', 'manifest.json').results[0];
  assert.match(capture('slow').prompt, /wall-clock budget: ~1 min.*~80%/);
  const resume = invoke('resume', '--task', 'slow', '--prompt-file', 'spec.md');
  assert.match(capture('slow').prompt, /wall-clock budget: ~1 min.*~80%/);
  assert.equal(load().tasks.slow.partial_summary, partial.slice(0, 4000));
  for (const result of [run, resume]) {
    assert.equal(result.partial_summary, partial.slice(0, 4000));
    assert.equal(result.test_verification.partial_summary, result.partial_summary);
    assert.equal(result.status, 'failed');
    assert.equal(result.thread_id, 'worker-fixture');
    assert.equal(result.codex_exit, 124);
    assert.equal(result.timed_out, true);
    assert.equal(result.network_disconnected, false);
    assert.equal(result.test_verification.status, 'TIMEOUT');
    assert.equal(result.resumable, true);
    assert.match(result.resume_hint, /resume --task slow --prompt-file/);
  }
});

const startCommand = (id, command) => ({ type: 'item.started', item: { type: 'command_execution', id, command } });
const endCommand = id => ({ type: 'item.completed', item: { type: 'command_execution', id, exit_code: 0 } });

test('silence stalls a write worker and an audit resume; stalled threads cannot be resumed', t => {
  const { root, env, invoke, load } = workerFixture(t);
  const tasks = [
    { id: 'writer', spec: 'spec.md', test_cmd: 'node --version', env: { SWARM_FIXTURE_WRITE: 'partial' } },
    { id: 'audit', spec: 'spec.md', mode: 'readonly', idle_timeout_sec: 0 }
  ];
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ idle_timeout_sec: 0.1, tasks }));
  env.SWARM_IDLE_TIMEOUT_SEC = 'invalid';
  env.SWARM_FIXTURE_EVENTS = JSON.stringify([startCommand('a', 'go test ./...'), startCommand('b', 'rg test'), endCommand('a'), 300]);
  const [writer, audit] = invoke('run', '--manifest', 'manifest.json').results;
  assert.equal(writer.commit_sha, null);
  assert.equal(audit.test_verification.status, 'REPORT_READY');
  env.SWARM_IDLE_TIMEOUT_SEC = '0.1';
  env.SWARM_FIXTURE_NO_REPLY = '1';
  env.SWARM_FIXTURE_EVENTS = JSON.stringify([
    { type: 'exec_command_begin', command: 'cargo build' }, { type: 'exec_command_end', exit_code: 0 },
    { type: 'item.completed', item: { type: 'agent_message', text: 'partial audit' } }, 500
  ]);
  const resumed = invoke('resume', '--task', 'audit', '--prompt-file', 'spec.md');
  assert.equal(resumed.partial_summary, 'partial audit');
  for (const result of [writer, resumed]) {
    const rec = load().tasks[result.id];
    assert.equal(rec.status, 'failed');
    assert.equal(rec.idle_timeout_sec, 0.1);
    assert.equal(rec.stalled, true);
    assert.equal(rec.resumable, false);
    assert.equal(rec.stall_hint, result.stall_hint);
    assert.equal(rec.stall_reason, 'idle_no_events');
    assert.equal(result.codex_exit, 126);
    assert.equal(result.test_verification.status, 'STALLED');
    assert.equal(result.resumable, false);
    assert.equal(result.stall_hint, '检测到会话静默卡死（STALLED），建议新开线程重跑，不要继续 resume 原线程');
    assert.equal(result.resume_hint, undefined);
  }
  assert.equal(invoke('resume', '--task', 'writer', '--prompt-file', 'spec.md', '--force').error, 'STALLED');
  assert.equal(load().tasks.writer.rework_rounds, 0);
});

test('active builds survive idle checks and can finish inside a single grace period', t => {
  const { root, env, invoke, load } = workerFixture(t);
  const task = { id: 'build', spec: 'spec.md', mode: 'readonly', timeout_sec: 0.2 };
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ idle_timeout_sec: 0.08, timeout_grace_sec: 0.5, tasks: [task] }));
  env.SWARM_FIXTURE_EVENTS = JSON.stringify([
    startCommand('build', 'npm run build'), startCommand('read', 'git status'), endCommand('read'), 350, endCommand('build')
  ]);
  const result = invoke('run', '--manifest', 'manifest.json').results[0];
  assert.equal(result.test_verification.status, 'REPORT_READY');
  assert.equal(result.timed_out, false);
  assert.equal(result.stalled, false);
  assert.equal(load().tasks.build.timeout_grace_sec, 0.5);
  env.SWARM_TIMEOUT_GRACE_SEC = '0';
  const resumed = invoke('resume', '--task', 'build', '--prompt-file', 'spec.md');
  assert.equal(resumed.codex_exit, 124);
  assert.equal(resumed.active_command_at_timeout, 'npm run build');
});

test('expired build grace uses a host slot and snapshots only a passing in-scope handoff', t => {
  const { root, env, invoke, load, git } = workerFixture(t);
  const check = [
    "const fs=require('node:fs'),p=require('node:path'),a=require('node:assert/strict')",
    "const dir=p.join(require('node:os').homedir(),'.gemini','config','codex-swarm-test-slots')",
    "a.equal(JSON.parse(fs.readFileSync(p.join(dir,'slot-0.lock'))).task_id,'build')",
    "a.equal(fs.readFileSync('change.txt','utf8'),'ready')"
  ].join(';');
  const task = {
    id: 'build', spec: 'spec.md', timeout_sec: 0.15, timeout_grace_sec: 0.1,
    allowed_paths: ['change.txt'], test_cmds: [`node -e "${check}"`]
  };
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ tasks: [task] }));
  env.SWARM_MAX_TEST_CONCURRENCY = '1';
  env.SWARM_FIXTURE_WRITE = 'incomplete';
  env.SWARM_FIXTURE_EVENTS = JSON.stringify([{ type: 'exec_command_begin', command: ['go', 'test', './...'] }, 1000]);
  const failed = invoke('run', '--manifest', 'manifest.json').results[0];
  assert.equal(failed.test_verification.status, 'FALLBACK_FAIL');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.commit_sha, null);
  assert.equal(failed.timeout_handoff, false);
  assert.equal(failed.resumable, true);
  assert.match(failed.resume_hint, /resume --task build/);
  assert.equal(git('rev-parse', 'swarm/build'), git('rev-parse', 'main'));

  env.SWARM_FIXTURE_WRITE = 'ready';
  const result = invoke('resume', '--task', 'build', '--prompt-file', 'spec.md');
  assert.equal(result.codex_exit, 124);
  assert.equal(result.test_verification.status, 'FALLBACK_PASS', result.test_verification.tail);
  assert.equal(result.test_verification.timeout_handoff, true);
  assert.equal(result.test_verification.active_command_at_timeout, 'go test ./...');
  assert.equal(result.resume_hint, undefined);
  for (const record of [result, load().tasks.build]) {
    assert.equal(record.status, 'completed');
    assert.equal(record.timeout_handoff, true);
    assert.equal(record.resumable, false);
    assert.equal(record.active_command_at_timeout, 'go test ./...');
    assert.equal(record.commit_sha, git('rev-parse', '--short', 'swarm/build'));
  }
  assert.equal(git('show', 'swarm/build:change.txt'), 'ready');

  // A previous snapshot differs from main, but this attempt changed nothing.
  delete env.SWARM_FIXTURE_WRITE;
  const unchanged = invoke('resume', '--task', 'build', '--prompt-file', 'spec.md');
  assert.equal(unchanged.status, 'failed');
  assert.equal(unchanged.test_verification.status, 'TIMEOUT');
  assert.equal(unchanged.timeout_handoff, false);
  assert.equal(unchanged.commit_sha, result.commit_sha);
});

test('a completed command, empty diff or scope violation cannot trigger a timeout handoff', t => {
  const { root, env, invoke } = workerFixture(t);
  const task = { spec: 'spec.md', timeout_sec: 0.12, timeout_grace_sec: 0.15, test_cmd: 'node --version' };
  const tasks = [
    { ...task, id: 'empty' },
    { ...task, id: 'outside', allowed_paths: ['spec.md'], env: { SWARM_FIXTURE_WRITE: 'outside' } },
    { ...task, id: 'finished', env: { SWARM_FIXTURE_WRITE: 'partial',
      SWARM_FIXTURE_EVENTS: JSON.stringify([startCommand('b', 'tsc'), 190, endCommand('b'), 500]) } }
  ];
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ tasks }));
  env.SWARM_FIXTURE_EVENTS = JSON.stringify([startCommand('b', 'tsc'), 700]);
  const { results } = invoke('run', '--manifest', 'manifest.json');
  for (const result of results) {
    assert.equal(result.test_verification.status, 'TIMEOUT');
    assert.equal(result.active_command_at_timeout, result.id === 'finished' ? undefined : 'tsc');
    assert.equal(result.commit_sha, null);
    assert.equal(result.resumable, true);
  }
  assert.equal(results[1].scope_ok, false);
});

test('dashboard cancellation stops run and resume, clearing stale requests and verification', async t => {
  const { root, swarm, env, preload, load } = workerFixture(t);
  const dashboard = await runServeCommand({ initialRoot: root, port: 0, persistProjects: false, loadState: load });
  t.after(() => dashboard.close());
  const url = 'http://127.0.0.1:' + dashboard.server.address().port;
  const file = path.join(swarm, 'cancel', 'stop');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'stale');
  const task = { id: 'stop', spec: 'spec.md', test_cmd: 'node --version' };
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ tasks: [task] }));
  env.SWARM_FIXTURE_WRITE = 'partial';
  env.SWARM_FIXTURE_EVENTS = JSON.stringify([startCommand('a', 'go test ./...'), 5000]);
  for (const args of [['run', '--manifest', 'manifest.json'], ['resume', '--task', 'stop', '--prompt-file', 'spec.md']]) {
    const ready = path.join(swarm, 'tmp', 'stop', 'exec.json');
    fs.rmSync(ready, { force: true });
    const output = path.join(swarm, args[0] + '.json');
    const fd = fs.openSync(output, 'wx');
    try {
      const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, cli, ...args],
        { cwd: root, env, stdio: ['ignore', fd, 'inherit'], windowsHide: true, timeout: 15000 });
      const closed = once(child, 'close');
      while (!fs.existsSync(ready) && child.exitCode == null && child.signalCode == null) await delay(20);
      const stale = fs.existsSync(file);
      const live = (await (await fetch(url + '/api/state')).json()).tasks.stop;
      const response = await fetch(url + '/api/cancel', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root, task: 'stop' }) });
      assert.equal((await closed)[0], 0);
      assert.deepEqual(await response.json(), { ok: true, task: 'stop', cancelled: true });
      assert.equal(stale, false);
      assert.equal(live.status, 'running');
      assert.equal(live.cancelled, false);
      assert.ok(!live.test_verification);
    } finally { fs.closeSync(fd); }
    const reply = JSON.parse(fs.readFileSync(output, 'utf8'));
    const result = reply.results?.[0] ?? reply;
    assert.equal(fs.existsSync(file), false);
    assert.equal(result.codex_exit, 130);
    assert.equal(result.cancelled, true);
    assert.equal(result.test_verification.status, 'CANCELLED');
    assert.equal(result.resumable, true);
    assert.equal(result.commit_sha, null);
    assert.equal(load().tasks.stop.status, 'failed');
    assert.equal(load().tasks.stop.cancelled, true);
    assert.equal(load().tasks.stop.resumable, true);
  }
});

test('split UTF-8 survives live decoding; oversized events stay in the raw log only', t => {
  const { invoke, root, swarm, env, load } = workerFixture(t);
  env.SWARM_FIXTURE_STREAM = '1';
  const tasks = [{ id: 'stream', mode: 'readonly', spec: 'spec.md' }];
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ tasks }));
  invoke('run', '--manifest', 'manifest.json');
  const lines = fs.readFileSync(path.join(swarm, 'logs', 'stream.jsonl'), 'utf8').split('\n').map(JSON.parse);
  assert.equal(lines[1].item.path.length, 4 * 1024 * 1024);
  assert.equal(lines.at(-1).type, 'turn.completed');
  assert.deepEqual(loadRecordedSessionIds(root), ['split-界']);
  assert.equal(load().tasks.stream.files_events, 1);
  assert.equal(load().tasks.stream.usage.input_tokens, 31);
});

test('run, resume and integrate guard only Codex children and preserve host browser settings', t => {
  const { root, swarm, env, invoke, capture, load } = workerFixture(t);
  delete env.SWARM_ALLOW_SANDBOX_BROWSER;
  for (const key of browserKeys) delete env[key];
  env.PLAYWRIGHT_BROWSERS_PATH = 'host-browser-cache';
  const host = { PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH };
  const check = `node -e "const p=process.env,a=require('node:assert');a.equal(p.PLAYWRIGHT_BROWSERS_PATH,'host-browser-cache');for(const k of '${browserKeys.join(' ')}'.split(' '))if(k!=='PLAYWRIGHT_BROWSERS_PATH')a.equal(p[k],undefined)"`;
  const tasks = [
    { id: 'writer', spec: 'spec.md', verify_mode: 'always_host', test_cmds: [check] },
    { id: 'audit', mode: 'readonly', spec: 'spec.md' }
  ];
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ tasks }));
  function checkChild(id) {
    const { prompt, browser } = capture(id);
    if (id === 'audit') assert.match(prompt, /Read-only audit mode/);
    assert.equal(prompt.includes('[Windows Sandbox Constraint]'), process.platform === 'win32');
    assert.ok(prompt.endsWith(windowsSandboxRuntimeNote()));
    assert.deepEqual(browser, { ...host, ...sandboxBrowserGuardEnv(path.join(swarm, 'tmp', id), { baseEnv: env }) });
    if (id === 'writer') assert.equal(load().tasks.writer.test_verification.passed_cmds, 1);
  }
  invoke('run', '--manifest', 'manifest.json');
  for (const { id } of tasks) {
    checkChild(id);
    invoke('resume', '--task', id, '--prompt-file', 'spec.md');
    checkChild(id);
  }
  invoke('integrate', '--spec', 'spec.md', '--test-cmds', JSON.stringify([check]));
  checkChild('__integrator__');
  assert.equal(load().tasks.__integrator__.test_verification.passed_cmds, 1);
  env.SWARM_ALLOW_SANDBOX_BROWSER = '1';
  invoke('resume', '--task', 'audit', '--prompt-file', 'spec.md');
  checkChild('audit');
  assert.deepEqual(capture('audit').browser, host);
});

test('doctor reports Windows crash dialog settings only on Windows', t => {
  const { invoke, env } = workerFixture(t);
  env.SWARM_RG_DIR = temp(t);
  fs.writeFileSync(path.join(env.SWARM_RG_DIR, process.platform === 'win32' ? 'rg.exe' : 'rg'), '');
  const { ripgrep_dir, windows_crash_dialog_guard: guard } = invoke('doctor');
  assert.equal(ripgrep_dir, env.SWARM_RG_DIR);
  if (process.platform !== 'win32') return assert.equal(guard, undefined);
  assert.equal(guard.sandbox_browser_env_guard, env.SWARM_ALLOW_SANDBOX_BROWSER !== '1');
  assert.ok(guard.system_error_mode === null || Number.isInteger(guard.system_error_mode));
  assert.equal(guard.suppresses_hard_error_popups, guard.system_error_mode === 2);
  assert.match(guard.note, /PowerShell 5\.1.*SEM_NOGPFAULTERRORBOX/);
  assert.match(guard.recommendation, /Set-ItemProperty .*ErrorMode -Value 2/);
});

for (const shared of [true, false]) {
  test(`run and resume retain lean policy, resources and exact usage (shared cache: ${shared})`, t => {
    const { invoke, root, home, env, swarm, load, capture } = workerFixture(t);
    const config = path.join(home, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(config));
    fs.writeFileSync(config, '[mcp_servers.keep]\n[mcp_servers."exclude.me"]\n');
    const task = { id: 'worker', spec: 'spec.md', runtime: { mcp: ['keep'], memories: true } };
    const runtime = { plugins: true };
    const resources = { cpu_budget: 3, memory_reserve_gb: 0, max_test_concurrency: 1 };
    if (!shared) resources.shared_go_cache = false;
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ runtime, resources, tasks: [task] }));
    env.GOMAXPROCS = '8';
    const tmp = path.join(swarm, 'tmp', task.id);
    const policy = resolveRuntimePolicy(runtime, task.runtime, {});
    const overrides = buildLeanRuntimeArgs(policy, ['keep', 'exclude.me']);
    const runResult = invoke('run', '--manifest', 'manifest.json').results[0];
    assert.deepEqual(runResult.usage, { input_tokens: 31, cached_input_tokens: 12, output_tokens: 5 });
    function check(resume) {
      const rec = load().tasks.worker;
      assert.deepEqual(rec.runtime, policy);
      const { args, cache, cpu, tmp: tempPaths } = capture(task.id);
      assert.deepEqual(cpu, ['8', ...Array(3).fill(resume ? '4' : '3')]);
      assert.deepEqual(tempPaths, Array(4).fill(tmp));
      assert.equal(cache, path.join(shared ? path.join(swarm, 'cache') : tmp, 'go-build'));
      const tail = [...overrides, ...(resume ? ['worker-fixture'] : []), '-'];
      assert.deepEqual(args.slice(-tail.length), tail);
      assert.ok(!args.includes('mcp_servers.keep.enabled=false'));
      if (resume) {
        const roots = args.find(a => a.startsWith('sandbox_workspace_write.writable_roots='));
        assert.ok(JSON.parse(roots.split('=')[1]).includes(cache));
      }
    }
    check(false);
    env.SWARM_CPU_BUDGET = '4';
    const resumed = invoke('resume', '--task', task.id, '--prompt-file', 'spec.md');
    check(true);
    assert.deepEqual(resumed.usage, { input_tokens: 62, cached_input_tokens: 24, output_tokens: 10 });
    assert.deepEqual(load().tasks.worker.usage, resumed.usage);
  });
}

test('concurrent workers use a separate bounded host-test pool and release its locks', t => {
  const { invoke, root, home, env, load, capture } = workerFixture(t);
  const config = path.join(home, '.gemini', 'config');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'codex-swarm.json'), '{"max_concurrency":2}');
  env.SWARM_MAX_TEST_CONCURRENCY = '1';
  env.SWARM_MEM_RESERVE_GB = '0';
  env.SWARM_CPU_BUDGET = '0';
  const check = [
    "const p=require('node:path'),fs=require('node:fs'),a=require('node:assert/strict')",
    "const dir=p.join(require('node:os').homedir(),'.gemini','config','codex-swarm-test-slots')",
    "a.equal(JSON.parse(fs.readFileSync(p.join(dir,'slot-0.lock'))).task_id,p.basename(process.env.GOTMPDIR))",
    "const file=p.join(process.env.GOCACHE,'testing')",
    "fs.writeFileSync(file,'',{flag:'wx'})",
    "setTimeout(()=>fs.unlinkSync(file),400)"
  ].join(';');
  const tasks = ['one', 'two'].map(id => ({
    id, spec: 'spec.md', verify_mode: 'always_host', test_cmd: `node -e "${check}"`
  }));
  const resources = { max_test_concurrency: 2, memory_reserve_gb: 9999, cpu_budget: 3 };
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ resources, tasks }));
  const { results } = invoke('run', '--manifest', 'manifest.json');
  for (const { id, test_verification: test } of results) {
    assert.equal(test.status, 'FALLBACK_PASS', test.tail);
    assert.deepEqual(capture(id).cpu, [null, null, null, null]);
    assert.equal(load().tasks[id].resources.memory_reserve_gb, 0);
  }
  assert.equal(capture('one').cache, capture('two').cache);
  assert.deepEqual(fs.readdirSync(path.join(config, 'codex-swarm-test-slots')), []);
});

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
  assert.equal(exec.cache, path.join(swarm, 'cache', 'go-build'));
  assert.ok(exec.args.includes(exec.cache));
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

test('storage --all combines current, explicit, remembered and live projects without double counting', async t => {
  const { root, home, env, save } = gitFixture(t);
  const explicit = temp(t), remembered = temp(t), live = temp(t), selected = temp(t);
  const alias = path.join(home, 'explicit alias');
  fs.symlinkSync(explicit, alias, 'junction');
  const config = path.join(home, '.gemini', 'config');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'codex-swarm-projects.json'), JSON.stringify([remembered, alias]));
  const id = randomUUID();
  save({ tasks: { worker: { thread_id: id } } });
  recordSessionIds(remembered, [id]);
  const sessions = path.join(home, '.codex', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, `rollout-${id}.jsonl`), 'shared');
  const dashboard = await runServeCommand({
    initialRoot: live, port: 0, persistProjects: false, loadState: () => ({ tasks: {} })
  });
  t.after(() => dashboard.close());
  dashboard.setActiveRoot(selected);

  // Let the local dashboard serve the CLI's request while the child runs.
  const output = path.join(home, 'report.json');
  const fd = fs.openSync(output, 'wx');
  try {
    const child = spawn(process.execPath, [
      cli, 'storage', '--all', '--roots', ` ${explicit}, ,${explicit}/. `, '--port', String(dashboard.server.address().port)
    ], { cwd: root, env, stdio: ['ignore', fd, 'inherit'], windowsHide: true, timeout: 15000 });
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
  } finally { fs.closeSync(fd); }
  const report = JSON.parse(fs.readFileSync(output, 'utf8'));
  assert.deepEqual(report.repos.map(r => r.root).sort(), [root, explicit, remembered, live, selected].sort());
  assert.equal(report.repos.filter(r => r.matched_sessions_bytes === 6).length, 2);
  assert.equal(report.total_sessions_files, 1);
  assert.equal(report.combined_bytes, report.total_swarm_bytes + 6);
  assert.match(report.summary_zh, /跨 5 个仓库/);
});

test('storage --all works outside Git with relative roots and no dashboard', t => {
  const outside = temp(t);
  // The sandbox temp directory may itself be nested in a checkout.
  const env = { ...process.env, HOME: outside, USERPROFILE: outside, GIT_CEILING_DIRECTORIES: path.dirname(outside) };
  const args = [cli, 'storage', '--all', '--roots', 'one, two words, ./one', '--port', '0'];
  const report = JSON.parse(run(t, args, outside, env));
  assert.deepEqual(report.repos.map(r => r.root).sort(), ['one', 'two words'].map(name => path.join(outside, name)));
  assert.equal(report.combined_bytes, 0);
  assert.deepEqual(fs.readdirSync(outside), []);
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

test('workers share one live save per root and final flush cancels the pending write', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const root = temp(t);
  const state = { tasks: { a: { progress: 0 }, b: { progress: 0 } } };
  const a = makeLiveUpdater(root, state, 'a');
  const b = makeLiveUpdater(root + path.sep, state, 'b');
  const disk = () => JSON.parse(fs.readFileSync(path.join(root, '.codex-swarm', 'state.json'), 'utf8'));
  const emit = (worker, text) => worker.onLine(JSON.stringify({ item: { type: 'agent_message', text } }));
  emit(a, 'first');
  emit(b, 'second');
  assert.equal(disk().tasks.b.last_action, undefined);
  t.mock.timers.tick(350);
  assert.equal(disk().tasks.b.last_action, 'second');
  emit(a, 'last');
  b.flush(true);
  assert.equal(disk().tasks.a.last_action, 'last');
  state.tasks.a.last_action = 'unsaved';
  t.mock.timers.tick(500);
  assert.equal(disk().tasks.a.last_action, 'last');
});

test('live updater immediately persists failed Mojo and headless shell breakpoint signatures', t => {
  const root = temp(t);
  const rec = { progress: 0 };
  const updater = makeLiveUpdater(root, { tasks: { demo: rec } }, 'demo');
  const end = (command, exit_code, aggregated_output, status = 'failed') => updater.onLine(JSON.stringify({
    type: 'item.completed', item: { type: 'command_execution', command, exit_code, aggregated_output, status }
  }));
  const fatal = 'FATAL:mojo\\public\\cpp\\platform\\platform_channel.cc:108';
  end('node --test', 0, fatal, 'completed');
  end('other', -2147483645, '0x80000003');
  end('chrome-headless-shell', 1, 'spawn EPERM');
  assert.equal(rec.sandbox_browser_crashes, undefined);
  const events = [
    () => end('node --test', 1, fatal),
    () => end('chrome-headless-shell.exe', 2147483651, '', 'completed'),
    () => end('launch', -2147483645, 'chrome-headless-shell.exe'),
    () => end('launch', 1, 'chrome-headless-shell 0x80000003'),
    () => updater.onLine(JSON.stringify({ type: 'exec_command_end', exit_code: 1, stderr: fatal.replaceAll('\\', '/') }))
  ];
  for (const [i, emit] of events.entries()) {
    emit();
    assert.equal(rec.sandbox_browser_crashes, i + 1);
    assert.equal(rec.last_action, '警告: Windows 沙箱禁止启动 Chromium/Playwright (0x80000003)');
    const disk = JSON.parse(fs.readFileSync(path.join(root, '.codex-swarm', 'state.json'), 'utf8'));
    assert.deepEqual(disk.tasks.demo, rec);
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
  assert.equal(kept.pruned_logs, undefined);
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
