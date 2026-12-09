// Batch-size calibration of batched task phases (lib/batch-calibration.mjs, lib/pworker/task.mjs), with a fake model client whose
// answers and latency depend on the batch size: the calibration must pick the best size whose answers agree with single answers,
// stop its sweep where a size breaks, validate every answer, and persist its choice.
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pworker, parseTaskSource, formatMarkdownTask, validateTask, runValidations } from '../lib/pworker/task.mjs';
import { createBatchCalibrator } from '../lib/batch-calibration.mjs';
import { parseLines, parseCombined, agree, answerValue } from '../lib/item-batch.mjs';

const tmp = () => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pworker-bcal-'));
const config = { tiers: { small: [{ upstream: 'fake', model: 'm1' }] }, batching: { small: { enabled: true, maxInputChars: 1e9 } } };
const phase = (extra = {}) => ({ begin: { tier: 'small', batch: true, template: 'Label the word.\nINPUT:\n${input}', code: 'this.end(result)', ...extra } });

/**
 * A fake model: the answer of a word is {"label": word upper-cased}; in a batch larger than `wrongAbove`, every second answer is wrong
 * (lower-cased); `invalidIn(word, size)` makes an answer lack its label. A request of n items takes 1 + 0.1 n seconds (r.ms), so
 * items per slot-second rise with n.
 */
function fakeClient({ wrongAbove = Infinity, invalidIn = () => false, calls = [] } = {}) {
  const answer = (w, n, k) => (invalidIn(w, n) ? {} : { label: n > wrongAbove && k % 2 ? w.toLowerCase() : w.toUpperCase() });
  const batchOf = (prompt) => JSON.parse(prompt.split('\n').findLast((l) => l.startsWith('[{"id"')));
  return {
    calls,
    json: async (o) => { const list = batchOf(o.prompt); calls.push({ kind: 'json', n: list.length, cache: o.cache }); return { ok: true, status: 200, ms: 1000 + 100 * list.length, usage: { in: 10, out: 5 * list.length }, json: { results: Object.fromEntries(list.map((x, k) => [x.id, answer(x.input, list.length, k)])) } }; },
    chat: async (o) => {
      if (/one line per request/.test(o.prompt)) { const list = batchOf(o.prompt); calls.push({ kind: 'lines', n: list.length }); return { ok: true, status: 200, ms: 1000 + 50 * list.length, finish: 'stop', text: list.map((x, k) => `${x.id} ${JSON.stringify(answer(x.input, list.length, k))}`).join('\n') }; }
      const w = o.prompt.split('\n').at(-1); calls.push({ kind: 'single', n: 1, cache: o.cache });
      return { ok: true, status: 200, ms: 1100, finish: 'stop', text: JSON.stringify(answer(w, 1, 0)) };
    },
  };
}
const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`);

test('calibration: the sweep stops where agreement breaks, the best agreeing size is chosen, persisted, and used for the rest', async () => {
  const home = tmp(), file = path.join(home, 'control', 'batch-sizes.json');
  const calibrator = createBatchCalibrator({ file, now: Date.now });
  const client = fakeClient({ wrongAbove: 10 });
  const w = new Pworker({ client, config, home, calibrator });
  const task = phase({ calibrate: { sizes: [1, 5, 10, 20, 40], controlsPerSize: 4, minItems: 20 } });
  for (const x of words(200)) w.enqueue(task, { input: x });
  const rows = await w.flush();
  await w.settle();
  assert.ok(rows.every((r) => r.ok), rows.find((r) => !r.ok)?.error);
  const v = calibrator.view();
  const [key] = Object.keys(v.keys);
  assert.match(key, /^begin#[0-9a-f]{12}\|small=fake\/m1$/);
  const r = v.keys[key];
  assert.equal(r.chosen, 10, JSON.stringify(r.sizes) + JSON.stringify(v.decisions));
  assert.equal(r.sizes[20]?.qualifies, false, JSON.stringify(v, null, 1));
  assert.match(r.sizes[20].why, /agreement 50% of the baseline < 95%/);
  assert.match(r.sizes[40].why, /not tried: size 20 broke/);
  assert.equal(r.sizes[10].agreement, 1);
  assert.ok(r.sizes[10].itemsPerSlotSecond > r.sizes[5].itemsPerSlotSecond);
  assert.ok(v.decisions.some((d) => d.rule === 'batch.calibrate' && /stop the sweep at 20/.test(d.action)));
  assert.ok(v.decisions.some((d) => d.rule === 'batch.calibrate' && d.action === 'choose 10' && /agreement/.test(d.reason)));
  // persisted, and a new worker uses the choice at once (no calibration, groups of 10)
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.keys[key].chosen, 10);
  const client2 = fakeClient({ wrongAbove: 10 });
  const w2 = new Pworker({ client: client2, config, home, calibrator: createBatchCalibrator({ file }) });
  for (const x of words(40)) w2.enqueue(task, { input: x });
  await w2.flush();
  assert.deepEqual(client2.calls.filter((c) => c.kind === 'json').map((c) => c.n), [10, 10, 10, 10]);
  fs.rmSync(home, { recursive: true, force: true });
});

test('calibration: without a size that agrees, the choice is 1 (batching never trades answers for speed)', async () => {
  const calibrator = createBatchCalibrator({});
  const w = new Pworker({ client: fakeClient({ wrongAbove: 1 }), config, home: tmp(), calibrator });
  const task = phase({ calibrate: { sizes: [1, 4, 8], controlsPerSize: 4, minItems: 16 } });
  for (const x of words(60)) w.enqueue(task, { input: x });
  const rows = await w.flush(); await w.settle();
  assert.ok(rows.every((r) => r.ok));
  const r = Object.values(calibrator.view().keys)[0];
  assert.equal(r.chosen, 1);
  assert.equal(r.sizes[4].qualifies, false);
});

test('calibration by accuracy: items with an expected answer are scored per size; a size that disagrees with single answers but is as accurate qualifies', async () => {
  // the batched answers differ from single answers (case) above size 5, but `compare` on a field where the truth is case-free...
  // here: single answers are wrong for every third word, batches of 10 are always right: agreement is low, accuracy is higher.
  const calibrator = createBatchCalibrator({});
  const truth = (w) => w.toUpperCase();
  const client = {
    calls: [],
    json: async (o) => { const list = JSON.parse(o.prompt.split('\n').at(-1)); return { ok: true, status: 200, ms: 1000 + 100 * list.length, json: { results: Object.fromEntries(list.map((x) => [x.id, { label: truth(x.input) }])) } }; },
    chat: async (o) => { const w = o.prompt.split('\n').at(-1); const n = Number(w.slice(1)); return { ok: true, status: 200, ms: 1100, finish: 'stop', text: JSON.stringify({ label: n % 3 ? truth(w) : 'WRONG' }) }; },
  };
  const w = new Pworker({ client, config, home: tmp(), calibrator });
  const task = phase({ calibrate: { sizes: [1, 10, 20], controlsPerSize: 10, minItems: 20, expected: 'gold', compare: ['label'], minScored: 10 } });
  for (const x of words(150)) w.enqueue(task, { input: x, gold: truth(x) });
  await w.flush(); await w.settle();
  const r = Object.values(calibrator.view().keys)[0];
  assert.equal(r.sizes[10].judgedBy, 'accuracy');
  assert.equal(r.sizes[10].accuracy, 1);
  assert.ok(r.sizes[1].accuracy < 0.8, JSON.stringify(r.sizes[1]));
  assert.ok(r.sizes[10].agreement < 0.95);
  assert.equal(r.chosen, 20, JSON.stringify(r.sizes));
  assert.throws(() => validateTask(phase({ calibrate: { expected: 'a b' } })), /must name a state variable/);
});

test('calibration is opt-in and an explicit maxItems wins', async () => {
  for (const [cfg, task] of [[config, phase()], [{ ...config, batching: { small: { enabled: true, maxItems: 7, maxInputChars: 1e9 } } }, phase({ calibrate: { minItems: 2 } })]]) {
    const calibrator = createBatchCalibrator({});
    const client = fakeClient();
    const w = new Pworker({ client, config: cfg, home: tmp(), calibrator });
    for (const x of words(40)) w.enqueue(task, { input: x });
    await w.flush();
    assert.deepEqual(Object.keys(calibrator.view().keys), []);
    assert.ok(client.calls.every((c) => c.kind === 'json'));
  }
});

test('validate: every answer is checked; invalid answers are asked again in a smaller group, then alone; still invalid fails with the reason', async () => {
  const client = fakeClient({ invalidIn: (word, n) => (word === 'w3' && n > 1) || word === 'w7' });
  const w = new Pworker({ client, config, home: tmp(), calibrator: createBatchCalibrator({}) });
  const task = phase({ validate: 'if (typeof result?.label !== "string") return "no label for " + this.input;' });
  for (const x of words(10)) w.enqueue(task, { input: x });
  const rows = await w.flush();
  const byInput = Object.fromEntries(rows.map((r) => [r.state.input, r]));
  assert.equal(byInput.w3.ok, true, 'w3 is valid when asked alone');
  assert.equal(JSON.parse(byInput.w3.value).label, 'W3');
  assert.equal(byInput.w7.ok, false);
  assert.match(byInput.w7.error, /Invalid answer: no label for w7/);
  assert.equal(byInput.w1.value.label, 'W1');
  // w7 asked alone twice: once from the cache, once with the cache off
  const singles = client.calls.filter((c) => c.kind === 'single');
  assert.ok(singles.some((c) => c.cache === 'off'));
  assert.equal(w.checkStats.invalid >= 3, true);
});

test('validate: one sandbox run checks all answers of a response; return values, this.invalid and throws', async () => {
  const out = await runValidations('if (result === 1) return false; if (result === 2) return "two"; if (result === 3) this.invalid("three"); if (result === 4) throw new Error("four");', [1, 2, 3, 4, 5].map((result) => ({ result, state: {} })));
  assert.deepEqual(out, [{ ok: false, reason: 'validate returned false' }, { ok: false, reason: 'two' }, { ok: false, reason: 'three' }, { ok: false, reason: 'validate failed: four' }, { ok: true }]);
});

test('compact answers (format lines): one line per id, ids r1..rn, a missing line is asked again', async () => {
  const client = fakeClient();
  const w = new Pworker({ client, config: { ...config, batching: { small: { enabled: true, maxItems: 5, maxInputChars: 1e9 } } }, home: tmp(), calibrator: createBatchCalibrator({}) });
  const task = phase({ calibrate: { format: 'lines', enabled: false } });
  for (const x of words(10)) w.enqueue(task, { input: x });
  const rows = await w.flush();
  assert.ok(rows.every((r) => r.ok));
  assert.deepEqual(rows.map((r) => r.value.label), words(10).map((x) => x.toUpperCase()));
  assert.deepEqual(client.calls.map((c) => [c.kind, c.n]), [['lines', 5], ['lines', 5]]);
  assert.deepEqual(parseLines('1 yes\n\nAnswers follow\n2: no\n3 {"a":1}', ['1', '2', '3', '4']).missing, ['4']);
  assert.equal(parseLines('1 yes\n7 no', ['1', '2']).problem, 'unexpected id');
  assert.equal(parseLines('1 yes\n1 no', ['1', '2']).problem, 'malformed');
  assert.equal(parseLines('1 yes', ['1'], 'length').problem, 'truncated');
  // tolerated forms (the raw answers of the semantic-goal run of 2026-12-08): fences and prose, an id alone on its line, a JSON
  // answer over several lines, several requests on one line after " | ", the whole reply as one JSON object keyed by the ids
  const ids = ['r1', 'r2'];
  assert.deepEqual(Object.fromEntries(parseLines('```text\nHere are the answers:\n**r1**: yes\n- r2) no\n```\nDone.', ids).results), { r1: 'yes', r2: 'no' });
  assert.deepEqual(Object.fromEntries(parseLines('r1\n{"1": "a",\n "absorbed": {}}\nr2 {"1": "b"}\nThat is all.', ids).results), { r1: { 1: 'a', absorbed: {} }, r2: { 1: 'b' } });
  assert.deepEqual(Object.fromEntries(parseLines('r1 g1 ok | g1 ok GOAL ok | r2 g1 type GOAL ok', ids).results), { r1: 'g1 ok | g1 ok GOAL ok', r2: 'g1 type GOAL ok' });
  assert.deepEqual(Object.fromEntries(parseLines('{"r1": {"1": "a"}, "r2": {"1": "b"}}', ids).results), { r1: { 1: 'a' }, r2: { 1: 'b' } });
  // per item: an id answered twice differently is asked again, the others are kept; lines without ids carry no answer
  assert.deepEqual(parseLines('r1 yes\nr1 no\nr2 ok', ids).missing, ['r1']);
  assert.equal(parseLines('g1 ok q1 ok GOAL ok | g1 ok GOAL ok', ids).problem, 'malformed');
  assert.equal(parseLines('r1 yes\nr3 no', ids).problem, 'unexpected id');
  assert.equal(parseLines('{"r1": "a", "r9": "b"}', ids).problem, 'unexpected id');
  assert.equal(parseCombined('{"results":{"a":1,"b":2}}', ['a']).problem, 'unexpected id');
  assert.ok(agree({ v: 'A', x: 1 }, { v: 'A', x: 2 }, ['v']));
  assert.ok(!agree({ v: 'A' }, { v: 'B' }));
  assert.deepEqual(answerValue('```json\n{"a": 1}\n```'), { a: 1 });
});

test('task declarations: validate and calibrate in JSON and Markdown, checked', () => {
  const md = `# t\n\n## begin\n\n### tier:small\n### batch:true\n\n### template\n\n\`\`\`text\nQ\n\${input}\n\`\`\`\n\n### validate\n\n\`\`\`js\nif (!result.verdict) return "no verdict";\n\`\`\`\n\n### calibrate\n\n\`\`\`json\n{"sizes": [10, 20, 30], "tolerance": 0.9, "controlShare": 0.05, "minutes": 4, "compare": ["verdict"], "format": "lines"}\n\`\`\`\n\n### code\n\n\`\`\`js\nthis.end(result)\n\`\`\`\n`;
  const t = parseTaskSource(md, '.md');
  assert.equal(t.begin.validate, 'if (!result.verdict) return "no verdict";');
  assert.deepEqual(t.begin.calibrate.sizes, [10, 20, 30]);
  assert.deepEqual(parseTaskSource(formatMarkdownTask(t), '.md'), t);
  assert.throws(() => validateTask(phase({ calibrate: { size: 3 } })), /unsupported calibrate option size/);
  assert.throws(() => validateTask(phase({ calibrate: { tolerance: 2 } })), /between 0 and 1/);
  assert.throws(() => validateTask(phase({ calibrate: { format: 'xml' } })), /json or lines/);
  assert.throws(() => validateTask({ begin: { tier: 'small', template: 'x ${input}', calibrate: {} } }), /needs batch: true/);
  assert.throws(() => validateTask({ begin: { tier: null, code: 'this.end(1)', validate: 'return true' } }), /needs a model phase/);
  assert.throws(() => validateTask(phase({ validate: '(r) => true' })), /not a function/);
});

test('calibrator: audits after the choice lower the size when agreement drops; a high invalid rate does too', () => {
  let t = Date.parse('2026-12-07T12:00:00Z');
  const c = createBatchCalibrator({ now: () => t });
  const key = 'k';
  const opts = { sizes: [1, 4, 8], controlsPerSize: 2, minRequests: 1, minItems: 8, baselineRepeats: 1, auditEvery: 8, minAudits: 4, auditWindow: 4, monitorItems: 16 };
  // a calibration by hand: plan what the ladder hands out, answer it, repeat until it chooses
  for (let round = 0; round < 20 && !c.result(key); round++) {
    const plans = [];
    for (let k = 0; k < 6; k++) { const p = c.sizeFor(key, { waiting: 100, options: opts }); if (p.wait || !p.calibrating) break; plans.push(p); }
    for (const p of plans) {
      c.report(key, { size: p.size, items: p.size, seconds: 1 + 0.1 * p.size });
      for (let k = 0; k < p.controls; k++) c.control(key, p.size, true);
      if (p.baseline) c.baseline(key, true);
    }
  }
  assert.equal(c.result(key).chosen, 8, JSON.stringify(c.result(key)));
  // audits: every 8th item is also asked alone; 4 disagreements lower 8 -> 4
  let audits = 0;
  for (let k = 0; k < 8; k++) { const p = c.sizeFor(key, { waiting: 100, options: opts }); assert.equal(p.size, 8); audits += p.controls; }
  assert.equal(audits, 8);
  for (let k = 0; k < 4; k++) c.control(key, 8, false);
  assert.equal(c.result(key).chosen, 4);
  assert.match(c.view().decisions.at(-1).reason, /audits agree 0%/);
  // the recheck: enough items wait, so the next size is a new calibration
  assert.equal(c.sizeFor(key, { waiting: 100, options: opts }).calibrating, true);
});
