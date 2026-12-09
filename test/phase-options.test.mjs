// Phase options of batched model phases (lib/pworker/task.mjs): a question after the data, the fill policy (minFill, maxWaitMs),
// onInvalid routing, the normalized comparison of answers, per-phase extraBody and slot affinity, token estimates of model limits,
// and warm sandbox processes (lib/sandbox.mjs).
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Pworker, parseTaskSource, formatMarkdownTask, validateTask, batchPrompt, reachableFrom, createSlotPicker, normalizeValues, applySteps } from '../lib/pworker/task.mjs';
import { estimateTokens, modelBudget } from '../lib/pworker/model-budget.mjs';
import { runProgram, sandboxStats } from '../lib/sandbox.mjs';
import { createCache } from '../lib/cache.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const config = (extra = {}) => ({ tiers: { small: [{ upstream: 'fake', model: 'm1' }] }, batching: { small: { enabled: true, maxInputChars: 1e9, maxItems: 100 } }, ...extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const batchOf = (prompt) => JSON.parse(prompt.split('\n').find((l) => l.startsWith('[{')));

/** A fake model: every request echoes its input upper-cased; `delay(o)` ms before it answers. */
function echoClient({ calls = [], delay = () => 0, answer = (x) => x.toUpperCase() } = {}) {
  return {
    calls,
    json: async (o) => { await sleep(delay(o)); const list = batchOf(o.prompt); calls.push({ kind: 'batch', n: list.length, o }); return { ok: true, status: 200, json: { results: Object.fromEntries(list.map((x) => [x.id, answer(x.input, o)])) } }; },
    chat: async (o) => { await sleep(delay(o)); calls.push({ kind: 'single', n: 1, o }); const item = o.prompt.split('\n').filter((l) => l.trim() && !/^Question/.test(l)).at(-1); return { ok: true, status: 200, finish: 'stop', text: answer(item, o) }; },
  };
}

test('question: a single request reads prefix, item, question; a batch reads prefix, requests, question; the prefix is unchanged', async () => {
  const task = { begin: { tier: 'small', batch: true, template: 'Classify the word.\nINPUT:\n${input}', question: 'Question: which class is it?', code: 'this.end(result)' } };
  validateTask(task);
  const calls = [], w = new Pworker({ client: echoClient({ calls }), config: config() });
  for (const input of ['a', 'b', 'c']) w.enqueue(task, { input });
  const rows = await w.flush();
  assert.deepEqual(rows.map((r) => r.value), ['A', 'B', 'C']);
  assert.equal(calls.length, 1);
  const prompt = calls[0].o.prompt;
  assert.ok(prompt.startsWith('Classify the word.\n\n'), 'the stable prefix comes first');
  assert.ok(prompt.endsWith('\n\nQuestion: which class is it?'), 'the question comes after the requests');
  assert.ok(prompt.indexOf('[{') < prompt.indexOf('Question:'));
  // one item alone
  const one = [], w1 = new Pworker({ client: echoClient({ calls: one }), config: config() });
  w1.enqueue(task, { input: 'z' }); await w1.flush();
  assert.equal(one[0].o.prompt, 'Classify the word.\nINPUT:\nz\n\nQuestion: which class is it?');
  assert.equal(batchPrompt('P\nDATA:\n', [{ id: '1', input: 'x' }], 'json', 'Q?').split('\n').at(-1), 'Q?');
  // lines: the question is the answer of one request, before the batch rule; a reminder of the line format closes the prompt
  const lp = batchPrompt('P\nDATA:\n', [{ id: 'r1', input: 'x' }, { id: 'r2', input: 'y' }], 'lines', 'Q?');
  assert.ok(lp.indexOf('Q?') < lp.indexOf('one line per request') && lp.indexOf('one line per request') < lp.indexOf('DATA:'));
  assert.match(lp.split('\n').at(-1), /^Answer format of this reply: 2 lines.*\(r1, r2\)/);
  // placeholders are refused in the question of a batched phase (one question for every request), allowed in a single phase
  assert.throws(() => validateTask({ begin: { tier: 'small', batch: true, template: 'T ${input}', question: 'about ${input}?' } }), /no \$\{name\} placeholders/);
  validateTask({ begin: { tier: 'small', template: 'T ${input}', question: 'about ${input}?' } });
});

test('Markdown: question, normalize, onInvalid, minFill and maxWaitMs round-trip', () => {
  const md = ['# t', '', '## begin', '', '### tier:small', '### batch:true', '### onInvalid:unanswerable', '### minFill:12', '### maxWaitMs:5000', '',
    '### template', '', '```text', 'Rules\n${input}', '```', '', '### question', '', '```text', 'Answer now.', '```', '',
    '### normalize', '', '```javascript', 'return String(result).trim();', '```', '', '### calibrate', '', '```json', '{"format":"lines","normalize":["trim","lower"]}', '```', ''].join('\n');
  const task = parseTaskSource(md, '.md');
  assert.equal(task.begin.question, 'Answer now.');
  assert.equal(task.begin.onInvalid, 'unanswerable');
  assert.equal(task.begin.minFill, 12);
  assert.equal(task.begin.maxWaitMs, 5000);
  assert.equal(task.begin.normalize, 'return String(result).trim();');
  assert.deepEqual(parseTaskSource(formatMarkdownTask(task), '.md'), task);
  assert.throws(() => validateTask({ begin: { tier: 'small', template: 'x ${a}', onInvalid: 'nowhere' } }), /onInvalid/);
  assert.throws(() => validateTask({ begin: { tier: 'small', template: 'x ${a}', minFill: 3 } }), /needs batch/);
  assert.throws(() => validateTask({ begin: { tier: 'small', batch: true, template: 'x ${a}', calibrate: { normalize: 'upper' } } }), /calibrate.normalize/);
  assert.throws(() => validateTask({ begin: { tier: 'small', template: 'x ${a}', request: { extraBody: { messages: [] } } } }), /cannot set messages/);
});

test('reachability follows next, onInvalid and literal this.next names; other next calls reach every phase', () => {
  const phases = { begin: { code: 'if (x) this.next("b"); else this.next(\'c\')' }, b: { next: 'd' }, c: { tier: 't', template: 'x', onInvalid: 'e' }, d: {}, e: {}, f: { code: 'this.next(name)' } };
  assert.deepEqual([...reachableFrom(phases, 'begin')].sort(), ['b', 'c', 'd', 'e']);
  assert.deepEqual([...reachableFrom(phases, 'd')], []);
  assert.equal(reachableFrom(phases, 'f').size, 6);
});

// Upstream: a model phase whose answers come back one after another (item k after 30 k ms); then the batched phase `label`.
const twoPhases = (fill = {}) => ({
  begin: { tier: 'small', template: 'Upper ${input}', code: 'this.word = result; this.next("label")' },
  label: { tier: 'small', batch: true, template: 'Label:\n${word}', code: 'this.end(result)', ...fill },
});
const staggered = (calls) => echoClient({ calls, delay: (o) => (o.prompt.startsWith('Upper') ? 30 * Number(o.prompt.match(/w(\d+)/)[1]) : 0), answer: (x) => x });

test('fill policy: without it a later phase goes out in small groups; with minFill it waits for the tasks still upstream', async () => {
  const words = Array.from({ length: 10 }, (_, i) => `w${i}`);
  const run = async (fill) => {
    const calls = [], w = new Pworker({ client: staggered(calls), config: config() });
    for (const input of words) w.enqueue(twoPhases(fill), { input });
    const rows = await w.flush();
    assert.ok(rows.every((r) => r.ok), JSON.stringify(rows.map((r) => r.error)));
    return calls.filter((c) => c.o.prompt.startsWith('Label'));
  };
  const plain = await run({});
  assert.ok(plain.length >= 5, `without a fill policy the later phase is sent in small groups (${plain.length} requests)`);
  const filled = await run({ minFill: 10, maxWaitMs: 10_000 });
  assert.equal(filled.length, 1, 'one request of ten');
  assert.equal(filled[0].n, 10);
  // nothing upstream can reach it: a group below minFill is sent at once, not at its deadline
  const t0 = Date.now(), calls = [], w = new Pworker({ client: echoClient({ calls, answer: (x) => x }), config: config() });
  w.enqueue(twoPhases({ minFill: 50, maxWaitMs: 10_000 }), { input: 'w0' });
  await w.flush();
  assert.ok(Date.now() - t0 < 2000);
});

test('fill policy: maxWaitMs bounds the wait; the group goes out at its deadline with what it has', async () => {
  const calls = [], w = new Pworker({ client: staggered(calls), config: config() });
  const words = Array.from({ length: 30 }, (_, i) => `w${i}`); // the last answer upstream comes after 870 ms
  for (const input of words) w.enqueue(twoPhases({ minFill: 30, maxWaitMs: 300 }), { input });
  const rows = await w.flush();
  assert.ok(rows.every((r) => r.ok));
  const label = calls.filter((c) => c.o.prompt.startsWith('Label'));
  assert.ok(label.length >= 2, 'the deadline sent a group before every task arrived');
  assert.ok(label[0].n > 1 && label[0].n < 30, `the first group has ${label[0].n}`);
  assert.equal(label.reduce((n, c) => n + c.n, 0), 30);
});

test('fill policy: collectors that wait for each other do not stall until their deadline; the fullest goes out first', async () => {
  // a task starting at A goes A -> B -> end; one starting at B goes B -> A -> end: each collector could be reached from the other
  const fill = { minFill: 10, maxWaitMs: 20_000 };
  const task = {
    begin: { code: 'this.next(this.input.startsWith("a") ? "A" : "B")' },
    A: { tier: 'small', batch: true, template: 'A:\n${input}', code: 'this.seenA = true; if (this.seenB) this.end(result); else this.next("B")', ...fill },
    B: { tier: 'small', batch: true, template: 'B:\n${input}', code: 'this.seenB = true; if (this.seenA) this.end(result); else this.next("A")', ...fill },
  };
  const calls = [], w = new Pworker({ client: echoClient({ calls, answer: (x) => x }), config: config() });
  for (const input of ['a1', 'a2', 'b1']) w.enqueue(task, { input });
  const t0 = Date.now(), rows = await w.flush();
  assert.ok(rows.every((r) => r.ok), JSON.stringify(rows.map((r) => r.error)));
  assert.ok(Date.now() - t0 < 3000, `no wait for the deadline (${Date.now() - t0} ms)`);
  const sizes = calls.map((c) => [c.o.prompt.split('\n')[0], c.n]);
  assert.deepEqual(sizes[0], ['A:', 2], 'the fullest collector first');
  assert.deepEqual(sizes[1], ['B:', 3], 'B waited for the tasks of A');
});

test('onInvalid: fail (default), unanswerable (the task ends with a record), or a phase (the task continues with this.invalidAnswer)', async () => {
  const base = { tier: 'small', batch: true, template: 'Say:\n${input}', validate: 'if (result === "BAD") return "bad word";', code: 'this.end(result)' };
  const run = async (extra, more = {}) => {
    const calls = [], w = new Pworker({ client: echoClient({ calls }), config: config() });
    for (const input of ['ok', 'bad']) w.enqueue({ begin: { ...base, ...extra }, ...more }, { input });
    const rows = await w.flush();
    return { rows, w };
  };
  const failed = await run({});
  assert.equal(failed.rows[0].value, 'OK');
  assert.equal(failed.rows[1].ok, false);
  assert.match(failed.rows[1].error, /Invalid answer: bad word/);
  const un = await run({ onInvalid: 'unanswerable' });
  assert.equal(un.rows[1].ok, true);
  assert.deepEqual(un.rows[1].value, { unanswerable: true, phase: 'begin', reason: 'bad word', answer: 'BAD' });
  assert.equal(un.w.checkStats.unanswerable, 1);
  const routed = await run({ onInvalid: 'skip' }, { skip: { code: 'this.end({skipped: this.invalidAnswer.reason})' } });
  assert.deepEqual(routed.rows[1].value, { skipped: 'bad word' });
  assert.equal(routed.rows[0].value, 'OK');
});

test('normalize: built-in steps and declared code make answers comparable for accuracy', async () => {
  assert.deepEqual(applySteps(['trim', 'lower', 'firstToken'], ['  OK because x', { a: ' Yes ' }]), ['ok', { a: 'yes' }]);
  assert.deepEqual(await normalizeValues('return String(result).replace(/^\\d+\\s+/, "")', ['trim'], ['3 ok ', 'x']), ['ok', 'x']);
  // a stub calibrator: a fixed size of 3 and the scores it is given
  const scores = [];
  const calibrator = { sizeFor: () => ({ size: 3, calibrating: false, controls: 0 }), report() {}, control() {}, baseline() {}, lost() {}, score: (key, size, ok) => scores.push(ok), result: () => null, finish() {} };
  const task = (cal, extra = {}) => ({ begin: { tier: 'small', batch: true, template: 'Say:\n${input}', calibrate: { expected: 'gold', ...cal }, code: 'this.end(result)', ...extra } });
  const answer = (x) => ` ${x.toUpperCase()} because`;
  const run = async (t) => {
    scores.length = 0;
    const w = new Pworker({ client: echoClient({ answer }), config: config({ batching: { small: { enabled: true, maxInputChars: 1e9 } } }), calibrator });
    for (const input of ['ok', 'no', 'ok']) w.enqueue(t, { input, gold: input });
    await w.flush(); await w.settle();
    return [...scores];
  };
  assert.deepEqual(await run(task({})), [false, false, false]);
  assert.deepEqual(await run(task({ normalize: ['trim', 'lower', 'firstToken'] })), [true, true, true]);
  assert.deepEqual(await run(task({}, { normalize: 'return String(result).trim().split(" ")[0].toLowerCase();' })), [true, true, true]);
});

test('extraBody of the phase merges with the configuration; slot affinity sends id_slot and cache_prompt by the prefix', async () => {
  const calls = [];
  const cfg = config({ taskExecution: { request: { extraBody: { top_k: 20 } }, slotAffinity: { small: { slots: 16, spread: 2 } } } });
  const w = new Pworker({ client: echoClient({ calls, delay: () => 20 }), config: cfg });
  const task = (prefix, request = {}) => ({ begin: { tier: 'small', template: `${prefix}\n\${input}`, request: { extraBody: { reasoning_effort: 'low', chat_template_kwargs: { enable_thinking: false } }, ...request }, code: 'this.end(result)' } });
  for (let i = 0; i < 3; i++) w.enqueue(task('Rules A'), { input: `a${i}` });
  w.enqueue(task('Rules B'), { input: 'b' });
  w.enqueue(task('Rules A', { slotAffinity: false }), { input: 'off' });
  await w.flush();
  const body = (c) => c.o.extraBody;
  for (const c of calls) { assert.equal(body(c).top_k, 20); assert.equal(body(c).reasoning_effort, 'low'); assert.deepEqual(body(c).chat_template_kwargs, { enable_thinking: false }); }
  const a = calls.filter((c) => /Rules A\na\d/.test(c.o.prompt));
  const slotsA = a.map((c) => body(c).id_slot).filter((x) => x != null);
  assert.equal(slotsA.length, 2, 'two slots of the spread, the third request lets the server choose');
  assert.equal(new Set(slotsA).size, 2);
  assert.ok(a.every((c) => body(c).cache_prompt === true));
  const off = calls.find((c) => /off$/.test(c.o.prompt));
  assert.equal(body(off).id_slot, undefined);
  // the same prefix gives the same first slot, every time
  const p = createSlotPicker(), x = p.pick('t', 'Rules A', { slots: 16, spread: 2 }); x.release();
  const y = p.pick('t', 'Rules A', { slots: 16, spread: 2 });
  assert.equal(x.slot, y.slot); y.release();
  assert.deepEqual(p.view(), { t: {} });
});

test('the answer cache ignores id_slot and cache_prompt', () => {
  const cache = createCache({ dir: fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pworker-cache-')) });
  const body = { model: 'm', messages: [{ role: 'user', content: 'x' }] };
  assert.equal(cache.key({ path: '/v1/chat/completions', target: 'u', identity: 'i', body }), cache.key({ path: '/v1/chat/completions', target: 'u', identity: 'i', body: { ...body, id_slot: 3, cache_prompt: true } }));
  assert.notEqual(cache.key({ path: '/v1/chat/completions', target: 'u', identity: 'i', body }), cache.key({ path: '/v1/chat/completions', target: 'u', identity: 'i', body: { ...body, reasoning_effort: 'low' } }));
});

test('model limits count estimated tokens, not bytes', () => {
  const english = 'The quick brown fox jumps over the lazy dog, again and again. '.repeat(100);
  const t = estimateTokens(english);
  assert.ok(t < Buffer.byteLength(english) / 2, `${t} tokens for ${Buffer.byteLength(english)} bytes`);
  assert.ok(t > english.split(/\s+/).length, 'still above one token per word');
  assert.ok(estimateTokens('日本語のテキスト') >= 8 + 64, 'a non-ASCII character counts one token');
  assert.ok(estimateTokens('abcdef', 2) > estimateTokens('abcdef', 3));
  const cfg = { providers: { p: { modelLimits: { m: { contextTokens: 1000, maxOutputTokens: 100, charsPerToken: 2.5 } } } }, tiers: { s: [{ upstream: 'p', model: 'm' }] } };
  assert.equal(modelBudget(cfg, 's').charsPerToken, 2.5);
  cfg.providers.p.modelLimits.m.charsPerToken = 0;
  assert.throws(() => modelBudget(cfg, 's'), /charsPerToken/);
});

test('sandbox: a warm process runs the next program in a fresh context; a program still running after its result is not reused', async () => {
  const before = sandboxStats().started;
  for (let i = 0; i < 8; i++) {
    const r = await runProgram('async function run(api, input) { globalThis.seen = (globalThis.seen || 0) + 1; return input * 10 + globalThis.seen; }', i);
    assert.deepEqual([r.ok, r.value], [true, i * 10 + 1]);
  }
  assert.ok(sandboxStats().started - before <= 3, `eight programs started ${sandboxStats().started - before} processes`);
  const loop = await runProgram('async function run() { (async () => { for (;;) await 0; })(); return 1; }');
  assert.equal(loop.value, 1);
  await sleep(1300); // the looping process never reports itself idle: it is killed, never handed out again
  const next = await runProgram('async function run() { return 2; }');
  assert.deepEqual([next.ok, next.value], [true, 2]);
  const own = await runProgram('async function run() { return 3; }', null, {}, { reuse: false });
  assert.equal(own.value, 3);
});
