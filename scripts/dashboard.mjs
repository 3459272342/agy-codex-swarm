import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_PORT = 47921;
const LOCAL = '127.0.0.1';
const ROLLOUT_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const CACHE_LIMIT = 64;
const rolloutPathCache = new Map();
const missingRollouts = new Map();
const rolloutUsageCache = new Map();

function remember(cache, key, value, pinned) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) {
    for (const oldest of cache.keys()) {
      if (pinned?.(oldest)) continue;
      cache.delete(oldest);
      break;
    }
  }
  return value;
}

function lookup(cache, key) {
  if (cache.has(key)) return remember(cache, key, cache.get(key));
}

const defaultProjectsFile = () => path.join(os.homedir(), '.gemini', 'config', 'codex-swarm-projects.json');
const projectKey = root => process.platform === 'win32' ? root.toLowerCase() : root;

function projectPath(value) {
  return typeof value === 'string' && value.trim() && !value.includes('\0') ? path.resolve(value) : null;
}

export function loadKnownProjects({ projectsFile = defaultProjectsFile() } = {}) {
  try {
    const values = JSON.parse(fs.readFileSync(projectsFile, 'utf8'));
    if (!Array.isArray(values)) return [];
    const roots = new Map();
    for (const value of values) {
      const root = projectPath(value);
      if (root) remember(roots, projectKey(root), root);
    }
    return [...roots.values()];
  } catch { return []; }
}

function saveKnownProjects(projectsFile, projects) {
  const tmp = `${projectsFile}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(projectsFile), { recursive: true });
    // Another dashboard may have registered a project since this one started.
    const roots = new Map(loadKnownProjects({ projectsFile }).map(root => [projectKey(root), root]));
    for (const [key, { root }] of projects) remember(roots, key, root);
    fs.writeFileSync(tmp, JSON.stringify([...roots.values()], null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, projectsFile);
  } catch {
    // A read-only or busy config directory must not break the dashboard.
    try { fs.unlinkSync(tmp); } catch { /* no temporary file to clean up */ }
  }
}

export function projectDashboardUrl(baseUrl, root) {
  const base = String(baseUrl || localUrl(DEFAULT_PORT)).replace(/\/+$/, '');
  if (!root) return base;
  return `${base}/?root=${encodeURIComponent(path.resolve(root))}`;
}

function readTailBuffer(file, limit) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size, mtimeMs } = fs.fstatSync(fd);
    const length = Math.min(limit, size), start = size - length;
    const buf = Buffer.allocUnsafe(length);
    let n = 0;
    while (n < length) {
      const read = fs.readSync(fd, buf, n, length - n, start + n);
      if (!read) break;
      n += read;
    }
    return { bytes: buf.subarray(0, n), start, size, mtimeMs };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function findRolloutFile(sessionsDir, threadId) {
  const key = `${sessionsDir}\0${threadId}`;
  const cached = lookup(rolloutPathCache, key);
  if (cached) {
    const stat = fs.statSync(cached, { throwIfNoEntry: false });
    if (stat?.isFile()) return { file: cached, stat };
    rolloutPathCache.delete(key);
    rolloutUsageCache.delete(cached);
  }
  const now = Date.now();
  if (lookup(missingRollouts, key) > now) return null;
  missingRollouts.delete(key);

  function found(file) {
    remember(rolloutPathCache, key, file);
    return { file };
  }

  const matchInDir = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return null; }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(threadId)) {
        return path.join(dir, entry.name);
      }
    }
    return null;
  };

  // Fast path: check today and yesterday YYYY/MM/DD (both local & UTC) first.
  const dateDirs = new Set();
  for (const offset of [0, -86400000, 86400000]) {
    const d = new Date(now + offset);
    const pad = n => String(n).padStart(2, '0');
    dateDirs.add(path.join(sessionsDir, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
    dateDirs.add(path.join(sessionsDir, String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())));
  }
  for (const dir of dateDirs) {
    const hit = matchInDir(dir);
    if (hit) return found(hit);
  }

  // Fallback: bounded walk (no symlinks/junctions) for older resumed threads.
  const pending = [[sessionsDir, 0]];
  while (pending.length) {
    const [cur, depth] = pending.pop();
    if (depth > 4) continue;
    let info;
    try { info = fs.lstatSync(cur); } catch { continue; }
    if (!info.isDirectory()) continue;
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(threadId)) {
        return found(full);
      }
      if (entry.isDirectory()) pending.push([full, depth + 1]);
    }
  }
  remember(missingRollouts, key, Date.now() + 5000);
  return null;
}

export function readLiveRolloutUsage(threadId, opts = {}) {
  if (typeof threadId !== 'string' || !ROLLOUT_ID_RE.test(threadId)) return null;
  const sessionsDir = path.resolve(opts.codexSessionsDir ?? path.join(os.homedir(), '.codex', 'sessions'));
  const limit = Math.floor(opts.maxTailBytes ?? 128 * 1024);
  if (!Number.isSafeInteger(limit) || limit <= 0) return null;
  try {
    const hit = findRolloutFile(sessionsDir, threadId);
    if (!hit) return null;
    const { file, stat } = hit;
    const cached = lookup(rolloutUsageCache, file);
    if (cached && stat && cached.limit === limit && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.usage && { ...cached.usage };
    }
    const { bytes, start, size, mtimeMs } = readTailBuffer(file, limit);
    const usage = parseRolloutUsage(bytes, start);
    remember(rolloutUsageCache, file, { size, mtimeMs, limit, usage });
    return usage && { ...usage };
  } catch { return null; }
}

function parseRolloutUsage(bytes, start) {
  const first = start ? bytes.indexOf(10) + 1 : 0;
  if (start && !first) return null;
  const lines = bytes.toString('utf8', first).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes('token_count')) continue;
    try {
      const ev = JSON.parse(line);
      const u = ev?.payload?.type === 'token_count' ? ev?.payload?.info?.total_token_usage : null;
      if (!u || typeof u !== 'object') continue;
      return {
        input_tokens: Number(u.input_tokens || 0),
        cached_input_tokens: Number(u.cached_input_tokens || 0),
        output_tokens: Number(u.output_tokens || 0),
        reasoning_output_tokens: Number(u.reasoning_output_tokens || 0),
        timestamp: typeof ev.timestamp === 'string' ? ev.timestamp : null
      };
    } catch { /* partial line */ }
  }
  return null;
}

function enrichLiveTasks(state, opts) {
  if (!state?.tasks || typeof state.tasks !== 'object' || opts.codexSessionsDir === false) return state;
  let changed = false;
  const nextTasks = {};
  for (const [id, task] of Object.entries(state.tasks)) {
    if (task && (task.status === 'running' || task.status === 'verifying') && task.thread_id) {
      const live = readLiveRolloutUsage(task.thread_id, opts);
      if (live) {
        const cur = task.usage || {};
        const merged = {
          input_tokens: Math.max(Number(cur.input_tokens || 0), live.input_tokens),
          cached_input_tokens: Math.max(Number(cur.cached_input_tokens || 0), live.cached_input_tokens),
          output_tokens: Math.max(Number(cur.output_tokens || 0), live.output_tokens)
        };
        const newerTs = live.timestamp && (!task.last_event_at || Date.parse(live.timestamp) > Date.parse(task.last_event_at))
          ? live.timestamp : task.last_event_at;
        nextTasks[id] = { ...task, usage: merged, ...(newerTs ? { last_event_at: newerTs } : {}) };
        changed = true;
        continue;
      }
    }
    nextTasks[id] = task;
  }
  return changed ? { ...state, tasks: nextTasks } : state;
}

function brief(value) {
  if (Array.isArray(value)) value = value.map(v => v?.text ?? v).join(' ');
  return String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, 180);
}

function summarize(ev) {
  if (!ev || typeof ev !== 'object') return;
  const item = ev.item ?? ev;
  switch (ev.type) {
    case 'thread.started': return `[session] ${brief(ev.thread_id ?? ev.session_id)}`;
    case 'turn.completed': {
      const u = ev.usage ?? ev.token_usage ?? ev.turn?.usage;
      return '[turn.completed]' + (u ? ` in=${u.input_tokens ?? 0} cached=${u.cached_input_tokens ?? 0} out=${u.output_tokens ?? 0}` : '');
    }
  }
  switch (item.type) {
    case 'reasoning': return `[thinking] ${brief(item.text || item.summary || item.content)}`;
    case 'agent_message': return `[msg] ${brief(item.text || item.content)}`;
    case 'file_change': case 'apply_patch': case 'patch_apply':
      return `[file] ${brief(item.path || item.changes?.[0]?.path || 'modified')}`;
    case 'command_execution': case 'exec_command_begin': case 'exec_command_end': {
      const exit = item.exit_code;
      return `[cmd ${exit != null ? 'exit=' + exit : /completed|_end$/.test(ev.type) ? 'end' : 'start'}] ${brief(item.command)}`;
    }
  }
}

export function readTaskLogTail(root, taskId, maxLines = 50, opts = {}) {
  if (typeof taskId !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(taskId)) return [];
  const limit = Math.floor(opts.maxTailBytes ?? 256 * 1024);
  const count = Math.floor(maxLines);
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(count) || limit <= 0 || count <= 0) return [];
  const dir = path.join(root, opts.swarmDirName ?? '.codex-swarm', 'logs');
  let fd;
  try {
    // Prefer the newest attempt, including rework rounds beyond r2.
    let newest;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (!name.startsWith(taskId)) continue;
      const suffix = name.slice(taskId.length);
      if (!/^(?:-r\d+)?\.jsonl$/.test(suffix)) continue;
      const file = path.join(dir, name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat && (!newest || stat.mtimeMs > newest.time)) newest = { file, time: stat.mtimeMs };
    }
    if (!newest) return [];
    fd = fs.openSync(newest.file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(limit, size), start = size - length;
    const buf = Buffer.allocUnsafe(length);
    let n = 0;
    while (n < length) {
      const read = fs.readSync(fd, buf, n, length - n, start + n);
      if (!read) break; // concurrently truncated
      n += read;
    }
    const bytes = buf.subarray(0, n);
    const first = start ? bytes.indexOf(10) + 1 : 0;
    if (start && !first) return [];
    const lines = bytes.toString('utf8', first).split('\n');
    const result = [];
    for (let i = lines.length - 1; i >= 0 && result.length < count; i--) {
      try {
        const text = summarize(JSON.parse(lines[i]));
        if (text) result.push(text);
      } catch { /* interrupted write or non-event output */ }
    }
    return result.reverse();
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

async function requestJson(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 16384) throw new Error('请求过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const DIFF_LIMIT = 128 * 1024;
function validTaskId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(id) && id !== '.' && id !== '..';
}

function boundedDiff(result) {
  const bytes = Buffer.from(result?.diff ?? result ?? '');
  const truncated = Boolean(result?.truncated) || bytes.length > DIFF_LIMIT;
  // A split UTF-8 character must not turn into a replacement that exceeds the cap.
  const diff = new StringDecoder('utf8').write(bytes.subarray(0, DIFF_LIMIT));
  return { diff, truncated };
}

async function gitTaskDiff(root, record) {
  if (record.mode === 'readonly') return '';
  const tree = record.worktree && path.resolve(root, record.worktree);
  const hasTree = tree && fs.lstatSync(tree, { throwIfNoEntry: false })?.isDirectory();
  const cwd = hasTree ? tree : root;
  if (!hasTree && !(record.branch && record.base_branch)) return '';
  // Never let a stale worktree path silently select its parent repository.
  if (!fs.existsSync(path.join(cwd, '.git'))) return '';
  const refs = [record.base_branch || 'HEAD'];
  if (!hasTree) refs.push(record.branch);
  if (refs.some(ref => typeof ref !== 'string' || !/^[\p{L}\p{N}_.+/-]+$/u.test(ref) || ref.includes('..'))) return '';
  const revisions = refs.map(ref => ref === 'HEAD' || ref.startsWith('refs/') ? ref : 'refs/heads/' + ref);
  const args = ['-c', 'core.autocrlf=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', ...revisions, '--'];
  const run = stdout => spawn('git', args, { cwd, windowsHide: true, timeout: 6000, stdio: ['ignore', stdout, 'ignore'] });
  // Keep a single extra byte to distinguish an exact fit from a truncated diff.
  const output = Buffer.allocUnsafe(DIFF_LIMIT + 1);
  let child, fd, tmp, used = 0;
  try {
    try { child = run('pipe'); }
    catch (err) {
      // Like swarm.mjs runGit, handle Windows sandboxes denying pipe creation
      // before spawn. Never retry a process that actually started.
      if (process.platform !== 'win32' || err.code !== 'EPERM') throw err;
      tmp = path.join(os.tmpdir(), 'swarm-diff-' + randomUUID());
      fd = fs.openSync(tmp, 'wx+', 0o600);
      child = run(fd);
    }
    child.stdout?.on('data', chunk => {
      if (used === output.length) return;
      used += chunk.copy(output, used);
      if (used === output.length) child.kill();
    });
    const [code] = await once(child, 'close');
    if (fd !== undefined) used = fs.readSync(fd, output, 0, output.length, 0);
    if (code === 128) return ''; // Branch already pruned.
    if (code !== 0 && used <= DIFF_LIMIT) throw new Error('无法读取 Git Diff');
    return output.subarray(0, used);
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
      fs.unlinkSync(tmp);
    }
  }
}

function writeCancelSentinel(root, swarmDirName, task) {
  const swarm = path.join(root, swarmDirName), cancel = path.join(swarm, 'cancel');
  for (const dir of [swarm, cancel]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) fs.mkdirSync(dir);
    else if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('取消目录无效');
  }
  const target = path.join(cancel, task);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('取消文件无效');
  // Publish a complete regular file, never truncate through an existing link.
  const tmp = path.join(swarm, randomUUID() + '.tmp');
  fs.writeFileSync(tmp, new Date().toISOString(), { flag: 'wx', mode: 0o600 });
  try { fs.renameSync(tmp, target); }
  finally { fs.rmSync(tmp, { force: true }); }
}

export function createDashboardServer(opts) {
  const initialRoot = path.resolve(opts.initialRoot ?? opts.root ?? process.cwd());
  const swarmDirName = opts.swarmDirName ?? '.codex-swarm';
  const mode = opts.allowIdleExit === false ? 'in-process' : 'standalone';
  let activeRoot = initialRoot, lastHit = Date.now(), closing;
  const projectsFile = opts.persistProjects === false ? null : opts.projectsFile ?? defaultProjectsFile();
  const projects = new Map();
  if (projectsFile) {
    for (const root of loadKnownProjects({ projectsFile })) {
      projects.set(projectKey(root), { root, seenAt: 0 });
    }
  }
  const defer = opts.defer ?? setImmediate;
  const storageCache = new Map();
  const pinned = root => root === initialRoot || root === activeRoot;
  let projectsChanged = false;
  function flushProjects() {
    if (projectsChanged && projectsFile) saveKnownProjects(projectsFile, projects);
    projectsChanged = false;
  }
  function rememberProject(value, batch = false) {
    const resolved = projectPath(value);
    if (!resolved) return null;
    const key = projectKey(resolved);
    const known = projects.get(key);
    const root = resolved === initialRoot ? initialRoot : known?.root ?? resolved;
    remember(projects, key, { root, seenAt: Date.now() }, k => pinned(projects.get(k).root));
    if (!known) projectsChanged = true;
    if (!batch) flushProjects();
    return root;
  }
  rememberProject(initialRoot);
  function discoverSlotProjects() {
    const slots = opts.getGlobalSlotStatus?.() ?? null;
    if (slots?.holders) {
      for (const h of slots.holders) {
        if (h?.repo_root) rememberProject(h.repo_root, true);
      }
      flushProjects();
    }
    return slots;
  }
  function rawStateForRoot(root) {
    return (root === initialRoot ? opts.getLiveState?.() : null) ?? opts.loadState(root);
  }
  function resolveQueryRoot(u, registeredOnly = false) {
    const raw = u.searchParams.get('root');
    if (!raw) return activeRoot;
    if (!raw.trim() || raw.includes('\0')) throw new Error('无效的项目路径');
    const candidate = path.resolve(raw);
    discoverSlotProjects();
    if (projects.has(projectKey(candidate)) || candidate === initialRoot || candidate === activeRoot) {
      return rememberProject(candidate);
    }
    const swarmMarker = path.join(candidate, swarmDirName);
    if (!registeredOnly && fs.statSync(swarmMarker, { throwIfNoEntry: false })?.isDirectory()) {
      return rememberProject(candidate);
    }
    throw new Error('未注册的项目路径');
  }
  async function refreshStorage(root, state, entry) {
    try {
      const report = (await opts.getStorageReport(root, state)) ?? null;
      // Only update this scan's entry. A newer explicit scan may already own the cache.
      entry.report = report;
      entry.at = Date.now();
      return report;
    } finally {
      entry.refreshing = false;
    }
  }
  function storage(root, state, fresh = false) {
    if (!opts.getStorageReport) return null;
    const cached = lookup(storageCache, root);
    if (fresh || !cached) {
      const entry = remember(storageCache, root, {
        report: cached?.report, at: cached?.at, refreshing: true
      }, pinned);
      entry.pending = refreshStorage(root, state, entry).finally(() => {
        delete entry.pending;
        if (entry.at === undefined && storageCache.get(root) === entry) storageCache.delete(root);
      });
      return entry.pending;
    }
    if (cached.at === undefined) return cached.pending;
    if (!cached.refreshing && Date.now() - cached.at >= 60_000) {
      cached.refreshing = true;
      defer(() => {
        // A fresh /api/storage request or eviction may have superseded this scan.
        if (closing || storageCache.get(root) !== cached) return;
        // Keep the last good snapshot on failure; the next poll can retry.
        void refreshStorage(root, state, cached).catch(() => {});
      });
    }
    return cached.report;
  }
  function setActiveRoot(value) {
    const resolved = rememberProject(value);
    if (!resolved) throw new Error('无效的项目路径');
    activeRoot = resolved;
  }
  const server = http.createServer(async (req, res) => {
    const json = (data, code = 200) => {
      const body = JSON.stringify(data);
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    };
    try {
      // A remote webpage must not be able to switch projects or stop the service.
      const authority = req.headers.host ?? '';
      if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority) ||
          (req.headers.origin && req.headers.origin !== `http://${authority}`)) {
        return json({ error: '需要本机同源请求' }, 403);
      }
      lastHit = Date.now();
      const u = new URL(req.url, `http://${LOCAL}`);
      switch (`${req.method} ${u.pathname}`) {
        case 'GET /api/health': return json({ ok: true, root: activeRoot, pid: process.pid, mode });
        case 'GET /api/projects': {
          const globalSlots = discoverSlotProjects();
          const list = [];
          for (const { root: pRoot, seenAt } of projects.values()) {
            let st;
            try { st = rawStateForRoot(pRoot); } catch { st = { tasks: {} }; }
            const tasks = Object.values(st?.tasks ?? {});
            const running = tasks.filter(t => t?.status === 'running' || t?.status === 'verifying').length;
            list.push({
              root: pRoot,
              name: st?.repo_name || path.basename(pRoot),
              running,
              total: tasks.length,
              last_seen_at: seenAt
            });
          }
          list.sort((a, b) => (b.running - a.running) || (b.last_seen_at - a.last_seen_at));
          return json({ active_root: activeRoot, projects: list, global_slots: globalSlots });
        }
        case 'GET /api/state': {
          let targetRoot;
          try { targetRoot = resolveQueryRoot(u); }
          catch (err) { return json({ error: err.message }, 400); }
          const state = enrichLiveTasks(rawStateForRoot(targetRoot), opts);
          res.setHeader('x-swarm-root', encodeURIComponent(targetRoot));
          return json({ ...state, max_concurrency: opts.getConcurrency?.() ?? state.max_concurrency,
            storage: await storage(targetRoot, state) });
        }
        case 'GET /api/storage': {
          let targetRoot;
          try { targetRoot = resolveQueryRoot(u); }
          catch (err) { return json({ error: err.message }, 400); }
          return json(await storage(targetRoot, undefined, true));
        }
        case 'GET /api/log': {
          let targetRoot;
          try { targetRoot = resolveQueryRoot(u); }
          catch (err) { return json({ error: err.message }, 400); }
          const task = u.searchParams.get('task') ?? '';
          const tail = Math.min(100, Math.max(1, parseInt(u.searchParams.get('tail'), 10) || 50));
          return json({ task, lines: readTaskLogTail(targetRoot, task, tail, opts) });
        }
        case 'GET /api/diff': {
          const task = u.searchParams.get('task');
          if (!validTaskId(task)) return json({ error: '无效的任务 ID' }, 400);
          try {
            const root = resolveQueryRoot(u, true);
            const tasks = rawStateForRoot(root)?.tasks ?? {};
            if (!Object.hasOwn(tasks, task) || !tasks[task]) return json({ error: '未找到任务' }, 404);
            const result = opts.getTaskDiff ? await opts.getTaskDiff(root, task, tasks[task])
              : await gitTaskDiff(root, tasks[task]);
            return json({ ok: true, task, ...boundedDiff(result) });
          } catch (err) { return json({ error: err.message }, 400); }
        }
        case 'POST /api/cancel': {
          try {
            const body = await requestJson(req);
            const root = projectPath(body?.root), task = body?.task;
            if (!root || !validTaskId(task)) return json({ error: '无效的项目或任务 ID' }, 400);
            discoverSlotProjects();
            const project = projects.get(projectKey(root));
            if (!project) return json({ error: '未注册的项目路径' }, 400);
            if (opts.cancelTask) await opts.cancelTask(project.root, task);
            else writeCancelSentinel(project.root, swarmDirName, task);
            return json({ ok: true, task, cancelled: true });
          } catch (err) { return json({ error: err.message }, 400); }
        }
        case 'POST /api/switch-root':
          try { setActiveRoot((await requestJson(req)).root); }
          catch { return json({ error: '需要有效的 root' }, 400); }
          return json({ ok: true, root: activeRoot });
        case 'POST /api/shutdown':
          res.once('finish', () => { void close(); });
          return json({ ok: true });
        default:
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(renderDashboardHtml());
      }
    } catch (err) {
      if (!res.destroyed && !res.headersSent) json({ error: err?.message ?? String(err) }, 500);
    }
  });
  server.on('error', err => {
    // Direct consumers may use server.listen(); the CLI and guard instead
    // install a temporary listener that propagates bind failures to the caller.
    if (server.listenerCount('error') === 1) console.warn('看板服务错误:', err.message);
  });
  let idleTimer;
  if (mode === 'standalone') {
    const idleMs = opts.idleMs ?? 30 * 60 * 1000;
    server.once('listening', () => {
      idleTimer = setInterval(() => {
        if (Date.now() - lastHit < idleMs) return;
        try {
          const tasks = Object.values(opts.loadState(activeRoot)?.tasks ?? {});
          if (!tasks.some(t => ['queued', 'running', 'verifying'].includes(t.status))) void close();
        } catch { /* transient filesystem failure: retry next tick */ }
      }, Math.min(idleMs, 10 * 60 * 1000)).unref();
    });
  }
  server.once('close', () => clearInterval(idleTimer));
  function close() {
    if (!closing && server.listening) closing = new Promise(resolve => server.close(resolve));
    return closing ?? Promise.resolve();
  }
  return { server, close, getActiveRoot: () => activeRoot, setActiveRoot };
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const failed = err => { server.off('listening', ready); reject(err); };
    const ready = () => { server.off('error', failed); resolve(server.address().port); };
    server.once('error', failed).once('listening', ready);
    server.listen(Number(port), LOCAL);
  });
}

export async function runServeCommand(opts) {
  const dashboard = createDashboardServer({ ...opts, allowIdleExit: true });
  await listen(dashboard.server, opts.port ?? DEFAULT_PORT);
  // This is the detached CLI's only referenced handle. close() allows a natural
  // exit with status 0 after HTTP responses flush; no forced process.exit().
  return dashboard;
}

const localUrl = port => `http://${LOCAL}:${port}`;
async function healthy(url, timeoutMs = 500) {
  try {
    const r = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    return r.ok && (await r.json()).ok === true;
  } catch { return false; }
}
async function switchRoot(url, root) {
  const r = await fetch(`${url}/api/switch-root`, { method: 'POST', redirect: 'error',
    signal: AbortSignal.timeout(1500), headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ root }) });
  if (!r.ok || !(await r.json()).ok) throw new Error('看板未能切换项目');
}

export async function ensureDashboardServer({ root, scriptPath, port = DEFAULT_PORT, host = LOCAL }) {
  root = path.resolve(root);
  if (!Number(port)) {
    // The parent needs a concrete port to probe the independent child.
    const reservation = http.createServer();
    port = await listen(reservation, 0);
    await new Promise(resolve => reservation.close(resolve));
  }
  const url = `http://${host}:${port}`;
  if (await healthy(url)) {
    await switchRoot(url, root);
    return url;
  }
  const child = spawn(process.execPath, [path.resolve(scriptPath), 'serve', '--root', root, '--port', String(port)],
    { cwd: os.tmpdir(), detached: true, stdio: 'ignore', windowsHide: true });
  await new Promise((resolve, reject) => child.once('error', reject).once('spawn', resolve));
  child.unref();
  const deadline = performance.now() + 2000;
  for (let i = 0; i < 40 && performance.now() < deadline; i++) {
    await delay(50);
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) break;
    if (await healthy(url, Math.min(500, remaining))) {
      await switchRoot(url, root); // another guard may have won the bind race
      return url;
    }
  }
  throw new Error(`独立看板未能就绪（端口 ${port}）`);
}

export async function startDashboardGuard(opts) {
  const root = path.resolve(opts.root);
  let port = opts.port ?? DEFAULT_PORT, url = localUrl(port);
  let owned, timer, pending, released = false, releasing;
  async function takeOver() {
    const dashboard = createDashboardServer({ ...opts, initialRoot: root, allowIdleExit: false });
    try {
      port = await listen(dashboard.server, port);
      owned = dashboard;
      url = localUrl(port);
    } catch (err) {
      if (err.code !== 'EADDRINUSE' || !await healthy(url)) throw err;
      await switchRoot(url, root);
    }
  }
  function schedule() {
    if (released || owned) return;
    timer = setTimeout(() => {
      pending = (async () => {
        if (!await healthy(url) && !released) await takeOver();
      })().catch(err => console.warn('看板接管失败，将重试:', err.message)).finally(schedule);
    }, 8000).unref();
  }
  if (Number(port) && await healthy(url)) {
    try { await switchRoot(url, root); }
    catch (err) {
      if (await healthy(url)) throw err;
      await takeOver(); // external serve disappeared between probe and POST
    }
  } else await takeOver();
  schedule();
  return {
    url,
    get projectUrl() { return projectDashboardUrl(url, root); },
    get mode() { return owned ? 'in-process' : 'external'; },
    release({ handoff = true } = {}) {
      released = true;
      clearTimeout(timer);
      return releasing ??= (async () => {
        await pending;
        if (owned) {
          await owned.close();
          if (handoff) await ensureDashboardServer({ root, scriptPath: opts.scriptPath, port });
        }
      })();
    }
  };
}

// Serialized into the standalone page; keep all browser dependencies local.
// Serialized with the client. Demo projects never enter the server's project registry.
function createDemo() {
  const now = Date.now();
  const iso = seconds => new Date(now - seconds * 1000).toISOString();
  function change(file, before, after, line = 1) {
    return ['diff --git a/' + file + ' b/' + file, 'index 5b2017a..cb34108 100644',
      '--- a/' + file, '+++ b/' + file, '@@ -' + line + ',1 +' + line + ',' + after.length + ' @@',
      '-' + before, ...after.map(text => '+' + text)].join('\n');
  }
  function done(summary, tokenCount, files, wave = 2) {
    return { mode: 'write', wave, status: 'completed', progress: 100, effort: 'high', model: 'gpt-5.4',
      started_at: iso(600 + tokenCount / 500), finished_at: iso(600), last_action: summary,
      worker_summary: summary, files_changed_count: files, usage: { input_tokens: tokenCount },
      test_verification: { status: 'TEST_VERIFIED' } };
  }
  const stream = { ...done('解析分片 JSONL · 正在测试跨块 UTF-8 边界', 76200, 2),
    status: 'running', progress: 68, started_at: iso(243), last_event_at: iso(1), finished_at: null,
    test_verification: null, worker_summary: '使用流式解码器保留分片间的不完整字符。' };
  const gateway = {
    'auth-token-guard': { ...done('令牌校验已接入路由 · 24 项测试通过', 184000, 4),
      diff: [
        change('src/auth.ts', 'return decode(token);',
          ['const claims = await verify(token, publicKey);', 'if (claims.exp <= now) throw new Unauthorized();', 'return claims;'], 18),
        change('src/routes.ts', 'router.use(loadUser);', ['router.use(requireToken, loadUser);'], 7),
        change('src/errors.ts', 'return reply.status(500);', ['if (err instanceof Unauthorized) return reply.status(401);', 'return reply.status(500);'], 13),
        change('test/auth.test.ts', 'expect(res.status).toBe(500);', ['expect(res.status).toBe(401);'], 42)
      ].join('\n') },
    'stream-parser': { ...stream, diff: change('src/stream.ts', 'buffer += chunk.toString();',
      ['buffer += decoder.decode(chunk, { stream: true });', 'yield* drainLines(buffer);'], 31) },
    'retry-watchdog': { ...done('重试策略已加入退避上限 · 宿主补测通过', 103800, 2),
      timed_out: true, timeout_handoff: true, test_verification: { status: 'FALLBACK_PASS' },
      diff: change('src/retry.ts', 'return delay * 2;', ['return Math.min(delay * 2, MAX_DELAY);'], 12) },
    'security-audit': { ...done('审计完成 · 未发现高危问题，建议缩短令牌有效期', 42800, 0),
      mode: 'readonly', test_verification: { status: 'REPORT_READY' },
      worker_summary: '已核查鉴权、重试及日志脱敏。建议将令牌有效期从 60 分钟缩短至 15 分钟。' },
    'route-config': done('路由配置集中管理', 58000, 3, 1),
    'request-trace': done('请求链路已接入追踪 ID', 31500, 2, 1)
  };
  const projects = { 'my-api-gateway': gateway, 'cli-toolkit': {
    'parse-flags': done('命令行参数校验通过', 36400, 2), 'help-text': done('帮助文档示例已更新', 16200, 1, 1)
  } };
  const parser = gateway['stream-parser'];
  const lines = ['[cmd exit=0] node --check src/stream.mjs', '[file] src/stream.ts',
    '[cmd start] node --test test/stream.test.mjs'];
  let seq = 0;
  return {
    state(root) {
      if (parser.status === 'running') {
        parser.last_event_at = new Date().toISOString();
        lines.push('[cmd] JSONL chunk ' + (++seq) + ' · ' + (seq * 256) + ' records · UTF-8 OK');
        if (lines.length > 50) lines.shift();
      }
      return { repo_name: root, wave: 2, max_concurrency: 4, tasks: projects[root] };
    },
    projects() {
      return { global_slots: { active: parser.status === 'running' ? 3 : 2, limit: 6 },
        projects: Object.entries(projects).map(([root, tasks]) => ({ root, name: root,
          total: Object.keys(tasks).length, running: Object.values(tasks).filter(t => t.status === 'running').length })) };
    },
    log(task) { return task === parser ? lines : ['[msg] ' + task.worker_summary]; },
    cancel(task) {
      Object.assign(task, { status: 'failed', cancelled: true, finished_at: new Date().toISOString(),
        last_action: '已停止解析任务', test_verification: { status: 'CANCELLED' } });
      lines.push('[cmd exit=130] CANCELLED');
    }
  };
}

function dashboardClient(createDemo) {
  const byId = id => document.getElementById(id);
  const cards = new Map();
  const tabMap = new Map();
  const status = { running: '执行中', verifying: '验痕中', queued: '排队中', completed: '已完成', accepted: '人工放行',
    failed: '失败', stalled: '静默卡死', cancelled: '已停止', timeout_handoff: '已完成' };
  const isLive = t => t.status === 'running' || t.status === 'verifying';
  const tokens = t => (t.usage?.input_tokens || 0) + (t.usage?.output_tokens || 0);
  const params = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
  const demo = params?.get('demo') === '1' ? createDemo() : null;
  let selectedRoot = demo ? 'my-api-gateway' : params?.get('root') || '';
  let viewRoot = selectedRoot;
  let selectedWave = 'current', latestState;
  let stopped = false, timer, generation = 0, interval = 1000;

  function rootParam(prefix, root = viewRoot) {
    return root ? `${prefix}root=${encodeURIComponent(root)}` : '';
  }
  function clearView() {
    for (const [, card] of cards) card.el.remove();
    cards.clear();
    selectedWave = 'current';
    latestState = null;
    byId('waves').hidden = true;
  }
  function selectProject(root) {
    if (!root || root === selectedRoot) return;
    selectedRoot = viewRoot = root;
    if (!demo && typeof history !== 'undefined' && history.replaceState) {
      history.replaceState(null, '', `/?root=${encodeURIComponent(root)}`);
    }
    clearView();
    restart();
  }
  function renderProjects(info) {
    const bar = byId('projects');
    if (!bar || !info) return;
    const gs = byId('global-slots');
    if (gs) {
      if (info.global_slots) {
        gs.hidden = false;
        put(byId('slots-val'), `${info.global_slots.active}/${info.global_slots.limit}`);
      } else {
        gs.hidden = true;
      }
    }
    const list = Array.isArray(info.projects) ? info.projects : [];
    const current = viewRoot || info.active_root || '';
    bar.hidden = list.length <= 1;
    const seen = new Set();
    for (const p of list) {
      seen.add(p.root);
      let btn = tabMap.get(p.root);
      if (!btn && typeof document.createElement === 'function') {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tab';
        btn.onclick = () => selectProject(p.root);
        bar.append(btn);
        tabMap.set(p.root, btn);
      }
      if (!btn) continue;
      btn.dataset.active = p.root === current ? '1' : '0';
      btn.ariaPressed = String(p.root === current);
      btn.title = p.root;
      put(btn, p.running > 0 ? `${p.name} · ${p.running} 运行中` : `${p.name} (${p.total})`);
    }
    for (const [r, btn] of tabMap) if (!seen.has(r)) { btn.remove(); tabMap.delete(r); }
  }

  function put(el, value) {
    const text = String(value ?? '—');
    if (el.textContent !== text) el.textContent = text;
  }
  function selected(el) {
    const s = window.getSelection();
    return s && !s.isCollapsed && s.containsNode(el, true);
  }
  function patchLog(pre, text) {
    if (pre.textContent === text || selected(pre)) return;
    const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight <= 32;
    // Freeze a scrolled-back snapshot when the bounded tail rolls forward:
    // retaining just scrollTop would put different lines under the reader.
    if (!nearBottom && !text.startsWith(pre.textContent)) return;
    put(pre, text);
    if (nearBottom) pre.scrollTop = pre.scrollHeight;
  }
  function patchDiff(card, { diff = '', truncated = false }) {
    const pre = card.fields.diff;
    if (selected(pre) || (card.diffText === diff && card.truncated === truncated)) return;
    const top = pre.scrollTop, left = pre.scrollLeft;
    const lines = (diff || '暂无变更').split(/\r?\n/);
    if (!lines.at(-1)) lines.pop();
    if (truncated) lines.push('… Diff 已截断（128 KiB）');
    const fragment = document.createDocumentFragment();
    for (const line of lines) {
      const span = document.createElement('span');
      span.className = /^(diff --git|index |---|\+\+\+)/.test(line) ? 'file'
        : line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : '';
      span.textContent = line + '\n';
      fragment.append(span);
    }
    pre.replaceChildren(fragment);
    pre.scrollTop = top;
    pre.scrollLeft = left;
    card.diffText = diff;
    card.truncated = truncated;
  }
  async function loadDiff(card) {
    const f = card.fields;
    if (!card.visible || !f.drawer.open || f.drawer.hidden || card.loadingDiff || document.hidden) return;
    const live = isLive(card.task);
    const revision = card.task.commit_sha ?? card.task.finished_at ?? card.task.status;
    if (!live && card.diffRevision === revision) return;
    card.loadingDiff = true;
    try {
      const result = demo ? card.task : await api('/api/diff?task=' + encodeURIComponent(card.el.dataset.taskId) + rootParam('&'));
      if (!card.visible || !f.drawer.open || stopped || selected(f.diff)) return;
      patchDiff(card, result);
      card.diffRevision = live ? null : revision;
    } catch {
      if (card.diffText == null) put(f.diff, '无法读取 Diff，请稍后重试');
    } finally { card.loadingDiff = false; }
  }
  async function loadLog(card) {
    const f = card.fields;
    if (!card.visible || !f.logs.open || card.loadingLog || document.hidden) return;
    card.loadingLog = true;
    try {
      const lines = demo ? demo.log(card.task)
        : (await api('/api/log?task=' + encodeURIComponent(card.el.dataset.taskId) + '&tail=50' + rootParam('&'))).lines;
      if (!stopped && card.visible && f.logs.open) patchLog(f.log, lines.join('\n') || '暂无事件日志');
    } catch {
      if (!f.log.textContent || f.log.textContent === '等待日志…') put(f.log, '暂时无法读取日志');
    } finally { card.loadingLog = false; }
  }
  async function cancel(card) {
    const button = card.fields.cancel;
    if (button.disabled || !isLive(card.task) || stopped) return;
    button.disabled = true;
    put(button, '停止中…');
    try {
      if (demo) {
        demo.cancel(card.task);
        renderTasks(latestState);
        renderProjects(demo.projects());
        void loadLog(card);
      } else {
        await api('/api/cancel', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ root: viewRoot, task: card.el.dataset.taskId }) });
      }
    } catch {
      button.disabled = false;
      put(button, '停止失败 · 重试');
    }
  }
  function createCard(key, id) {
    const el = byId('card').content.firstElementChild.cloneNode(true);
    el.dataset.taskId = id;
    const fields = Object.fromEntries([...el.querySelectorAll('[data-field]')].map(n => [n.dataset.field, n]));
    put(fields.id, id);
    const card = { el, fields };
    fields.drawer.ontoggle = () => loadDiff(card);
    fields.logs.ontoggle = () => loadLog(card);
    fields.cancel.onclick = () => cancel(card);
    cards.set(key, card);
    return card;
  }
  function seconds(a, b) {
    const delta = b - Date.parse(a);
    return Number.isFinite(delta) ? Math.max(0, Math.floor(delta / 1000)) : null;
  }
  function updateClock({ task: t, fields: f }) {
    const elapsed = seconds(t.started_at, t.finished_at ? Date.parse(t.finished_at) : isLive(t) ? Date.now() : NaN);
    put(f.elapsed, elapsed == null ? '耗时 —' : `耗时 ${Math.floor(elapsed / 60)}m ${elapsed % 60}s`);
    const age = seconds(t.last_event_at, Date.now());
    put(f.heartbeat, !isLive(t) ? '' : age == null ? '等待首次心跳' : `最近心跳 ${age}s 前`);
  }
  function taskNotice(task, acceptance) {
    if (task.scope_ok === false) {
      if (!task.scope_violations?.length) return ['scope', '范围越界 · 已拦截'];
      const files = task.scope_violations, count = files.length;
      const paths = files.slice(0, 4).map(v => v.file).join(', ');
      return ['scope', `范围越界（${count} 个文件）：${paths}${count > 4 ? ` 等 ${count} 个` : ''}`];
    }
    if (task.status === 'accepted') return ['accepted', acceptance];
    const verification = task.test_verification;
    const committed = task.commit_sha ? `仅测试失败 · 代码已提交 (${task.commit_sha})` : '';
    if (task.status === 'failed') {
      if (task.network_disconnected || verification?.status === 'NETWORK_DISCONNECTED' ||
          verification?.reason === 'network_disconnected') {
        return ['failed', '网络连接中断 · 本轮未完成，请在网络恢复后重试'];
      }
      if (verification?.hint === 'offline_dependency_missing') {
        return ['failed', ['离线缺包（可开启 network_access 或在合流阶段统一联网验证）', committed].filter(Boolean).join(' · ')];
      }
    }
    if (task.stalled || task.status === 'stalled' || verification?.status === 'STALLED') {
      return ['stalled', '静默卡死（STALLED）· 建议新开线程重跑，勿继续 resume 原线程'];
    }
    if (task.cancelled || task.status === 'cancelled' || verification?.status === 'CANCELLED') {
      return ['cancelled', '已手动停止（CANCELLED）· 可按需 resume 继续'];
    }
    if (task.timeout_handoff || task.status === 'timeout_handoff' || verification?.timeout_handoff) {
      return ['timeout_handoff', '超时宽限后已移交宿主补测通过并提交'];
    }
    return [task.status, task.status === 'failed' ? committed : ''];
  }
  function patchCard(key, task, wave) {
    const id = String(task.id ?? key);
    const card = cards.get(key) ?? createCard(key, id), f = card.fields;
    if (!card.visible) byId('list').append(card.el);
    card.visible = true;
    if (!isLive(task) || card.task?.started_at !== task.started_at || !card.task || !isLive(card.task)) {
      f.cancel.disabled = false;
      put(f.cancel, '停止');
    }
    card.task = task;
    f.cancel.hidden = !isLive(task);
    f.drawer.hidden = task.mode !== 'write';
    // Keep waves together without moving open cards when a new wave arrives.
    card.el.style.order = wave ? String(-wave) : '';
    const acceptance = task.status === 'accepted' && task.acceptance_reason ? `人工放行：${task.acceptance_reason}` : '';
    const [kind, notice] = taskNotice(task, acceptance);
    const badge = kind === 'scope' ? task.status : kind;
    card.el.dataset.status = badge === 'timeout_handoff' ? 'completed' : badge ?? 'queued';
    put(f.status, status[badge] ?? badge);
    const role = task.role === 'integrator' ? '合流' : task.mode === 'readonly' ? '只读审计' : 'Worker';
    put(f.role, wave ? `${role} · Wave ${wave}` : role);
    f.bar.style.width = Math.max(0, Math.min(100, Number(task.progress) || 0)) + '%';
    put(f.action, task.last_action || '等待启动…');
    put(f.percent, f.bar.style.width);
    put(f.notice, notice);
    f.notice.hidden = !notice;
    f.notice.dataset.kind = kind;
    const verification = kind === 'timeout_handoff' ? [task.test_verification?.status, kind].filter(Boolean).join(' · ')
      : kind === 'scope' ? '越界拦截' : kind === 'stalled' || kind === 'cancelled' ? kind.toUpperCase()
      : task.timed_out ? '超时熔断' : task.test_verification?.status;
    put(f.stats, [`档位 ${task.effort || 'medium'}`, task.model && `模型 ${task.model}`, `Token ${tokens(task).toLocaleString()}`,
      `文件 ${task.files_changed_count ?? task.files_events ?? 0}`, task.rework_rounds && `返工 ${task.rework_rounds} 轮`,
      verification].filter(Boolean).join('  ·  '));
    const violations = (task.scope_violations ?? []).map(v => `[越界] ${v.file} (${v.reason})`);
    if (!selected(f.detail)) put(f.detail, [acceptance, ...violations, task.report_path, task.diff_stat, task.worker_summary,
      task.test_verification?.error_tail, task.stderr_tail].filter(Boolean).join('\n——\n') || '暂无变更摘要');
    updateClock(card);
  }
  function renderWaves(waves, groups, total) {
    const bar = byId('waves');
    bar.hidden = waves.length < 2;
    if (bar.hidden) return;
    const [current, ...history] = waves;
    const choices = [
      ['current', `当前 Wave ${current}`, groups.get(current).length],
      ['all', '全部波次', total],
      ...history.map(wave => [wave, `Wave ${wave}`, groups.get(wave).length])
    ];
    // Keep keyboard focus across polls and filter changes.
    let buttons = [...bar.children];
    if (buttons.length !== choices.length || choices.some(([key], i) => buttons[i].dataset.wave !== String(key))) {
      buttons = choices.map(([key]) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tab';
        button.dataset.wave = String(key);
        button.onclick = () => {
          selectedWave = key;
          renderTasks(latestState);
          schedule(1000);
        };
        return button;
      });
      bar.replaceChildren(...buttons);
    }
    choices.forEach(([key, label, count], i) => {
      const active = key === selectedWave;
      buttons[i].dataset.active = active ? '1' : '0';
      buttons[i].ariaPressed = String(active);
      put(buttons[i], `${label} (${count})`);
    });
  }
  function renderTasks(state) {
    const tasks = Object.entries(state.tasks ?? {});
    const fallback = Number(state.wave) || 1;
    const highest = tasks.reduce((max, [, task]) => Math.max(max, Number(task.wave) || fallback), fallback);
    const groups = new Map();
    for (const [key, task] of tasks) {
      const integrator = task.role === 'integrator' || (task.id ?? key) === '__integrator__';
      const wave = Number(task.wave) || (integrator ? highest : fallback);
      if (!groups.has(wave)) groups.set(wave, []);
      groups.get(wave).push([key, task]);
    }
    const waves = [...groups.keys()].sort((a, b) => b - a);
    if (waves.length < 2 || selectedWave === waves[0] ||
        (typeof selectedWave === 'number' && !groups.has(selectedWave))) selectedWave = 'current';
    renderWaves(waves, groups, tasks.length);
    const filter = selectedWave === 'current' ? waves[0] : selectedWave;
    const visible = new Set();
    let live = 0, queued = 0, done = 0, total = 0;
    for (const wave of waves) {
      if (filter !== 'all' && filter !== wave) continue;
      for (const [key, task] of groups.get(wave)) {
        visible.add(key);
        patchCard(key, task, waves.length > 1 ? wave : null);
        live += Number(isLive(task));
        queued += Number(task.status === 'queued');
        done += Number(['completed', 'accepted', 'timeout_handoff'].includes(task.status));
        total += tokens(task);
      }
    }
    // Park filtered cards with their open details; discard only deleted tasks.
    for (const [key, card] of cards) {
      if (visible.has(key)) continue;
      if (card.visible) card.el.remove();
      card.visible = false;
      if (!Object.hasOwn(state.tasks ?? {}, key)) cards.delete(key);
    }
    const count = visible.size;
    byId('empty').hidden = count !== 0;
    for (const [id, value] of Object.entries({ count, live, queued, done, failed: count - live - queued - done,
      tokens: total.toLocaleString() })) put(byId(id), value);
    return live + queued > 0;
  }
  function connection(state, message) {
    byId('connection').dataset.state = state;
    put(byId('connection'), message);
  }
  async function api(url, init) {
    const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8000), ...init });
    if (!r.ok) throw new Error(String(r.status));
    const data = await r.json();
    const root = r.headers?.get('x-swarm-root');
    if (root) data.viewRoot = decodeURIComponent(root);
    return data;
  }
  function schedule(ms) {
    clearTimeout(timer);
    interval = ms;
    if (!stopped && !document.hidden) timer = setTimeout(refresh, ms);
  }
  function restart() {
    generation++;
    clearTimeout(timer);
    interval = 1000;
    if (!stopped && !document.hidden) void refresh(true);
  }
  async function refresh(reset = false) {
    if (stopped || document.hidden) return;
    const version = generation;
    const current = () => !stopped && !document.hidden && version === generation;
    try {
      const state = demo ? demo.state(selectedRoot) : await api('/api/state' + rootParam('?', selectedRoot));
      if (!current()) return;
      const root = state.viewRoot || selectedRoot;
      if (viewRoot !== root) clearView();
      viewRoot = root;
      if (demo) renderProjects(demo.projects());
      else api('/api/projects').then(info => { if (current()) renderProjects(info); }).catch(() => {});
      put(byId('repo'), state.repo_name);
      put(byId('wave'), state.wave);
      put(byId('conc'), state.max_concurrency);
      const storage = state.storage;
      put(byId('space'), storage?.combined_mb != null ? `${storage.combined_mb} MB` : '—');
      byId('space-pill').title = storage
        ? `.codex-swarm：${storage.swarm_dir?.total_mb ?? '—'} MB\n~/.codex/sessions（仅本 skill 会话）：${storage.codex_sessions?.swarm_matched_files ?? 0} 个文件，${storage.codex_sessions?.swarm_matched_mb ?? '—'} MB`
        : '尚无留存空间统计';
      latestState = state;
      const active = renderTasks(state);
      interval = active || reset ? 1000 : interval === 1000 ? 2500 : 4500;
      for (const card of cards.values()) {
        void loadLog(card);
        void loadDiff(card);
      }
      connection('online', '在线');
    } catch {
      if (current()) connection('retry', '重连中 · 保留上次数据');
    } finally {
      if (current()) schedule(interval);
    }
  }
  document.addEventListener('visibilitychange', restart);
  const clock = setInterval(() => {
    if (!document.hidden) cards.forEach(card => { if (card.visible) updateClock(card); });
  }, 1000);
  byId('demo').hidden = !demo;
  byId('space-pill').hidden = Boolean(demo);
  if (demo) put(byId('stop'), '重置演示');
  byId('stop').onclick = async () => {
    if (demo) { location.reload(); return; }
    if (!window.confirm('关闭看板服务？正在执行的任务不受影响。')) return;
    try {
      await api('/api/shutdown', { method: 'POST' });
      stopped = true;
      clearTimeout(timer);
      clearInterval(clock);
      byId('stop').disabled = true;
      connection('offline', '看板已关闭');
    } catch { connection('retry', '关闭请求未确认 · 重连中'); }
  };
  refresh();
}

export function renderDashboardHtml() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>进程面板 · Codex Swarm</title>
<style>
:root{color-scheme:dark;--ink:#e6edf3;--muted:#8b949e;--line:#232b3b;--paper:#0b0e14;--card:#131823;--accent:#3b82f6;--green:#22c55e;--amber:#f59e0b;--red:#ef4444;--cyan:#06b6d4}
*{box-sizing:border-box}body{margin:0;color:var(--ink);background:var(--paper);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",Roboto,sans-serif}
main{max-width:1256px;margin:auto;padding:clamp(16px,2vw,28px)}header{border-top:3px solid var(--accent);padding-top:14px}
.strip,.meta,.cardhead,.clock{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.strip,.cardhead{justify-content:space-between}
.index,small,.metrics b,.clock,.stats,pre{font-family:Consolas,"SFMono-Regular",monospace;font-variant-numeric:tabular-nums}
.index{font-size:11px;letter-spacing:.15em;color:var(--muted)}h1{font:700 clamp(22px,3vw,32px)/1.25 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;letter-spacing:-.02em;margin:14px 0 14px}
.meta{font-size:13px;color:var(--muted)}.meta b{color:var(--ink)}.pill,#connection{background:#1b2232;border:1px solid var(--line);border-radius:999px;padding:4px 12px}
#connection{font-size:12.5px;font-weight:600;background:rgba(245,158,11,.15);border-color:rgba(245,158,11,.35);color:#fbbf24}#connection:before{content:"";display:inline-block;margin-right:.55em;width:8px;height:8px;border-radius:50%;background:currentColor;box-shadow:0 0 8px currentColor}
#connection[data-state=online]{color:#4ade80;background:rgba(34,197,94,.14);border-color:rgba(34,197,94,.35)}#connection[data-state=offline]{color:var(--muted);background:#1b2232;border-color:var(--line)}
button,summary{font:inherit;cursor:pointer}button{color:var(--muted);background:#1b2232;border:1px solid var(--line);border-radius:8px;padding:4px 12px;font-size:12.5px;margin-left:auto}button:hover{color:var(--ink);border-color:#3b4761}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}.tabs[hidden]{display:none}.tab{margin-left:0;border-radius:999px;padding:4px 12px;font-size:12.5px}.tab[data-active="1"]{color:var(--ink);background:rgba(59,130,246,.2);border-color:rgba(59,130,246,.55)}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:12px;margin:16px 0 18px}
.metrics div{min-width:0;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 16px}.metrics b{display:block;font-size:clamp(20px,2.4vw,26px);overflow-wrap:anywhere;color:var(--ink)}
#live{color:#60a5fa}#queued{color:#fbbf24}#done{color:#4ade80}#failed{color:#f87171}#tokens{color:#67e8f9}
small,.clock,.stats{color:var(--muted);font-size:12px}
.taskhead,.waves:not([hidden]){display:flex;align-items:center;flex-wrap:wrap;gap:8px}.taskhead{gap:12px;margin-bottom:12px}
h2{font-size:15px;color:var(--muted);font-weight:600;margin:0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,450px),1fr));align-items:start;gap:14px}
article{min-width:0;background:var(--card);border:1px solid var(--line);border-top:3px solid var(--accent);border-radius:12px;padding:16px}
article[data-status=completed]{border-top-color:var(--green)}article[data-status=failed]{border-top-color:var(--red)}article[data-status=verifying]{border-top-color:var(--amber)}
.cardhead strong{overflow-wrap:anywhere;font-size:15px}.badge{font-size:12px;color:#60a5fa;background:rgba(59,130,246,.16);padding:2px 9px;border-radius:999px;font-weight:600}
article[data-status=completed] .badge{color:#4ade80;background:rgba(34,197,94,.16)}article[data-status=failed] .badge{color:#f87171;background:rgba(239,68,68,.16)}article[data-status=verifying] .badge{color:#fbbf24;background:rgba(245,158,11,.16)}
.bar{height:5px;background:#1f2937;border-radius:999px;overflow:hidden;margin:10px 0}.bar i{display:block;height:100%;background:var(--accent);transition:width .3s}
article[data-status=completed] .bar i{background:var(--green)}article[data-status=failed] .bar i{background:var(--red)}article[data-status=verifying] .bar i{background:var(--amber)}
article[data-status=accepted]{border-top-color:var(--cyan)}article[data-status=accepted] .bar i{background:var(--cyan)}
article[data-status=accepted] .badge,.notice[data-kind=accepted]{color:#67e8f9;background:rgba(6,182,212,.16)}
.notice{margin:8px 0;padding:6px 10px;border-radius:6px;font-size:12.5px;color:#fbbf24;background:rgba(245,158,11,.12)}
.notice[data-kind=scope]{color:#fca5a5;background:rgba(239,68,68,.14)}.notice,.stats{overflow-wrap:anywhere}
#demo,.notice[data-kind=timeout_handoff]{color:#6ee7b7;background:#112b24;border-color:#1c483c}
article[data-status=stalled]{border-top-color:var(--amber)}article[data-status=stalled] .badge{color:#fbbf24;background:#342615}
article[data-status=cancelled]{border-top-color:#94a3b8}article[data-status=cancelled] .badge,.notice[data-kind=cancelled]{color:#cbd5e1;background:#242d3d}
.controls,.progress{display:flex;align-items:center;gap:10px}.progress .bar{flex:1}.progress small{min-width:4ch;text-align:right}
.cancel{color:#fca5a5;border-color:#663137;background:#2c1518;padding:2px 10px}.cancel:hover{border-color:#f87171}.cancel:disabled{cursor:wait;opacity:.7}
.action{margin:.5em 0;color:#cbd5e1;overflow-wrap:anywhere}.clock{gap:10px;margin:6px 0 12px}
details{border-top:1px solid var(--line);padding-top:8px;margin-top:8px}summary{font-size:12.5px;color:var(--muted);user-select:none}
pre{overflow:auto;overflow-anchor:none;max-height:220px;white-space:pre-wrap;overflow-wrap:anywhere;background:#0a0d12;border:1px solid var(--line);border-radius:8px;color:#cbd5e1;padding:10px 12px;font-size:11.5px}
.diff{padding:6px 0;max-height:340px;white-space:pre;tab-size:2;line-height:1.65;font-size:12px}
.diff span{display:block;min-width:100%;width:max-content;padding:0 10px}
.diff .file{font-weight:700;color:#94a3b8}.diff .hunk{background:#132234;color:#60a5fa}
.diff .add{background:#12261e;color:#4ade80}.diff .del{background:#2c1518;color:#f87171}
summary:hover,details[open]>summary{color:#93c5fd}.drawers{display:flex;flex-wrap:wrap;gap:6px 22px;border-top:1px solid var(--line);padding-top:8px}
.drawers details{margin:0;padding:0;border:0;min-width:0}.drawers details[open]{flex:1 0 100%;max-width:100%}.drawers pre{margin:8px 0}
#empty{background:var(--card);border:1px dashed var(--line);border-radius:12px;padding:32px;text-align:center;color:var(--muted)}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
@media(prefers-reduced-motion:reduce){.bar i{transition:none}}
</style></head><body><main><header>
<div class="strip"><span class="index">SWARM &nbsp;/&nbsp; OPERATIONS LOG</span><div class="meta"><span id="demo" class="pill" hidden>演示模式 · Lean -72% RAM</span><span id="connection" role="status">连接中</span></div></div>
<h1>进程面板 · Codex Swarm</h1><div class="meta"><span>项目 <b id="repo">—</b></span><span>波次 <b id="wave">—</b></span>
<span>最大并发 <b id="conc">—</b></span><span class="pill" id="global-slots" hidden>全局占用 <b id="slots-val">—</b></span><span class="pill" id="space-pill" tabindex="0">留存空间 <b id="space">—</b></span>
<button id="stop" type="button">关闭看板</button></div><nav class="tabs" id="projects" aria-label="项目切换" hidden></nav></header>
<section class="metrics" aria-label="派发概览">
<div><small>执行中</small><b id="live">—</b></div><div><small>排队中</small><b id="queued">—</b></div>
<div><small>已完成</small><b id="done">—</b></div><div><small>失败</small><b id="failed">—</b></div><div><small>总 Token</small><b id="tokens">—</b></div></section>
<div class="taskhead"><h2>任务记录 · <span id="count"></span></h2><nav class="waves" id="waves" aria-label="波次筛选" hidden></nav></div>
<div class="grid" id="list"></div><p id="empty" hidden>尚未派发任务。任务启动后，其事件与进度将在这里更新。</p>
<template id="card"><article data-task-id=""><div class="cardhead"><div><strong data-field="id"></strong> <small data-field="role"></small></div>
<div class="controls"><span class="badge" data-field="status"></span><button type="button" class="cancel" data-field="cancel" hidden>停止</button></div></div>
<div class="progress"><div class="bar"><i data-field="bar"></i></div><small data-field="percent"></small></div>
<p class="action" data-field="action"></p><p class="notice" data-field="notice" hidden></p>
<div class="stats" data-field="stats"></div><div class="clock"><span data-field="elapsed"></span><span data-field="heartbeat"></span></div>
<div class="drawers"><details data-field="drawer" hidden><summary>查看 Diff</summary><pre class="diff" data-field="diff">正在读取 Diff…</pre></details>
<details><summary>变更与验痕摘要</summary><pre data-field="detail"></pre></details>
<details data-field="logs"><summary>实时事件流</summary><pre data-field="log">等待日志…</pre></details></div></article></template>
</main><script>(${dashboardClient.toString()})(${createDemo.toString()})</script></body></html>`;
}
