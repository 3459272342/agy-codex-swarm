import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordSessionIds, loadRecordedSessionIds, collectStorageReport, formatStorageSummary,
  purgeSwarmSessions, purgeSwarmLogs } from './storage.mjs';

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

test('统计嵌套目录，按文件名匹配且不重复计数，格式化中文单行摘要', t => {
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
  const report = collectStorageReport(root, { ...opts, state: { tasks: [{ thread_id: second }] } });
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
  assert.equal(fs.existsSync(root), false);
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

test('不跟随指向外部目录的符号链接或 Windows junction', t => {
  const { root, swarm, sessions, opts } = fixture(t);
  const external = path.join(root, 'external');
  const file = put(external, `logs/${id}.jsonl`, 'stay');
  fs.mkdirSync(sessions);
  fs.symlinkSync(external, path.join(sessions, 'redirect'), 'junction');
  fs.symlinkSync(external, swarm, 'junction');
  assert.equal(collectStorageReport(root, opts).combined_bytes, 0);
  assert.deepEqual(purgeSwarmSessions(root, [id], opts), zero);
  assert.deepEqual(purgeSwarmLogs(root), zero);
  assert.equal(fs.readFileSync(file, 'utf8'), 'stay');
});
