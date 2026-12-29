import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const swarmName = '.codex-swarm';
const mb = bytes => Number((bytes / 1048576).toFixed(2));
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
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

// Distinguish a missing or damaged history from a valid empty one on write.
function readHistory(root, swarmDirName) {
  const dir = swarmPath(root, swarmDirName);
  if (!stat(dir)?.isDirectory()) return null;
  const file = path.join(dir, 'session-history.json');
  if (!stat(file)?.isFile()) return null;
  const content = fs.readFileSync(file, 'utf8');
  let data;
  try { data = JSON.parse(content); }
  catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    console.warn(`已忽略会话历史（JSON 语法错误）：${file}`);
    return null;
  }
  const ids = Array.isArray(data) ? data : data?.session_ids;
  if (!Array.isArray(ids)) {
    console.warn(`已忽略会话历史（结构无效，应为数组或包含 session_ids 数组的对象）：${file}`);
    return null;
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
  const existing = readHistory(root);
  const ids = uniqueIds([...(existing ?? []), ...threadIds]);
  if (!existing || ids.length !== existing.length) writeHistory(root, ids);
  return ids;
}

export function loadRecordedSessionIds(root, state, swarmDirName = swarmName) {
  return uniqueIds([...(readHistory(root, swarmDirName) ?? []), ...Object.values(state?.tasks ?? {}).map(task => task?.thread_id)]);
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

// Dashboard scans can cover every worker checkout and the shared Go cache.
// Bound outstanding filesystem operations and never follow a junction.
async function walkAsync(dir, visit) {
  const pending = [[dir, null]];
  while (pending.length) {
    const [current, group] = pending.pop();
    let names;
    try {
      if (!(await fs.promises.lstat(current)).isDirectory()) continue;
      names = await fs.promises.readdir(current);
    } catch (err) { if (isMissing(err)) continue; throw err; }
    for (let i = 0; i < names.length; i += 32) {
      await Promise.all(names.slice(i, i + 32).map(async name => {
        const file = path.join(current, name);
        let info;
        try { info = await fs.promises.lstat(file); }
        catch (err) { if (isMissing(err)) return; throw err; }
        if (info.isDirectory()) pending.push([file, group ?? name]);
        else if (info.isFile()) visit(file, name, info.size, group);
      }));
    }
  }
}

function storageScan(root, opts) {
  const ids = loadRecordedSessionIds(root, opts.state);
  const sessions = { dir: sessionsDir(opts), total_files: 0, total_bytes: 0, total_mb: 0,
    swarm_matched_files: 0, swarm_matched_bytes: 0, swarm_matched_mb: 0 };
  function visitSession(_, name, size) {
    sessions.total_files++;
    sessions.total_bytes += size;
    if (matches(name, ids)) {
      sessions.swarm_matched_files++;
      sessions.swarm_matched_bytes += size;
    }
  }

  const breakdown = { logs: 0, reports: 0, specs: 0, tmp: 0, worktrees: 0, other: 0 };
  const swarm = { dir: swarmPath(root, opts.swarmDirName), total_bytes: 0, total_mb: 0, breakdown_bytes: breakdown };
  function visitSwarm(_, __, size, group) {
    breakdown[Object.hasOwn(breakdown, group) ? group : 'other'] += size;
    swarm.total_bytes += size;
  }
  function finish() {
    sessions.total_mb = mb(sessions.total_bytes);
    sessions.swarm_matched_mb = mb(sessions.swarm_matched_bytes);
    swarm.total_mb = mb(swarm.total_bytes);
    const total = sessions.swarm_matched_bytes + swarm.total_bytes;
    const report = { codex_sessions: sessions, swarm_dir: swarm, combined_bytes: total, combined_mb: mb(total) };
    return { ...report, summary_zh: formatStorageSummary(report) };
  }
  return { dirs: [[sessions.dir, visitSession], [swarm.dir, visitSwarm]], finish };
}

export function collectStorageReport(root, opts = {}) {
  const scan = storageScan(root, opts);
  for (const [dir, visit] of scan.dirs) walk(dir, visit);
  return scan.finish();
}

export async function collectStorageReportAsync(root, opts = {}) {
  const scan = storageScan(root, opts);
  for (const [dir, visit] of scan.dirs) await walkAsync(dir, visit);
  return scan.finish();
}

export function collectMultiRepoStorageReport(roots, opts = {}) {
  const dirName = opts.swarmDirName ?? swarmName;
  const byRoot = new Map();
  let totalSwarm = 0, totalSessions = 0, sessionFiles = 0;
  for (const value of roots) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const root = path.resolve(value);
    const key = pathKey(root);
    if (byRoot.has(key)) continue;
    const state = opts.statesByRoot?.[root] ?? opts.statesByRoot?.[value];
    const ids = loadRecordedSessionIds(root, state, dirName);
    let bytes = 0;
    walk(swarmPath(root, dirName), (_, __, size) => { bytes += size; });
    totalSwarm += bytes;
    byRoot.set(key, {
      root, repo_name: state?.repo_name || path.basename(root), ids,
      swarm_bytes: bytes, swarm_mb: mb(bytes), matched_sessions_files: 0, matched_sessions_bytes: 0
    });
  }

  // Count a session once per matching repo, but only once globally, even if
  // its filename contains several IDs. No need to retain a session file list.
  walk(sessionsDir(opts), (_, name, size) => {
    let matched = false;
    for (const repo of byRoot.values()) {
      if (!matches(name, repo.ids)) continue;
      repo.matched_sessions_files++;
      repo.matched_sessions_bytes += size;
      matched = true;
    }
    if (matched) {
      sessionFiles++;
      totalSessions += size;
    }
  });
  const repos = [...byRoot.values()].map(({ ids, ...repo }) => {
    const combined = repo.swarm_bytes + repo.matched_sessions_bytes;
    return { ...repo, matched_sessions_mb: mb(repo.matched_sessions_bytes),
      combined_bytes: combined, combined_mb: mb(combined) };
  }).sort((a, b) => b.combined_bytes - a.combined_bytes);
  const combined = totalSwarm + totalSessions;
  return {
    repos, total_swarm_bytes: totalSwarm, total_swarm_mb: mb(totalSwarm),
    total_sessions_bytes: totalSessions, total_sessions_mb: mb(totalSessions), total_sessions_files: sessionFiles,
    combined_bytes: combined, combined_mb: mb(combined),
    summary_zh: `跨 ${repos.length} 个仓库留存 ${mb(combined).toFixed(2)} MB（${dirName}/ ${mb(totalSwarm).toFixed(2)} MB；匹配 Codex 会话 ${sessionFiles} 个，${mb(totalSessions).toFixed(2)} MB）`
  };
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
  const history = readHistory(root) ?? [];
  const result = purge(sessionsDir(opts), name => matches(name, ids));
  const remaining = history.filter(id => !ids.includes(id));
  if (remaining.length !== history.length) writeHistory(root, remaining);
  return result;
}

export function purgeSwarmLogs(root, opts = {}) {
  const dir = swarmPath(root, opts.swarmDirName);
  return purge(stat(dir)?.isDirectory() ? path.join(dir, 'logs') : null, () => true);
}

export function pruneSwarmLogs(root, {
  keepCount, maxAgeDays, excludeTaskIds = [], now = Date.now(), swarmDirName = swarmName
} = {}) {
  const result = { deleted_files: 0, freed_bytes: 0, freed_mb: 0, kept_files: 0 };
  const swarm = swarmPath(root, swarmDirName);
  const logs = path.join(swarm, 'logs');
  // lstat the parents separately: lstat on a child would follow a junction above it.
  if (!stat(path.resolve(root))?.isDirectory() || !stat(swarm)?.isDirectory() || !stat(logs)?.isDirectory()) return result;
  const limit = Number.isInteger(keepCount) && keepCount >= 0 ? keepCount : Infinity;
  const maxAge = Number.isFinite(maxAgeDays) && maxAgeDays > 0 ? maxAgeDays * 86400000 : Infinity;
  const excluded = new Set([...excludeTaskIds].filter(id => typeof id === 'string').map(pathKey));
  const candidates = [];
  let names;
  try { names = fs.readdirSync(logs); }
  catch (err) { if (isMissing(err)) return result; throw err; }
  for (const name of names) {
    const stem = name.replace(/(?:\.jsonl|-last\.txt)$/, '');
    if (stem === name) continue;
    const file = path.join(logs, name);
    const info = stat(file);
    if (!info?.isFile()) continue;
    // A task ID can itself end in -rN. Protect both possible interpretations.
    const key = pathKey(stem);
    if (excluded.has(key) || excluded.has(key.replace(/-r\d+$/, ''))) {
      result.kept_files++;
      continue;
    }
    candidates.push({ file, info });
  }
  if (limit < candidates.length) candidates.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
  for (const [index, { file, info }] of candidates.entries()) {
    const expired = now - info.mtimeMs > maxAge;
    if (index < limit && !expired) {
      result.kept_files++;
      continue;
    }
    // A worker may have replaced or appended to the log while we sorted.
    const current = stat(file);
    if (!current) continue;
    if (!current.isFile() || current.ino !== info.ino || current.mtimeMs !== info.mtimeMs || current.size !== info.size) {
      result.kept_files++;
      continue;
    }
    try { fs.unlinkSync(file); }
    catch (err) { if (isMissing(err)) continue; throw err; }
    result.deleted_files++;
    result.freed_bytes += info.size;
  }
  result.freed_mb = mb(result.freed_bytes);
  return result;
}
