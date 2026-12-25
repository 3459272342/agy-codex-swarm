import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireGlobalSlot, getGlobalSlotStatus } from './slots.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-slots-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('跨窗口全局并发锁：达到上限后阻塞排队，释放后立即获槽', async t => {
  const slotsDir = tempDir(t);
  const s1 = await acquireGlobalSlot({ maxConcurrency: 2, taskId: 'winA-1', repo: 'repoA', slotsDir, pollMs: 30 });
  const s2 = await acquireGlobalSlot({ maxConcurrency: 2, taskId: 'winB-1', repo: 'repoB', slotsDir, pollMs: 30 });
  assert.notEqual(s1.slot, s2.slot);

  const st = getGlobalSlotStatus({ maxConcurrency: 2, slotsDir });
  assert.equal(st.active, 2);
  assert.equal(st.limit, 2);

  let waited = false;
  let thirdAcquired = false;
  const p3 = acquireGlobalSlot({
    maxConcurrency: 2,
    taskId: 'winB-2',
    repo: 'repoB',
    slotsDir,
    pollMs: 30,
    onWait: info => { waited = info.active === 2 && info.limit === 2; }
  }).then(slot => {
    thirdAcquired = true;
    return slot;
  });

  await new Promise(r => setTimeout(r, 120));
  assert.equal(waited, true);
  assert.equal(thirdAcquired, false);

  s1.release();
  const s3 = await p3;
  assert.equal(thirdAcquired, true);
  assert.equal(s3.slot, s1.slot);

  // Release is idempotent and does not delete a slot re-claimed by someone else.
  s1.release();
  assert.equal(fs.existsSync(s3.file), true);

  s2.release();
  s3.release();
  assert.equal(getGlobalSlotStatus({ maxConcurrency: 2, slotsDir }).active, 0);
});

test('死进程留下的孤儿锁自动回收，绝不永久死锁', async t => {
  const slotsDir = tempDir(t);
  const deadLock = path.join(slotsDir, 'slot-0.lock');
  fs.writeFileSync(deadLock, JSON.stringify({
    slot: 0,
    pid: 999999,
    token: 'stale-token',
    task_id: 'crashed-task',
    repo: 'old-repo',
    acquired_at: new Date().toISOString()
  }));

  const claimed = await acquireGlobalSlot({
    maxConcurrency: 1,
    taskId: 'fresh-task',
    repo: 'new-repo',
    slotsDir,
    pollMs: 25,
    isPidAlive: pid => pid === process.pid
  });
  assert.equal(claimed.slot, 0);
  const st = getGlobalSlotStatus({ maxConcurrency: 1, slotsDir, isPidAlive: pid => pid === process.pid });
  assert.equal(st.active, 1);
  assert.equal(st.holders[0].task_id, 'fresh-task');
  claimed.release();
});
