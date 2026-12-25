import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const swarmName = '.codex-swarm';
const mb = bytes => Number((bytes / 1048576).toFixed(2));
const sessionsDir = opts => path.resolve(opts.codexSessionsDir ?? path.join(os.homedir(), '.codex', 'sessions'));
const uniqueIds = ids => [...new Set(ids.filter(id => typeof id === 'string' && id.trim()))];
const isMissing = err => err.code === 'ENOENT' || err.code === 'ENOTDIR';

function swarmPath(root, name = swarmName) {
  if (!name || /[\\/:]/.test(name) || name === '.' || name === '..') {
    throw new Error('swarmDirName 必须是单个目录名');
  }
  return path.resolve(root, name);
}

function stat(file) {
  try { return fs.lstatSync(file); }
  catch (err) { if (!isMissing(err)) throw err; }
}

function readHistory(root) {
  const dir = swarmPath(root);
  if (!stat(dir)?.isDirectory()) return [];
  const file = path.join(dir, 'session-history.json');
  if (!stat(file)?.isFile()) return [];
  const content = fs.readFileSync(file, 'utf8');
  let data;
  try { data = JSON.parse(content); }
  catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    console.warn(`已忽略会话历史（JSON 语法错误）：${file}`);
    return [];
  }
  const ids = Array.isArray(data) ? data : data?.session_ids;
  if (!Array.isArray(ids)) {
    console.warn(`已忽略会话历史（结构无效，应为数组或包含 session_ids 数组的对象）：${file}`);
    return [];
  }
  return uniqueIds(ids);
}

function writeHistory(root, ids) {
  const dir = swarmPath(root);
  fs.mkdirSync(dir, { recursive: true });
  if (!stat(dir)?.isDirectory()) throw new Error(`非普通目录：${dir}`);
  const dest = path.join(dir, 'session-history.json');
  const tmp = `${dest}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ session_ids: ids }, null, 2) + '\n', { flag: 'wx' });
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, dest); break; }
      catch (err) {
        if (i >= 4 || !['EPERM', 'EBUSY'].includes(err.code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (i + 1));
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function recordSessionIds(root, threadIds) {
  const ids = uniqueIds([...readHistory(root), ...threadIds]);
  writeHistory(root, ids);
  return ids;
}

export function loadRecordedSessionIds(root, state) {
  return uniqueIds([...readHistory(root), ...Object.values(state?.tasks ?? {}).map(task => task?.thread_id)]);
}

// Carry the first directory component for the breakdown; never follow links or junctions.
function walk(dir, visit) {
  const pending = [[dir, null]];
  while (pending.length) {
    const [current, group] = pending.pop();
    if (!stat(current)?.isDirectory()) continue;
    let names;
    try { names = fs.readdirSync(current); }
    catch (err) { if (isMissing(err)) continue; throw err; }
    for (const name of names) {
      const file = path.join(current, name);
      const info = stat(file);
      if (info?.isDirectory()) pending.push([file, group ?? name]);
      else if (info?.isFile()) visit(file, name, info.size, group);
    }
  }
}

const matches = (name, ids) => name.endsWith('.jsonl') && ids.some(id => name.includes(id));

export function collectStorageReport(root, opts = {}) {
  const ids = loadRecordedSessionIds(root, opts.state);
  const sessions = { dir: sessionsDir(opts), total_files: 0, total_bytes: 0, total_mb: 0,
    swarm_matched_files: 0, swarm_matched_bytes: 0, swarm_matched_mb: 0 };
  walk(sessions.dir, (_, name, size) => {
    sessions.total_files++;
    sessions.total_bytes += size;
    if (matches(name, ids)) {
      sessions.swarm_matched_files++;
      sessions.swarm_matched_bytes += size;
    }
  });
  sessions.total_mb = mb(sessions.total_bytes);
  sessions.swarm_matched_mb = mb(sessions.swarm_matched_bytes);

  const breakdown = { logs: 0, reports: 0, specs: 0, tmp: 0, worktrees: 0, other: 0 };
  const swarm = { dir: swarmPath(root, opts.swarmDirName), total_bytes: 0, total_mb: 0, breakdown_bytes: breakdown };
  walk(swarm.dir, (_, __, size, group) => {
    breakdown[Object.hasOwn(breakdown, group) ? group : 'other'] += size;
    swarm.total_bytes += size;
  });
  swarm.total_mb = mb(swarm.total_bytes);
  const total = sessions.swarm_matched_bytes + swarm.total_bytes;
  const report = { codex_sessions: sessions, swarm_dir: swarm, combined_bytes: total, combined_mb: mb(total) };
  return { ...report, summary_zh: formatStorageSummary(report) };
}

export function formatStorageSummary(report) {
  const { codex_sessions: sessions, swarm_dir: swarm } = report;
  return `codex-swarm 留存 ${report.combined_mb.toFixed(2)} MB（本仓库 ${path.basename(swarm.dir)}/ ${swarm.total_mb.toFixed(2)} MB，含 logs ${mb(swarm.breakdown_bytes.logs).toFixed(2)} MB；`
    + `Codex 会话 ${sessions.swarm_matched_files} 个文件，${sessions.swarm_matched_mb.toFixed(2)} MB）`;
}

function purge(dir, select) {
  let count = 0, bytes = 0;
  if (dir) walk(dir, (file, name, size) => {
    if (!select(name)) return;
    try { fs.unlinkSync(file); }
    catch (err) { if (isMissing(err)) return; throw err; }
    count++;
    bytes += size;
  });
  return { removed_files: count, freed_bytes: bytes, freed_mb: mb(bytes) };
}

export function purgeSwarmSessions(root, threadIds, opts = {}) {
  const ids = uniqueIds(threadIds).filter(id => id.length >= 8 && !/[^A-Za-z0-9_-]/.test(id));
  if (!ids.length) return purge(null, () => false);
  const history = readHistory(root);
  const result = purge(sessionsDir(opts), name => matches(name, ids));
  const remaining = history.filter(id => !ids.includes(id));
  if (remaining.length !== history.length) writeHistory(root, remaining);
  return result;
}

export function purgeSwarmLogs(root, opts = {}) {
  const dir = swarmPath(root, opts.swarmDirName);
  return purge(stat(dir)?.isDirectory() ? path.join(dir, 'logs') : null, () => true);
}
