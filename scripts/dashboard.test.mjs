import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Script, runInNewContext } from 'node:vm';
import {
  createDashboardServer, ensureDashboardServer, loadKnownProjects, projectDashboardUrl, readLiveRolloutUsage, readTaskLogTail,
  renderDashboardHtml, runServeCommand, startDashboardGuard
} from './dashboard.mjs';

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function logPath(root, dir = '.codex-swarm', task = 'worker') {
  const logs = path.join(root, dir, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  return path.join(logs, `${task}.jsonl`);
}
const line = (type, fields) => JSON.stringify({ type, ...fields });
const item = (type, fields) => line('item.completed', { item: { type, ...fields } });
const urlOf = server => `http://127.0.0.1:${server.address().port}`;
async function start(t, opts) {
  const d = createDashboardServer({ persistProjects: false, ...opts });
  t.after(() => d.close());
  const listening = once(d.server, 'listening');
  d.server.listen(0, '127.0.0.1');
  await listening;
  return { ...d, url: urlOf(d.server) };
}
async function json(url, route, opts) {
  const r = await fetch(url + route, { signal: AbortSignal.timeout(3000), ...opts });
  assert.equal(r.status, 200);
  return r.json();
}
const post = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('large JSONL: bounded positioned I/O, partial first line, CRLF and partial last write', t => {
  const root = temp(t), file = logPath(root, '.fixture');
  const suffix = [line('thread.started', { thread_id: 'th-42' }),
    item('reasoning', { text: '审查\n    变更' }), item('agent_message', { text: '完成' }),
    item('file_change', { changes: [{ path: 'a.js' }] }), item('apply_patch', { path: 'b.js' }),
    item('patch_apply', { path: 'c.js' }), line('exec_command_begin', { command: ['node', '-v'] }),
    line('exec_command_end', { command: 'node -v', exit_code: 0 }),
    item('command_execution', { command: 'node --test', exit_code: 1 }),
    line('turn.completed', { usage: { input_tokens: 11, cached_input_tokens: 2, output_tokens: 7 } }),
    '{unfinished'].join('\r\n');
  // At the cut the fragment happens to be valid JSON. Merely catching parse
  // errors (rather than actually dropping the truncated line) would emit it.
  const tail = line('thread.started', { thread_id: 'partial' }) + '\r\n' + suffix;
  const prefix = 'x'.repeat(410 * 1024);
  fs.writeFileSync(file, prefix + tail);
  const expected = ['[session] th-42', '[thinking] 审查 变更', '[msg] 完成', '[file] a.js',
    '[file] b.js', '[file] c.js', '[cmd start] node -v', '[cmd exit=0] node -v',
    '[cmd exit=1] node --test', '[turn.completed] in=11 cached=2 out=7'];
  t.mock.method(fs, 'readFileSync', () => assert.fail('unbounded file read'));
  const read = fs.readSync.bind(fs), offsets = [];
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, pos) => {
    offsets.push([pos, length]);
    return read(fd, buffer, offset, length, pos);
  });
  const opts = { swarmDirName: '.fixture', maxTailBytes: Buffer.byteLength(tail) };
  assert.deepEqual(readTaskLogTail(root, 'worker', 50, opts), expected);
  assert.deepEqual(offsets, [[prefix.length, opts.maxTailBytes]]);
  assert.deepEqual(readTaskLogTail(root, 'worker', 2, { swarmDirName: '.fixture' }), expected.slice(-2));
  assert.equal(offsets.at(-1)[1], 256 * 1024);
  assert.deepEqual(readTaskLogTail(root, '../worker'), []);
  assert.deepEqual(readTaskLogTail(root, 'missing'), []);
});

test('complete first line retained on short files; newest rework wins', t => {
  const root = temp(t), original = logPath(root), rework = logPath(root, '.codex-swarm', 'worker-r3');
  fs.writeFileSync(original, 'old');
  fs.utimesSync(original, 1000, 1000);
  fs.writeFileSync(rework, item('reasoning', { summary: [{ text: '中文' }] }));
  assert.deepEqual(readTaskLogTail(root, 'worker'), ['[thinking] 中文']);
});

test('HTTP API: live state is immutable, disk fallback, storage, tail, switch, local shutdown', async t => {
  const root = temp(t), other = path.join(root, 'elsewhere');
  fs.writeFileSync(logPath(root), [item('agent_message', { text: 'first' }),
    item('agent_message', { text: 'last' })].join('\n'));
  const live = Object.freeze({ wave: 3, tasks: {} });
  const reads = [], reports = [];
  let current = live;
  const d = await start(t, {
    initialRoot: root, allowIdleExit: false, getConcurrency: () => 4,
    getLiveState: () => current,
    loadState: r => { reads.push(r); return { wave: 2 }; },
    getStorageReport: (r, state) => { reports.push([r, state]); return { combined_mb: 5 }; }
  });
  assert.deepEqual(await json(d.url, '/api/health'), { ok: true, root, pid: process.pid, mode: 'in-process' });
  assert.deepEqual(await json(d.url, '/api/state'), { ...live, max_concurrency: 4, storage: { combined_mb: 5 } });
  assert.deepEqual(reads, []);
  assert.deepEqual(reports, [[root, live]]);
  assert.deepEqual(await json(d.url, '/api/log?task=worker&tail=1'), { task: 'worker', lines: ['[msg] last'] });
  assert.deepEqual(await json(d.url, '/api/storage'), { combined_mb: 5 });
  assert.equal(reports.length, 2);
  assert.equal((await fetch(d.url + '/api/switch-root', post({ root: null }))).status, 400);
  assert.deepEqual(await json(d.url, '/api/switch-root', post({ root: other })), { ok: true, root: other });
  assert.equal(d.getActiveRoot(), other);
  assert.equal((await json(d.url, '/api/state')).wave, 2);
  assert.deepEqual(reads, [other]);
  assert.equal(reports.at(-1)[0], other);
  d.setActiveRoot(root);
  current = null;
  assert.equal((await json(d.url, '/api/state')).wave, 2);
  assert.deepEqual(reads, [other, root]);
  assert.equal(await (await fetch(d.url + '/view')).text(), renderDashboardHtml());
  assert.equal((await fetch(d.url + '/api/shutdown', { method: 'POST', headers: { origin: 'https://unrelated.invalid' } })).status, 403);
  const closed = once(d.server, 'close');
  assert.deepEqual(await json(d.url, '/api/shutdown', post()), { ok: true });
  await closed;
  assert.equal(d.server.listening, false);
  await assert.rejects(fetch(d.url + '/api/health'));
});

test('state serves stale storage until one deferred refresh; explicit storage supersedes queued work', async t => {
  const root = temp(t);
  let scans = 0;
  const queued = [];
  const flush = async () => {
    while (queued.length) queued.shift()();
    await new Promise(r => setImmediate(r));
  };
  const d = await start(t, {
    initialRoot: root, allowIdleExit: false, loadState: () => ({ tasks: {} }),
    defer: fn => queued.push(fn),
    getStorageReport: () => ({ combined_bytes: ++scans })
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const stateBytes = async () => (await json(d.url, '/api/state')).storage.combined_bytes;
  assert.equal(await stateBytes(), 1);
  t.mock.timers.tick(59_999);
  assert.equal(await stateBytes(), 1);
  t.mock.timers.tick(1);
  assert.equal(scans, 1);
  assert.equal(await stateBytes(), 1);
  assert.equal(await stateBytes(), 1);
  assert.equal(scans, 1, 'both HTTP responses completed while refresh was still queued');
  await flush();
  assert.equal(scans, 2);
  assert.equal(await stateBytes(), 2);
  assert.deepEqual(await json(d.url, '/api/storage'), { combined_bytes: 3 });
  t.mock.timers.tick(60_000);
  assert.equal(await stateBytes(), 3);
  assert.deepEqual(await json(d.url, '/api/storage'), { combined_bytes: 4 });
  await flush();
  assert.equal(await stateBytes(), 4);
  assert.equal(scans, 4);
});

test('async storage retries failed scans and a late refresh cannot replace newer data', async t => {
  const root = temp(t);
  let scans = 0;
  const late = Promise.withResolvers();
  const queued = [];
  const flush = async () => {
    while (queued.length) queued.shift()();
    await new Promise(r => setImmediate(r));
  };
  const d = await start(t, {
    initialRoot: root, allowIdleExit: false, loadState: () => ({ tasks: {} }),
    defer: fn => queued.push(fn),
    getStorageReport: async () => {
      scans++;
      if ([1, 3, 6].includes(scans)) throw new Error('scan unavailable');
      if (scans === 4) return late.promise;
      return { combined_bytes: scans };
    }
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const stateBytes = async () => (await json(d.url, '/api/state')).storage.combined_bytes;
  assert.equal((await fetch(d.url + '/api/state')).status, 500);
  assert.equal(await stateBytes(), 2);
  t.mock.timers.tick(60_000);
  assert.equal(await stateBytes(), 2);
  await flush(); // rejected background scan
  assert.equal(await stateBytes(), 2);
  await flush(); // retry remains pending
  assert.equal(scans, 4);
  assert.equal(await stateBytes(), 2);
  assert.deepEqual(await json(d.url, '/api/storage'), { combined_bytes: 5 });
  late.resolve({ combined_bytes: 4 });
  await new Promise(r => setImmediate(r));
  assert.equal(await stateBytes(), 5);
  assert.equal((await fetch(d.url + '/api/storage')).status, 500);
  assert.equal(await stateBytes(), 5);
});

test('known projects tolerate missing or corrupt stores and deduplicate normalized roots before capping', t => {
  const base = temp(t);
  const projectsFile = path.join(base, 'projects.json');
  const load = () => loadKnownProjects({ projectsFile });
  assert.deepEqual(load(), []);
  assert.equal(fs.existsSync(projectsFile), false);
  for (const data of ['[', 'null', '{}', '"wrong"']) {
    fs.writeFileSync(projectsFile, data);
    assert.deepEqual(load(), []);
  }
  const roots = Array.from({ length: 70 }, (_, i) => path.join(base, String(i)));
  const values = [...roots, null, 3, {}, '', '   ', 'bad\0root', roots[69] + path.sep + '.'];
  if (process.platform === 'win32') values.unshift(roots[69].toUpperCase());
  fs.writeFileSync(projectsFile, JSON.stringify(values));
  assert.deepEqual(load(), roots.slice(-64));
});

test('dashboard remembers new roots across restarts without rewriting the file on every poll', async t => {
  const base = temp(t);
  const projectsFile = path.join(base, 'config', 'projects.json');
  const initialRoot = path.join(base, 'initial'), active = path.join(base, 'active');
  const slot = path.join(base, 'slot'), query = path.join(base, 'query');
  fs.mkdirSync(path.join(query, '.codex-swarm'), { recursive: true });
  const options = { initialRoot, projectsFile, persistProjects: true, loadState: () => ({ tasks: {} }) };
  const d = await start(t, { ...options, getGlobalSlotStatus: () => ({ holders: [{ repo_root: slot }] }) });
  assert.deepEqual(loadKnownProjects({ projectsFile }), [initialRoot]);
  await json(d.url, '/api/switch-root', post({ root: active }));
  await json(d.url, '/api/state?root=' + encodeURIComponent(query));
  const expected = [initialRoot, active, slot, query];
  assert.deepEqual(loadKnownProjects({ projectsFile }), expected);
  const renames = t.mock.method(fs, 'renameSync');
  await json(d.url, '/api/projects');
  d.setActiveRoot(active + path.sep);
  assert.equal(renames.mock.callCount(), 0);
  await d.close();
  const next = await start(t, options);
  const { projects } = await json(next.url, '/api/projects');
  assert.deepEqual(new Set(projects.map(p => p.root)), new Set(expected));
  assert.equal(next.getActiveRoot(), initialRoot);
  assert.deepEqual(fs.readdirSync(path.dirname(projectsFile)), ['projects.json']);
});

test('default project store repairs corrupt data; disabling persistence skips both reads and writes', async t => {
  const base = temp(t);
  t.mock.method(os, 'homedir', () => base);
  const projectsFile = path.join(base, '.gemini', 'config', 'codex-swarm-projects.json');
  fs.mkdirSync(path.dirname(projectsFile), { recursive: true });
  fs.writeFileSync(projectsFile, '[corrupt');
  const initialRoot = path.join(base, 'first');
  await start(t, { initialRoot, persistProjects: true });
  assert.deepEqual(loadKnownProjects(), [initialRoot]);
  const other = path.join(base, 'other');
  const isolated = await start(t, { initialRoot: other, projectsFile, persistProjects: false });
  const { projects } = await json(isolated.url, '/api/projects');
  assert.deepEqual(projects.map(p => p.root), [other]);
  isolated.setActiveRoot(path.join(base, 'extra'));
  assert.deepEqual(loadKnownProjects(), [initialRoot]);
});

test('failed atomic replacement leaves the previous project list intact and switching still works', t => {
  const base = temp(t), projectsFile = path.join(base, 'projects.json');
  const initialRoot = path.join(base, 'a'), next = path.join(base, 'b');
  const d = createDashboardServer({ initialRoot, projectsFile });
  t.mock.method(fs, 'renameSync', () => { throw new Error('busy'); });
  d.setActiveRoot(next);
  assert.equal(d.getActiveRoot(), next);
  assert.deepEqual(loadKnownProjects({ projectsFile }), [initialRoot]);
  assert.deepEqual(fs.readdirSync(base), ['projects.json']);
});

test('project counts skip rollout discovery and retain initial and active roots under eviction', async t => {
  const root = temp(t), active = path.join(root, 'active');
  const projectsFile = path.join(root, 'projects.json');
  const holders = Array.from({ length: 70 }, (_, i) => ({ repo_root: path.join(root, String(i)) }));
  const d = await start(t, {
    initialRoot: root, codexSessionsDir: root, projectsFile, persistProjects: true,
    getLiveState: () => ({ repo_name: 'live', tasks: { a: { status: 'running', thread_id: 'live-1234' } } }),
    loadState: () => ({ tasks: { b: { status: 'verifying', thread_id: 'disk-1234' }, c: { status: 'done' } } }),
    getGlobalSlotStatus: () => ({ holders })
  });
  d.setActiveRoot(active);
  const scans = t.mock.method(fs, 'readdirSync');
  const { projects } = await json(d.url, '/api/projects');
  assert.equal(scans.mock.callCount(), 0);
  assert.equal(projects.length, 64);
  const stored = JSON.parse(fs.readFileSync(projectsFile, 'utf8'));
  assert.equal(stored.length, 64);
  assert.deepEqual(new Set(stored), new Set(projects.map(p => p.root)));
  const live = projects.find(p => p.root === root);
  assert.deepEqual([live.name, live.running, live.total], ['live', 1, 1]);
  const disk = projects.find(p => p.root === active);
  assert.deepEqual([disk.running, disk.total], [1, 2]);
  assert.ok(projects.some(p => p.root === holders.at(-1).repo_root));
});

test('standalone idle exit defaults to 30 minutes and honors idleMs without closing on active work', async t => {
  const root = temp(t);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  for (const idleMs of [undefined, 250]) {
    const timeout = idleMs ?? 30 * 60 * 1000;
    let status = 'done';
    const d = await start(t, {
      initialRoot: root, idleMs, loadState: () => ({ tasks: { worker: { status } } })
    });
    t.mock.timers.tick(timeout - 1);
    assert.equal(d.server.listening, true);
    status = 'running';
    t.mock.timers.tick(1);
    assert.equal(d.server.listening, true);
    status = 'done';
    t.mock.timers.tick(Math.min(timeout, 10 * 60 * 1000));
    assert.equal(d.server.listening, false);
    await d.close();
  }
});

test('guard owns an ephemeral loopback port, release is idempotent; listen conflict rejects cleanly', async t => {
  const root = temp(t);
  const g = await startDashboardGuard({ root, port: 0, persistProjects: false, loadState: () => ({ tasks: {} }) });
  t.after(() => g.release({ handoff: false }));
  assert.equal(g.mode, 'in-process');
  const port = Number(new URL(g.url).port);
  assert.ok(port > 0);
  assert.deepEqual(await json(g.url, '/api/health'), { ok: true, pid: process.pid, root, mode: 'in-process' });
  assert.equal(await json(g.url, '/api/storage'), null);
  await assert.rejects(runServeCommand({ initialRoot: root, port, persistProjects: false }), { code: 'EADDRINUSE' });
  await Promise.all([g.release({ handoff: false }), g.release({ handoff: false })]);
  await assert.rejects(fetch(g.url));
  const replacement = await runServeCommand({ initialRoot: root, port, persistProjects: false });
  await replacement.close();
});

test('external guard switches root and takes over after its heartbeat detects a dead server', async t => {
  const root = temp(t);
  const external = await start(t, { initialRoot: path.join(root, 'old') });
  const port = external.server.address().port;
  const g = await startDashboardGuard({ root, port, persistProjects: false, getLiveState: () => ({ wave: 8 }) });
  t.after(() => g.release({ handoff: false }));
  assert.equal(g.mode, 'external');
  assert.equal(external.getActiveRoot(), root);
  assert.equal(await ensureDashboardServer({ root, port }), external.url);
  await external.close();
  const deadline = Date.now() + 12000;
  while (g.mode === 'external' && Date.now() < deadline) await delay(100);
  assert.equal(g.mode, 'in-process');
  assert.equal((await json(g.url, '/api/state')).wave, 8);
});

test('handoff serves the same URL in a separate process and exits on shutdown', async t => {
  const root = temp(t), scriptPath = path.join(root, 'fixture.mjs');
  const module = JSON.stringify(new URL('./dashboard.mjs', import.meta.url).href);
  fs.writeFileSync(scriptPath, `
    import { runServeCommand } from ${module};
    const [cmd, rootFlag, initialRoot, portFlag, port] = process.argv.slice(2);
    if (cmd !== 'serve' || rootFlag !== '--root' || portFlag !== '--port') throw Error('bad CLI args');
    const d = await runServeCommand({ initialRoot, port, persistProjects: false, loadState: () => ({ wave: 7 }) });
    setTimeout(() => d.close(), 15000).unref();
  `);
  const g = await startDashboardGuard({ root, scriptPath, port: 0, persistProjects: false });
  t.after(() => g.release({ handoff: false }));
  await g.release();
  const health = await json(g.url, '/api/health');
  assert.notEqual(health.pid, process.pid);
  assert.equal(health.mode, 'standalone');
  assert.equal(health.root, root);
  assert.equal((await json(g.url, '/api/state')).wave, 7);
  assert.deepEqual(await json(g.url, '/api/shutdown', post()), { ok: true });
  for (let i = 0; i < 50; i++) {
    try { process.kill(health.pid, 0); }
    catch (err) { if (err.code === 'ESRCH') return; throw err; }
    await delay(100);
  }
  assert.fail('detached serve did not exit');
});

test('HTML contains incremental hooks and ships syntactically valid standalone JS', () => {
  const html = renderDashboardHtml();
  for (const text of ['<title>进程面板 · Codex Swarm</title>', 'data-task-id', '留存空间', '~/.codex/sessions',
    'last_event_at', '重连中', 'setTimeout(refresh, 1500)', '最近心跳']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /setInterval\s*\(\s*refresh\b|\.innerHTML\s*=|127\.0\.0\.1:47921/);
  assert.doesNotThrow(() => new Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
});

// Run the actual inline client with a minimal DOM and a controllable clock.
function dashboardDom() {
  const html = renderDashboardHtml(), nodes = new Map(), children = [];
  const element = () => ({ dataset: {}, style: {}, textContent: '', open: false, children: [],
    replaceChildren(...nodes) { this.children = nodes; } });
  function byId(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
  byId('card').content = { firstElementChild: { cloneNode() {
    const fields = [...html.matchAll(/data-field="(\w+)"/g)].map(([, field]) =>
      Object.assign(element(), { dataset: { field } }));
    return { ...element(), querySelectorAll: () => fields, fields: Object.fromEntries(fields.map(n => [n.dataset.field, n])),
      remove() {
        const i = children.indexOf(this);
        if (i !== -1) children.splice(i, 1);
      } };
  } } };
  byId('list').append = el => children.push(el);
  const document = { getElementById: byId, createElement: element };
  return { html, document, byId, children };
}

test('client poll preserves card identity, open details, reader position and selection across reconnect', async () => {
  const { html, document, byId, children } = dashboardDom();
  const task = { id: 'worker', status: 'running', last_action: '初始动作', progress: 10,
    started_at: '2025-01-01T00:00:00Z', last_event_at: '2025-01-01T00:00:09Z' };
  let now = Date.parse('2025-01-01T00:00:10Z'), tick, next, selected = null;
  let lines = ['最初的日志'], fail = false, unblock;
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document, window: { getSelection: () => ({ isCollapsed: !selected, containsNode: n => n === selected }) },
    Date: class extends Date { static now() { return now; } }, AbortSignal,
    setInterval(fn, ms) { assert.equal(ms, 1000); tick = fn; },
    setTimeout(fn, ms) { assert.equal(ms, 1500); assert.equal(next, undefined); next = fn; },
    async fetch(url) {
      if (fail) throw Error('offline');
      if (url === '/api/state') {
        await new Promise(resolve => { unblock = resolve; });
        return { ok: true, json: () => ({ tasks: { worker: task }, storage: { combined_mb: 2 } }) };
      }
      return { ok: true, json: () => ({ lines }) };
    }
  });
  assert.equal(next, undefined, 'no overlapping poll while fetch is pending');
  unblock();
  await new Promise(resolve => setImmediate(resolve));
  async function poll() {
    const fn = next;
    next = undefined;
    const work = fn();
    if (!fail) { assert.equal(next, undefined); unblock(); }
    await work;
  }
  const card = children[0], f = card.fields;
  assert.equal(byId('connection').dataset.state, 'online');
  assert.equal(f.heartbeat.textContent, '最近心跳 1s 前');
  now += 1000;
  tick();
  assert.equal(f.elapsed.textContent, '耗时 0m 11s');
  assert.equal(f.heartbeat.textContent, '最近心跳 2s 前');
  f.logs.open = true;
  Object.assign(f.log, { scrollTop: 68, clientHeight: 100, scrollHeight: 200 }); // exactly 32px from bottom
  task.last_action = '<new action>';
  task.progress = 60;
  await poll();
  assert.equal(f.log.textContent, lines[0]);
  assert.equal(f.log.scrollTop, 200);
  assert.equal(f.action.textContent, task.last_action);
  assert.equal(f.bar.style.width, '60%');
  lines = ['滚动后的日志'];
  f.log.scrollTop = 67;
  await poll();
  assert.equal(f.log.textContent, '最初的日志');
  assert.equal(f.log.scrollTop, 67);
  f.log.scrollTop = 100;
  selected = f.log;
  await poll();
  assert.equal(f.log.textContent, '最初的日志');
  selected = null;
  fail = true;
  await poll();
  assert.equal(byId('connection').dataset.state, 'retry');
  fail = false;
  await poll();
  assert.equal(byId('connection').dataset.state, 'online');
  assert.equal(children.length, 1);
  assert.equal(card, children[0]);
  assert.equal(f.logs.open, true);
  assert.equal(f.log.textContent, lines[0]);
});

async function viewTasks(state) {
  const { html, document, byId, children } = dashboardDom();
  let next;
  const logRequests = [];
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document, window: { getSelection: () => null }, AbortSignal,
    setInterval() {}, setTimeout(fn) { next = fn; },
    async fetch(url) {
      if (url.startsWith('/api/log?')) logRequests.push(url);
      return { ok: true, json: () => url === '/api/state' ? structuredClone(state) : { lines: [] } };
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(byId('connection').dataset.state, 'online');
  return {
    children, waves: byId('waves'), logRequests, poll: () => next(),
    fields: id => children.find(card => card.dataset.taskId === id).fields,
    metrics: () => ['count', 'live', 'done', 'other', 'tokens'].map(id => byId(id).textContent)
  };
}

test('accepted counts as done, shows its reason and places the optional model beside effort', async () => {
  const tasks = {
    manual: { status: 'accepted', acceptance_reason: '已复核 <报告>', model: 'gpt-5.6', effort: 'high' },
    automatic: { status: 'completed' }
  };
  const view = await viewTasks({ tasks });
  assert.equal(view.waves.hidden, true);
  assert.deepEqual(view.metrics(), ['2', '0', '2', '0', '0']);
  const f = view.fields('manual');
  assert.equal(f.status.textContent, '人工放行');
  assert.equal(f.notice.hidden, false);
  assert.equal(f.notice.textContent, '人工放行：已复核 <报告>');
  assert.match(f.detail.textContent, /已复核 <报告>/);
  assert.match(f.stats.textContent, /^档位 high\s+·\s+模型 gpt-5\.6\s+·\s+Token 0/);
  assert.doesNotMatch(view.fields('automatic').stats.textContent, /模型/);
  delete tasks.manual.acceptance_reason;
  await view.poll();
  assert.equal(f.notice.hidden, true);
  assert.doesNotMatch(f.detail.textContent, /已复核/);
});

test('scope violations take priority, while offline dependencies and committed test failures are explicit', async () => {
  const violations = ['a', 'b', 'c', 'd', 'e'].map(file => ({ file: `src/${file}.js`, reason: 'forbidden_path' }));
  const view = await viewTasks({ tasks: {
    scope: { status: 'failed', scope_ok: false, scope_violations: violations, commit_sha: 'old',
      test_verification: { status: 'SCOPE_VIOLATION' } },
    offline: { status: 'failed', test_verification: { status: 'FALLBACK_FAIL', hint: 'offline_dependency_missing' } },
    committed: { status: 'failed', scope_ok: true, commit_sha: 'abc1234', test_verification: { status: 'FALLBACK_FAIL' } },
    unknown: { status: 'failed' }
  } });
  const scope = view.fields('scope');
  assert.equal(scope.notice.hidden, false);
  assert.equal(scope.notice.textContent, '范围越界（5 个文件）：src/a.js, src/b.js, src/c.js, src/d.js 等 5 个');
  assert.match(scope.detail.textContent, /src\/e\.js \(forbidden_path\)/);
  assert.equal(view.fields('offline').notice.textContent, '离线缺包（可开启 network_access 或在合流阶段统一联网验证）');
  assert.equal(view.fields('committed').notice.textContent, '仅测试失败 · 代码已提交 (abc1234)');
  assert.equal(view.fields('unknown').notice.hidden, true);
});

test('a disconnected resume never describes a previous commit as a test-only failure', async () => {
  const resumed = { status: 'failed', scope_ok: true, commit_sha: 'old1234', rework_rounds: 1 };
  const view = await viewTasks({ tasks: {
    interrupted: { ...resumed, network_disconnected: true },
    writer: { ...resumed, test_verification: { status: 'NETWORK_DISCONNECTED' } },
    audit: { status: 'failed', test_verification: { status: 'AUDIT_FAILED', reason: 'network_disconnected' } }
  } });
  for (const id of ['interrupted', 'writer', 'audit']) {
    const notice = view.fields(id).notice;
    assert.equal(notice.hidden, false);
    assert.match(notice.textContent, /网络连接中断/);
    assert.doesNotMatch(notice.textContent, /仅测试失败|代码已提交|old1234/);
  }
});

test('wave filters scope all five metrics and preserve open cards across clicks and polls', async () => {
  const state = { wave: 2, tasks: {
    audit: { wave: '2', status: 'completed', report_path: 'reports/audit.md', usage: { input_tokens: 60 } },
    legacy: { status: 'failed', usage: { output_tokens: 5 } },
    newest: { wave: '10', status: 'running', usage: { input_tokens: 12, output_tokens: 3 } },
    merge: { role: 'integrator', status: 'accepted', usage: { output_tokens: 7 } }
  } };
  const view = await viewTasks(state);
  const { waves, children } = view;
  const ids = () => children.map(card => card.dataset.taskId).sort();
  assert.equal(waves.hidden, false);
  assert.deepEqual(waves.children.map(b => b.textContent), ['当前 Wave 10 (2)', '全部波次 (4)', 'Wave 2 (2)']);
  const [current, all, past] = waves.children;
  assert.equal(current.ariaPressed, 'true');
  assert.deepEqual(ids(), ['merge', 'newest']);
  assert.deepEqual(view.metrics(), ['2', '1', '1', '0', '22']);
  const newest = view.fields('newest');
  newest.logs.open = true;
  all.onclick();
  assert.equal(all.ariaPressed, 'true');
  assert.deepEqual(ids(), ['audit', 'legacy', 'merge', 'newest']);
  assert.deepEqual(view.metrics(), ['4', '1', '2', '1', '87']);
  assert.equal(view.fields('newest'), newest);
  assert.match(view.fields('audit').detail.textContent, /reports\/audit\.md/);
  past.onclick();
  await view.poll();
  assert.deepEqual(ids(), ['audit', 'legacy']);
  assert.deepEqual(view.metrics(), ['2', '0', '1', '1', '65']);
  assert.deepEqual(view.logRequests, []);
  current.onclick();
  assert.equal(view.fields('newest'), newest);
  assert.equal(newest.logs.open, true);
  state.tasks.next = { wave: 11, status: 'queued' };
  await view.poll();
  assert.deepEqual(ids(), ['merge', 'next']);
  assert.deepEqual(view.metrics(), ['2', '0', '1', '1', '7']);
  waves.children.find(button => button.textContent === 'Wave 10 (1)').onclick();
  assert.deepEqual(ids(), ['newest']);
  delete state.tasks.next;
  await view.poll();
  assert.equal(waves.children[0].ariaPressed, 'true');
  assert.deepEqual(ids(), ['merge', 'newest']);
  state.tasks = { newest: state.tasks.newest };
  await view.poll();
  assert.equal(waves.hidden, true);
  assert.deepEqual(ids(), ['newest']);
});

const tokenLine = input_tokens => line('event_msg', {
  payload: { type: 'token_count', info: { total_token_usage: { input_tokens } } }
}) + '\n';

test('rollout usage cache respects size, mtime, tail limit and caller mutations', t => {
  const root = temp(t), tid = 'usage-1234', opts = { codexSessionsDir: root };
  const file = path.join(root, tid + '.jsonl');
  fs.writeFileSync(file, tokenLine(10));
  fs.utimesSync(file, 1000, 1000);
  const reads = t.mock.method(fs, 'readSync');
  readLiveRolloutUsage(tid, opts).input_tokens = 99;
  assert.equal(readLiveRolloutUsage(tid, opts).input_tokens, 10);
  assert.equal(reads.mock.callCount(), 1);
  fs.writeFileSync(file, tokenLine(20));
  fs.utimesSync(file, 2000, 2000);
  assert.equal(readLiveRolloutUsage(tid, opts).input_tokens, 20);
  fs.appendFileSync(file, tokenLine(30));
  fs.utimesSync(file, 2000, 2000);
  assert.equal(readLiveRolloutUsage(tid, opts).input_tokens, 30);
  assert.equal(reads.mock.callCount(), 3);
  const tiny = { ...opts, maxTailBytes: 8 };
  assert.equal(readLiveRolloutUsage(tid, tiny), null);
  assert.equal(readLiveRolloutUsage(tid, tiny), null);
  assert.equal(reads.mock.callCount(), 4);
});

test('missing rollout skips repeated walks and becomes visible after negative cache expiry', t => {
  const root = temp(t), tid = 'missing-1234', opts = { codexSessionsDir: root };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const scans = t.mock.method(fs, 'readdirSync');
  assert.equal(readLiveRolloutUsage(tid, opts), null);
  const first = scans.mock.callCount();
  assert.ok(first > 0);
  fs.writeFileSync(path.join(root, tid + '.jsonl'), tokenLine(42));
  t.mock.timers.tick(4500);
  assert.equal(readLiveRolloutUsage(tid, opts), null);
  assert.equal(scans.mock.callCount(), first);
  t.mock.timers.tick(500);
  assert.equal(readLiveRolloutUsage(tid, opts).input_tokens, 42);
  assert.ok(scans.mock.callCount() > first);
});

test('readLiveRolloutUsage reads latest token_count from rollout tail and enriches running tasks', async t => {
  const root = temp(t);
  const sessionsDir = path.join(root, 'sessions');
  const today = new Date();
  const pad = n => String(n).padStart(2, '0');
  const dayDir = path.join(sessionsDir, String(today.getFullYear()), pad(today.getMonth() + 1), pad(today.getDate()));
  fs.mkdirSync(dayDir, { recursive: true });
  const tid = '01a29999-1111-7222-8333-444455556666';
  const rollout = path.join(dayDir, `rollout-2026-12-08T06-00-00-${tid}.jsonl`);
  const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'noise', text: 'x'.repeat(2000) } }) + '\n';
  const tc1 = JSON.stringify({
    timestamp: '2026-12-08T06:00:10.000Z',
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 12000, cached_input_tokens: 8000, output_tokens: 250, reasoning_output_tokens: 60 } } }
  }) + '\n';
  const tc2 = JSON.stringify({
    timestamp: '2026-12-08T06:00:25.000Z',
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 95000, cached_input_tokens: 72000, output_tokens: 1400, reasoning_output_tokens: 320 } } }
  }) + '\n';
  fs.writeFileSync(rollout, filler.repeat(80) + tc1 + filler.repeat(5) + tc2);

  const live = readLiveRolloutUsage(tid, { codexSessionsDir: sessionsDir, maxTailBytes: 32 * 1024 });
  assert.deepEqual(live, {
    input_tokens: 95000,
    cached_input_tokens: 72000,
    output_tokens: 1400,
    reasoning_output_tokens: 320,
    timestamp: '2026-12-08T06:00:25.000Z'
  });

  const memState = {
    wave: 1,
    tasks: {
      w1: { id: 'w1', status: 'running', thread_id: tid, usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } }
    }
  };
  const d = await start(t, {
    initialRoot: root,
    codexSessionsDir: sessionsDir,
    loadState: () => ({ tasks: {} }),
    getLiveState: () => memState,
    getConcurrency: () => 4
  });
  const got = await json(d.url, '/api/state');
  assert.deepEqual(got.tasks.w1.usage, { input_tokens: 95000, cached_input_tokens: 72000, output_tokens: 1400 });
  assert.equal(got.tasks.w1.last_event_at, '2026-12-08T06:00:25.000Z');
  // Original in-memory state remains untouched.
  assert.equal(memState.tasks.w1.usage.input_tokens, 0);
});

test('multi-project ?root= locking prevents cross-window mixup and exposes /api/projects', async t => {
  const base = temp(t);
  const repoA = path.join(base, 'repoA');
  const repoB = path.join(base, 'repoB');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.writeFileSync(logPath(repoA, '.codex-swarm', 'taskA'), JSON.stringify({ type: 'thread.started', thread_id: 'tA' }) + '\n');
  fs.writeFileSync(logPath(repoB, '.codex-swarm', 'taskB'), JSON.stringify({ type: 'thread.started', thread_id: 'tB' }) + '\n');

  const stateA = { repo_name: 'repoA', wave: 1, tasks: { taskA: { id: 'taskA', status: 'running' } } };
  const stateB = { repo_name: 'repoB', wave: 3, tasks: { taskB: { id: 'taskB', status: 'completed' } } };
  const d = await start(t, {
    initialRoot: repoA,
    getLiveState: () => stateA,
    loadState: r => (path.resolve(r) === path.resolve(repoB) ? stateB : { repo_name: 'other', tasks: {} }),
    getGlobalSlotStatus: () => ({ limit: 6, active: 2, holders: [{ slot: 0, repo_root: repoB }] })
  });

  // Even after another window switches default activeRoot to repoB...
  await json(d.url, '/api/switch-root', post({ root: repoB }));
  assert.equal(d.getActiveRoot(), repoB);

  // ...a tab locked to ?root=repoA still gets repoA's live state and logs!
  const urlA = projectDashboardUrl(d.url, repoA);
  assert.ok(urlA.includes('?root='));
  const gotA = await json(d.url, `/api/state?root=${encodeURIComponent(repoA)}`);
  assert.equal(gotA.repo_name, 'repoA');
  assert.equal(gotA.wave, 1);
  assert.deepEqual(await json(d.url, `/api/log?task=taskA&root=${encodeURIComponent(repoA)}`), { task: 'taskA', lines: ['[session] tA'] });

  // And /api/projects exposes both repos plus global slots (running project first).
  const proj = await json(d.url, '/api/projects');
  assert.equal(proj.global_slots.active, 2);
  assert.equal(proj.global_slots.limit, 6);
  assert.deepEqual(proj.projects.map(p => p.name), ['repoA', 'repoB']);

  // Unregistered directory without .codex-swarm is rejected.
  const outside = path.join(base, 'unregistered');
  fs.mkdirSync(outside, { recursive: true });
  const bad = await fetch(`${d.url}/api/state?root=${encodeURIComponent(outside)}`);
  assert.equal(bad.status, 400);
});
