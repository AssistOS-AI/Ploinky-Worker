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
function rig({ config = {}, holders = [] } = {}) {
  const home = tmp('sched');
  const control = createControl({ home });
  const limiter = new Limiter({ maxConcurrent: 16 });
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
  const s = createGpuScheduler({ config: { tickMs: 1e9, ...config }, home, control, limiter: () => limiter, gpuWindow: win, launcher: [launcher], now: () => clock.t,
    sense: async () => ({ t: clock.t, ...structuredClone(m) }), lockHoldersImpl: () => holders, kill: (pid, sig) => process.kill(pid, sig) });
  return { home, control, limiter, commands, clock, win, m, s, holders,
    rules: () => s.decisions().map((d) => d.rule),
    async ticks(n = 1, stepMs = 15_000) { for (let i = 0; i < n; i++) { clock.t += stepMs; await s.tick(); } },
    async waitState(id, states, ms = 8000) { const t0 = Date.now(); while (!states.includes(s.get(id).state)) { if (Date.now() - t0 > ms) throw new Error(`job ${id} stays ${s.get(id).state}`); await sleep(30); clock.t += 1000; await s.tick(); } },
    close: () => { s.stop(); fs.rmSync(home, { recursive: true, force: true }); } };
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

test('concurrency: lowered when generation is slow or memory low, raised when requests queue and all is fine, with a cooldown', async () => {
  const r = rig();
  try {
    // the speed comes from the counters between ticks (the momentary gauge may read 0 between decodes)
    let rate = 2;
    Object.assign(r.m.metrics, { tokensPredictedTotal: 0, tokensPredictedSecondsTotal: 0, predictedTokensPerSecond: 0 });
    const ticks = async (n) => { for (let i = 0; i < n; i++) { r.m.metrics.tokensPredictedSecondsTotal += 10; r.m.metrics.tokensPredictedTotal += rate * 10; await r.ticks(1); } };
    r.m.slots = { total: 16, busy: 10 };
    await ticks(4);
    assert.equal(r.limiter.maxConcurrent, 14);
    await ticks(1);
    assert.equal(r.limiter.maxConcurrent, 14, 'cooldown');
    rate = 12; r.m.slots.busy = 4;
    const release = []; const jobs = Array.from({ length: 16 }, () => r.limiter.schedule(() => new Promise((ok) => release.push(ok)), null, 1));
    await sleep(10);
    assert.ok(r.limiter.depth > 0);
    await ticks(4);
    assert.equal(r.limiter.maxConcurrent, 15);
    assert.deepEqual(r.s.decisions().filter((d) => d.rule === 'concurrency').map((d) => d.action), ['lower 16 -> 14', 'raise 14 -> 15']);
    r.m.memAvailableGiB = 18; // below lowGiB (20)
    await ticks(4);
    assert.equal(r.limiter.maxConcurrent, 13);
    for (;;) { if (!release.length) { await sleep(10); if (!release.length) break; } release.shift()(); }
    await Promise.all(jobs);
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
