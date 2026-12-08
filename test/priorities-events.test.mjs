// The priorities file (classes, purposes, kinds, workflow weights and deadlines), the events log and the wait long poll.
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPriorities, parsePriorities, levelOf, bandOf } from '../lib/priorities.mjs';
import { Limiter } from '../lib/limiter.mjs';
import { createControl } from '../lib/control.mjs';
import { createControlRoutes, WAIT_CODES } from '../lib/control-routes.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = (name) => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pworker-${name}-`));
const FILE = (extra = {}) => `# Priorities\n\nText.\n\n\`\`\`json\n${JSON.stringify({
  purposes: { 'sop:check*': 'interactive', 'sop:syntax-judge*': 60, 'sop:label*': 'background' }, kinds: { 'brainvss-train': 50 },
  workflows: { 'evaluate-c25': { priority: 65 }, late: { deadline: '2026-12-07T10:00:00Z' } }, aging: { everyMinutes: 10, step: 1 }, backgroundBelow: 40,
  slots: [{ min: 80, share: 1 }, { min: 40, share: 0.75 }, { min: 1, share: 'free' }], urgentHours: 6, ...extra }, null, 2)}\n\`\`\`\n`;

test('priorities: numbers and class names, the file before what work declares, a runtime change before the file (P1)', () => {
  const dir = tmp('prio'), file = path.join(dir, 'priorities.md');
  fs.writeFileSync(file, FILE());
  const p = createPriorities({ file });
  assert.equal(levelOf('high'), 80); assert.equal(levelOf(65), 65); assert.equal(levelOf('65'), 65); assert.equal(levelOf(0), null); assert.equal(levelOf('urgent'), null);
  assert.equal(bandOf(65), 'normal'); assert.equal(bandOf(39), 'background'); assert.equal(bandOf(100), 'interactive');
  assert.deepEqual(p.base({ purpose: 'sop:check-status' }), { level: 100, source: 'purpose sop:check-status' });
  assert.equal(p.base({ purpose: 'sop:syntax-judge:c24', declared: 'background' }).level, 60);
  assert.equal(p.base({ kind: 'brainvss-train' }).level, 50);
  assert.equal(p.base({ workflow: 'evaluate-c25', kind: 'brainvss-train' }).level, 65);
  assert.equal(p.base({ purpose: 'other', declared: 'low' }).level, 40);
  assert.deepEqual(p.base({ purpose: 'other' }), { level: 60, source: 'default' });
  assert.deepEqual(p.base({ override: 90, purpose: 'sop:label-gen' }), { level: 90, source: 'runtime change' });
  assert.ok(p.isBackground(20) && p.isBackground(39) && !p.isBackground(40));
  assert.equal(p.legacyClass(100), 0); assert.equal(p.legacyClass(65), 1); assert.equal(p.legacyClass(20), 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('priorities: deadline +20 (P2), aging capped below the next band (P3), order (P4), slot caps (P5), broken edits', () => {
  const dir = tmp('prio'), file = path.join(dir, 'priorities.md');
  fs.writeFileSync(file, FILE());
  const p = createPriorities({ file });
  const now = Date.parse('2026-12-07T06:00:00Z'), min = 60_000;
  const late = p.effective({ kind: 'brainvss-train', workflow: 'late' }, { now });
  assert.equal(late.level, 70); assert.equal(late.urgent, true);
  assert.equal(p.aged(20, 9 * min), 20);
  assert.equal(p.aged(20, 50 * min), 25);
  assert.equal(p.aged(20, 10_000 * min), 39, 'background never ages into the low band');
  assert.equal(p.aged(65, 10_000 * min), 79);
  assert.equal(p.aged(100, 10_000 * min), 100);
  const a = { level: 60, waitedMs: 5 * min }, b = { level: 60, waitedMs: 20 * min }, c = { level: 65, waitedMs: 0 };
  assert.deepEqual([a, b, c].sort(p.compare), [c, b, a]);
  // 16 slots, reserve 1: >= 80 may take all, 40..79 up to 12, below 40 never more than 12 either.
  assert.equal(p.slotCap(100, 16, 1), 16); assert.equal(p.slotCap(80, 16, 1), 16); assert.equal(p.slotCap(65, 16, 1), 12);
  assert.equal(p.slotCap(40, 16, 1), 12); assert.equal(p.slotCap(20, 16, 1), 12);
  // Default rules (no file): everything at or above 40 takes all slots, background all but the reserve.
  const d = createPriorities();
  assert.equal(d.slotCap(60, 16, 1), 16); assert.equal(d.slotCap(20, 16, 1), 15);
  // A broken edit keeps the last good declaration and reports it; a correct edit is read again.
  fs.writeFileSync(file, '```json\n{"purposes": [}\n```\n'); fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.equal(p.base({ purpose: 'sop:check' }).level, 100);
  assert.ok(p.error());
  fs.writeFileSync(file, FILE({ purposes: { 'sop:check*': 70 } })); fs.utimesSync(file, new Date(), new Date(Date.now() + 10000));
  assert.equal(p.base({ purpose: 'sop:check' }).level, 70);
  assert.equal(p.error(), null);
  assert.throws(() => parsePriorities('no block'), /exactly one json block/);
  assert.throws(() => parsePriorities('```json\n{"purposes": {"a": "urgent"}}\n```'), /no valid priority/);
  assert.throws(() => parsePriorities('```json\n{"purposes": {"a": 101}}\n```'), /no valid priority/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('limiter: numeric priorities order the queue, a runtime change re-ranks queued requests, caps by priority (P4, P5)', async () => {
  const dir = tmp('prio'), file = path.join(dir, 'priorities.md');
  fs.writeFileSync(file, FILE({ aging: { everyMinutes: 0, step: 0 } }));
  const p = createPriorities({ file });
  const live = new Map();
  const l = new Limiter({ maxConcurrent: 4, backgroundReserve: 1 });
  l.policy = { levelOf: (j) => live.get(j.meta?.job) ?? j.meta?.level, aged: p.aged, cap: p.slotCap, isBackground: p.isBackground };
  const started = [], releases = [];
  const job = (name, level, id = null) => l.schedule(() => { started.push(name); return new Promise((r) => releases.push(r)); }, { level, job: id }, 1);
  // Four slots: priority 65 may fill 3 (0.75), so the fourth waits; 100 may take it.
  const runs = [job('n1', 65), job('n2', 65), job('n3', 65), job('n4', 65)];
  await sleep(10);
  assert.deepEqual(started, ['n1', 'n2', 'n3'], 'priority 65 takes at most 3 of 4 slots');
  // the status names the rule that holds the head of the queue (a free slot is kept for priority >= 80)
  assert.deepEqual({ ...l.headWait(), reason: undefined }, { level: 65, cap: 3, rule: 'P5', reason: undefined });
  assert.match(l.headWait().reason, /priority 65 may use 3 of 4 slots \(priorities rule P5/);
  runs.push(job('i1', 100));
  await sleep(10);
  assert.deepEqual(started.slice(3), ['i1'], 'interactive takes the slot kept free');
  // Queued: n4 (65) then g1 (20) then j1 (30, a job); raising j1 to 90 at runtime puts it first.
  live.set('job-1', 30);
  runs.push(job('g1', 20), job('j1', null, 'job-1'));
  live.set('job-1', 90);
  releases.shift()();
  await sleep(10);
  assert.equal(started[4], 'j1', 'the runtime change re-ranked the queued request');
  while (releases.length) { releases.shift()(); await sleep(5); }
  await sleep(10); while (releases.length) { releases.shift()(); await sleep(5); }
  await Promise.all(runs);
  assert.deepEqual(started.slice(5), ['n4', 'g1']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('control: the file and runtime changes set a job\'s priority (logged); job ends go to the events log; wait answers', async () => {
  const home = tmp('events'), file = path.join(home, 'priorities.md');
  fs.writeFileSync(file, FILE());
  const priorities = createPriorities({ file });
  const control = createControl({ home, limiters: () => ({}), priorities });
  const judge = control.create({ name: 'judge-c24', purpose: 'sop:syntax-judge' });
  const gen = control.create({ name: 'labels', purpose: 'sop:label-gen' });
  assert.equal(control.levelOf(judge.id), 60); assert.equal(control.priorityOf(judge.id), 1);
  assert.equal(control.levelOf(gen.id), 20); assert.equal(control.priorityOf(gen.id), 2);
  const tuned = control.create({ name: 'tuned', purpose: 'other', priority: 65 });
  assert.equal(control.levelOf(tuned.id), 65);
  assert.throws(() => control.create({ name: 'bad', purpose: 'other', priority: 'urgent' }), /1\.\.100/);
  control.setPriority(gen.id, 'high', { by: 'test' });
  assert.equal(control.levelOf(gen.id), 80, 'a runtime change wins over the file');
  assert.deepEqual(control.get(gen.id).priorityLog.map((e) => [e.from, e.to, e.by]), [[20, 80, 'test']]);
  control.finish(judge.id, {}); control.cancel(gen.id); control.flush();
  const routes = createControlRoutes({ control, workflows: { resultsOf: () => [] }, gpuWindow: null, hostOps: null, core: null, priorities, home });
  const call = async (url, { method = 'GET', json = null } = {}) => {
    let status = 0, body = '';
    const sendJson = (_res, s, v) => { status = s; body = JSON.stringify(v); };
    await routes({ method, url, headers: {} }, {}, new URL(url, 'http://x'), { sendJson, readJson: async () => json });
    return { status, json: JSON.parse(body) };
  };
  const ev = await call('/v1/control/events?since=2000-01-01T00:00:00Z');
  assert.deepEqual(ev.json.data.filter((e) => e.type === 'priority').map((e) => [e.id, e.from, e.to, e.by]), [[gen.id, 20, 80, 'test']]);
  const ended = ev.json.data.filter((e) => ['completed', 'cancelled'].includes(e.state)).map((e) => [e.id, e.state]);
  assert.deepEqual(ended, [[judge.id, 'completed'], [gen.id, 'cancelled']]);
  assert.equal((await call(`/v1/control/events?since=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}`)).json.data.length, 0);
  const w1 = await call(`/v1/control/wait/${judge.id}`);
  assert.equal(w1.json.ended, true); assert.equal(w1.json.code, WAIT_CODES.completed);
  assert.equal((await call(`/v1/control/wait/${gen.id}`)).json.code, WAIT_CODES.cancelled);
  const live = control.create({ name: 'still-running', purpose: 'sop:check' });
  const w3 = await call(`/v1/control/wait/${live.id}?seconds=1`);
  assert.equal(w3.json.ended, false); assert.equal(w3.json.code, null);
  assert.equal((await call('/v1/control/wait/job-000000000000')).status, 404);
  assert.equal((await call('/v1/control/priorities')).json.priorities.kinds['brainvss-train'], 50);
  const ch = await call(`/v1/control/priority/${live.id}`, { method: 'POST', json: { priority: 45, by: 'coordinator' } });
  assert.equal(ch.status, 200); assert.equal(ch.json.priority, 45); assert.equal(ch.json.log.at(-1).by, 'coordinator');
  assert.equal((await call(`/v1/control/priority/${live.id}`, { method: 'POST', json: { priority: 500 } })).status, 400);
  fs.rmSync(home, { recursive: true, force: true });
});

test('P5 keeps no idle lane on command-line clients (fillSlots, default for kind cli); other upstreams keep the cap', async () => {
  const { createCore } = await import('../lib/core.mjs');
  const dir = tmp('fill'), file = path.join(dir, 'priorities.md');
  fs.writeFileSync(file, FILE());
  const priorities = createPriorities({ file });
  const core = createCore({ config: { defaultUpstream: 'web', upstreams: { web: { baseUrl: 'http://127.0.0.1:9', limits: { maxConcurrent: 16 } },
    cl: { kind: 'cli', adapter: 'command', command: 'true', limits: { maxConcurrent: 4 } } }, policy: { allowedPurposes: ['*'] } }, env: {}, dataDir: dir, priorities });
  assert.equal(core.limiters.cl.policy.cap(60, 4, 0), 4, 'a cli upstream: all its lanes');
  assert.equal(core.limiters.web.policy.cap(60, 16, 1), priorities.slotCap(60, 16, 1), 'an LLM server keeps the P5 cap');
});
