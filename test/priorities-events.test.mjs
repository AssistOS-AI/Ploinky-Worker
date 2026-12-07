// The priorities file (classes, purposes, kinds, workflow weights and deadlines), the events log and the wait long poll.
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPriorities, parsePriorities } from '../lib/priorities.mjs';
import { createControl } from '../lib/control.mjs';
import { createControlRoutes, WAIT_CODES } from '../lib/control-routes.mjs';

const tmp = (name) => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pworker-${name}-`));
const FILE = (extra = {}) => `# Priorities\n\nText.\n\n\`\`\`json\n${JSON.stringify({ classes: ['interactive', 'judging', 'training', 'generation'], background: 'generation',
  purposes: { 'sop:check*': 'interactive', 'sop:syntax-judge*': 'judging', 'sop:label*': 'generation' }, kinds: { 'brainvss-train': 'training' },
  workflows: { 'evaluate-c25': { weight: 2 }, late: { deadline: '2026-12-07T10:00:00Z' } }, urgentHours: 6, ...extra }, null, 2)}\n\`\`\`\n`;

test('priorities: classes from purposes, kinds and declared names; limiter priorities keep the order', () => {
  const dir = tmp('prio'), file = path.join(dir, 'priorities.md');
  fs.writeFileSync(file, FILE());
  const p = createPriorities({ file });
  assert.equal(p.classOf({ purpose: 'sop:check-status' }), 0);
  assert.equal(p.classOf({ purpose: 'sop:syntax-judge:c24' }), 1);
  assert.equal(p.classOf({ kind: 'brainvss-train' }), 2);
  assert.equal(p.classOf({ purpose: 'sop:label-gen' }), 3);
  assert.equal(p.classOf({ purpose: 'other' }), null);
  assert.equal(p.classOf({ purpose: 'other', declared: 'background' }), 3);
  assert.equal(p.classOf({ purpose: 'other', declared: 'normal' }), 1);
  assert.equal(p.limiterPriority(0), 0);
  assert.ok(p.limiterPriority(1) < p.limiterPriority(2) && p.limiterPriority(2) < 2 && p.limiterPriority(3) >= 2);
  assert.ok(p.isBackground(3) && !p.isBackground(2));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('priorities: deadline moves a workflow up one class, weight then age order the rest; a broken edit keeps the last good file', () => {
  const dir = tmp('prio'), file = path.join(dir, 'priorities.md');
  fs.writeFileSync(file, FILE());
  const p = createPriorities({ file });
  const now = Date.parse('2026-12-07T06:00:00Z');
  const late = p.rank({ kind: 'brainvss-train', workflow: 'late', createdAt: '2026-12-07T05:00:00Z' }, now);
  assert.equal(late.cls, 1); assert.equal(late.urgent, true);
  const heavy = p.rank({ kind: 'brainvss-train', workflow: 'evaluate-c25', createdAt: '2026-12-07T05:30:00Z' }, now);
  const old = p.rank({ kind: 'brainvss-train', createdAt: '2026-12-07T01:00:00Z' }, now);
  const young = p.rank({ kind: 'brainvss-train', createdAt: '2026-12-07T04:00:00Z' }, now);
  assert.deepEqual([young, old, heavy, late].sort(p.compare), [late, heavy, old, young]);
  // A broken edit: the last good declaration stays and the error is reported.
  fs.writeFileSync(file, '```json\n{"classes": [}\n```\n'); fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.equal(p.classOf({ purpose: 'sop:check' }), 0);
  assert.ok(p.error());
  // A correct edit is read again.
  fs.writeFileSync(file, FILE({ purposes: { 'sop:check*': 'judging' } })); fs.utimesSync(file, new Date(), new Date(Date.now() + 10000));
  assert.equal(p.classOf({ purpose: 'sop:check' }), 1);
  assert.equal(p.error(), null);
  assert.throws(() => parsePriorities('no block'), /exactly one json block/);
  assert.throws(() => parsePriorities('```json\n{"purposes": {"a": "nope"}}\n```'), /unknown class/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('control: the priorities file sets the class of a job and its requests; job ends go to the events log', async () => {
  const home = tmp('events'), file = path.join(home, 'priorities.md');
  fs.writeFileSync(file, FILE());
  const priorities = createPriorities({ file });
  const control = createControl({ home, limiters: () => ({}), priorities });
  const judge = control.create({ name: 'judge-c24', purpose: 'sop:syntax-judge' });
  const gen = control.create({ name: 'labels', purpose: 'sop:label-gen' });
  assert.ok(control.priorityOf(judge.id) < 2 && control.priorityOf(judge.id) >= 1);
  assert.ok(control.priorityOf(gen.id) >= 2);
  control.finish(judge.id, {}); control.cancel(gen.id); control.flush();
  const routes = createControlRoutes({ control, workflows: { resultsOf: () => [] }, gpuWindow: null, hostOps: null, core: null, priorities, home });
  const call = async (url) => {
    let status = 0, body = '';
    const sendJson = (_res, s, v) => { status = s; body = JSON.stringify(v); };
    await routes({ method: 'GET', url, headers: {} }, {}, new URL(url, 'http://x'), { sendJson, readJson: async () => null });
    return { status, json: JSON.parse(body) };
  };
  const ev = await call('/v1/control/events?since=2000-01-01T00:00:00Z');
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
  assert.equal((await call('/v1/control/priorities')).json.priorities.classes[1], 'judging');
  fs.rmSync(home, { recursive: true, force: true });
});
