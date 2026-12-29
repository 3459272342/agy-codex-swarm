import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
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

async function requestRoot(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 16384) throw new Error('请求过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')).root;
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
  function resolveQueryRoot(u) {
    const raw = u.searchParams.get('root');
    if (!raw) return activeRoot;
    if (!raw.trim() || raw.includes('\0')) throw new Error('无效的项目路径');
    const candidate = path.resolve(raw);
    discoverSlotProjects();
    if (projects.has(projectKey(candidate)) || candidate === initialRoot || candidate === activeRoot) {
      return rememberProject(candidate);
    }
    const swarmMarker = path.join(candidate, swarmDirName);
    if (fs.statSync(swarmMarker, { throwIfNoEntry: false })?.isDirectory()) {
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
        case 'POST /api/switch-root':
          try { setActiveRoot(await requestRoot(req)); }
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
function dashboardClient() {
  const byId = id => document.getElementById(id);
  const cards = new Map();
  const tabMap = new Map();
  const status = { running: '执行中', verifying: '验痕中', queued: '排队中', completed: '已完成', accepted: '人工放行', failed: '失败' };
  const isLive = t => t.status === 'running' || t.status === 'verifying';
  const tokens = t => (t.usage?.input_tokens || 0) + (t.usage?.output_tokens || 0);
  let selectedRoot = typeof location !== 'undefined' ? (new URLSearchParams(location.search).get('root') || '') : '';
  let selectedWave = 'current', latestState;
  let stopped = false, timer;

  function rootParam(prefix) {
    return selectedRoot ? `${prefix}root=${encodeURIComponent(selectedRoot)}` : '';
  }
  function selectProject(root) {
    if (!root || root === selectedRoot) return;
    selectedRoot = root;
    if (typeof history !== 'undefined' && history.replaceState) {
      history.replaceState(null, '', `/?root=${encodeURIComponent(root)}`);
    }
    for (const [, card] of cards) card.el.remove();
    cards.clear();
    selectedWave = 'current';
    latestState = null;
    byId('waves').hidden = true;
    clearTimeout(timer);
    void refresh();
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
    const current = selectedRoot || info.active_root || '';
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
  function createCard(key, id) {
    const el = byId('card').content.firstElementChild.cloneNode(true);
    el.dataset.taskId = id;
    const fields = Object.fromEntries([...el.querySelectorAll('[data-field]')].map(n => [n.dataset.field, n]));
    put(fields.id, id);
    const card = { el, fields };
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
    if (task.scope_ok === false && task.scope_violations?.length) {
      const files = task.scope_violations, count = files.length;
      const paths = files.slice(0, 4).map(v => v.file).join(', ');
      return `范围越界（${count} 个文件）：${paths}${count > 4 ? ` 等 ${count} 个` : ''}`;
    }
    if (task.scope_ok !== false && task.status === 'failed') {
      const verification = task.test_verification;
      if (task.network_disconnected || verification?.status === 'NETWORK_DISCONNECTED' ||
          verification?.reason === 'network_disconnected') {
        return '网络连接中断 · 本轮未完成，请在网络恢复后重试';
      }
      const offline = verification?.hint === 'offline_dependency_missing';
      return [offline && '离线缺包（可开启 network_access 或在合流阶段统一联网验证）',
        task.commit_sha && `仅测试失败 · 代码已提交 (${task.commit_sha})`].filter(Boolean).join(' · ');
    }
    return acceptance;
  }
  function patchCard(key, task, wave) {
    const id = String(task.id ?? key);
    const card = cards.get(key) ?? createCard(key, id), f = card.fields;
    if (!card.visible) byId('list').append(card.el);
    card.visible = true;
    card.task = task;
    // Keep waves together without moving open cards when a new wave arrives.
    card.el.style.order = wave ? String(-wave) : '';
    card.el.dataset.status = task.status ?? 'queued';
    put(f.status, status[task.status] ?? task.status);
    const role = task.role === 'integrator' ? '合流' : task.mode === 'readonly' ? '只读审计' : 'Worker';
    put(f.role, wave ? `${role} · Wave ${wave}` : role);
    f.bar.style.width = Math.max(0, Math.min(100, Number(task.progress) || 0)) + '%';
    put(f.action, task.last_action || '等待启动…');
    const acceptance = task.status === 'accepted' && task.acceptance_reason ? `人工放行：${task.acceptance_reason}` : '';
    const notice = taskNotice(task, acceptance);
    put(f.notice, notice);
    f.notice.hidden = !notice;
    f.notice.dataset.kind = task.scope_ok === false && task.scope_violations?.length ? 'scope' : task.status;
    const verification = task.timed_out ? '超时熔断' : task.scope_ok === false ? '越界拦截' : task.test_verification?.status;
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
    let live = 0, done = 0, total = 0;
    for (const wave of waves) {
      if (filter !== 'all' && filter !== wave) continue;
      for (const [key, task] of groups.get(wave)) {
        visible.add(key);
        patchCard(key, task, waves.length > 1 ? wave : null);
        live += Number(isLive(task));
        done += Number(task.status === 'completed' || task.status === 'accepted');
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
    for (const [id, value] of Object.entries({ count, live, done, other: count - live - done,
      tokens: total.toLocaleString() })) put(byId(id), value);
  }
  function connection(state, message) {
    byId('connection').dataset.state = state;
    put(byId('connection'), message);
  }
  async function api(url, init) {
    const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8000), ...init });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }
  async function refresh() {
    const root = selectedRoot;
    try {
      const state = await api('/api/state' + rootParam('?'));
      if (stopped || root !== selectedRoot) return;
      api('/api/projects').then(info => { if (!stopped) renderProjects(info); }).catch(() => {});
      put(byId('repo'), state.repo_name);
      put(byId('wave'), state.wave);
      put(byId('conc'), state.max_concurrency);
      const storage = state.storage;
      put(byId('space'), storage?.combined_mb != null ? `${storage.combined_mb} MB` : '—');
      byId('space-pill').title = storage
        ? `.codex-swarm：${storage.swarm_dir?.total_mb ?? '—'} MB\n~/.codex/sessions（仅本 skill 会话）：${storage.codex_sessions?.swarm_matched_files ?? 0} 个文件，${storage.codex_sessions?.swarm_matched_mb ?? '—'} MB`
        : '尚无留存空间统计';
      latestState = state;
      renderTasks(state);
      for (const card of cards.values()) {
        const f = card.fields, id = card.el.dataset.taskId;
        if (!card.visible || !f.logs.open) continue;
        const log = await api(`/api/log?task=${encodeURIComponent(id)}&tail=50${rootParam('&')}`);
        if (stopped || root !== selectedRoot) return;
        if (card.visible && f.logs.open) patchLog(f.log, log.lines.join('\n') || '暂无事件日志');
      }
      connection('online', '在线');
    } catch {
      if (!stopped && root === selectedRoot) connection('retry', '重连中 · 保留上次数据');
    } finally {
      if (!stopped && root === selectedRoot) timer = setTimeout(refresh, 1500);
    }
  }
  const clock = setInterval(() => cards.forEach(card => { if (card.visible) updateClock(card); }), 1000);
  byId('stop').onclick = async () => {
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
main{max-width:1160px;margin:auto;padding:clamp(16px,3.5vw,40px)}header{border-top:3px solid var(--accent);padding-top:16px}
.strip,.meta,.cardhead,.clock{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.strip,.cardhead{justify-content:space-between}
.index,small,.metrics b,.clock,.stats,pre{font-family:Consolas,"SFMono-Regular",monospace;font-variant-numeric:tabular-nums}
.index{font-size:11px;letter-spacing:.15em;color:var(--muted)}h1{font:700 clamp(22px,3vw,32px)/1.25 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;letter-spacing:-.02em;margin:14px 0 14px}
.meta{font-size:13px;color:var(--muted)}.meta b{color:var(--ink)}.pill,#connection{background:#1b2232;border:1px solid var(--line);border-radius:999px;padding:4px 12px}
#connection{font-size:12.5px;font-weight:600;background:rgba(245,158,11,.15);border-color:rgba(245,158,11,.35);color:#fbbf24}#connection:before{content:"";display:inline-block;margin-right:.55em;width:8px;height:8px;border-radius:50%;background:currentColor;box-shadow:0 0 8px currentColor}
#connection[data-state=online]{color:#4ade80;background:rgba(34,197,94,.14);border-color:rgba(34,197,94,.35)}#connection[data-state=offline]{color:var(--muted);background:#1b2232;border-color:var(--line)}
button,summary{font:inherit;cursor:pointer}button{color:var(--muted);background:#1b2232;border:1px solid var(--line);border-radius:8px;padding:4px 12px;font-size:12.5px;margin-left:auto}button:hover{color:var(--ink);border-color:#3b4761}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}.tabs[hidden]{display:none}.tab{margin-left:0;border-radius:999px;padding:4px 12px;font-size:12.5px}.tab[data-active="1"]{color:var(--ink);background:rgba(59,130,246,.2);border-color:rgba(59,130,246,.55)}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:12px;margin:20px 0 24px}
.metrics div{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px}.metrics b{display:block;font-size:clamp(20px,2.4vw,26px);margin-top:4px;color:var(--ink)}
.metrics div:nth-child(2) b{color:#60a5fa}.metrics div:nth-child(3) b{color:#4ade80}.metrics div:nth-child(4) b{color:#fbbf24}.metrics div:nth-child(5) b{color:var(--cyan)}
small,.clock,.stats{color:var(--muted);font-size:12px}
.taskhead,.waves:not([hidden]){display:flex;align-items:center;flex-wrap:wrap;gap:8px}.taskhead{gap:12px;margin-bottom:12px}
h2{font-size:15px;color:var(--muted);font-weight:600;margin:0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));align-items:start;gap:14px}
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
.action{margin:.5em 0;color:#cbd5e1;overflow-wrap:anywhere}.clock{gap:10px;margin:6px 0 12px}
details{border-top:1px solid var(--line);padding-top:8px;margin-top:8px}summary{font-size:12.5px;color:var(--muted);user-select:none}
pre{overflow:auto;overflow-anchor:none;max-height:220px;white-space:pre-wrap;overflow-wrap:anywhere;background:#0a0d12;border:1px solid var(--line);border-radius:8px;color:#cbd5e1;padding:10px 12px;font-size:11.5px}
#empty{background:var(--card);border:1px dashed var(--line);border-radius:12px;padding:32px;text-align:center;color:var(--muted)}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
@media(prefers-reduced-motion:reduce){.bar i{transition:none}}
</style></head><body><main><header>
<div class="strip"><span class="index">SWARM &nbsp;/&nbsp; OPERATIONS LOG</span><span id="connection" role="status">连接中</span></div>
<h1>进程面板 · Codex Swarm</h1><div class="meta"><span>项目 <b id="repo">—</b></span><span>波次 <b id="wave">—</b></span>
<span>最大并发 <b id="conc">—</b></span><span class="pill" id="global-slots" hidden>全局占用 <b id="slots-val">—</b></span><span class="pill" id="space-pill" tabindex="0">留存空间 <b id="space">—</b></span>
<button id="stop" type="button">关闭看板</button></div><nav class="tabs" id="projects" aria-label="项目切换" hidden></nav></header>
<section class="metrics" aria-label="派发概览">
<div><small>总派发</small><b id="count">—</b></div><div><small>执行 / 验痕</small><b id="live">—</b></div>
<div><small>已完成</small><b id="done">—</b></div><div><small>排队 / 失败</small><b id="other">—</b></div><div><small>累计 Token</small><b id="tokens">—</b></div></section>
<div class="taskhead"><h2>任务记录</h2><nav class="waves" id="waves" aria-label="波次筛选" hidden></nav></div>
<div class="grid" id="list"></div><p id="empty" hidden>尚未派发任务。任务启动后，其事件与进度将在这里更新。</p>
<template id="card"><article data-task-id=""><div class="cardhead"><div><strong data-field="id"></strong> <small data-field="role"></small></div>
<span class="badge" data-field="status"></span></div><div class="bar"><i data-field="bar"></i></div>
<p class="action" data-field="action"></p><p class="notice" data-field="notice" hidden></p>
<div class="stats" data-field="stats"></div><div class="clock"><span data-field="elapsed"></span><span data-field="heartbeat"></span></div>
<details><summary>变更与验痕摘要</summary><pre data-field="detail"></pre></details>
<details data-field="logs"><summary>实时事件流</summary><pre data-field="log">等待日志…</pre></details></article></template>
</main><script>(${dashboardClient.toString()})()</script></body></html>`;
}
