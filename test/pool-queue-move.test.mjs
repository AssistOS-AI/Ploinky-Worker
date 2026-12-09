// Requests already waiting in one pool member's queue move to another member when theirs becomes unusable (a used-up quota
// pauses it for an hour) or when its lanes shrink while another member has free lanes. A moved request never also runs at the
// member it left.
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxy } from '../lib/core.mjs';
import http from 'node:http';

/** A fake OpenAI-compatible engine: `respond(user)` -> {status?, headers?, json?, content?}; records each chat request. */
async function fakeEngine(respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (req.method !== 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[]}'); }
    const user = JSON.parse(Buffer.concat(chunks).toString('utf8')).messages.at(-1).content;
    requests.push({ user });
    const r = (await respond(user)) ?? {};
    res.writeHead(r.status ?? 200, { 'content-type': 'application/json', ...(r.headers ?? {}) });
    res.end(JSON.stringify(r.json ?? { choices: [{ message: { role: 'assistant', content: r.content ?? '' }, finish_reason: 'stop' }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, chat: () => requests, close: () => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); } };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (server) => new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
const up = (fake, maxConcurrent) => ({ baseUrl: fake.url, retry: { max: 0, max5xx: 0 }, limits: { maxConcurrent } });

async function setup(upstreams, lanes) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pworker-move-'));
  const config = { defaultUpstream: Object.keys(upstreams)[0], upstreams, lanes: { timers: false, ...lanes }, policy: { allowedPurposes: ['*'] } };
  const p = createProxy({ config, env: {}, dataDir, cacheDir: dataDir + '-cache' });
  const port = await listen(p.server);
  const close = async () => { p.lanes()?.close(); p.server.close(); p.server.closeAllConnections?.(); rmSync(dataDir, { recursive: true, force: true }); rmSync(dataDir + '-cache', { recursive: true, force: true }); };
  return { base: `http://127.0.0.1:${port}`, p, close };
}
const ask = (base, model, content) => fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pworker-purpose': 'test:move' },
  body: JSON.stringify({ model, messages: [{ role: 'user', content }] }) }).then(async (r) => ({ status: r.status, member: r.headers.get('x-pworker-pool-member') ?? r.headers.get('x-pworker-upstream'), text: await r.text() }));
const within = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(`${what}: not done within ${ms} ms (requests still queued at the old member)`); })]);

test('a used-up quota pauses a member for an hour: the requests queued at it move to the idle members', async () => {
  // copilot answers its first request with 429 quota_exhausted (retry-after one hour); the others are fine
  let n = 0;
  const copilot = await fakeEngine(async () => { n++; await sleep(200); return n === 1 ? { status: 429, headers: { 'retry-after': '3600' }, json: { error: { type: 'quota_exhausted', message: 'quota used up' } } } : { content: 'from copilot' }; });
  const devin = await fakeEngine(async () => { await sleep(30); return { content: 'from devin' }; });
  // mode first without spill: every request queues at copilot (1 lane) while devin is idle
  const t = await setup({ copilot: up(copilot, 1), devin: up(devin, 4), 'sg-judge': { kind: 'pool', mode: 'first', spill: false, members: ['copilot', 'devin'] } },
    { move: { checkMs: 50, afterMs: 60_000 }, members: { copilot: { lanes: 1, start: 1 }, devin: { lanes: 4, start: 4 } } });
  try {
    const out = await within(Promise.all(Array.from({ length: 8 }, (_, i) => ask(t.base, 'sg-judge', `item ${i}`))), 5000, 'the quota case');
    assert.deepEqual(out.map((o) => o.status), Array(8).fill(200));
    assert.ok(out.every((o) => /from devin/.test(o.text)), 'every request answered by devin');
    assert.equal(copilot.chat().length, 1, 'copilot got only the refused request; the queued ones never reached it');
    assert.equal(devin.chat().length, 8, 'devin answered each request exactly once');
    assert.deepEqual(new Set(devin.chat().map((r) => r.user)).size, 8, 'no request duplicated');
    assert.equal(t.p.limiters.copilot.depth, 0, 'nothing left in the paused queue');
  } finally { await t.close(); await copilot.close(); await devin.close(); }
});

test('lanes shrink after timeouts: requests queued beyond the new capacity move to a member with free lanes', async () => {
  // flash: its first 4 answers are 504 (each halves its lanes, 4 -> 1), the later ones are slow; swe is fast and starts off
  let n = 0;
  const flash = await fakeEngine(async () => { n++; if (n <= 4) { await sleep(300); return { status: 504, json: { error: { message: 'timeout' } } }; } await sleep(1500); return { content: 'from flash' }; });
  const swe = await fakeEngine(async () => { await sleep(30); return { content: 'from swe' }; });
  const t = await setup({ flash: up(flash, 4), swe: up(swe, 8), 'sg-x': { kind: 'pool', mode: 'spread', members: ['flash', 'swe'] } },
    { move: { checkMs: 50, afterMs: 60_000 }, health: { maxErrors: 100 }, members: { flash: { lanes: 8, start: 4 }, swe: { lanes: 8, start: 8 } } });
  try {
    // swe is busy elsewhere when the 12 requests come: all of them go to flash (4 run, 8 queue)
    const swe0 = t.p.lanes().get('swe'); swe0.enabled = false; swe0.disabledUntil = Infinity;
    const pending = Promise.all(Array.from({ length: 12 }, (_, i) => ask(t.base, 'sg-x', `item ${i}`)));
    await sleep(100);
    assert.equal(t.p.limiters.flash.depth, 8, '8 requests wait in flash queue');
    swe0.enabled = true; swe0.disabledUntil = 0; // swe is idle again; flash is only busy (not stuck), the wait threshold is far
    const t0 = Date.now();
    const out = await within(pending, 4000, 'the shrink case');
    assert.deepEqual(out.map((o) => o.status), Array(12).fill(200));
    assert.equal(t.p.lanes().get('flash').lanes, 1, 'flash shrank to one lane');
    // 8 queued at a 1-lane member answering in 1.5 s would take 12 s; they moved instead
    assert.ok(Date.now() - t0 < 3500, `answered in ${Date.now() - t0} ms`);
    const answered = out.map((o) => o.text.match(/from (\w+)/)[1]);
    assert.ok(answered.filter((x) => x === 'swe').length >= 11, `moved to swe: ${answered.join(',')}`);
    // nothing ran twice: every request reached the engines once, plus one retry after each of the 4 timeouts
    const flash200 = flash.chat().length - 4;
    assert.equal(flash200 + swe.chat().length, 12, 'each request answered once');
    assert.equal(answered.filter((x) => x === 'flash').length, flash200);
  } finally { await t.close(); await flash.close(); await swe.close(); }
});

test('a busy member: a request that waited past move.afterMs goes to a member with a free lane, not past spillMembers', async () => {
  const slow = await fakeEngine(async () => { await sleep(1500); return { content: 'from slow' }; });
  const fast = await fakeEngine(async () => { await sleep(20); return { content: 'from fast' }; });
  const late = await fakeEngine(async () => ({ content: 'from late' }));
  const t = await setup({ slow: up(slow, 1), fast: up(fast, 2), late: up(late, 4), 'sg-y': { kind: 'pool', mode: 'first', spillMembers: 2, members: ['slow', 'fast', 'late'] } },
    { move: { checkMs: 50, afterMs: 300 }, members: { slow: { lanes: 1, start: 1 }, fast: { lanes: 2, start: 2 }, late: { lanes: 4, start: 4 } } });
  try {
    // fast is off when the requests come, so all queue at slow; late (outside spillMembers) never takes them for being busy
    const f = t.p.lanes().get('fast'); f.enabled = false; f.disabledUntil = Infinity;
    const pending = Promise.all(Array.from({ length: 4 }, (_, i) => ask(t.base, 'sg-y', `item ${i}`)));
    await sleep(500);
    assert.equal(late.chat().length, 0, 'late takes nothing from a merely busy member');
    f.enabled = true; f.disabledUntil = 0;
    const out = await within(pending, 3000, 'the wait case');
    assert.deepEqual(out.map((o) => o.status), Array(4).fill(200));
    assert.equal(late.chat().length, 0);
    assert.equal(slow.chat().length + fast.chat().length, 4, 'each request ran once');
    assert.ok(fast.chat().length >= 3, `fast took the waiting ones (${fast.chat().length})`);
  } finally { await t.close(); await slow.close(); await fast.close(); await late.close(); }
});
