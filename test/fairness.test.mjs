// Fair sharing of the limiter's slots between purposes of one priority (lib/limiter.mjs `next`, `byPurpose`).
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Limiter } from '../lib/limiter.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const policy = { levelOf: (j) => j.meta?.level ?? 60, aged: (l, ms) => l + Math.floor(ms / 10), cap: (l, max) => max, isBackground: () => false };

/** Queues `n` requests of `purpose` that each run until released; returns the order in which requests started. */
function load(l, started, purpose, n, level = 60) {
  const release = [];
  for (let i = 0; i < n; i++) l.schedule(() => { started.push(purpose); return new Promise((ok) => release.push(ok)); }, { purpose, level }, 1).catch(() => {});
  return release;
}

test('fairness: a purpose that queued later still gets its share at the same priority, also when older requests have aged', async () => {
  const l = new Limiter({ maxConcurrent: 4 }); l.policy = policy;
  const started = [];
  const a = load(l, started, 'judge', 40);
  await sleep(30); // judge's requests age (policy: +1 per 10 ms), so plain priority order would start all of them first
  const b = load(l, started, 'generate', 40);
  assert.deepEqual(started, ['judge', 'judge', 'judge', 'judge']);
  // judge's requests end two at a time; generate's keep running: the slots settle at an equal share, 2 and 2 (in plain priority
  // order, aged judge requests would take every freed slot and generate would never start)
  for (let k = 0; k < 6; k++) { a.shift()?.(); a.shift()?.(); await sleep(0); await sleep(0); }
  const after = started.slice(4);
  assert.equal(after.filter((p) => p === 'generate').length, 2, after.join(' '));
  const share = l.byPurpose();
  assert.equal(share.generate.running, 2);
  assert.equal(share.judge.running, 2);
  assert.equal(share.generate.runningShare, 0.5);
  assert.equal(share.judge.started10m + share.generate.started10m, started.length);
  assert.equal(share.generate.startShare, +(2 / started.length).toFixed(3));
  for (const r of [...a, ...b]) r();
});

test('fairness: priorities still come first; fairShare false keeps the plain order; weights shift the share', async () => {
  const l = new Limiter({ maxConcurrent: 1 }); l.policy = policy;
  const started = [];
  const a = load(l, started, 'low', 3, 40);
  load(l, started, 'high', 2, 80);
  await sleep(0);
  a.shift()();
  await sleep(0); await sleep(0);
  assert.deepEqual(started.slice(0, 2), ['low', 'high']);
  const plain = new Limiter({ maxConcurrent: 2, fairShare: false }); plain.policy = policy;
  const s2 = [];
  const x = load(plain, s2, 'a', 4); load(plain, s2, 'b', 4);
  await sleep(0); x.shift()(); x.shift()(); await sleep(0); await sleep(0);
  assert.deepEqual(s2, ['a', 'a', 'a', 'a']);
  const w = new Limiter({ maxConcurrent: 4, fairWeights: { a: 3 } }); w.policy = policy;
  const s3 = []; load(w, s3, 'a', 10); load(w, s3, 'b', 10);
  await sleep(0);
  assert.equal(s3.filter((p) => p === 'a').length, 4, 'a queued first fills the free slots');
  const w2 = new Limiter({ maxConcurrent: 4, fairWeights: { a: 3 } }); w2.policy = policy;
  const s4 = [];
  // both queued while the limiter is full, then four slots free: a (weight 3) gets 3, b gets 1
  const block = load(w2, s4, 'x', 4); load(w2, s4, 'a', 10); load(w2, s4, 'b', 10);
  await sleep(0); for (const r of block) r();
  await sleep(0); await sleep(0);
  assert.deepEqual(s4.slice(4).sort(), ['a', 'a', 'a', 'b']);
});
