import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_SLOTS_DIR = path.join(os.homedir(), '.gemini', 'config', 'codex-swarm-slots');
const STALE_EMPTY_MS = 5000;
const STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const heldLocks = new Map();
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const [file, token] of [...heldLocks.entries()]) {
      safeReleaseFile(file, token);
    }
    heldLocks.clear();
  });
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function readLockInfo(file) {
  try {
    const stat = fs.statSync(file);
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return { empty: true, mtimeMs: stat.mtimeMs };
    const parsed = JSON.parse(raw);
    if (!Number.isSafeInteger(Number(parsed?.pid)) || Number(parsed.pid) <= 0) {
      return { corrupt: true, mtimeMs: stat.mtimeMs };
    }
    return { ...parsed, empty: false, mtimeMs: stat.mtimeMs };
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    try {
      const stat = fs.statSync(file);
      return { corrupt: true, mtimeMs: stat.mtimeMs };
    } catch {
      return null;
    }
  }
}

function isLockStale(info, pidAlive) {
  if (!info) return false;
  const age = Date.now() - (info.mtimeMs || 0);
  if (info.empty || info.corrupt) return age >= STALE_EMPTY_MS;
  if (age >= STALE_MAX_AGE_MS) return true;
  return !pidAlive(Number(info.pid));
}

function safeReleaseFile(file, token) {
  try {
    const info = readLockInfo(file);
    if (!info || info.token !== token) return false;
    fs.unlinkSync(file);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    return false;
  }
}

function tryClaimSlot(slotsDir, index, meta, pidAlive) {
  const file = path.join(slotsDir, `slot-${index}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = fs.openSync(file, 'wx');
      const payload = JSON.stringify({
        slot: index,
        pid: process.pid,
        token: meta.token,
        task_id: meta.taskId,
        repo: meta.repo,
        repo_root: meta.repoRoot || '',
        acquired_at: new Date().toISOString()
      }) + '\n';
      fs.writeSync(fd, payload, null, 'utf8');
      fs.closeSync(fd);
      fd = undefined;
      return { slot: index, file };
    } catch (err) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
      if (err?.code !== 'EEXIST') throw err;
      const existing = readLockInfo(file);
      if (isLockStale(existing, pidAlive)) {
        try { fs.unlinkSync(file); } catch {}
        continue;
      }
      return null;
    }
  }
  return null;
}

export function getGlobalSlotStatus({
  maxConcurrency,
  slotsDir = DEFAULT_SLOTS_DIR,
  isPidAlive: pidAlive = isPidAlive
} = {}) {
  const limit = Math.max(1, Math.floor(Number(maxConcurrency) || 1));
  const holders = [];
  if (fs.existsSync(slotsDir)) {
    for (let i = 0; i < limit; i++) {
      const file = path.join(slotsDir, `slot-${i}.lock`);
      const info = readLockInfo(file);
      if (!info) continue;
      if (isLockStale(info, pidAlive)) {
        try { fs.unlinkSync(file); } catch {}
        continue;
      }
      holders.push({
        slot: i,
        pid: info.pid ?? null,
        task_id: info.task_id ?? null,
        repo: info.repo ?? null,
        repo_root: info.repo_root ?? null,
        acquired_at: info.acquired_at ?? null
      });
    }
  }
  return { limit, active: holders.length, holders };
}

export async function acquireGlobalSlot({
  maxConcurrency,
  taskId = 'unknown',
  repo = '',
  repoRoot = '',
  slotsDir = DEFAULT_SLOTS_DIR,
  pollMs = 400,
  minFreeMemBytes = 0,
  getFreeMem = () => os.freemem(),
  isPidAlive: pidAlive = isPidAlive,
  onWait,
  signal
} = {}) {
  const limit = Math.max(1, Math.floor(Number(maxConcurrency) || 1));
  fs.mkdirSync(slotsDir, { recursive: true });
  installExitHook();

  const token = randomUUID();
  const status = () => getGlobalSlotStatus({ maxConcurrency: limit, slotsDir, isPidAlive: pidAlive });
  let waitReason;
  let interval = Number(pollMs);

  while (true) {
    if (signal?.aborted) throw new Error('等待全局并发槽位被取消');
    const lowMemory = minFreeMemBytes > 0 && getFreeMem() < minFreeMemBytes;
    const snapshot = lowMemory ? status() : null;
    // Contenders that both saw an empty pool must race for the same first slot.
    const candidates = lowMemory ? (snapshot.active ? 0 : 1) : limit;
    for (let i = 0; i < candidates; i++) {
      const claimed = tryClaimSlot(slotsDir, i, { token, taskId, repo, repoRoot }, pidAlive);
      if (claimed) {
        heldLocks.set(claimed.file, token);
        let released = false;
        return {
          slot: claimed.slot,
          file: claimed.file,
          limit,
          release() {
            if (released) return;
            released = true;
            heldLocks.delete(claimed.file);
            safeReleaseFile(claimed.file, token);
          }
        };
      }
    }
    const reason = lowMemory ? 'memory' : 'capacity';
    if (waitReason !== reason) {
      waitReason = reason;
      const info = snapshot?.active ? snapshot : status();
      onWait?.(lowMemory ? { ...info, waiting_for_memory: true } : info);
    }
    const jitter = pollMs < 250 ? 0 : Math.random() * 0.1 * interval;
    await delay(Math.max(20, interval - jitter));
    if (pollMs >= 250) interval = Math.min(Math.max(1200, pollMs), interval * 2);
  }
}
