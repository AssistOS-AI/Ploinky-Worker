// The GPU scheduler's rules, one by one, with simulated measurements, a fake GPU window and fake server scripts. Real child
// processes are only short shell commands; no GPU, lock or model server is touched.
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGpuScheduler, evaluateRule, evaluateDecision } from '../lib/gpu-scheduler.mjs';
import { createControl } from '../lib/control.mjs';
import { Limiter } from '../lib/limiter.mjs';
import { parseKind, instantiate, loadWorkflow, shellQuote } from '../lib/job-templates.mjs';

const tmp = (name) => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pworker-${name}-`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A scheduler over simulated measurements: `m` is what the next tick senses; `clock.t` is the time. */
function rig({ config = {}, holders = [], home = tmp('sched'), maxConcurrent = 16 } = {}) {
  const control = createControl({ home });
  const limiter = new Limiter({ maxConcurrent });
  const commands = [];
  const clock = { t: Date.parse('2026-12-07T12:00:00Z') };
  const win = { isOpen: false, opened: [], current: null,
    config: { stop: { argv: ['stop'], cwd: '/' }, start: { argv: ['start'], cwd: '/', env: { LOCAL_LLM_PARALLEL: '16' } } },
    status() { return { open: this.isOpen, current: this.current }; }, serverExpected: () => true,
    command: async (argv, o) => { commands.push({ argv, env: o.env }); return { code: 0 }; },
    openPromise: null,
    open(o) { this.isOpen = true; this.opened.push(o); const id = `gw-${this.opened.length}`; this.current = { id, result: null }; this.openPromise = o.runFn({ record() {} }).finally(() => { this.isOpen = false; this.current.result = 'done'; }); return { id }; },
    wait() { return this.openPromise ?? Promise.resolve(); } };
  const m = { memAvailableGiB: 80, diskFreeGiB: 500, gpuUtil: 10, serverHealthy: true, slots: { total: 16, busy: 2 }, metrics: { requestsDeferred: 0, predictedTokensPerSecond: 12 } };
  const launcher = path.join(home, 'gpu-run.sh');
  fs.writeFileSync(launcher, '#!/usr/bin/env bash\necho "launcher $*" >&2\nexec "$@"\n', { mode: 0o755 });
  // the calibration of concurrency (concurrency.calibrate) and concurrency.fillSlots are off unless a test asks for them
  const s = createGpuScheduler({ config: { tickMs: 1e9, ...config, concurrency: { calibrate: { enabled: false }, fillSlots: false, ...config.concurrency } }, home, control, limiter: () => limiter, gpuWindow: win, launcher: [launcher], now: () => clock.t,
    sense: async () => ({ t: clock.t, ...structuredClone(m) }), lockHoldersImpl: () => holders, kill: (pid, sig) => process.kill(pid, sig) });
  return { home, control, limiter, commands, clock, win, m, s, holders,
    rules: () => s.decisions().map((d) => d.rule),
    async ticks(n = 1, stepMs = 15_000) { for (let i = 0; i < n; i++) { clock.t += stepMs; await s.tick(); } },
    async waitState(id, states, ms = 8000) { const t0 = Date.now(); while (!states.includes(s.get(id).state)) { if (Date.now() - t0 > ms) throw new Error(`job ${id} stays ${s.get(id).state}`); await sleep(30); clock.t += 1000; await s.tick(); } },
    close: ({ keep = false } = {}) => { s.stop(); if (!keep) fs.rmSync(home, { recursive: true, force: true }); } };
}

test('rules: the decision expression reads numbers only and refuses anything else', () => {
  assert.equal(evaluateRule('normal_new >= normal_old + 0.5 && nlu_new >= nlu_old', { normal_new: 91, normal_old: 90.4, nlu_new: 97, nlu_old: 97 }), true);
  assert.equal(evaluateRule('!(a > b) || a == 1', { a: 1, b: 0 }), true);
  assert.throws(() => evaluateRule('process.exit()', {}), /unreadable|unknown/);
  assert.throws(() => evaluateRule('a >= ', { a: 1 }), /unexpected/);
});

test('step.exit and workflow.decision: a chain of CPU steps runs in order, checks its outputs and stops when its rule is false', async () => {
  const r = rig();
  try {
    const dir = tmp('chain');
    fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify({ normal: 90, nlu: 97 }));
    const steps = [
      { name: 'eval', mode: 'cpu', command: 'echo "step 1/1"; echo \'{"normal": 91.2, "nlu": 97}\' > new.json', cwd: dir, progress: 'step (\\d+)/(\\d+)', checks: [{ type: 'json', path: 'new.json' }] },
      { name: 'decide', mode: 'decision', decision: { values: { n1: 'new.json#normal', n0: 'old.json#normal', u1: 'new.json#nlu', u0: 'old.json#nlu' }, rule: 'n1 >= n0 + 0.5 && u1 >= u0' } },
      { name: 'install', mode: 'cpu', command: 'touch installed', cwd: dir },
    ];
    const j = r.s.submit({ name: 'c25', priority: 'normal', cwd: dir, steps });
    await r.ticks();
    await r.waitState(j.id, ['done', 'failed']);
    assert.equal(r.s.get(j.id).state, 'done', r.s.get(j.id).why);
    assert.ok(fs.existsSync(path.join(dir, 'installed')));
    assert.ok(r.rules().includes('workflow.decision'));
    fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify({ normal: 91, nlu: 97 }));
    fs.rmSync(path.join(dir, 'installed'));
    const k = r.s.submit({ name: 'c26', cwd: dir, steps });
    await r.ticks();
    await r.waitState(k.id, ['done', 'failed']);
    assert.match(r.s.get(k.id).why, /stopped by decision decide: .* is false/);
    assert.ok(!fs.existsSync(path.join(dir, 'installed')), 'the step after a false decision did not run');
    const bad = r.s.submit({ name: 'bad', cwd: dir, steps: [{ name: 'eval', mode: 'cpu', command: 'true', cwd: dir, checks: [{ type: 'nonempty', path: 'missing.txt' }] }] });
    await r.ticks();
    await r.waitState(bad.id, ['done', 'failed']);
    assert.match(r.s.get(bad.id).why, /check failed: missing.txt/);
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { r.close(); }
});

test('step.stall: a step without a progress line within its timeout is stopped, marked stalled and noted', async () => {
  const r = rig();
  try {
    const j = r.s.submit({ name: 'stuck', priority: 'normal', mode: 'shared', memGiB: 4, command: 'echo started; sleep 30', cwd: r.home, progress: 'step (\\d+)/(\\d+)', stallTimeoutMs: 60_000 });
    await r.ticks(1);
    assert.equal(r.s.get(j.id).state, 'running');
    await r.ticks(5); // 75 s of simulated time without a progress line
    await r.waitState(j.id, ['stalled']);
    assert.ok(r.rules().includes('step.stall'));
    assert.match(fs.readFileSync(path.join(r.home, 'control', 'notifications.log'), 'utf8'), /stalled/);
  } finally { r.close(); }
});

test('memory.ladder: under pressure, one step per tick in the fixed order; memory.recover undoes it', async () => {
  const r = rig();
  try {
    const bg = r.control.create({ purpose: 'sop:label', priority: 'background', upstreams: ['qwen'] });
    const judge = r.control.create({ purpose: 'sop:judge', priority: 'normal', upstreams: ['qwen'] });
    const gj = r.s.submit({ name: 'shared-job', priority: 'background', mode: 'shared', memGiB: 4, command: 'sleep 30', cwd: r.home });
    await r.ticks(1);
    assert.equal(r.s.get(gj.id).state, 'running');
    r.m.memAvailableGiB = 10; // below pressure (12), above critical (6)
    await r.ticks(1);
    assert.equal(r.control.get(bg.id).state, 'paused'); assert.equal(r.control.get(judge.id).state, 'running', 'only background LLM jobs are paused first');
    await r.ticks(1);
    assert.equal(r.limiter.maxConcurrent, 8, 'second: the concurrency is halved');
    await r.ticks(1); await r.ticks(1); await r.ticks(1); await r.ticks(1);
    assert.equal(r.limiter.maxConcurrent, 1);
    await r.ticks(1);
    await r.waitState(gj.id, ['queued']);
    assert.match(r.s.decisions().findLast((d) => d.rule === 'memory.ladder').action, /3: stopped GPU job .* queued again/);
    assert.equal(r.s.status().peaks['shared-job/shared-job'][0], 70, 'the peak learned is the fall of MemAvailable while it ran (80 -> 10 GiB)');
    assert.equal(r.commands.length, 0, 'the server is stopped only below the critical level');
    r.m.memAvailableGiB = 5;
    await r.ticks(1);
    assert.deepEqual(r.commands.map((c) => c.argv[0]), ['stop']);
    assert.deepEqual(r.s.decisions().filter((d) => d.rule === 'memory.ladder').map((d) => d.action[0]), ['1', '2', '2', '2', '2', '3', '4']);
    r.m.memAvailableGiB = 40;
    await r.ticks(3);
    assert.equal(r.control.get(bg.id).state, 'paused', 'recovery waits recoverTicks ticks');
    await r.ticks(1);
    assert.equal(r.control.get(bg.id).state, 'running');
    assert.deepEqual(r.commands.map((c) => c.argv[0]), ['stop', 'start']);
    r.s.cancel(gj.id);
  } finally { r.close(); }
});

test('qwen.health: a failing health check restarts the server through its scripts, unless another program holds the GPU lock', async () => {
  const r = rig();
  try {
    r.m.serverHealthy = false;
    await r.ticks(3);
    assert.equal(r.commands.length, 0);
    await r.ticks(1);
    assert.deepEqual(r.commands.map((c) => c.argv[0]), ['stop', 'start']);
    const r2 = rig({ holders: [{ pid: 1, line: '1 2026 python train.py' }] });
    r2.m.serverHealthy = false;
    await r2.ticks(5);
    assert.equal(r2.commands.length, 0);
    assert.match(r2.s.decisions().find((d) => d.rule === 'qwen.health').reason, /holds the GPU lock/);
    r2.close();
  } finally { r.close(); }
});

// A server whose output follows `curve(level)` (aggregate tokens/s): every tick each of the `level` busy slots generates for the
// whole tick, so the counters move by curve(level) x 15 tokens and level x 15 generation seconds. Requests queue in the proxy.
function simulate(r, curve, { priority = 2, extra = 40 } = {}) {
  Object.assign(r.m.metrics, { tokensPredictedTotal: 0, tokensPredictedSecondsTotal: 0, predictedTokensPerSecond: 0 });
  const release = [];
  const jobs = Array.from({ length: r.limiter.maxConcurrent + extra }, () => r.limiter.schedule(() => new Promise((ok) => release.push(ok)), null, priority).catch(() => {}));
  return {
    release, jobs, curve,
    async ticks(n) {
      for (let i = 0; i < n; i++) {
        const level = r.limiter.maxConcurrent;
        r.m.slots = { ...r.m.slots, busy: level };
        r.m.metrics.tokensPredictedSecondsTotal += level * 15; r.m.metrics.tokensPredictedTotal += this.curve(level) * 15;
        await r.ticks(1);
      }
    },
    async end() { while (release.length) { release.shift()(); await sleep(0); } },
  };
}
const peakAt10 = (L) => (L <= 10 ? 20 * L : 200 - 15 * (L - 10)); // rises to 200 tokens/s at level 10, then falls
const capRules = (r) => r.s.decisions().filter((d) => d.rule.startsWith('concurrency') || d.rule.startsWith('capacity'));

test('concurrency: learns the best level of a rising-then-falling curve, from above and from below, and stays there', async () => {
  for (const start of [16, 4]) {
    const r = rig({ maxConcurrent: start, config: { concurrency: { probeEveryMinutes: 1e6 } } });
    const sim = simulate(r, peakAt10);
    try {
      await sim.ticks(400);
      assert.equal(r.limiter.maxConcurrent, 10, `from ${start}: ${capRules(r).map((d) => d.action).join(', ')}`);
      const cap = r.s.status().capacity;
      assert.equal(cap.modes.alone.best.level, 10);
      assert.equal(cap.modes.alone.best.agg, 200);
      // no oscillation: once learned, nothing moves
      const before = capRules(r).length;
      await sim.ticks(300);
      assert.equal(capRules(r).length, before, capRules(r).slice(before).map((d) => d.action).join(', '));
      assert.equal(r.limiter.maxConcurrent, 10);
      assert.ok(capRules(r).every((d) => /aggregate [\d.]+ tokens\/s/.test(d.reason) || /trial/.test(d.reason)), 'every decision names its numbers');
      await sim.end();
    } finally { r.close(); }
  }
});

test('concurrency.fill: with fillSlots the level never drops for throughput and rises to every server slot while requests wait', async () => {
  const r = rig({ maxConcurrent: 7, config: { concurrency: { fillSlots: true, probeEveryMinutes: 1e6 } } });
  const sim = simulate(r, peakAt10, { extra: 40 });
  try {
    await sim.ticks(400);
    assert.equal(r.limiter.maxConcurrent, 16, capRules(r).map((d) => `${d.rule} ${d.action}`).join(', '));
    const acts = capRules(r);
    assert.ok(acts.some((d) => d.rule === 'concurrency.fill' && d.action === 'raise 7 -> 16'), acts.map((d) => d.action).join(', '));
    assert.ok(!acts.some((d) => /^(lower|trial \d+ -> (\d+))/.test(d.action) && Number(d.action.match(/-> (\d+)/)?.[1]) < 16 && d.rule === 'concurrency'), 'no move down for throughput');
    await sim.end();
  } finally { r.close(); }
  // memory still lowers it, and no fill while memory is low
  const r2 = rig({ maxConcurrent: 16, config: { concurrency: { fillSlots: true } } });
  const sim2 = simulate(r2, peakAt10);
  try {
    r2.m.memAvailableGiB = 15;
    await sim2.ticks(20);
    assert.ok(r2.limiter.maxConcurrent < 16);
    assert.ok(!capRules(r2).some((d) => d.rule === 'concurrency.fill'));
    await sim2.end();
  } finally { r2.close(); }
});

test('concurrency: a periodic probe one level up goes back when the level above is not better', async () => {
  const r = rig({ maxConcurrent: 10, config: { concurrency: { probeEveryMinutes: 20 } } });
  const sim = simulate(r, peakAt10);
  try {
    await sim.ticks(700);
    const acts = capRules(r).map((d) => d.action);
    assert.ok(acts.includes('trial 10 -> 11'), acts.join(', '));
    assert.ok(acts.includes('back 11 -> 10'), acts.join(', '));
    assert.ok(!acts.includes('keep 11'));
    assert.ok(r.limiter.maxConcurrent === 10 || r.limiter.maxConcurrent === 11);
    await sim.end();
  } finally { r.close(); }
});

test('concurrency: the learned table is persisted, reloaded after a restart, and emptied when the server configuration changes', async () => {
  const home = tmp('sched-cap');
  const r = rig({ home, config: { concurrency: { probeEveryMinutes: 1e6 } } });
  r.m.slots = { total: 16, busy: 0, nCtx: 16384 }; r.m.props = { model: 'qwen-a', totalSlots: 16 };
  const sim = simulate(r, peakAt10);
  await sim.ticks(400);
  assert.equal(r.limiter.maxConcurrent, 10);
  await sim.end(); r.close({ keep: true });
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'control', 'capacity.json'), 'utf8'));
  assert.deepEqual(saved.fingerprint, { slots: 16, ctx: 16384, model: 'qwen-a' });
  assert.equal(saved.modes.alone.peak.level, 10);
  // a restart: the proxy starts at its configured 16, the scheduler restores the best known level at its first measurement
  const r2 = rig({ home, config: { concurrency: { probeEveryMinutes: 1e6 } } });
  r2.m.slots = { total: 16, busy: 0, nCtx: 16384 }; r2.m.props = { model: 'qwen-a', totalSlots: 16 };
  const sim2 = simulate(r2, peakAt10);
  try {
    await sim2.ticks(2);
    assert.equal(r2.limiter.maxConcurrent, 10);
    assert.match(r2.s.decisions().find((d) => d.rule === 'capacity.restore').action, /16 -> 10/);
    // the server now has a larger context per slot, and its curve peaks at 6: the table starts again and the level follows
    r2.m.slots.nCtx = 32768;
    const peakAt6 = (L) => (L <= 6 ? 30 * L : 180 - 25 * (L - 6));
    sim2.curve = peakAt6;
    await sim2.ticks(500);
    assert.ok(r2.s.decisions().some((d) => d.rule === 'capacity.reset' && /context 16384, .* -> .*context 32768/.test(d.reason)));
    assert.equal(r2.limiter.maxConcurrent, 6, capRules(r2).map((d) => d.action).join(', '));
    assert.equal(r2.s.status().capacity.modes.alone.best.level, 6);
    assert.equal(r2.s.status().capacity.fingerprint.ctx, 32768);
    await sim2.end();
  } finally { r2.close(); }
});

test('concurrency.lowcap: work below normal is capped first when normal work is slow, and regains its share without it', async () => {
  // a learned table: 16 (the server's slots) is the best level, 15 is known: no exploration; the per-request rate is set directly
  const home = tmp('sched-low');
  fs.mkdirSync(path.join(home, 'control'), { recursive: true });
  const at = Date.parse('2026-12-07T12:00:00Z');
  fs.writeFileSync(path.join(home, 'control', 'capacity.json'), JSON.stringify({ version: 1, fingerprint: null, modes: { alone: { levels: { 15: { agg: 255, per: 17, n: 20, at }, 16: { agg: 320, per: 20, n: 20, at } }, peak: null } } }));
  const r = rig({ home, config: { concurrency: { minLevel: 14, sampleTicks: 2, probeEveryMinutes: 1e6 } } });
  try {
    let per = 20;
    Object.assign(r.m.metrics, { tokensPredictedTotal: 0, tokensPredictedSecondsTotal: 0 });
    const tick = async (n) => { for (let i = 0; i < n; i++) { const busy = r.limiter.active; r.m.slots = { total: 16, busy }; r.m.metrics.tokensPredictedSecondsTotal += busy * 15; r.m.metrics.tokensPredictedTotal += per * busy * 15; await r.ticks(1); } };
    const bg = [], bgJobs = Array.from({ length: 30 }, () => r.limiter.schedule(() => new Promise((ok) => bg.push(ok)), null, 2));
    await sleep(5);
    await tick(10); // 20 tokens/s per request at 16 with background work only
    assert.equal(r.s.status().capacity.modes.alone.bestPer, 20);
    assert.equal(r.limiter.maxConcurrent, 16);
    assert.equal(r.limiter.lowCap, null);
    // a normal request arrives and generation slows to 6 tokens/s per request (< 0.5 x 20)
    per = 6;
    const nr = []; const normal = Array.from({ length: 3 }, () => r.limiter.schedule(() => new Promise((ok) => nr.push(ok)), null, 1));
    await tick(4); // the first window still mixes both rates
    assert.equal(r.limiter.lowCap, 14, 'the cap starts at the background work running, less lowStep');
    for (let k = 0; k < 4; k++) bg.shift()(); // four background requests end: the normal ones start, not the background ones behind them
    await sleep(5);
    assert.equal(r.limiter.activeAtLeast(60), 3);
    assert.ok(r.limiter.activeBelow(60) <= 14);
    await tick(18);
    assert.equal(r.limiter.lowCap, 1, 'down to minLowSlots');
    const lc = r.s.decisions().filter((d) => d.rule === 'concurrency.lowcap').map((d) => d.action);
    assert.equal(lc[0], 'cap work below 60 at 14 slots');
    assert.match(r.s.decisions().find((d) => d.rule === 'concurrency.lowcap').reason, /speed 6 tokens\/s per request < target 9\.\d+ \(0.5 x best 19\.\d+\) .*server's per-request rate/);
    await tick(6);
    assert.equal(r.limiter.maxConcurrent, 16, 'normal work alone never cuts the total for its own latency');
    assert.ok(!r.s.decisions().some((d) => d.rule === 'concurrency.latency'));
    // an interactive request comes: with the low work at its minimum, the total is cut
    const ir = []; const inter = r.limiter.schedule(() => new Promise((ok) => ir.push(ok)), null, 0);
    await tick(4);
    assert.ok(r.s.decisions().some((d) => d.rule === 'concurrency.latency' && d.action === 'lower 16 -> 15'), 'the total is cut only after the low work is at its minimum');
    // the normal and interactive work ends: background regains its share step by step, then the cap goes away
    for (let k = 0; k < 20; k++) { while (nr.length) nr.shift()(); while (ir.length) ir.shift()(); await sleep(1); }
    await sleep(5);
    per = 20;
    await tick(30);
    assert.equal(r.limiter.lowCap, null);
    assert.ok(r.s.decisions().some((d) => d.rule === 'concurrency.lowcap' && /no cap/.test(d.action)));
    const all = Promise.all([...normal, inter, ...bgJobs]);
    for (let k = 0; k < 200; k++) { for (const q of [bg, nr, ir]) while (q.length) q.shift()(); await sleep(2); }
    await all;
  } finally { r.close(); }
});

/** A rig with a learned table (best per-request rate 20 tokens/s at 16: the target is 10) and a tick that moves the server's counters. */
function lowcapRig(name) {
  const home = tmp(name);
  fs.mkdirSync(path.join(home, 'control'), { recursive: true });
  const at = Date.parse('2026-12-07T12:00:00Z');
  fs.writeFileSync(path.join(home, 'control', 'capacity.json'), JSON.stringify({ version: 1, fingerprint: null, modes: { alone: { levels: { 15: { agg: 255, per: 17, n: 20, at }, 16: { agg: 320, per: 20, n: 20, at } }, peak: null } } }));
  const r = rig({ home, config: { concurrency: { minLevel: 14, sampleTicks: 2, probeEveryMinutes: 1e6 } } });
  r.per = 20;
  Object.assign(r.m.metrics, { tokensPredictedTotal: 0, tokensPredictedSecondsTotal: 0 });
  r.tick = async (n) => { for (let i = 0; i < n; i++) { const busy = r.limiter.active; r.m.slots = { total: 16, busy }; r.m.metrics.tokensPredictedSecondsTotal += busy * 15; r.m.metrics.tokensPredictedTotal += r.per * busy * 15; await r.ticks(1); } };
  // requests that end at once and report their own decode speed (llama.cpp timings: tokens generated, ms generating)
  r.ended = (k, tokensPerSec, cls = 1) => Promise.all(Array.from({ length: k }, () => r.limiter.schedule(async () => ({ done: true, gen: { n: tokensPerSec * 10, ms: 10_000 } }), null, cls)));
  r.held = (k, cls, q) => Array.from({ length: k }, () => r.limiter.schedule(() => new Promise((ok) => q.push(ok)), null, cls));
  r.drain = async (queues, all) => { for (let k = 0; k < 300; k++) { for (const q of queues) while (q.length) q.shift()(); await sleep(2); } await all; };
  return r;
}

test('concurrency.lowcap: one higher-priority request at its target speed leaves no slot idle while low work waits', async () => {
  const r = lowcapRig('sched-low-one');
  try {
    await r.ended(3, 14); // higher-priority answers measured at 14 tokens/s per request (target 10)
    const bg = [], bgJobs = r.held(30, 2, bg);
    const hi = [], high = r.held(1, 1, hi);
    await sleep(5);
    // the state seen live: low work capped at 9 while one higher-priority request runs; the server's mixed rate (6) is below the target
    r.per = 6;
    r.limiter.setLowCap(9, 60);
    for (let k = 0; k < 7; k++) bg.shift()(); // seven low requests end: the cap holds them back, six slots idle
    await sleep(5);
    assert.equal(r.limiter.active, 10);
    await r.tick(6);
    assert.equal(r.limiter.lowCap, 15, 'every slot the one higher-priority request does not need');
    await sleep(5);
    assert.equal(r.limiter.active, 16, 'no idle slot while low work waits');
    assert.equal(r.limiter.activeBelow(60), 15);
    const d = r.s.decisions().filter((x) => x.rule === 'concurrency.lowcap').at(-1);
    assert.equal(d.action, 'cap work below 60 at 15 slots (was 9)');
    assert.match(d.reason, /speed 14 tokens\/s per request >= target 10 .*3 requests of priority >= 60 ended in .*1 such requests running or queued/);
    assert.ok(!r.s.decisions().some((x) => x.rule === 'concurrency.lowcap' && /\(was 9\)/.test(x.action) && /< target/.test(x.reason)), 'never shrunk on the mixed server rate');
    // the higher-priority request ends: the cap goes away
    hi.shift()();
    await sleep(5);
    await r.tick(4);
    assert.equal(r.limiter.lowCap, null);
    await r.drain([bg, hi], Promise.all([...bgJobs, ...high]));
  } finally { r.close(); }
});

test('concurrency.lowcap: eight slow higher-priority requests cap the low work step by step, and it grows back when they recover', async () => {
  const r = lowcapRig('sched-low-eight');
  try {
    await r.ended(3, 6); // higher-priority answers measured at 6 tokens/s per request (< target 10)
    const bg = [], bgJobs = r.held(30, 2, bg);
    await sleep(5);
    await r.tick(4);
    assert.equal(r.limiter.lowCap, null, 'no cap without higher-priority work waiting or running');
    const hi = [], high = r.held(8, 1, hi);
    r.per = 20; // the server's rate looks fine: the measured speed of the higher-priority requests decides
    await r.tick(2); // one window
    assert.equal(r.limiter.lowCap, 14);
    assert.match(r.s.decisions().find((x) => x.rule === 'concurrency.lowcap').reason, /speed 6 tokens\/s per request < target 10 .*3 requests of priority >= 60 ended/);
    for (let k = 0; k < 10; k++) bg.shift()();
    await sleep(5);
    assert.equal(r.limiter.activeAtLeast(60), 8);
    for (let k = 0; k < 2; k++) r.limiter.recordGen(60, 'hi', { n: 60, ms: 10_000 }); // two more answers at 6 tokens/s (every slot is busy)
    await r.tick(4);
    assert.equal(r.limiter.lowCap, 4, 'step by step below the 8 low requests running: 6, then 4');
    for (let k = 0; k < 4; k++) bg.shift()(); // running requests are never cancelled: they end on their own
    await sleep(5);
    assert.equal(r.limiter.activeBelow(60), 4);
    assert.ok(r.limiter.active < 16, 'slots are kept free while the higher-priority work is slow');
    assert.ok(r.limiter.activeBelow(60) <= r.limiter.lowCap);
    // the higher-priority requests recover: the low work takes every slot they do not need
    for (let k = 0; k < 10; k++) r.limiter.recordGen(60, 'hi', { n: 200, ms: 10_000 }); // the window holds all the answers of the test (real time): 2300 tokens in 150 s, 15.3 tokens/s
    await r.tick(2);
    await sleep(5);
    assert.equal(r.limiter.lowCap, 8, `16 - 8 higher-priority requests: ${r.limiter.lowCap}`);
    assert.equal(r.limiter.active, 16);
    await r.drain([bg, hi], Promise.all([...bgJobs, ...high]));
  } finally { r.close(); }
});

test('concurrency: memory low still lowers first; no generation counted means no sample and no decision', async () => {
  const r = rig();
  try {
    Object.assign(r.m.metrics, { tokensPredictedTotal: 1000, tokensPredictedSecondsTotal: 100, predictedTokensPerSecond: 0 });
    r.m.slots = { total: 16, busy: 12 };
    await r.ticks(40); // busy slots, counters do not move (no request ended): nothing is learned
    assert.equal(capRules(r).length, 0);
    assert.deepEqual(r.s.status().capacity.modes, {});
    r.m.memAvailableGiB = 18; // below lowGiB (20)
    await r.ticks(4);
    assert.equal(r.limiter.maxConcurrent, 14);
    assert.match(r.s.decisions().find((d) => d.rule === 'concurrency').reason, /MemAvailable 18 GiB < 20 GiB/);
  } finally { r.close(); }
});

test('concurrency: a momentary speed gauge of 0 with no generation counted changes nothing', async () => {
  const r = rig();
  try {
    r.m.slots = { total: 16, busy: 9 }; r.m.metrics.predictedTokensPerSecond = 0;
    await r.ticks(6);
    assert.equal(r.limiter.maxConcurrent, 16);
    assert.equal(r.s.decisions().filter((d) => d.rule === 'concurrency').length, 0);
  } finally { r.close(); }
});

test('admit.disk and admit.shared: no start below the disk threshold or the memory margin', async () => {
  const r = rig();
  try {
    r.m.diskFreeGiB = 10;
    const j = r.s.submit({ name: 'needs-room', mode: 'shared', memGiB: 30, command: 'true', cwd: r.home });
    await r.ticks(1);
    assert.equal(r.s.get(j.id).state, 'queued'); assert.match(r.s.get(j.id).why, /disk free 10 GiB < 30 GiB/);
    r.m.diskFreeGiB = 500; r.m.memAvailableGiB = 40;
    await r.ticks(1);
    assert.match(r.s.get(j.id).why, /MemAvailable 40 GiB - need 30 GiB < margin 16 GiB/);
    r.m.memAvailableGiB = 50;
    await r.ticks(1);
    await r.waitState(j.id, ['done']);
    assert.deepEqual(r.rules().filter((x) => x.startsWith('admit')), ['admit.disk', 'admit.shared', 'admit.shared']);
  } finally { r.close(); }
});

test('window.outranks and window.idle: an exclusive step opens a GPU window by rule, never beside a foreign GPU lock holder', async () => {
  const r = rig({ config: { window: { idleMinutes: 2, retryAfterMs: 60_000 } } });
  try {
    const judge = r.control.create({ purpose: 'sop:judge', priority: 'normal', upstreams: ['qwen'] });
    const train = r.s.submit({ name: 'train', priority: 'normal', mode: 'exclusive', command: 'echo "step 5/5"', cwd: r.home, progress: 'step (\\d+)/(\\d+)' });
    await r.ticks(1);
    assert.equal(r.win.opened.length, 0);
    assert.match(r.s.get(train.id).why, /not outranked/);
    r.control.finish(judge.id); r.m.slots.busy = 0;
    await r.ticks(1);
    assert.equal(r.win.opened.length, 1, 'no pending LLM work: the job outranks it');
    await r.waitState(train.id, ['done']);
    assert.ok(r.rules().includes('window.outranks'));
    // idle: a live interactive LLM job is not outranked, but it has sent nothing for idleMinutes
    const live = r.control.create({ purpose: 'sop:checks', priority: 'interactive', upstreams: ['qwen'] });
    r.m.slots.busy = 3;
    const t2 = r.s.submit({ name: 'train2', priority: 'background', mode: 'exclusive', command: 'true', cwd: r.home });
    await r.ticks(10);
    assert.equal(r.win.opened.length, 1, 'the server is busy: not idle');
    r.m.slots.busy = 0;
    await r.ticks(5);
    assert.equal(r.win.opened.length, 1, 'idle for one minute only');
    await r.ticks(5);
    assert.equal(r.win.opened.length, 2);
    assert.ok(r.rules().includes('window.idle'));
    await r.waitState(t2.id, ['done']);
    r.control.finish(live.id);
    const r2 = rig({ holders: [{ pid: 1, line: '1 python train-other.py' }] });
    const t3 = r2.s.submit({ name: 'train3', priority: 'interactive', mode: 'exclusive', command: 'true', cwd: r2.home });
    await r2.ticks(1);
    assert.equal(r2.win.opened.length, 0); assert.match(r2.s.get(t3.id).why, /holds the GPU lock/);
    r2.close();
  } finally { r.close(); }
});

test('priority: numbers decide window.outranks; a runtime change is logged and used at the next tick; aging stays below the next band', async () => {
  const r = rig({ config: { window: { idleMinutes: 1e6 } } });
  try {
    const judge = r.control.create({ purpose: 'sop:judge', priority: 60, upstreams: ['qwen'] });
    const train = r.s.submit({ name: 'train', priority: 60, mode: 'exclusive', command: 'true', cwd: r.home });
    await r.ticks(1);
    assert.equal(r.win.opened.length, 0, 'equal priority does not outrank');
    assert.match(r.s.get(train.id).why, /60 \(normal\)/);
    // Aging: hours of waiting raise 60 at most to 79; that is above 60, so it would win. Here a background job ages to 39 at most.
    const bg = r.s.submit({ name: 'bg', priority: 'background', mode: 'exclusive', command: 'true', cwd: r.home });
    r.s.cancel(train.id);
    await r.ticks(4 * 60 * 4); // four hours
    assert.equal(r.win.opened.length, 0, 'aged background (39) never outranks normal LLM work (60)');
    assert.equal(r.s.status().queue.find((q) => q.id === bg.id).priority, 39);
    r.s.setPriority(bg.id, 'high', { by: 'coordinator' });
    assert.deepEqual(r.s.get(bg.id).priorityLog.map((e) => [e.from, e.to, e.by]), [[20, 80, 'coordinator']]);
    await r.ticks(1);
    assert.equal(r.win.opened.length, 1, 'the next tick uses the new priority');
    assert.ok(r.rules().includes('priority'));
    await r.waitState(bg.id, ['done']);
    const ev = fs.readFileSync(path.join(r.home, 'control', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(ev.some((e) => e.type === 'priority' && e.id === bg.id && e.to === 80));
    assert.ok(ev.some((e) => e.type === 'gpu-job' && e.id === bg.id && e.state === 'done'));
    r.control.finish(judge.id);
  } finally { r.close(); }
});

test('window: busy server slots of direct clients count as normal (60) work; a lower training waits, a higher one opens', async () => {
  const r = rig({ config: { window: { idleMinutes: 1e6 } } });
  try {
    r.m.slots.busy = 5; // clients that do not go through the proxy
    const low = r.s.submit({ name: 'train-low', priority: 50, mode: 'exclusive', command: 'true', cwd: r.home });
    await r.ticks(2);
    assert.equal(r.win.opened.length, 0);
    assert.match(r.s.get(low.id).why, /60 \(normal\)/);
    r.s.setPriority(low.id, 70, { by: 'test' });
    await r.ticks(1);
    assert.equal(r.win.opened.length, 1);
    await r.waitState(low.id, ['done']);
  } finally { r.close(); }
});

test('qwen.parallel: the slot count for the next start rises after much deferral and falls after a memory ladder', async () => {
  const r = rig({ config: { qwen: { maxParallel: 24 } } });
  try {
    r.m.metrics.requestsDeferred = 3;
    await r.ticks(20);
    const d = r.s.decisions().find((x) => x.rule === 'qwen.parallel');
    assert.match(d.action, /next start with 20 slots \(now 16\)/);
    assert.equal(r.s.status().state.parallelTarget, 20);
    r.m.memAvailableGiB = 10; await r.ticks(1); r.m.memAvailableGiB = 80;
    await r.ticks(1);
    assert.equal(r.s.status().state.parallelTarget, 16, 'one step down after a memory ladder');
  } finally { r.close(); }
});

test('recover: a step that still runs after a restart is adopted; one that ended is settled from its exit file', async () => {
  const r = rig();
  try {
    const j = r.s.submit({ name: 'long', mode: 'shared', memGiB: 1, command: 'sleep 2; echo "step 3/3"', cwd: r.home, progress: 'step (\\d+)/(\\d+)' });
    await r.ticks(1);
    assert.equal(r.s.get(j.id).state, 'running');
    r.s.stop();
    const again = createGpuScheduler({ config: { tickMs: 1e9 }, home: r.home, control: r.control, limiter: () => r.limiter, gpuWindow: r.win, launcher: ['true'], now: () => r.clock.t,
      sense: async () => ({ t: r.clock.t, ...r.m }), lockHoldersImpl: () => [] });
    again.recover();
    assert.match(again.decisions().at(-1).action, /adopted/);
    for (let k = 0; k < 100 && again.get(j.id).state === 'running'; k++) { await sleep(50); await again.tick(); }
    assert.equal(again.get(j.id).state, 'done');
    assert.equal(again.get(j.id).runs[0].progress, 'step 3/3');
  } finally { r.close(); }
});

test('job kinds and workflows: declared in Markdown, parameters checked and quoted, decisions kept as rules', () => {
  const dir = tmp('kinds');
  try {
    const kind = '# brainvss-train\n\nTrains a brainVSS model.\n\n## parameters\n\n```json\n{"run": {"type": "name"}, "snapshot": {"type": "name", "default": "fcf47577"}}\n```\n\n## command\n\n```bash\nSNAPC=${snapshot} bash train-${run}.sh\n```\n\n## resources\n\n```json\n{"mode": "exclusive", "memGiB": 70, "progress": "^step (\\\\d+)/(\\\\d+)", "progressFile": "runs/${run}.log", "stallTimeoutMs": 1800000, "launcher": false, "cwd": "/srv"}\n```\n\n## outputs\n\n```json\n["runs/${run}/model.pt"]\n```\n\n## checks\n\n```json\n[{"type": "nonempty", "path": "runs/${run}/model.pt"}]\n```\n';
    fs.writeFileSync(path.join(dir, 'brainvss-train.md'), kind);
    const k = parseKind(kind);
    const st = instantiate(k, { run: 'c25' });
    assert.equal(st.command, "SNAPC='fcf47577' bash train-'c25'.sh");
    assert.equal(st.progressFile, 'runs/c25.log'); assert.equal(st.launcher, false); assert.deepEqual(st.checks, [{ type: 'nonempty', path: 'runs/c25/model.pt' }]);
    assert.throws(() => instantiate(k, { run: 'c25; rm -rf /' }), /must be a name/);
    assert.throws(() => instantiate(k, { other: 1, run: 'x' }), /unknown parameter/);
    assert.equal(shellQuote("it's"), `'it'\\''s'`);
    fs.writeFileSync(path.join(dir, 'wf.md'), '# evaluate\n\n## parameters\n\n```json\n{"run": {"type": "name"}}\n```\n\n## step train\n\n```json\n{"kind": "brainvss-train", "params": {"run": "${run}"}}\n```\n\n## step decide\n\n```json\n{"decision": {"values": {"a": "r.json#a"}, "rule": "a > 1"}}\n```\n');
    const w = loadWorkflow(path.join(dir, 'wf.md'), { run: 'c26' }, { kindsDir: dir });
    assert.deepEqual(w.steps.map((s) => [s.name, s.mode]), [['train', 'exclusive'], ['decide', 'decision']]);
    assert.equal(w.steps[0].command, "SNAPC='fcf47577' bash train-'c26'.sh");
    assert.throws(() => parseKind('# x\n\n## command\n\n```bash\nrun ${nope}\n```\n'), /not a parameter/);
    fs.writeFileSync(path.join(dir, 'r.json'), '{"a": 2}');
    assert.equal(evaluateDecision({ values: { a: 'r.json#a' }, rule: 'a > 1' }, dir).take, true);
    assert.equal(evaluateDecision({ values: { a: 'none.json#a' }, rule: 'a > 1' }, dir).take, false);
    // A constant of the workflow (a threshold parameter) is a number value.
    assert.equal(evaluateDecision({ values: { a: 'r.json#a', gain: '0.5' }, rule: 'a >= 1 + gain' }, dir).take, true);
    assert.equal(evaluateDecision({ values: { a: 'r.json#a', gain: 1.5 }, rule: 'a >= 1 + gain' }, dir).take, false);
    // Resources may take parameters: a generic CPU kind gets its memory need and stall time from the workflow.
    const cpu = parseKind('# cpu-command\n\n## parameters\n\n```json\n{"command": {"type": "text"}, "memGiB": {"type": "number", "default": 8}, "stallMinutes": {"type": "int", "default": 120}}\n```\n\n## command\n\n```bash\nbash -ec ${command}\n```\n\n## resources\n\n```json\n{"mode": "cpu", "memGiB": "${memGiB}", "stallMinutes": "${stallMinutes}", "cwd": "/srv"}\n```\n');
    const c1 = instantiate(cpu, { command: 'echo hi', memGiB: 24 });
    assert.equal(c1.memGiB, 24); assert.equal(c1.stallTimeoutMs, 120 * 60_000); assert.equal(c1.command, "bash -ec 'echo hi'");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('concurrency.calibrate: a big queue and an empty table: levels 16, 12, 8 are held and measured, then the best is kept', async () => {
  const r = rig({ maxConcurrent: 16, config: { concurrency: { probeEveryMinutes: 1e6, calibrate: { minQueued: 20 } } } });
  // output peaks at 12: 16 -> 240, 12 -> 300, 8 -> 200 tokens/s
  const curve = (L) => ({ 16: 240, 12: 300, 8: 200 })[L] ?? 20 * L;
  r.m.metrics.promptTokensTotal = 0;
  const sim = simulate(r, curve);
  try {
    for (let i = 0; i < 60; i++) { r.m.metrics.promptTokensTotal += 1700 * 15; await sim.ticks(1); }
    const acts = capRules(r).filter((d) => d.rule === 'concurrency.calibrate').map((d) => d.action);
    assert.deepEqual(acts.slice(0, 1), ['start: levels 16, 12, 8, 2 min each']);
    assert.ok(acts.includes('measured level 16') && acts.includes('measured level 12') && acts.includes('measured level 8'), acts.join(', '));
    assert.ok(acts.includes('done: level 12'), acts.join(', '));
    assert.equal(capRules(r).find((d) => d.action === 'done: level 12').level, 12);
    const cap = r.s.status().capacity;
    assert.equal(cap.modes.alone.best.level, 12);
    assert.equal(cap.modes.alone.calibrations.at(-1).chosen, 12);
    assert.equal(cap.modes.alone.calibrations.at(-1).results[0].promptPerSec, 1700);
    assert.equal(cap.modes.alone.levels.filter((e) => e.known).length, 3, 'each measured level is known');
    assert.match(capRules(r).find((d) => d.action === 'measured level 12').reason, /300 output tokens\/s/);
    // not again: the table now knows enough levels
    await sim.ticks(40);
    assert.equal(capRules(r).filter((d) => d.action.startsWith('start:')).length, 1);
    await sim.end();
  } finally { r.close(); }
});

test('concurrency.calibrate: urgent work waiting while a lower level is held ends it and restores the level; a small queue never starts it', async () => {
  const r = rig({ maxConcurrent: 16, config: { concurrency: { probeEveryMinutes: 1e6, calibrate: { minQueued: 20 } } } });
  const sim = simulate(r, (L) => 20 * L);
  try {
    for (let i = 0; i < 30 && r.limiter.maxConcurrent !== 12; i++) await sim.ticks(1); // level 16 measured, now at 12
    assert.equal(r.limiter.maxConcurrent, 12);
    r.limiter.schedule(() => new Promise(() => {}), { level: 90 }, 0).catch(() => {});
    r.limiter.policy = { levelOf: (j) => j.meta?.level ?? 20, aged: (l) => l, cap: (l, max) => max, isBackground: () => false };
    await sim.ticks(1);
    const last = capRules(r).filter((d) => d.rule === 'concurrency.calibrate').map((d) => d.action);
    assert.ok(last.includes('abandoned') && last.includes('back to 16'), last.join(', '));
    assert.equal(r.limiter.maxConcurrent, 16);
    await sim.end();
  } finally { r.close(); }
  const r2 = rig({ maxConcurrent: 16, config: { concurrency: { probeEveryMinutes: 1e6, calibrate: { minQueued: 100 } } } });
  const sim2 = simulate(r2, (L) => 20 * L);
  try { await sim2.ticks(30); assert.ok(!capRules(r2).some((d) => d.rule === 'concurrency.calibrate')); await sim2.end(); } finally { r2.close(); }
});

test('exclusive admission checks fresh resources after draining and retries without spawning', async () => {
  for (const sample of [{ memAvailableGiB: 55 }, { memAvailableGiB: null }, { diskFreeGiB: 29 }, { diskFreeGiB: null }]) {
    const r = rig({ config: { window: { retryAfterMs: 30_000 } } });
    try {
      r.m.slots.busy = 0;
      const open = r.win.open.bind(r.win);
      r.win.open = (options) => { Object.assign(r.m, sample); return open(options); };
      const job = r.s.submit({ name: 'need-space', mode: 'exclusive', memGiB: 40, command: 'touch launched', cwd: r.home });
      await r.ticks();
      await r.win.wait();
      assert.equal(job.state, 'queued');
      assert.equal(job.runs[0], null);
      assert.equal(fs.existsSync(path.join(r.home, 'launched')), false);
      assert.ok(r.rules().includes('admit.exclusive'));
      Object.assign(r.m, { memAvailableGiB: 56, diskFreeGiB: 30 });
      r.win.open = open;
      await r.ticks();
      assert.equal(r.win.opened.length, 1);
      await r.ticks();
      await r.win.wait();
      assert.equal(job.state, 'done');
      assert.equal(job.runs[0].memBaseGiB, 56);
    } finally { r.close(); }
  }
});

test('exclusive drain tolerates another tick and a cancellation prevents launch', async () => {
  const r = rig();
  try {
    r.m.slots.busy = 0;
    let launch;
    r.win.open = (o) => { r.win.isOpen = true; launch = o.runFn; return { id: 'pending' }; };
    const j = r.s.submit({ name: 'cancel-before-start', mode: 'exclusive', command: 'touch launched', cwd: r.home });
    await r.ticks(2);
    assert.equal(j.state, 'running');
    r.s.cancel(j.id);
    await launch({ record() {} });
    assert.equal(j.state, 'cancelled');
    assert.equal(j.runs[0], null);
  } finally { r.close(); }
});

test('one memory reading cannot admit two full-size jobs or a shared and exclusive pair', async () => {
  const r = rig();
  try {
    const opts = { mode: 'shared', memGiB: 40, command: 'sleep 0.1', cwd: r.home };
    const first = r.s.submit({ ...opts, name: 'first', priority: 90 });
    const second = r.s.submit({ ...opts, name: 'second', priority: 80 });
    const third = r.s.submit({ ...opts, name: 'third', mode: 'exclusive' });
    await r.ticks();
    assert.equal(first.state, 'running');
    assert.equal(second.state, 'queued');
    assert.equal(third.state, 'queued');
    assert.match(third.why, /shared/);
    r.s.cancel(second.id);
    r.s.cancel(third.id);
    await r.waitState(first.id, ['done']);
  } finally { r.close(); }
});

test('a truncated exit file after restart cannot make a step successful', () => {
  const r = rig();
  try {
    const j = r.s.submit({ name: 'crash', mode: 'cpu', command: 'true', cwd: r.home });
    const exitFile = path.join(r.home, 'crash.exit');
    fs.writeFileSync(exitFile, '');
    j.state = 'running';
    j.runs[0] = { exitFile };
    r.s.recover();
    assert.equal(j.state, 'failed');
  } finally { r.close(); }
});
