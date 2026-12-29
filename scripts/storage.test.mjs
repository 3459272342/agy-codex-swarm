import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordSessionIds, loadRecordedSessionIds, collectStorageReport, collectStorageReportAsync, formatStorageSummary,
  collectMultiRepoStorageReport, pruneSwarmLogs, purgeSwarmSessions, purgeSwarmLogs } from './storage.mjs';

const zero = { removed_files: 0, freed_bytes: 0, freed_mb: 0 };
const id = 'thread_A-123', second = 'thread_B-456';
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-storage-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(base, 'repo');
  const swarm = path.join(root, '.codex-swarm');
  const sessions = path.join(base, 'sessions');
  return { root, swarm, sessions, opts: { codexSessionsDir: sessions } };
}

function put(dir, relative, data) {
  const file = path.join(dir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'number' ? Buffer.alloc(data, 97) : data);
  return file;
}

test('兼容两种历史格式，追加去重；合并任务不修改历史', t => {
  const { root, swarm } = fixture(t);
  const history = put(swarm, 'session-history.json', JSON.stringify([id, id, '']));
  assert.deepEqual(recordSessionIds(root, [second, id, '  ']), [id, second]);
  assert.deepEqual(fs.readdirSync(swarm), ['session-history.json']);
  fs.writeFileSync(history, JSON.stringify({ session_ids: [id, second] }));
  assert.deepEqual(loadRecordedSessionIds(root, { tasks: [
    { thread_id: id }, { thread_id: 'task-only' }, {}, { thread_id: '' }, null,
  ] }), [id, second, 'task-only']);
  assert.deepEqual(loadRecordedSessionIds(root), [id, second]);
});

test('重复记录已有会话不创建临时文件或重写历史', t => {
  const { root, swarm } = fixture(t);
  const original = JSON.stringify([id, second, id]);
  const history = put(swarm, 'session-history.json', original);
  const writes = t.mock.method(fs, 'writeFileSync');
  const renames = t.mock.method(fs, 'renameSync');
  assert.deepEqual(recordSessionIds(root, [second, id, second, null, ' ']), [id, second]);
  assert.deepEqual(recordSessionIds(root, []), [id, second]);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(renames.mock.callCount(), 0);
  assert.equal(fs.readFileSync(history, 'utf8'), original);
  assert.deepEqual(recordSessionIds(root, ['new-thread']), [id, second, 'new-thread']);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(renames.mock.callCount(), 1);
  assert.deepEqual(loadRecordedSessionIds(root), [id, second, 'new-thread']);
});

test('损坏的历史即使没有新增有效 ID 也会恢复', t => {
  const { root, swarm } = fixture(t);
  const history = put(swarm, 'session-history.json', '{"session_ids": [');
  const warn = t.mock.method(console, 'warn', () => {});
  assert.deepEqual(recordSessionIds(root, [' ', null]), []);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(history, 'utf8')), { session_ids: [] });
});

test('历史 JSON 截断时仍可读取、按任务统计和按指定 ID 清理', t => {
  const { root, swarm, sessions, opts } = fixture(t);
  const history = put(swarm, 'session-history.json', '{"session_ids": [');
  const warn = t.mock.method(console, 'warn', () => {});
  put(sessions, `${id}.jsonl`, 42);
  const keep = put(sessions, `${second}.jsonl`, 100);
  assert.deepEqual(loadRecordedSessionIds(root), []);
  const report = collectStorageReport(root, { ...opts, state: { tasks: [{ thread_id: id }] } });
  assert.equal(report.codex_sessions.swarm_matched_bytes, 42);
  assert.equal(report.combined_bytes, fs.statSync(history).size + 42);
  assert.deepEqual(purgeSwarmSessions(root, [id], opts), { removed_files: 1, freed_bytes: 42, freed_mb: 0 });
  assert.ok(fs.existsSync(keep));
  assert.equal(warn.mock.callCount(), 3);
  for (const { arguments: [message] } of warn.mock.calls) {
    assert.ok(message.includes(history));
    assert.match(message, /JSON 语法错误/);
  }
});

test('历史结构无效时告警并返回空数组，记录新 ID 后恢复合法历史', t => {
  const { root, swarm } = fixture(t);
  const history = put(swarm, 'session-history.json', '{"foo": 123}');
  const warn = t.mock.method(console, 'warn', () => {});
  assert.deepEqual(loadRecordedSessionIds(root), []);
  assert.equal(warn.mock.callCount(), 1);
  const [message] = warn.mock.calls[0].arguments;
  assert.ok(message.includes(history));
  assert.match(message, /结构无效/);
  assert.deepEqual(recordSessionIds(root, [id]), [id]);
  assert.deepEqual(JSON.parse(fs.readFileSync(history, 'utf8')), { session_ids: [id] });
  assert.deepEqual(loadRecordedSessionIds(root), [id]);
  assert.equal(warn.mock.callCount(), 2);
});

test('统计嵌套目录，按文件名匹配且不重复计数，格式化中文单行摘要', async t => {
  const { root, sessions, opts, swarm } = fixture(t);
  recordSessionIds(root, [id]);
  const historySize = fs.statSync(path.join(swarm, 'session-history.json')).size;
  put(sessions, `2026/12/rollout-${id}-${second}.jsonl`, 1048576);
  put(sessions, `2026/rollout-${second}.jsonl`, 18000);
  put(sessions, `${id}/unrelated.jsonl`, 5000);
  put(sessions, `${id}.jsonl.bak`, 200);
  const sizes = { logs: 524288, reports: 10, specs: 20, tmp: 30, worktrees: 40 };
  for (const [group, size] of Object.entries(sizes)) put(swarm, `${group}/nested/file`, size);
  put(swarm, 'constructor/file', 100);
  const options = { ...opts, state: { tasks: [{ thread_id: second }] } };
  const report = collectStorageReport(root, options);
  assert.deepEqual(await collectStorageReportAsync(root, options), report);
  assert.deepEqual(report.codex_sessions, {
    dir: sessions, total_files: 4, total_bytes: 1071776, total_mb: 1.02,
    swarm_matched_files: 2, swarm_matched_bytes: 1066576, swarm_matched_mb: 1.02,
  });
  const total = 524488 + historySize;
  assert.deepEqual(report.swarm_dir, { dir: swarm, total_bytes: total, total_mb: 0.5,
    breakdown_bytes: { ...sizes, other: 100 + historySize } });
  assert.equal(report.combined_bytes, total + 1066576);
  assert.equal(report.combined_mb, 1.52);
  assert.equal(formatStorageSummary(report), report.summary_zh);
  for (const text of ['codex-swarm 留存 1.52 MB', '本仓库 .codex-swarm/ 0.50 MB', 'logs 0.50 MB',
    'Codex 会话 2 个文件，1.02 MB']) assert.ok(report.summary_zh.includes(text), text);
  assert.doesNotMatch(report.summary_zh, /全部留存|[\r\n]/);
});

test('缺失目录视为零，统计与清理不创建目录', t => {
  const { root, opts } = fixture(t);
  const report = collectStorageReport(root, opts);
  assert.equal(report.combined_bytes, 0);
  assert.equal(report.codex_sessions.total_files, 0);
  assert.equal(report.swarm_dir.total_mb, 0);
  assert.deepEqual(purgeSwarmLogs(root), zero);
  assert.deepEqual(purgeSwarmSessions(root, [id], opts), zero);
  assert.deepEqual(pruneSwarmLogs(root, { keepCount: 0 }), { deleted_files: 0, freed_bytes: 0, freed_mb: 0, kept_files: 0 });
  assert.equal(fs.existsSync(root), false);
});

test('multi-repo storage scans sessions once, counts shared files once globally and sorts by combined size', t => {
  const { root, swarm, sessions, opts } = fixture(t);
  const other = path.resolve(root, '..', 'other');
  const history = put(swarm, 'session-history.json', JSON.stringify([id]));
  const firstBytes = fs.statSync(history).size + 524288;
  put(swarm, 'logs/demo.jsonl', 524288);
  put(path.join(other, '.codex-swarm'), 'nested/file', 262144);
  put(sessions, `2026/rollout-${id}.jsonl`, 262144);
  put(sessions, `2026/rollout-${id}-${second}.jsonl`, 262144);
  put(sessions, `rollout-${second}.jsonl`, 1048576);
  put(sessions, `${second}.jsonl.bak`, 300);
  put(sessions, 'unrelated.jsonl', 500);
  const roots = [root, root + path.sep + '.', other];
  if (process.platform === 'win32') roots.push(other.toUpperCase());
  const reads = t.mock.method(fs, 'readdirSync');
  const report = collectMultiRepoStorageReport(roots, { ...opts, statesByRoot: {
    [other]: { repo_name: 'second', tasks: { a: { thread_id: id }, b: { thread_id: second } } }
  } });
  for (const dir of [sessions, path.join(sessions, '2026'), swarm]) {
    assert.equal(reads.mock.calls.filter(call => call.arguments[0] === dir).length, 1, dir);
  }
  assert.deepEqual(report, {
    repos: [
      { root: other, repo_name: 'second', swarm_bytes: 262144, swarm_mb: 0.25,
        matched_sessions_files: 3, matched_sessions_bytes: 1572864, matched_sessions_mb: 1.5,
        combined_bytes: 1835008, combined_mb: 1.75 },
      { root, repo_name: 'repo', swarm_bytes: firstBytes, swarm_mb: 0.5,
        matched_sessions_files: 2, matched_sessions_bytes: 524288, matched_sessions_mb: 0.5,
        combined_bytes: firstBytes + 524288, combined_mb: 1 }
    ],
    total_swarm_bytes: firstBytes + 262144, total_swarm_mb: 0.75,
    total_sessions_bytes: 1572864, total_sessions_mb: 1.5, total_sessions_files: 3,
    combined_bytes: firstBytes + 1835008, combined_mb: 2.25,
    summary_zh: '跨 2 个仓库留存 2.25 MB（.codex-swarm/ 0.75 MB；匹配 Codex 会话 3 个，1.50 MB）'
  });
});

test('multi-repo storage combines custom history with live state without creating missing roots', t => {
  const { root, sessions, opts } = fixture(t);
  const missing = path.join(root, 'missing');
  put(root, 'custom/session-history.json', JSON.stringify({ session_ids: [id] }));
  put(sessions, `${id}.jsonl`, 17);
  put(sessions, `${second}.jsonl`, 21);
  const report = collectMultiRepoStorageReport([missing, root], { ...opts, swarmDirName: 'custom',
    statesByRoot: { [root]: { tasks: [{ thread_id: second }] } } });
  assert.equal(report.repos[0].matched_sessions_bytes, 38);
  assert.equal(report.repos[1].combined_bytes, 0);
  assert.equal(fs.existsSync(missing), false);
});

test('精准清理仅作用于合法 ID 与 .jsonl 文件；保留无关内容和历史', t => {
  const { root, sessions, opts } = fixture(t);
  recordSessionIds(root, [id, second, 'tiny']);
  const invalid = ['tiny', 'invalid.id', 'invalid*id', '../unsafe', 'abcdefgh\n', '', null];
  const keep = [`rollout-${second}.jsonl`, 'tiny.jsonl', 'invalid.id.jsonl', `${id}/other.jsonl`, `${id}.jsonl.tmp`]
    .map(name => put(sessions, name, 'unchanged'));
  const removed = [put(sessions, `${id}.jsonl`, 524288), put(sessions, `nested/rollout-${id}.jsonl`, 17)];
  assert.deepEqual(purgeSwarmSessions(root, invalid, opts), zero);
  assert.deepEqual(purgeSwarmSessions(root, [id, id, ...invalid], opts),
    { removed_files: 2, freed_bytes: 524305, freed_mb: 0.5 });
  for (const file of removed) assert.equal(fs.existsSync(file), false);
  for (const file of keep) assert.equal(fs.readFileSync(file, 'utf8'), 'unchanged');
  assert.deepEqual(loadRecordedSessionIds(root), [second, 'tiny']);
  assert.deepEqual(purgeSwarmSessions(root, [id], opts), zero);
});

test('自定义工作目录：日志清理保留目录、报告和默认目录', t => {
  const { root, swarm, opts } = fixture(t);
  const custom = path.join(root, 'custom');
  const other = put(swarm, 'logs/stay.log', 'stay');
  const report = put(custom, 'reports/report', 'keep');
  put(custom, 'logs/nested/worker', 8000);
  put(custom, 'logs/dashboard', 2222);
  const options = { ...opts, swarmDirName: 'custom' };
  assert.equal(collectStorageReport(root, options).swarm_dir.total_bytes, 10226);
  assert.deepEqual(purgeSwarmLogs(root, options), { removed_files: 2, freed_bytes: 10222, freed_mb: 0.01 });
  assert.equal(fs.statSync(path.join(custom, 'logs')).isDirectory(), true);
  assert.deepEqual(purgeSwarmLogs(root, options), zero);
  assert.equal(fs.readFileSync(other, 'utf8'), 'stay');
  assert.equal(fs.readFileSync(report, 'utf8'), 'keep');
  assert.throws(() => purgeSwarmLogs(root, { swarmDirName: '..' }));
});

test('不跟随指向外部目录的符号链接或 Windows junction', async t => {
  const { root, swarm, sessions, opts } = fixture(t);
  const external = path.join(root, 'external');
  const file = put(external, `logs/${id}.jsonl`, 'stay');
  fs.mkdirSync(sessions);
  fs.symlinkSync(external, path.join(sessions, 'redirect'), 'junction');
  fs.symlinkSync(external, swarm, 'junction');
  assert.equal(collectStorageReport(root, opts).combined_bytes, 0);
  assert.equal((await collectStorageReportAsync(root, opts)).combined_bytes, 0);
  assert.deepEqual(purgeSwarmSessions(root, [id], opts), zero);
  assert.deepEqual(purgeSwarmLogs(root), zero);
  assert.equal(pruneSwarmLogs(root, { keepCount: 0 }).deleted_files, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'stay');
});

const now = Date.UTC(2026, 5, 1);
function logAt(swarm, name, daysAgo, size) {
  const file = put(swarm, 'logs/' + name, size);
  const time = new Date(now - daysAgo * 86400000);
  fs.utimesSync(file, time, time);
  return file;
}

test('log quota skips active task attempts, nested files and unrelated names', t => {
  const { root, swarm } = fixture(t);
  const protectedNames = ['a.b.jsonl', 'a.b-r2.jsonl', 'a.b-last.txt', 'a.b-r12-last.txt',
    'active-r2.jsonl', 'active-r2-r1-last.txt'];
  if (process.platform === 'win32') protectedNames.push('A.B-r3.jsonl');
  const keep = protectedNames.map(name => logAt(swarm, name, 0, 20));
  for (const name of ['nested/old.jsonl', 'task.jsonl.bak', 'other.txt', 'dashboard.log']) {
    keep.push(logAt(swarm, name, 10, 100));
  }
  const newest = logAt(swarm, 'z-last.txt', 1, 12);
  const old = logAt(swarm, 'a.b-other.jsonl', 3, 524288);
  const older = logAt(swarm, 'axb-r2-last.txt', 5, 22);
  const excludeTaskIds = ['a.b', 'active-r2'];
  assert.deepEqual(pruneSwarmLogs(root, { keepCount: 1, excludeTaskIds }), {
    deleted_files: 2, freed_bytes: 524310, freed_mb: 0.5, kept_files: protectedNames.length + 1
  });
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(older), false);
  assert.ok(fs.existsSync(newest));
  assert.equal(pruneSwarmLogs(root, { keepCount: 0, maxAgeDays: 1, now, excludeTaskIds }).deleted_files, 1);
  for (const file of keep) assert.ok(fs.existsSync(file), file);
});

test('log age is strict and either rule can independently mark files for pruning', t => {
  const { root, swarm } = fixture(t);
  const other = put(swarm, 'logs/untouched.jsonl', 7);
  const custom = path.join(root, 'custom');
  const options = { now, swarmDirName: 'custom' };
  const fresh = logAt(custom, 'fresh.jsonl', 0.5, 4);
  const boundary = logAt(custom, 'boundary.jsonl', 1, 8);
  const expired = logAt(custom, 'old-last.txt', 1.5, 16);
  for (const invalid of [{}, { keepCount: -1, maxAgeDays: 0 }, { keepCount: 0.5, maxAgeDays: '1' }]) {
    assert.deepEqual(pruneSwarmLogs(root, { ...options, ...invalid }),
      { deleted_files: 0, freed_bytes: 0, freed_mb: 0, kept_files: 3 });
  }
  assert.deepEqual(pruneSwarmLogs(root, { ...options, maxAgeDays: 1 }),
    { deleted_files: 1, freed_bytes: 16, freed_mb: 0, kept_files: 2 });
  assert.equal(fs.existsSync(expired), false);
  assert.ok(fs.existsSync(boundary));
  assert.equal(pruneSwarmLogs(root, { ...options, keepCount: 2, maxAgeDays: 0.75 }).freed_bytes, 8);
  assert.ok(fs.existsSync(fresh));
  assert.equal(pruneSwarmLogs(root, { ...options, keepCount: 0, maxAgeDays: 5 }).freed_bytes, 4);
  assert.ok(fs.existsSync(other));
  assert.throws(() => pruneSwarmLogs(root, { swarmDirName: '..', keepCount: 0 }));
});

test('pruning skips junctions at the root and logs directory', t => {
  const { root, swarm } = fixture(t);
  const logs = path.join(swarm, 'logs');
  const external = path.join(root, 'external');
  const file = put(external, 'demo.jsonl', 'keep');
  fs.mkdirSync(swarm);
  fs.symlinkSync(external, logs, 'junction');
  assert.equal(pruneSwarmLogs(root, { keepCount: 0 }).deleted_files, 0);
  fs.unlinkSync(logs);
  fs.mkdirSync(logs);
  const local = put(logs, 'demo.jsonl', 'log');
  const alias = path.resolve(root, '..', 'alias');
  fs.symlinkSync(root, alias, 'junction');
  assert.equal(pruneSwarmLogs(alias, { keepCount: 0 }).deleted_files, 0);
  assert.ok(fs.existsSync(local));
  assert.deepEqual(pruneSwarmLogs(root, { keepCount: 0 }),
    { deleted_files: 1, freed_bytes: 3, freed_mb: 0, kept_files: 0 });
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
});

test('pruning ignores a symbolic link named like a log file', t => {
  const { root, swarm } = fixture(t);
  const file = put(root, 'outside/demo.jsonl', 'keep');
  const logs = path.join(swarm, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const link = path.join(logs, 'link.jsonl');
  try { fs.symlinkSync(file, link, 'file'); }
  catch (err) {
    if (process.platform !== 'win32' || err.code !== 'EPERM') throw err;
    t.diagnostic('No file symlink privilege; checking a real Windows junction instead');
    fs.symlinkSync(path.dirname(file), link, 'junction');
  }
  assert.deepEqual(pruneSwarmLogs(root, { keepCount: 0 }),
    { deleted_files: 0, freed_bytes: 0, freed_mb: 0, kept_files: 0 });
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
});
