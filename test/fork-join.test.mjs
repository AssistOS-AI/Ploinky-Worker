import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pworker, reachableFrom, parseTaskSource } from '../lib/pworker/task.mjs';
import { createControl } from '../lib/control.mjs';
import { createWorkflowRunner } from '../lib/workflow-jobs.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) { const end = Date.now() + ms; while (!(await fn())) { if (Date.now() > end) throw new Error('timed out'); await sleep(10); } }

// The data of a request: a batched prompt ends with the JSON list [{id, input}]; a single prompt ends with the item itself.
const batchInputs = (o) => JSON.parse(o.prompt.slice(o.prompt.lastIndexOf('\n') + 1));
const lastLine = (o) => o.prompt.slice(o.prompt.lastIndexOf('\n') + 1);
const parse = (s) => { try { return JSON.parse(s); } catch { return s; } };

// The circuit example of docs/workflows.md: fork per wire, judge each wire (batched), repair only the wrong ones (batched), join, rebuild.
const circuitTask = () => ({
  begin: { tier: null, code: 'this.fork(this.circuit.wires.map((w) => ({ wire: w })), "judgeWire", { joinAt: "rebuild", with: { circuitName: this.circuit.name } });' },
  judgeWire: { tier: 'judge', batch: true, template: 'Judge whether the wire is well formed.\nAnswer JSON {"verdict": "ok" | "wrong", "reason": "..."}.\nINPUT DATA:\n${wire}',
    validate: 'if (!["ok", "wrong"].includes(result?.verdict)) return "verdict must be ok or wrong";',
    code: 'if (result.verdict === "ok") { this.end({ wire: this.wire, status: "ok" }); return; }\nthis.request = { wire: this.wire, fix: result.reason };\nthis.next("repairWire");' },
  repairWire: { tier: 'writer', batch: true, template: 'Repair the wire as the fix says. Answer with the wire only.\nINPUT DATA:\n${request}',
    code: 'this.end({ wire: String(result).trim(), status: "repaired", was: this.wire });' },
  rebuild: { tier: null, code: 'const wires = this.children.map((c, k) => (c.ok ? c.value.wire : this.circuit.wires[k]));\nconst failed = this.children.filter((c) => !c.ok).map((c) => c.error);\nthis.end({ name: this.circuit.name, wires, repaired: this.children.filter((c) => c.ok && c.value.status === "repaired").length, failed });' },
});

/** A mock model tier: the judge says "wrong" for wires containing "bad"; the writer replaces "bad" by "good". */
function mockClient({ hold = null } = {}) {
  const calls = [];
  const judge = (wire) => (String(wire).includes('bad') ? { verdict: 'wrong', reason: 'bad part' } : { verdict: 'ok', reason: '' });
  const repair = (request) => (typeof request === 'string' ? request.toUpperCase() : String(request.wire).replace('bad', 'good'));
  const answer = (tier, input) => (tier === 'judge' ? judge(input) : repair(input));
  const held = async (o) => { if (hold?.(o)) await new Promise((resolve) => { if (o.signal?.aborted) resolve(); o.signal?.addEventListener('abort', resolve, { once: true }); }); return o.signal?.aborted; };
  return {
    calls,
    json: async (o) => { calls.push({ tier: o.tier, repair: o.tier === 'writer' && !o.prompt.startsWith('Normalize'), size: o.batchSize ?? 1, inputs: batchInputs(o).map((r) => r.input) }); if (await held(o)) return { ok: false, cancelled: true, reason: 'cancelled' };
      return { ok: true, status: 200, json: { results: Object.fromEntries(batchInputs(o).map((r) => [r.id, answer(o.tier, r.input)])) } }; },
    chat: async (o) => { const input = parse(lastLine(o)); calls.push({ tier: o.tier, repair: o.tier === 'writer' && !o.prompt.startsWith('Normalize'), size: 1, inputs: [input] }); if (await held(o)) return { ok: false, cancelled: true, reason: 'cancelled' };
      const a = answer(o.tier, input); return { ok: true, status: 200, text: typeof a === 'string' ? a : JSON.stringify(a) }; },
  };
}
const config = (extra = {}) => ({ batching: { judge: { enabled: true, maxItems: 20 }, writer: { enabled: true, maxItems: 20 } }, ...extra });

test('fork/join: a row forks one child per wire, judges them in one batch, repairs only the wrong ones, joins in order and rebuilds', async () => {
  const client = mockClient();
  const w = new Pworker({ client, config: config() });
  w.enqueue(circuitTask(), { circuit: { name: 'c1', wires: ['a-b', 'b-bad', 'c-d', 'bad-e'] } });
  const [r] = await w.flush();
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.value, { name: 'c1', wires: ['a-b', 'b-good', 'c-d', 'good-e'], repaired: 2, failed: [] });
  assert.deepEqual(client.calls.map((c) => [c.tier, c.size]), [['judge', 4], ['writer', 2]], 'four wires judged in one call, only the two wrong ones repaired');
  assert.deepEqual(r.state.children.map((c) => c.value.status), ['ok', 'repaired', 'ok', 'repaired']);
  assert.equal(r.steps, 2, 'the parent ran two phases: the fork and the join');
  assert.equal(r.responses.length, 6, "the children's model calls are listed on the parent");
});

test('fork/join: a parent waiting at its fork counts only through its children, not through its join path, for the fill policy', async () => {
  // the join phase can lead back to the batched child phase (a later round), so before the fix the waiting parent held the
  // children's group until its maxWaitMs
  const task = circuitTask();
  task.repairWire = { ...task.repairWire, minFill: 20, maxWaitMs: 4000 };
  task.rebuild = { ...task.rebuild, code: 'if (this.again) { this.request = "x"; this.next("repairWire"); return; }\n' + task.rebuild.code };
  const client = mockClient();
  const w = new Pworker({ client, config: config() });
  w.enqueue(task, { circuit: { name: 'c1', wires: ['a-b', 'b-bad', 'c-d', 'bad-e'] } });
  const t0 = Date.now();
  const [r] = await w.flush();
  assert.equal(r.ok, true, r.error);
  assert.ok(Date.now() - t0 < 2000, `the repair group went out when only the children could reach it (${Date.now() - t0} ms)`);
  assert.deepEqual(client.calls.map((c) => [c.tier, c.size]), [['judge', 4], ['writer', 2]]);
});

test('fork/join: the circuit example of docs/workflows.md runs as written (an unjudged wire is listed, not fatal)', async () => {
  const doc = fs.readFileSync(new URL('../docs/workflows.md', import.meta.url), 'utf8');
  const block = doc.slice(doc.indexOf('#### Example: judge and repair each wire')).match(/`````markdown\n([\s\S]*?)`````/)[1];
  const task = parseTaskSource(block, '.md');
  const client = mockClient();
  const judge = client.json;
  // the judge cannot answer for the wire "x?" (an invalid verdict, also when asked alone)
  client.json = async (o) => { const r = await judge(o); if (o.tier === 'judge') for (const [k, v] of Object.entries(r.json.results)) if (batchInputs(o).find((x) => x.id === k).input === 'x?') r.json.results[k] = { verdict: 'maybe' }; return r; };
  const chat = client.chat;
  client.chat = async (o) => (o.tier === 'judge' && lastLine(o) === 'x?' ? { ok: true, status: 200, text: '{"verdict": "maybe"}' } : chat(o));
  const w = new Pworker({ client, config: config() });
  w.enqueue(task, { id: 'c1', circuit: { name: 'n', wires: ['a-b', 'b-bad', 'x?', 'c-d'] } });
  const [r] = await w.flush();
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.value, { id: 'c1', circuit: { name: 'n', wires: ['a-b', 'b-good', 'x?', 'c-d'] }, repaired: 1, problems: [{ wire: 2, reason: 'verdict must be ok or wrong' }] });
});

test('fork/join: children of different rows share the batched calls; each child keeps its own state and sees `with` values', async () => {
  const client = mockClient();
  const w = new Pworker({ client, config: config() });
  const task = circuitTask();
  task.rebuild.code = 'this.end(this.children.map((c) => c.value));';
  task.judgeWire.code = 'this.end({ wire: this.wire, of: this.circuitName, index: this.childIndex, verdict: result.verdict });';
  for (let i = 0; i < 3; i++) w.enqueue(task, { circuit: { name: `c${i}`, wires: [`w${i}a`, `w${i}b`, `w${i}c`] } });
  const results = await w.flush();
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.map((r) => r.error)));
  assert.deepEqual(client.calls.map((c) => [c.tier, c.size]), [['judge', 9]], 'the nine children of three rows were judged in one call');
  results.forEach((r, i) => assert.deepEqual(r.value, ['a', 'b', 'c'].map((s, k) => ({ wire: `w${i}${s}`, of: `c${i}`, index: k, verdict: 'ok' }))));
});

test('fork/join: a failing child is reported to the join phase, the parent decides and does not fail', async () => {
  const client = mockClient();
  const w = new Pworker({ client, config: config() });
  const task = circuitTask();
  task.judgeWire.code = 'if (this.wire === "x-y") throw new Error("cannot judge x-y");\n' + task.judgeWire.code;
  w.enqueue(task, { circuit: { name: 'c1', wires: ['a-b', 'x-y', 'b-bad'] } });
  const [r] = await w.flush();
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.value, { name: 'c1', wires: ['a-b', 'x-y', 'b-good'], repaired: 1, failed: ['cannot judge x-y'] });
  assert.deepEqual(r.state.children[1], { ok: false, error: 'cannot judge x-y' });
});

test('fork/join: limits on children per fork and on nesting, a fork combined with next, an empty fork', async () => {
  const run = async (task, input, extra = {}) => { const w = new Pworker({ client: mockClient(), config: config(extra) }); w.enqueue(task, input); return (await w.flush())[0]; };
  const fan = (n) => ({ begin: { tier: null, code: `this.fork(Array.from({ length: ${n} }, (_, k) => k), "child", { joinAt: "join" });` }, child: { tier: null, code: 'this.end(this.input * 2);' }, join: { tier: null, code: 'this.end(this.children.map((c) => c.value));' } });
  assert.deepEqual((await run(fan(3), {})).value, [0, 2, 4], 'items that are not objects arrive as this.input');
  assert.deepEqual((await run(fan(0), {})).value, [], 'no items: the task goes on to the join at once');
  const tooMany = await run(fan(5), {}, { taskExecution: { fork: { maxChildren: 4 } } });
  assert.equal(tooMany.ok, false); assert.match(tooMany.error, /5 children exceed the limit of 4/);
  const nested = fan(2); nested.child.code = 'this.fork([1], "child", { joinAt: "join" });';
  const deep = await run(nested, {});
  assert.equal(deep.ok, true); assert.match(deep.state.children[0].error, /nested deeper than 1 level/);
  const twoLevels = fan(2); twoLevels.child.code = 'if (this.input === "leaf") { this.end("leaf"); return; } this.fork(["leaf", "leaf"], "child", { joinAt: "join" });';
  const ok2 = await run(twoLevels, {}, { taskExecution: { fork: { maxDepth: 2 } } });
  assert.deepEqual(ok2.value, [['leaf', 'leaf'], ['leaf', 'leaf']]);
  const mixed = fan(1); mixed.begin.code += ' this.next("join");';
  assert.match((await run(mixed, {})).error, /cannot be combined with this.next/);
  const badJoin = fan(1); badJoin.begin.code = 'this.fork([1], "child", { joinAt: "nowhere" });';
  assert.match((await run(badJoin, {})).error, /joinAt phase nowhere does not exist/);
  assert.throws(() => new Pworker({ client: mockClient(), config: { taskExecution: { fork: { maxDepth: 9 } } } }), /maxDepth/);
  assert.deepEqual([...reachableFrom(fan(1), 'begin')].sort(), ['child', 'join'], 'the fork call names the phases a task can reach');
});

test('fork/join: a cancelled parent cancels its children', async () => {
  const client = mockClient({ hold: () => true });
  const w = new Pworker({ client, config: config() });
  const id = w.enqueue(circuitTask(), { circuit: { name: 'c1', wires: ['a', 'b'] } });
  const done = w.flush();
  await until(() => client.calls.length === 1);
  w.cancel(id);
  const [r] = await done;
  assert.equal(r.ok, false); assert.equal(r.error, 'Task cancelled');
});

test('workflow job: forks are saved under the row; after a restart the ended children keep their results and the others resume where they were', async () => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pworker-fork-'));
  try {
    const control = createControl({ home });
    const task = circuitTask();
    // a model phase before the fork: it must not run again after the restart
    task.split = task.begin;
    task.begin = { tier: 'writer', template: 'Normalize the circuit name.\n${circuitName}', code: 'this.circuit.name = String(result).trim(); this.next("split");' };
    const rows = [{ circuitName: 'c0', circuit: { name: '', wires: ['a0', 'b0-bad', 'c0'] } }, { circuitName: 'c1', circuit: { name: '', wires: ['a1', 'b1', 'c1-bad', 'd1'] } }];
    // first server: the repairs never answer (the server stops while they are in flight)
    const isRepair = (o) => o.tier === 'writer' && !o.prompt.startsWith('Normalize');
    const first = mockClient({ hold: isRepair });
    const runner1 = createWorkflowRunner({ control, home, makeWorker: () => new Pworker({ client: first, config: config() }) });
    const job = runner1.submit({ task, rows, purpose: 'test:fork', parallel: 2 });
    const dataDir = path.join(home, 'control', 'data', job.id);
    await until(() => first.calls.filter((c) => c.repair).reduce((n, c) => n + c.size, 0) === 2);
    const progress = control.get(job.id).progress;
    assert.deepEqual(progress.subtasks, { total: 7, done: 5, failed: 0 }, 'seven children, the five good wires ended');
    assert.ok(fs.existsSync(path.join(dataDir, 'rows', '0', 'fork-1.json')) && fs.existsSync(path.join(dataDir, 'rows', '1', 'children-1.jsonl')));
    runner1.close();
    control.flush();
    assert.equal(runner1.resultsOf(job.id).length, 0, 'no row has a result yet');

    // second server: same home; only the two unfinished repairs run
    const second = mockClient();
    const control2 = createControl({ home });
    const runner2 = createWorkflowRunner({ control: control2, home, makeWorker: () => new Pworker({ client: second, config: config() }) });
    runner2.recover();
    await until(() => control2.get(job.id).state === 'completed');
    assert.ok(second.calls.every((c) => c.repair), 'no name normalization and no judging again');
    assert.deepEqual(second.calls.flatMap((c) => c.inputs.map((x) => x.wire)).sort(), ['b0-bad', 'c1-bad'], 'only the two unfinished children ran');
    const results = runner2.resultsOf(job.id).sort((a, b) => a.row - b.row);
    assert.deepEqual(results.map((r) => r.value), [
      { name: 'C0', wires: ['a0', 'b0-good', 'c0'], repaired: 1, failed: [] },
      { name: 'C1', wires: ['a1', 'b1', 'c1-good', 'd1'], repaired: 1, failed: [] },
    ]);
    const p = control2.get(job.id).progress;
    assert.deepEqual([p.done, p.total, p.subtasks], [2, 2, { total: 7, done: 7, failed: 0 }]);
    runner2.close();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
