// Prompt-cache-aware slot placement (lib/slot-cache.mjs, lib/limiter.mjs placer, lib/core.mjs): prefixes and their families, the
// choice of request and slot, the families' shares of the slots, bounded reordering, and the proxy against a fake llama.cpp server whose
// slots keep the last prompt they processed.
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promptText, prefixBlocks, sharedBlocks, prefixOf, timingsOf, createSlotCache, SLOT_CACHE_DEFAULTS } from '../lib/slot-cache.mjs';
import { Limiter } from '../lib/limiter.mjs';
import { createProxy } from '../lib/core.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A distinct text of n characters per seed (a shared instruction block of one prompt family). */
const big = (seed, n = 3000) => { let x = seed * 2654435761 % 4294967296, out = ''; for (let i = 0; i < n; i++) { x = (x * 1664525 + 1013904223) % 4294967296; out += String.fromCharCode(97 + (x >>> 24) % 26); } return out; };
const chat = (system, user) => ({ model: 'm', messages: [{ role: 'system', content: system }, { role: 'user', content: user }] });

test('prefixes: block hashes chain, shared blocks, families, the explicit header, timings', () => {
  const a = prefixOf(chat(big(1), 'item one')), b = prefixOf(chat(big(1), 'item two')), c = prefixOf(chat(big(2), 'item one'));
  assert.equal(a.family, b.family);
  assert.notEqual(a.family, c.family);
  const whole = Math.floor(promptText(chat(big(1), '')).length / SLOT_CACHE_DEFAULTS.blockChars);
  assert.ok(sharedBlocks(a.blocks, b.blocks) >= whole - 1, 'same system text: every whole block before the item is shared');
  assert.equal(sharedBlocks(a.blocks, c.blocks), 0);
  assert.equal(sharedBlocks(prefixBlocks('x'.repeat(1000), 100), prefixBlocks('x'.repeat(500) + 'y'.repeat(500), 100)), 5);
  assert.equal(prefixOf(chat('s', 'u'), { header: 'judge-v2' }).family, prefixOf(chat('other', 'x'), { header: 'judge-v2' }).family);
  assert.equal(prefixOf({ input: 'embedding' }), null);
  assert.deepEqual(timingsOf({ timings: { prompt_n: 10, cache_n: 90, prompt_ms: 5.5 } }), { promptN: 10, cacheN: 90, promptMs: 5.5, predictedN: null, predictedMs: null });
  assert.deepEqual(timingsOf({ timings: { prompt_n: 1, cache_n: 0, prompt_ms: 2, predicted_n: 40, predicted_ms: 8000 } }), { promptN: 1, cacheN: 0, promptMs: 2, predictedN: 40, predictedMs: 8000 });
  assert.equal(timingsOf({ usage: {} }), null);
});

/** A queued job as the limiter holds it. */
const job = (body, queuedAt = Date.now(), purpose = 'p') => ({ meta: { purpose, prefix: prefixOf(body) }, queuedAt, priority: 1 });

test('choice: the request whose prefix an idle slot holds goes first; without a match a new family takes an empty slot', () => {
  const sc = createSlotCache({ name: 'u', baseUrl: 'http://x', options: { enabled: true, slots: 3, pollMs: 0 } });
  const A = (u) => chat(big(1), u), B = (u) => chat(big(2), u);
  const first = sc.choose(job(A('a1')), [], null);
  assert.equal(first.slot, 0); assert.equal(first.matched, 0);
  sc.started(0, job(A('a1'))); sc.ended(0);
  const second = sc.choose(job(B('b1')), [], null);
  assert.equal(second.slot, 1, 'a new family takes an empty slot, never the slot holding A');
  sc.started(1, job(B('b1'))); sc.ended(1);
  // the head is a B request; an A request queued behind it is the same priority: slot 0 (A) and slot 1 (B) are both idle
  const head = job(B('b2')), behind = job(A('a2'));
  const pick = sc.choose(head, [head, behind], null);
  assert.ok(pick.matched > 0);
  assert.equal(pick.slot, pick.job === head ? 1 : 0, 'each request goes to the slot holding its prefix');
  // busy slots are never named
  sc.started(0, behind); sc.started(1, head);
  const third = sc.choose(job(A('a3')), [], null);
  assert.equal(third.slot, 2);
  sc.started(2, job(A('a3')));
  assert.equal(sc.choose(job(A('a4')), [], null).slot, null, 'no idle slot: the server chooses');
  assert.equal(sc.view().counts.unplaced, 1);
});

test('choice: a request that waited past maxBypassMs goes next; disabled placement keeps the head and names no slot', () => {
  let t = 100_000;
  const sc = createSlotCache({ name: 'u', baseUrl: 'http://x', options: { enabled: true, slots: 2, pollMs: 0, maxBypassMs: 1000 }, now: () => t });
  sc.started(0, job(chat(big(1), 'x'))); sc.ended(0);
  const old = job(chat(big(3), 'old'), t - 5000), head = job(chat(big(1), 'new'), t - 10);
  const pick = sc.choose(head, [head, old], null);
  assert.equal(pick.job, old, 'the overdue request is not passed over by a better match');
  assert.equal(sc.view().counts.bypass, 1);
  const off = createSlotCache({ name: 'u', baseUrl: 'http://x', options: { slots: 2, pollMs: 0 } });
  assert.deepEqual(off.choose(head, [head, old], null), { job: head, slot: null });
});

test('shares: a family over its share of the slots gives one up before a family within its share', () => {
  const sc = createSlotCache({ name: 'u', baseUrl: 'http://x', options: { enabled: true, slots: 4, pollMs: 0 } });
  const A = (u) => job(chat(big(1), u)), B = (u) => job(chat(big(2), u)), C = (u) => job(chat(big(3), u));
  sc.started(0, A('1')); sc.started(1, A('2')); sc.started(2, A('3')); sc.started(3, B('1'));
  for (const s of [0, 1, 2, 3]) sc.ended(s);
  // demand: A 1 queued, B 3 queued, C 2 queued; four slots: A's share is 1 (it holds 3), B's 2 (holds 1)
  const limiter = { queue: [A('q'), B('q1'), B('q2'), B('q3'), C('q1'), C('q2')], running: new Map() };
  const pick = sc.choose(C('new'), [], limiter);
  assert.ok([0, 1, 2].includes(pick.slot), `C takes one of A's surplus slots, not B's slot 3 (got ${pick.slot})`);
});

test('limiter: when a slot frees, the queued request matching its prefix starts before the head of another family', async () => {
  const sc = createSlotCache({ name: 'u', baseUrl: 'http://x', options: { enabled: true, slots: 2, pollMs: 0 } });
  const l = new Limiter({ maxConcurrent: 2 }); l.placer = sc;
  const started = [], release = {};
  const run = (name, body) => l.schedule(({ slot }) => { started.push([name, slot]); return new Promise((ok) => { release[name] = ok; }); }, { purpose: 'p', prefix: prefixOf(body) }, 1);
  run('a1', chat(big(1), 'a1')); run('b1', chat(big(2), 'b1'));
  await sleep(0);
  run('b2', chat(big(2), 'b2')); run('a2', chat(big(1), 'a2'));
  await sleep(0);
  release.a1(); await sleep(0); await sleep(0);
  assert.deepEqual(started.map((x) => x[0]), ['a1', 'b1', 'a2'], 'a2 (same prefix as the freed slot) passes b2');
  assert.equal(started[2][1], started[0][1], 'on the slot that holds its prefix');
  release.b1(); await sleep(0); await sleep(0);
  assert.deepEqual(started[3], ['b2', started[1][1]]);
  release.a2(); release.b2();
});

/**
 * A fake llama.cpp server: `slots` slots; each keeps the last prompt it processed. A request with id_slot runs there (and counts a
 * collision when that slot is busy: inside llama.cpp it would wait); without id_slot it takes the least recently used idle slot. The
 * timings count four characters per token: cache_n is the prefix shared with the slot's last prompt, prompt_n the rest.
 */
function fakeLlama(slots = 4, ms = 15) {
  const state = Array.from({ length: slots }, () => ({ busy: false, prompt: '', used: 0 }));
  const stats = { requests: 0, collisions: 0, idSlot: 0 };
  let tick = 0;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/slots') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(state.map((s, id) => ({ id, is_processing: s.busy, n_prompt_tokens: s.prompt.length >> 2 })))); }
    if (req.method !== 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[{"id":"m"}]}'); }
    let raw = ''; for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    const text = body.messages.map((m) => `${m.role}:${m.content}`).join('\n');
    stats.requests += 1;
    let id = body.id_slot;
    if (id != null) { stats.idSlot += 1; if (state[id].busy) stats.collisions += 1; }
    else { const idle = state.map((s, k) => [s, k]).filter(([s]) => !s.busy).sort((a, b) => a[0].used - b[0].used); id = idle.length ? idle[0][1] : 0; }
    const s = state[id];
    while (s.busy) await sleep(2);
    s.busy = true; s.used = ++tick;
    let shared = 0; while (shared < text.length && shared < s.prompt.length && text[shared] === s.prompt[shared]) shared += 1;
    s.prompt = text;
    await sleep(ms);
    s.busy = false;
    const cacheN = shared >> 2, promptN = (text.length >> 2) - cacheN;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: promptN + cacheN, completion_tokens: 1 }, timings: { prompt_n: promptN, cache_n: cacheN, prompt_ms: promptN / 10, predicted_n: 30, predicted_ms: 2000 } }));
  });
  return { server, stats, state };
}
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

test('proxy: placed requests reuse their slot\'s cache far more than the server\'s own choice, never queue on a busy slot, and are measured', async (t) => {
  const run = async (enabled) => {
    const fake = fakeLlama(4);
    const port = await listen(fake.server);
    const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pworker-slots-'));
    const config = { defaultUpstream: 'llama', upstreams: { llama: { baseUrl: `http://127.0.0.1:${port}`, noKey: true, limits: { maxConcurrent: 4 }, retry: { max: 0, max5xx: 0, baseMs: 10, maxWaitMs: 100 }, formats: { openai: '/v1/chat/completions' }, slotCache: { enabled, slots: 4, pollMs: 0 } } }, cache: { defaultMode: 'off' } };
    const p = createProxy({ config, env: {}, dataDir });
    const pport = await listen(p.server);
    try {
      // five families of few-shot prompts, their requests interleaved: more families than slots, so the server's own choice thrashes
      const families = [1, 2, 3, 4, 5].map((k) => big(k, 4000));
      const bodies = [];
      for (let i = 0; i < 12; i++) for (const [k, f] of families.entries()) bodies.push({ purpose: `fam${k % 2}`, body: chat(f, `item ${i}`) });
      await Promise.all(bodies.map(({ purpose, body }) => fetch(`http://127.0.0.1:${pport}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pworker-purpose': purpose }, body: JSON.stringify(body) }).then((r) => r.json())));
      const view = p.slotCaches.llama.view();
      // each answer's own decode speed (timings predicted_n / predicted_ms: 30 tokens in 2 s) reaches the limiter, per purpose
      assert.deepEqual(p.limiters.llama.speedWithin(60_000), { requests: 60, tokens: 1800, per: 15 });
      assert.equal(p.limiters.llama.byPurpose().fam0.tokensPerSec10m, 15);
      return { fake: fake.stats, view };
    } finally { for (const s of [p.server, fake.server]) { s.close(); s.closeAllConnections?.(); } fs.rmSync(dataDir, { recursive: true, force: true }); }
  };
  const off = await run(false), on = await run(true);
  assert.equal(on.fake.collisions, 0, 'a placed request never waits behind another one on its slot');
  assert.equal(on.fake.idSlot, on.fake.requests);
  assert.equal(off.fake.idSlot, 0, 'placement off: no id_slot is sent');
  const hitOn = on.view.placedOn.cacheHitShare, hitOff = off.view.placedOff.cacheHitShare;
  t.diagnostic(`cache hit share: placement on ${hitOn}, off ${hitOff}`);
  assert.ok(hitOn > hitOff + 0.2, `cache hit share on ${hitOn} vs off ${hitOff}`);
  assert.equal(on.view.placedOn.requests, 60);
  assert.ok(Object.keys(on.view.byFamily).length >= 5);
  assert.deepEqual(Object.keys(on.view.byPurpose).sort(), ['fam0', 'fam1']);
});

test('slot view: the poll marks a slot running a task the proxy did not send as foreign and never names it', async () => {
  const fake = fakeLlama(2);
  const port = await listen(fake.server);
  try {
    const sc = createSlotCache({ name: 'u', baseUrl: `http://127.0.0.1:${port}`, options: { enabled: true, pollMs: 0 } });
    fake.state[0].busy = true; fake.state[0].prompt = 'someone else';
    await sc.poll();
    assert.equal(sc.view().slots.length, 2, 'the slot count is learned from /slots');
    assert.equal(sc.view().slots[0].foreign, true);
    assert.equal(sc.choose(job(chat(big(1), 'x')), [], null).slot, 1);
    fake.state[0].busy = false;
    await sc.poll();
    assert.equal(sc.view().slots[0].foreign, false);
    sc.stop();
  } finally { fake.server.close(); fake.server.closeAllConnections?.(); }
});
