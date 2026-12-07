// The control plane: jobs (durable, paused, resumed, cancelled), the request gate, priorities with a background reserve, pass-through
// of the client's own request body (logprobs, no batching), the cache, workflow jobs that survive a restart, and the safety switch
// that keeps a proxy from ever starting a model.
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Limiter } from '../lib/limiter.mjs';
import { createControl } from '../lib/control.mjs';
import { createPworkerServer } from '../lib/server.mjs';
import { createPworkerClient } from '../lib/client.mjs';
import { normalizeConfig } from '../lib/core.mjs';

const tmp = (name) => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pworker-${name}-`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, ms = 5000) { const t0 = Date.now(); while (!(await check())) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await sleep(20); } }

/** A llama-server-like upstream: echoes logprobs, can be made to wait, records every body. */
async function fakeLlama({ delayMs = 0 } = {}) {
  const bodies = [];
  let gate = null;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (req.method === 'GET' && req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"status":"ok"}'); }
    if (req.method === 'GET' && req.url === '/slots') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify([{ id: 0, is_processing: true }, { id: 1, is_processing: false }])); }
    if (req.method === 'GET' && req.url === '/metrics') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('# x\nllamacpp:requests_processing 1\nllamacpp:predicted_tokens_seconds 12.5\n'); }
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[{"id":"qwen4-35b-a3b"}]}'); }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    bodies.push({ body, headers: req.headers, at: Date.now() });
    if (gate) await gate.promise;
    if (delayMs) await sleep(delayMs);
    const content = `answer to ${body.messages.at(-1).content}`;
    const logprobs = body.logprobs ? { content: [{ token: 'ok', logprob: -0.1, top_logprobs: [{ token: 'ok', logprob: -0.1 }, { token: 'wrong', logprob: -2.4 }].slice(0, body.top_logprobs ?? 1) }] } : undefined;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop', ...(logprobs ? { logprobs } : {}) }], usage: { prompt_tokens: 7, completion_tokens: 3 } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`, bodies,
    hold() { let release; gate = { promise: new Promise((r) => { release = r; }) }; gate.release = release; },
    release() { gate?.release(); gate = null; },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

async function fixture({ maxConcurrent = 4, backgroundReserve = 0, extra = {} } = {}) {
  const root = tmp('control');
  const llama = await fakeLlama();
  const config = { dataDir: path.join(root, 'data'), taskHome: root, defaultUpstream: 'qwen', neverStartModels: true,
    providers: { qwen: { baseUrl: llama.url, noKey: true, serverStats: true, limits: { maxConcurrent, backgroundReserve }, retry: { max: 0, max5xx: 0 }, formats: { openai: '/v1/chat/completions' } } },
    tiers: { small: [{ upstream: 'qwen', model: 'qwen4-35b-a3b' }] }, cache: { defaultMode: 'use' },
    policy: { allowedPurposes: ['test:*', 'pworker:*', 'sop:*'], untaggedDailyMax: 100 }, ...extra };
  const server = await createPworkerServer({ config, env: {} });
  const { port } = await server.listen(0);
  const url = `http://127.0.0.1:${port}`;
  const post = (body, headers = {}) => fetch(`${url}/u/qwen/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pworker-purpose': 'test:control', ...headers }, body: JSON.stringify(body) });
  return { root, llama, config, server, url, post, client: createPworkerClient({ url, purpose: 'test:control', autostart: false }),
    async close() { await server.close(); await llama.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

test('limiter: background work never takes the reserved slots; normal work goes first and uses them', async () => {
  const l = new Limiter({ maxConcurrent: 3, backgroundReserve: 1 });
  const started = [];
  const releases = [];
  const job = (name, priority) => l.schedule(() => { started.push(name); return new Promise((r) => releases.push(r)); }, { job: name }, priority);
  const all = ['b1', 'b2', 'b3'].map((n) => job(n, 2));
  await sleep(10);
  assert.deepEqual(started, ['b1', 'b2'], 'two background requests run, one slot stays free');
  assert.deepEqual(l.byJob().b3, { queued: 1, position: 1, active: 0 });
  all.push(job('n1', 1));
  await sleep(10);
  assert.deepEqual(started, ['b1', 'b2', 'n1'], 'a normal request takes the reserved slot at once');
  releases.shift()();
  await sleep(10);
  assert.deepEqual(started, ['b1', 'b2', 'n1'], 'b3 still waits: starting it would take a reserved slot');
  releases.shift()(); releases.shift()();
  await sleep(10);
  assert.ok(started.includes('b3'));
  for (const r of releases.splice(0)) r();
  await sleep(10); for (const r of releases.splice(0)) r();
  await Promise.all(all);
});

test('control: jobs are durable; a pause holds a request until every pauser resumed; a cancel refuses it', async () => {
  const home = tmp('control-store');
  try {
    const c = createControl({ home });
    const j = c.create({ purpose: 'sop:label', priority: 'background', upstreams: ['qwen'], total: 10 });
    assert.match(j.id, /^job-[a-f0-9]{12}$/);
    assert.equal(c.priorityOf(j.id), 2);
    assert.deepEqual(await c.admit({ job: j.id, upstream: 'qwen' }), { ok: true, heldMs: 0 });
    c.pause(j.id, 'user'); c.pause(j.id, 'gpu-window:x');
    let admitted = null;
    const waiting = c.admit({ job: j.id, upstream: 'qwen' }).then((r) => { admitted = r; });
    await sleep(20);
    assert.equal(admitted, null);
    c.resume(j.id, 'gpu-window:x');
    await sleep(20);
    assert.equal(admitted, null, 'still paused by the user');
    assert.equal(c.get(j.id).state, 'paused');
    c.resume(j.id);
    await waiting;
    assert.equal(admitted.ok, true);
    // An upstream hold holds a request without a job too; an aborted client stops waiting.
    c.hold('qwen', 'gpu-window:y');
    const abort = new AbortController();
    const held = c.admit({ upstream: 'qwen', signal: abort.signal });
    assert.equal(c.heldCount('qwen'), 1);
    abort.abort();
    assert.deepEqual(await held, { ok: false, aborted: true });
    c.release('qwen', 'gpu-window:y');
    c.progress(j.id, { done: 4, total: 10 });
    c.pause(j.id);
    const refused = c.admit({ job: j.id, upstream: 'qwen' });
    c.cancel(j.id);
    assert.match((await refused).reason, /cancelled/);
    c.flush();
    const again = createControl({ home });
    const saved = again.get(j.id);
    assert.equal(saved.state, 'cancelled'); assert.equal(saved.progress.done, 4); assert.equal(saved.priority, 'background');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('proxy: the client body reaches the server unchanged (logprobs, top_logprobs, no batching) and an identical request is a cache hit', async () => {
  const t = await fixture();
  try {
    const body = { model: 'qwen4-35b-a3b', messages: [{ role: 'user', content: 'judge 1.1' }], temperature: 0, reasoning_effort: 'none', max_tokens: 30, logprobs: true, top_logprobs: 5 };
    const r = await t.post(body);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.choices[0].logprobs.content[0].top_logprobs.length, 2, 'logprobs come back as the server sent them');
    assert.deepEqual(t.llama.bodies[0].body, body, 'the request body is forwarded as sent: no batching, no rewriting');
    const again = await t.post(body);
    assert.equal(again.headers.get('x-pworker-cache'), 'hit');
    assert.deepEqual(await again.json(), j);
    assert.equal(t.llama.bodies.length, 1, 'the second request did not reach the server');
    const off = await t.post(body, { 'x-pworker-cache': 'off' });
    assert.equal(off.status, 200); assert.equal(t.llama.bodies.length, 2);
  } finally { await t.close(); }
});

test('proxy: a paused job\'s new requests wait while the ones already sent finish; resume sends them; status shows the job and the server', async () => {
  const t = await fixture();
  try {
    const job = await t.client.control.submit({ kind: 'external', purpose: 'sop:label', priority: 'background', upstreams: ['qwen'] });
    t.llama.hold();
    const first = t.post({ model: 'm', messages: [{ role: 'user', content: 'in flight' }] }, { 'x-pworker-job': job.id });
    await until(() => t.llama.bodies.length === 1);
    assert.equal(t.llama.bodies[0].headers['x-pworker-job'], undefined, 'pworker headers are not forwarded upstream');
    await t.client.control.action(job.id, 'pause');
    const second = t.post({ model: 'm', messages: [{ role: 'user', content: 'after pause' }] }, { 'x-pworker-job': job.id });
    await until(async () => (await t.client.control.job(job.id)).held === 1);
    t.llama.release();
    assert.equal((await first).status, 200, 'the request sent before the pause finished');
    await sleep(50);
    assert.equal(t.llama.bodies.length, 1, 'nothing new was sent while paused');
    const st = await t.client.control.status();
    const view = st.jobs.find((j) => j.id === job.id);
    assert.equal(view.state, 'paused'); assert.equal(view.held, 1); assert.match(view.heldReason, /paused/);
    assert.equal(st.upstreams.qwen.server.slots.busy, 1);
    assert.equal(st.upstreams.qwen.server.metrics.predictedTokensPerSecond, 12.5);
    await t.client.control.action(job.id, 'resume');
    assert.equal((await second).status, 200);
    const after = await t.client.control.job(job.id);
    assert.equal(after.stats.requests, 2); assert.equal(after.stats.outTokens, 6);
    assert.equal(after.purpose, 'sop:label');
    // A cancelled job's waiting request is refused, not sent.
    await t.client.control.action(job.id, 'pause');
    const third = t.post({ model: 'm', messages: [{ role: 'user', content: 'never' }] }, { 'x-pworker-job': job.id });
    await until(async () => (await t.client.control.job(job.id)).held === 1);
    await t.client.control.action(job.id, 'cancel');
    assert.equal((await third).status, 409);
    assert.equal(t.llama.bodies.length, 2);
  } finally { t.llama.release(); await t.close(); }
});

test('proxy: a job\'s priority class orders its requests; interactive and normal go before background', async () => {
  const t = await fixture({ maxConcurrent: 1 });
  try {
    const bg = await t.client.control.submit({ kind: 'external', purpose: 'sop:label', priority: 'background' });
    const judge = await t.client.control.submit({ kind: 'external', purpose: 'sop:judge', priority: 'normal' });
    t.llama.hold();
    const blocker = t.post({ model: 'm', messages: [{ role: 'user', content: 'blocker' }] }, { 'x-pworker-cache': 'off' });
    await until(() => t.llama.bodies.length === 1);
    const a = t.post({ model: 'm', messages: [{ role: 'user', content: 'background' }] }, { 'x-pworker-job': bg.id });
    await sleep(30);
    const b = t.post({ model: 'm', messages: [{ role: 'user', content: 'judge' }] }, { 'x-pworker-job': judge.id });
    await sleep(30);
    const c = t.post({ model: 'm', messages: [{ role: 'user', content: 'check' }] }, { 'x-pworker-priority': 'interactive' });
    await until(async () => (await t.client.control.status()).upstreams.qwen.queued.background === 1);
    const q = (await t.client.control.status()).upstreams.qwen.queued;
    assert.deepEqual({ interactive: q.interactive, normal: q.normal, background: q.background }, { interactive: 1, normal: 1, background: 1 });
    assert.deepEqual(q.byBand, { interactive: 1, normal: 1, background: 1 }); assert.equal(q.best, 100);
    const pos = (await t.client.control.job(bg.id)).queue.qwen;
    assert.equal(pos.position, 3, 'the background request is third in the queue');
    t.llama.release();
    await Promise.all([blocker, a, b, c]);
    assert.deepEqual(t.llama.bodies.map((x) => x.body.messages[0].content), ['blocker', 'check', 'judge', 'background']);
  } finally { t.llama.release(); await t.close(); }
});

test('workflow job: rows run through a task, results are kept, a pause starts no row, and a restarted server finishes the rest', async () => {
  const t = await fixture();
  let restarted = null;
  try {
    const task = { begin: { tier: 'small', template: 'echo ${text}', next: 'finish', code: 'this.answer = result' }, finish: { tier: null, code: 'this.end({text: this.text, answer: this.answer})' } };
    const rows = Array.from({ length: 6 }, (_, i) => ({ text: `row ${i}` }));
    const job = await t.client.control.submit({ kind: 'workflow', purpose: 'sop:test-rows', priority: 'background', upstreams: ['qwen'], task, rows, parallel: 2, paused: true });
    await sleep(50);
    assert.equal(t.llama.bodies.length, 0, 'a job submitted paused starts nothing');
    t.llama.hold();
    await t.client.control.action(job.id, 'resume');
    await until(() => t.llama.bodies.length === 2);
    assert.equal(t.llama.bodies[0].headers['x-pworker-priority'], undefined);
    await t.client.control.action(job.id, 'pause');
    t.llama.release();
    await until(async () => (await t.client.control.job(job.id)).progress.done === 2);
    await sleep(50);
    assert.equal(t.llama.bodies.length, 2, 'no new row started while paused');
    await t.server.close();
    // A new server of the same home: the job is still paused, then resumed, and only the rows without a result run.
    restarted = await createPworkerServer({ config: t.config, env: {} });
    const { port } = await restarted.listen(0);
    const client = createPworkerClient({ url: `http://127.0.0.1:${port}`, purpose: 'test:control', autostart: false });
    assert.equal((await client.control.job(job.id)).state, 'paused');
    await client.control.action(job.id, 'resume');
    await until(async () => (await client.control.job(job.id)).state === 'completed');
    const results = (await client.control.results(job.id)).data;
    assert.equal(results.length, 6);
    assert.deepEqual(results.map((r) => r.row).sort(), [0, 1, 2, 3, 4, 5]);
    assert.ok(results.every((r) => r.ok && r.value.answer === `answer to echo ${r.value.text}`));
    assert.equal(t.llama.bodies.length, 6);
    const done = await client.control.job(job.id);
    assert.equal(done.progress.done, 6); assert.equal(done.stats.requests, 6, 'the counts of both servers add up (2 before the restart, 4 after)');
  } finally { if (restarted) await restarted.close(); t.llama.release(); await t.llama.close(); fs.rmSync(t.root, { recursive: true, force: true }); }
});

test('neverStartModels: start blocks are dropped, the local-llm provider is removed and the engine host is disabled', async () => {
  const c = normalizeConfig({ neverStartModels: true, providers: { local: { baseUrl: 'http://127.0.0.1:1', noKey: true, start: { bin: 'llama-server', gguf: '/x.gguf', slots: 8 } }, 'local-llm': { kind: 'local-llm', baseUrl: 'http://localhost' }, qwen: { baseUrl: 'http://127.0.0.1:2' } } });
  assert.equal(c.upstreams.local.start, undefined);
  assert.equal(c.upstreams['local-llm'], undefined);
  assert.equal(c.localLlm.enabled, false);
  const t = await fixture({ extra: { providers: { qwen: { baseUrl: 'http://127.0.0.1:9', noKey: true }, local: { baseUrl: 'http://127.0.0.1:19611', noKey: true, start: { bin: '/bin/false', gguf: '/nonexistent.gguf', startAtBoot: true } } } } });
  try {
    assert.deepEqual(Object.keys(t.server.core.starters), [], 'no local server can be started');
    assert.equal(t.server.localLlm.enabled, false);
    const r = await fetch(`${t.url}/v1/local/local/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 404);
  } finally { await t.close(); }
});

test('status: the share of each purpose and the batch sizes of batched phases, in JSON and in `pworker status`', async () => {
  const t = await fixture({ maxConcurrent: 1 });
  try {
    // a calibrated phase key, written as the calibrator writes it
    fs.mkdirSync(path.join(t.root, 'control'), { recursive: true });
    fs.writeFileSync(path.join(t.root, 'control', 'batch-sizes.json'), JSON.stringify({ version: 1, decisions: [{ at: '2026-12-07T12:00:00Z', rule: 'batch.calibrate', key: 'judge#abc|small=qwen/m', action: 'choose 10', reason: 'every size measured' }],
      keys: { 'judge#abc|small=qwen/m': { chosen: 10, at: '2026-12-07T12:00:00Z', baseline: 0.9, baselineN: 6, sizes: { 1: { itemsPerSlotSecond: 0.3, agreement: 1, accuracy: 0.8, scored: 20, invalidRate: 0, splitRate: 0, qualifies: true, why: 'qualifies' }, 10: { itemsPerSlotSecond: 0.9, agreement: 0.97, accuracy: 0.8, scored: 20, invalidRate: 0, splitRate: 0, qualifies: true, why: 'qualifies' }, 20: { itemsPerSlotSecond: 1.1, agreement: 0.6, accuracy: null, scored: 0, invalidRate: 0.2, splitRate: 0.5, qualifies: false, why: 'split rate 50% > 20%' } } } } }));
    t.llama.hold();
    const a = t.post({ model: 'm', messages: [{ role: 'user', content: 'one' }] }, { 'x-pworker-purpose': 'test:judge', 'x-pworker-cache': 'off' });
    await until(() => t.llama.bodies.length === 1);
    const b = t.post({ model: 'm', messages: [{ role: 'user', content: 'two' }] }, { 'x-pworker-purpose': 'test:generate', 'x-pworker-cache': 'off' });
    await until(async () => (await t.client.control.status()).upstreams.qwen.byPurpose['test:generate']?.queued === 1);
    const st = await t.client.control.status();
    assert.equal(st.upstreams.qwen.byPurpose['test:judge'].running, 1);
    assert.equal(st.upstreams.qwen.byPurpose['test:judge'].runningShare, 1);
    assert.equal(st.batching.keys['judge#abc|small=qwen/m'].chosen, 10);
    const { execFile } = await import('node:child_process');
    // asynchronous: the proxy under test runs in this process
    const out = await new Promise((ok, no) => execFile(process.execPath, [path.resolve('bin/pworker.mjs'), 'status'], { env: { ...process.env, PWORKER_URL: t.url, PWORKER_HOME: t.root }, encoding: 'utf8', timeout: 30000 }, (e, o, err) => (e ? no(new Error(`${e.message}\n${err}`)) : ok(o))));
    assert.match(out, /test:judge: 1 running \(100%\), 0 queued/);
    assert.match(out, /test:generate: 0 running \(0%\), 1 queued/);
    assert.match(out, /judge#abc\|small=qwen\/m: size 10/);
    assert.match(out, /\s10\* +0\.9 +0\.97 +0\.8 \(20\)/);
    assert.match(out, /split rate 50% > 20%/);
    assert.match(out, /\[batch\.calibrate\] judge#abc\|small=qwen\/m: choose 10/);
    t.llama.release();
    await Promise.all([a, b]);
  } finally { t.llama.release(); await t.close(); }
});

test('slot cache: switched on at runtime, a request is placed on the idle slot the server reports, and `pworker status` shows the measures', async () => {
  const t = await fixture();
  try {
    let r = await fetch(`${t.url}/v1/control/slot-cache`);
    assert.equal((await r.json()).data[0].enabled, false, 'off by default');
    await t.post({ model: 'm', messages: [{ role: 'user', content: 'before' }] }, { 'x-pworker-cache': 'off' });
    assert.equal(t.llama.bodies.at(-1).body.id_slot, undefined);
    r = await fetch(`${t.url}/v1/control/slot-cache`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ upstream: 'qwen', enabled: true }) });
    assert.equal(r.status, 200);
    await until(async () => (await (await fetch(`${t.url}/v1/control/slot-cache`)).json()).data[0].slots.length === 2);
    await t.post({ model: 'm', messages: [{ role: 'user', content: 'after' }] }, { 'x-pworker-cache': 'off' });
    const sent = t.llama.bodies.at(-1).body;
    assert.equal(sent.id_slot, 1, 'slot 0 runs a task the proxy did not send');
    assert.equal(sent.cache_prompt, true);
    r = await fetch(`${t.url}/v1/control/slot-cache`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ upstream: 'nope', enabled: true }) });
    assert.equal(r.status, 404);
    const { execFile } = await import('node:child_process');
    const out = await new Promise((ok, no) => execFile(process.execPath, [path.resolve('bin/pworker.mjs'), 'status'], { env: { ...process.env, PWORKER_URL: t.url, PWORKER_HOME: t.root }, encoding: 'utf8', timeout: 30000 }, (e, o, err) => (e ? no(new Error(`${e.message}\n${err}`)) : ok(o))));
    assert.match(out, /prompt cache \(last 30 min; slot placement ON\)/);
    assert.match(out, /slots: 0!=- 1=/);
  } finally { await t.close(); }
});
