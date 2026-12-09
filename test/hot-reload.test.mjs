// Hot configuration reload (`pworker reload`, SIGHUP) and the drain of `pworker stop --drain`: a new configuration is applied in
// place, with the requests already queued and running, the account pacing history and the lane state kept; an invalid one changes
// nothing; a removed engine's queued pool requests move to other members while its running ones finish.
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import http from 'node:http';
import { createProxy } from '../lib/core.mjs';
import { createPworkerServer } from '../lib/server.mjs';

/** A fake OpenAI-compatible engine: `respond(user)` -> {status?, headers?, json?, content?}; records each chat request. */
async function fakeEngine(name, respond = async () => ({})) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (req.method !== 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[]}'); }
    const user = JSON.parse(Buffer.concat(chunks).toString('utf8')).messages.at(-1).content;
    requests.push(user);
    const r = (await respond(user)) ?? {};
    res.writeHead(r.status ?? 200, { 'content-type': 'application/json', ...(r.headers ?? {}) });
    res.end(JSON.stringify(r.json ?? { choices: [{ message: { role: 'assistant', content: r.content ?? `from ${name}: ${user}` }, finish_reason: 'stop' }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); } };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (server) => new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
const up = (fake, maxConcurrent) => ({ baseUrl: fake.url, retry: { max: 0, max5xx: 0 }, limits: { maxConcurrent } });

async function setup(config) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pworker-reload-'));
  const p = createProxy({ config: { policy: { allowedPurposes: ['*'] }, ...config }, env: {}, dataDir, cacheDir: dataDir + '-cache' });
  const port = await listen(p.server);
  const close = async () => { p.lanes()?.close(); p.server.close(); p.server.closeAllConnections?.(); rmSync(dataDir, { recursive: true, force: true }); rmSync(dataDir + '-cache', { recursive: true, force: true }); };
  return { base: `http://127.0.0.1:${port}`, p, close };
}
const ask = (base, model, content) => fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pworker-purpose': 'test:reload' },
  body: JSON.stringify({ model, messages: [{ role: 'user', content }] }) }).then(async (r) => ({ status: r.status, member: r.headers.get('x-pworker-pool-member'), retryAfter: r.headers.get('retry-after'), text: await r.text() }));
const within = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(`${what}: not done within ${ms} ms`); })]);

test('a reload changes the pool order while requests are queued and in flight: none is lost or sent twice, pacing history and lane state stay', async () => {
  const a = await fakeEngine('a', async () => { await sleep(150); return {}; });
  const b = await fakeEngine('b', async () => { await sleep(20); return {}; });
  const lanes = { timers: false, move: { checkMs: 50, afterMs: 60_000 }, members: { a: { lanes: 1, start: 1, rate: { account: 'acct', perMinute: 6000 } }, b: { lanes: 4, start: 4 } } };
  const config = { defaultUpstream: 'a', upstreams: { a: up(a, 1), b: up(b, 4), sg: { kind: 'pool', mode: 'first', spill: false, members: ['a', 'b'] } }, lanes };
  const t = await setup(config);
  try {
    // mode first without spill: every request goes to a (1 lane); one runs, the others wait in a's queue
    const before = Array.from({ length: 6 }, (_, i) => ask(t.base, 'sg', `old ${i}`));
    await sleep(80);
    assert.equal(t.p.limiters.a.active, 1, 'one request in flight at a');
    assert.ok(t.p.limiters.a.depth >= 4, `requests queued at a (${t.p.limiters.a.depth})`);
    const limiterA = t.p.limiters.a, stateA = t.p.lanes().get('a'), account = stateA.account, sentBefore = account.sent.length;
    assert.ok(sentBefore >= 1);
    const r = t.p.reload({ ...config, upstreams: { ...config.upstreams, sg: { kind: 'pool', mode: 'first', spill: false, members: ['b', 'a'] } } });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(r.changes.includes('pool sg: members a, b -> b, a'), r.changes.join('\n'));
    // new requests follow the new order
    const after = await within(Promise.all(Array.from({ length: 3 }, (_, i) => ask(t.base, 'sg', `new ${i}`))), 3000, 'new requests');
    assert.deepEqual(after.map((o) => o.member), ['b', 'b', 'b']);
    const old = await within(Promise.all(before), 5000, 'queued requests');
    assert.deepEqual(old.map((o) => o.status), Array(6).fill(200));
    // every request reached exactly one engine, once
    const all = [...a.requests, ...b.requests];
    assert.equal(all.length, 9, all.join(','));
    assert.equal(new Set(all).size, 9, 'no request duplicated');
    for (let i = 0; i < 6; i++) assert.ok(old[i].text.includes(`old ${i}`));
    // the same queue, lane state and account (pacing history) as before the reload
    assert.equal(t.p.limiters.a, limiterA);
    assert.equal(t.p.lanes().get('a'), stateA);
    assert.equal(stateA.account, account, 'the account object is kept');
    assert.ok(account.sent.length >= sentBefore, 'the account history of sends is kept');
    assert.equal(stateA.served, a.requests.length, 'the served counter counts across the reload');
  } finally { await t.close(); await a.close(); await b.close(); }
});

test('an invalid configuration is refused whole: nothing changes', async () => {
  const a = await fakeEngine('a');
  const b = await fakeEngine('b');
  const config = { defaultUpstream: 'a', upstreams: { a: up(a, 2), b: up(b, 2), sg: { kind: 'pool', mode: 'first', members: ['a', 'b'] } }, lanes: { timers: false, members: { a: { lanes: 2 }, b: { lanes: 2 } } } };
  const t = await setup(config);
  try {
    assert.equal((await ask(t.base, 'sg', 'x')).member, 'a');
    const was = t.p.config, pool = t.p.pools.sg, limiter = t.p.limiters.a, lanesA = limiter.maxConcurrent;
    const bad = [
      { ...config, upstreams: { ...config.upstreams, c: up(b, 1), sg: { kind: 'pool', mode: 'first', members: ['b', 'ghost'] } } },
      { ...config, upstreams: { ...config.upstreams, sg: { kind: 'pool', mode: 'sideways', members: ['b', 'a'] } } },
      { ...config, lanes: { ...config.lanes, answerFormats: { judge: '([unclosed' } }, upstreams: { ...config.upstreams, sg: { kind: 'pool', members: ['b', 'a'] } } },
      { ...config, upstreams: { ...config.upstreams, a: { ...up(a, 0) } } },
    ];
    for (const next of bad) {
      const r = t.p.reload(next);
      assert.equal(r.ok, false);
      assert.ok(r.errors.length, 'errors reported');
      assert.equal(t.p.config, was, 'the configuration object is unchanged');
      assert.equal(t.p.pools.sg, pool);
      assert.deepEqual(pool.members, ['a', 'b'], 'the pool order is unchanged');
      assert.equal(t.p.upstreams.c, undefined, 'no provider was added');
      assert.equal(t.p.limiters.a, limiter);
      assert.equal(t.p.limiters.a.maxConcurrent, lanesA);
    }
    assert.match(t.p.reload(bad[0]).errors.join(' '), /member ghost is not a configured provider/);
    assert.match(t.p.reload(bad[1]).errors.join(' '), /mode/);
    assert.match(t.p.reload(bad[2]).errors.join(' '), /lanes\.answerFormats\.judge/);
    assert.equal((await ask(t.base, 'sg', 'y')).member, 'a', 'requests still served by the old order');
  } finally { await t.close(); await a.close(); await b.close(); }
});

test('an engine removed with queued work: its running request finishes there, its queued ones move to another member', async () => {
  const a = await fakeEngine('a', async () => { await sleep(300); return {}; });
  const b = await fakeEngine('b', async () => { await sleep(20); return {}; });
  const lanes = { timers: false, move: { checkMs: 50, afterMs: 60_000 }, members: { a: { lanes: 1, start: 1 }, b: { lanes: 4, start: 4 } } };
  const config = { defaultUpstream: 'b', upstreams: { a: up(a, 1), b: up(b, 4), sg: { kind: 'pool', mode: 'first', spill: false, members: ['a', 'b'] } }, lanes };
  const t = await setup(config);
  try {
    const pending = Promise.all(Array.from({ length: 5 }, (_, i) => ask(t.base, 'sg', `item ${i}`)));
    await sleep(80);
    assert.equal(t.p.limiters.a.active, 1);
    assert.equal(t.p.limiters.a.depth, 4, 'four requests wait at a');
    const { a: _gone, ...rest } = config.upstreams;
    const r = t.p.reload({ ...config, upstreams: { ...rest, sg: { kind: 'pool', mode: 'first', spill: false, members: ['b'] } }, lanes: { ...lanes, members: { b: lanes.members.b } } });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(r.changes.includes('provider a removed'), r.changes.join('\n'));
    assert.deepEqual(r.retired, ['a'], 'a finishes its requests before it is dropped');
    const out = await within(pending, 3000, 'the removed engine case');
    assert.deepEqual(out.map((o) => o.status), Array(5).fill(200));
    assert.equal(a.requests.length, 1, 'only the request already sent to a ran there');
    assert.equal(b.requests.length, 4, 'the queued ones went to b');
    assert.equal(new Set([...a.requests, ...b.requests]).size, 5, 'each request ran once');
    await sleep(1200);
    assert.equal(t.p.limiters.a, undefined, 'the idle queue of the removed engine is dropped');
    assert.equal(t.p.upstreams.a, undefined);
    assert.equal(t.p.lanes().status().members.find((m) => m.upstream === 'a')?.removed, true);
  } finally { await t.close(); await a.close(); await b.close(); }
});

test('a reload applies limits, lane targets and rate settings in place, adds providers, and keeps settings that need a restart', async () => {
  const a = await fakeEngine('a');
  const c = await fakeEngine('c');
  const config = { defaultUpstream: 'a', dataDir: '/nowhere/data', upstreams: { a: up(a, 2), sg: { kind: 'pool', members: ['a'] } }, lanes: { timers: false, members: { a: { lanes: 2, start: 1, rate: { account: 'acct', perMinute: 30 } } } } };
  const t = await setup(config);
  try {
    await ask(t.base, 'sg', 'warm');
    const account = t.p.lanes().get('a').account;
    const next = { ...config, dataDir: '/elsewhere/data', upstreams: { a: { ...up(a, 2), limits: { maxConcurrent: 2, maxPerMinute: 99 } }, c: up(c, 3), sg: { kind: 'pool', mode: 'overflow', members: ['c', 'a'] } },
      lanes: { timers: false, members: { a: { lanes: 6, start: 3, rate: { account: 'acct', perMinute: 45 } }, c: { lanes: 3, start: 3 } } } };
    const r = t.p.reload(next);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(r.restartNeeded, ['dataDir']);
    assert.equal(t.p.config.dataDir, '/nowhere/data', 'a setting read at start keeps its running value');
    assert.equal(t.p.limiters.a.maxPerMinute, 99);
    const st = t.p.lanes().get('a');
    assert.equal(st.max, 6); assert.equal(st.lanes, 3, 'raised to the new floor');
    assert.equal(t.p.limiters.a.maxConcurrent, 3, 'the queue follows the lanes, not limits.maxConcurrent');
    assert.equal(st.account, account); assert.equal(account.perMinute, 45, 'a newly configured rate is in force');
    assert.equal(t.p.pools.sg.config.mode, 'overflow');
    assert.equal((await ask(t.base, 'sg', 'z')).member, 'c', 'the added provider serves');
  } finally { await t.close(); await a.close(); await c.close(); }
});

test('drain: new requests get a retryable 503, the requests in progress finish', async () => {
  const a = await fakeEngine('a', async () => { await sleep(300); return {}; });
  const t = await setup({ defaultUpstream: 'a', upstreams: { a: up(a, 2) } });
  try {
    const running = ask(t.base, 'm', 'long');
    await sleep(80);
    assert.equal(t.p.inFlight(), 1);
    t.p.drain();
    const refused = await ask(t.base, 'm', 'late');
    assert.equal(refused.status, 503);
    assert.equal(JSON.parse(refused.text).error.type, 'draining');
    assert.ok(Number(refused.retryAfter) > 0, 'retry-after makes it a capacity signal clients retry');
    const done = await running;
    assert.equal(done.status, 200);
    assert.equal(t.p.inFlight(), 0);
    assert.deepEqual(a.requests, ['long']);
    t.p.drainDone();
  } finally { await t.close(); await a.close(); }
});

test('the server routes: reload re-reads the configuration (a bad one is refused), drain finishes then calls onDrained', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pworker-reload-server-'));
  const a = await fakeEngine('a', async () => { await sleep(200); return {}; });
  const base = { dataDir: path.join(root, 'data'), taskHome: root, defaultUpstream: 'a', providers: { a: up(a, 2), sg: { kind: 'pool', members: ['a'] } }, tiers: {}, lanes: { timers: false }, policy: { allowedPurposes: ['*'] } };
  let current = base, drained = null;
  const logs = [];
  const server = await createPworkerServer({ config: base, env: {}, loadConfig: () => (typeof current === 'function' ? current() : current), onDrained: (r) => { drained = r; }, log: (l) => logs.push(l) });
  const { port } = await server.listen(0);
  const url = `http://127.0.0.1:${port}`;
  const post = (p, body = {}) => fetch(url + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }));
  try {
    current = { ...base, providers: { ...base.providers, sg: { kind: 'pool', mode: 'overflow', members: ['a'] } } };
    const ok = await post('/v1/control/reload');
    assert.equal(ok.status, 200); assert.equal(ok.json.ok, true);
    assert.ok(ok.json.summary[0].startsWith('configuration reloaded: 1 change'), ok.json.summary.join('\n'));
    assert.ok(logs.some((l) => l.includes('pool sg.mode: (none) -> "overflow"')), logs.join('\n'));
    current = () => { throw new SyntaxError('Unexpected token } in JSON'); };
    const bad = await post('/v1/control/reload');
    assert.equal(bad.status, 422); assert.equal(bad.json.ok, false);
    assert.match(bad.json.summary.join('\n'), /refused.*kept[\s\S]*could not be read/);
    assert.equal(server.core.pools.sg.config.mode, 'overflow', 'the last good configuration stays');
    // drain: the running request finishes, a new one and a new task are refused with 503 + retry-after
    const running = fetch(url + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pworker-purpose': 'test:reload' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'long' }] }) });
    await sleep(60);
    const d = await post('/v1/control/drain', { timeoutS: 10 });
    assert.equal(d.status, 202); assert.equal(d.json.in_flight, 1);
    const task = await post('/v1/tasks', { task: { begin: { tier: null, code: 'this.end(1)' } } });
    assert.equal(task.status, 503);
    assert.equal((await running).status, 200);
    await within(server.drained(), 3000, 'the drain');
    assert.deepEqual(drained, { left: 0 });
    assert.ok(logs.includes('drained: every request in progress has finished'), logs.join('\n'));
  } finally { await server.close(); await a.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
