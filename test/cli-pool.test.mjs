// Upstreams of kind `cli` (lib/cli-upstream.mjs) and `pool` (lib/pool.mjs), with fake command-line clients: a node script that
// answers by its model name. No real client is run.
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync as require_mkdir, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxy, normalizeConfig } from '../lib/core.mjs';
import { promptOf, classify, expandCliProviders, ADAPTERS } from '../lib/cli-upstream.mjs';
import { canaryPasses, agreementKey } from '../lib/pool.mjs';
import { validateTask } from '../lib/pworker/task.mjs';

const dir = mkdtempSync(join(tmpdir(), 'pworker-cli-'));
const FLAG = join(dir, 'liar-fixed');
// The fake client: argv = [promptFile, model]. Models: good (judges WRONGCASE as wrong), liar (always ok), noformat, limited, broken, slow.
const FAKE = join(dir, 'fake-cli.mjs');
writeFileSync(FAKE, `
import { readFileSync, existsSync } from 'node:fs';
const [file, model] = process.argv.slice(2);
const p = readFileSync(file, 'utf8');
const wrong = p.includes('WRONGCASE');
if (model === 'quota') { process.stderr.write('Error: Agent error: Your daily usage quota has been exhausted.'); process.exit(1); }
if (model === 'throttle2') {
  // a quota refusal on the first two calls, then answers (a throttler that recovers)
  const { writeFileSync: w } = await import('node:fs');
  const f = ${JSON.stringify(join(dir, 'thr-count'))}; const n = existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0; w(f, String(n + 1));
  if (n < 2) { process.stderr.write('Error: Agent error: Your daily usage quota has been exhausted.'); process.exit(1); }
}
if (model === 'resetsoon') {
  // a short-window rate limit that names its reset time, once
  const { writeFileSync: w } = await import('node:fs');
  const f = ${JSON.stringify(join(dir, 'reset-count'))}; const n = existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0; w(f, String(n + 1));
  if (n < 1) { process.stderr.write('Error: Agent error: Reached request rate limit. Your limit will reset in 1 second (at 13:46 UTC).'); process.exit(1); }
}
if (model === 'limited') { process.stderr.write('Error: rate limit exceeded, try again later'); process.exit(1); }
if (model === 'broken') { process.stderr.write('internal error'); process.exit(3); }
if (model === 'nologin') { process.stderr.write('You are not logged in. Please log in.'); process.exit(1); }
if (model === 'slow') await new Promise((r) => setTimeout(r, 400));
if (model === 'noformat') { console.log('I think it is probably fine.'); process.exit(0); }
if (p.includes('MULTI')) {
  // two items: good says 1 wrong, 2 ok; liar 1 ok, 2 wrong; half 1 wrong, 2 wrong
  const v = { good: ['wrong', 'ok'], liar: ['ok', 'wrong'], half: ['wrong', 'wrong'] }[model] ?? ['ok', 'ok'];
  console.log('1 g1 ok ' + model); console.log('1 GOAL ' + v[0]); console.log('2 g1 ok ' + model); console.log('2 GOAL ' + v[1]); process.exit(0);
}
const liar = model === 'liar' && !existsSync(${JSON.stringify(FLAG)});
console.log('1 g1 ok');
console.log(wrong && !liar ? '1 GOAL wrong none it says nothing' : '1 GOAL ok');
`);
// Fake opencode and copilot: they print what the real clients print.
const FAKE_OC = join(dir, 'fake-opencode.mjs');
writeFileSync(FAKE_OC, `
const args = process.argv.slice(2), prompt = args.at(-1), m = args[args.indexOf('-m') + 1];
const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
const ev = (o) => console.log(JSON.stringify(o));
if (m === 'x/limited') { ev({ type: 'error', error: { type: 'unknown', message: 'Rate limit exceeded: free tier, try again in 60s' } }); process.exit(0); }
ev({ type: 'step_start', part: { type: 'step-start' } });
ev({ type: 'text', part: { messageID: 'm1', type: 'text', text: 'denied=' + Object.keys(cfg.permission || {}).length + ' ' + (prompt.includes('Do not use any tools') ? 'notools' : 'tools') + ' model=' + m } });
ev({ type: 'step_finish', part: { type: 'step-finish', cost: 0.0012, tokens: { input: 100, output: 7, reasoning: 3, cache: { read: 40, write: 0 } } } });
`);
const FAKE_CP = join(dir, 'fake-copilot.mjs');
writeFileSync(FAKE_CP, `
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const f = args[args.indexOf('--usage-output-file') + 1];
if (!args.includes('--available-tools=')) { console.log('TOOLS ON'); process.exit(0); }
writeFileSync(f, JSON.stringify({ totalNanoAiu: 33050000, totalPremiumRequestCost: 1, tokenDetails: { input: { tokenCount: 3280 }, cache_read: { tokenCount: 20 }, output: { tokenCount: 5 } } }));
console.log('Blue');
`);

const fakeUp = (model, extra = {}) => ({ kind: 'cli', adapter: 'command', command: process.execPath, args: [FAKE, '{promptFile}', '{model}'], model, workdir: dir, retry: { max: 0, max5xx: 0 }, ...extra });
const listen = (server) => new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
const chat = (base, path, content, headers = {}, extra = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ model: 'whatever', messages: [{ role: 'user', content }], ...extra }) });
const canaryFile = join(dir, 'canaries.jsonl');
writeFileSync(canaryFile, [
  { kind: 'goal-judge', messages: [{ role: 'user', content: 'canary WRONGCASE' }], expect: { match: '(?m)GOAL wrong' } },
  { kind: 'goal-judge', messages: [{ role: 'user', content: 'canary fine' }], expect: { noMatch: 'wrong' } },
].map((x) => JSON.stringify(x)).join('\n') + '\n');

async function setup(upstreams, { control = null, extra = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pworker-clid-'));
  const config = { defaultUpstream: Object.keys(upstreams)[0], upstreams, policy: { allowedPurposes: ['*'] }, ...extra };
  const p = createProxy({ config, env: {}, dataDir, cacheDir: dataDir + '-cache', control });
  const port = await listen(p.server);
  const close = async () => { p.server.close(); p.server.closeAllConnections?.(); rmSync(dataDir, { recursive: true, force: true }); rmSync(dataDir + '-cache', { recursive: true, force: true }); };
  return { base: `http://127.0.0.1:${port}`, p, dataDir, close };
}
const records = (d) => readdirSync(d).filter((f) => f.endsWith('.jsonl')).flatMap((f) => readFileSync(join(d, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));

test.after(() => rmSync(dir, { recursive: true, force: true }));

test('prompt of the messages, error classes, model expansion', () => {
  assert.equal(promptOf([{ role: 'user', content: 'hi' }]), 'hi');
  assert.equal(promptOf([{ role: 'system', content: 'S' }, { role: 'user', content: [{ type: 'text', text: 'U' }] }]), 'S\n\nU');
  assert.match(promptOf([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }]), /USER:\na\n\nASSISTANT:\nb\n\nUSER:\nc/);
  assert.equal(classify('429 Too Many Requests'), 'rate_limit');
  assert.equal(classify('Error: not logged in'), 'auth');
  assert.equal(classify('segfault'), 'failed');
  const ups = expandCliProviders({ oc: { kind: 'cli', adapter: 'opencode', models: { a: 'p/a', b: 'p/b' }, perModel: { b: { limits: { maxConcurrent: 4 } } } }, other: { baseUrl: 'x' } });
  assert.deepEqual(Object.keys(ups).sort(), ['oc', 'oc-a', 'oc-b', 'other']);
  assert.equal(ups['oc-b'].model, 'p/b'); assert.equal(ups['oc-b'].limits.maxConcurrent, 4); assert.equal(ups.oc.model, 'p/a');
  const n = normalizeConfig({ providers: { oc: { kind: 'cli', adapter: 'opencode', models: { a: 'p/a' } } } });
  assert.equal(n.upstreams['oc-a'].noKey, true); assert.equal(n.upstreams['oc-a'].baseUrl, 'cli://oc-a'); assert.equal(n.upstreams['oc-a'].timeoutMs, 300000);
  assert.ok(ADAPTERS.copilot && ADAPTERS.opencode && ADAPTERS.devin);
});

test('cli upstream: OpenAI answer, stream, usage logged, rate limit is a 429, a failure a 502, not logged in a 401', async () => {
  const t = await setup({ good: fakeUp('good'), limited: fakeUp('limited', { retryAfterMs: 7000 }), broken: fakeUp('broken'), nologin: fakeUp('nologin') });
  try {
    const r = await chat(t.base, '/u/good/v1/chat/completions', 'judge WRONGCASE');
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.choices[0].finish_reason, 'stop');
    assert.match(j.choices[0].message.content, /GOAL wrong/);
    assert.equal(j.model, 'good');
    const s = await chat(t.base, '/u/good/v1/chat/completions', 'fine', {}, { stream: true });
    assert.match(s.headers.get('content-type'), /event-stream/);
    assert.match(await s.text(), /GOAL ok[\s\S]*\[DONE\]/);
    const l = await chat(t.base, '/u/limited/v1/chat/completions', 'x');
    assert.equal(l.status, 429); assert.equal(l.headers.get('retry-after'), '7');
    assert.equal((await chat(t.base, '/u/broken/v1/chat/completions', 'x')).status, 502);
    assert.equal((await chat(t.base, '/u/nologin/v1/chat/completions', 'x')).status, 401);
    const recs = records(t.dataDir);
    assert.ok(recs.some((x) => x.upstream === 'good' && x.status === 200));
    assert.ok(recs.some((x) => x.upstream === 'limited' && x.status === 429));
    const h = await (await fetch(t.base + '/health')).json();
    assert.equal(h.upstreams.good.kind, 'cli');
  } finally { await t.close(); }
});

test('opencode and copilot adapters: tools denied, plain answer, tokens, cost and credits', () => {
  const oc = ADAPTERS.opencode, cp = ADAPTERS.copilot;
  const spec = oc.build({ up: {}, model: 'opencode/m', prompt: 'P' });
  assert.deepEqual(spec.args.slice(0, 4), ['run', '--standalone', '-m', 'opencode/m']);
  assert.equal(spec.args.at(-1), 'P');
  const perm = JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT).permission;
  for (const tool of ['read', 'edit', 'bash', 'webfetch', 'question']) assert.equal(perm[tool], 'deny');
  assert.ok(!spec.args.includes('--auto'));
  const out = [{ type: 'text', part: { messageID: 'a', text: 'thinking aloud' } }, { type: 'step_finish', part: { cost: 0.001, tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 4 } } } },
    { type: 'text', part: { messageID: 'b', text: 'FINAL' } }, { type: 'step_finish', part: { cost: 0.002, tokens: { input: 20, output: 3, cache: { read: 0 } } } }].map((x) => JSON.stringify(x)).join('\n');
  const p = oc.parse({ stdout: out, stderr: '', code: 0 });
  assert.equal(p.text, 'FINAL'); assert.deepEqual(p.usage, { in: 30, out: 6, cached: 4 }); assert.equal(p.usd, 0.003);
  const e = oc.parse({ stdout: JSON.stringify({ type: 'error', error: { message: 'Rate limit exceeded' } }), stderr: '', code: 0 });
  assert.equal(e.error.kind, 'rate_limit');
  const cs = cp.build({ up: {}, model: 'mai-code-2-flash', prompt: 'Q', dir });
  assert.ok(cs.args.includes('--available-tools=')); assert.ok(!cs.args.some((a) => /allow-all|yolo/.test(a)));
  writeFileSync(join(dir, 'usage.json'), JSON.stringify({ totalNanoAiu: 33050000, totalPremiumRequestCost: 1, tokenDetails: { input: { tokenCount: 3280 }, cache_read: { tokenCount: 20 }, output: { tokenCount: 5 } } }));
  const c = cp.parse({ stdout: 'Blue\n', stderr: '', code: 0, dir, up: { creditUsd: 0.01 } });
  assert.equal(c.text, 'Blue'); assert.equal(c.credits, 0.03305); assert.deepEqual(c.usage, { in: 3300, out: 5, cached: 20 }); assert.ok(Math.abs(c.usd - 0.0003305) < 1e-12);
});

test('opencode and copilot through the proxy with fake clients', async () => {
  // a wrapper command: node <fake script> <adapter args>
  const wrap = (script) => { const f = join(dir, `wrap-${Math.random().toString(36).slice(2)}.sh`); writeFileSync(f, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 }); return f; };
  const t = await setup({
    oc: { kind: 'cli', adapter: 'opencode', command: wrap(FAKE_OC), workdir: dir, models: { a: 'x/a', limited: 'x/limited' }, retry: { max: 0 } },
    cp: { kind: 'cli', adapter: 'copilot', command: wrap(FAKE_CP), workdir: dir, model: 'mai-code-2-flash', creditUsd: 0.01 },
  });
  try {
    const r = await chat(t.base, '/u/oc-a/v1/chat/completions', 'hello');
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.match(j.choices[0].message.content, /^denied=\d+ notools model=x\/a$/);
    assert.equal(j.usage.prompt_tokens, 100); assert.equal(j.usage.completion_tokens, 10); assert.equal(j.usage.cost, 0.0012);
    assert.equal((await chat(t.base, '/u/oc-limited/v1/chat/completions', 'hello')).status, 429);
    const c = await chat(t.base, '/u/cp/v1/chat/completions', 'sky?');
    assert.equal(c.status, 200);
    assert.equal((await c.json()).choices[0].message.content, 'Blue');
    const rec = records(t.dataDir).find((x) => x.upstream === 'cp');
    assert.equal(rec.credit_cost, 0.03305); assert.ok(rec.usd > 0);
    const oca = records(t.dataDir).find((x) => x.upstream === 'oc-a');
    assert.equal(oca.usd, 0.0012);
  } finally { await t.close(); }
});

const laneStates = async (base) => Object.fromEntries((await (await fetch(base + '/health')).json()).lanes.members.map((x) => [x.upstream, x]));
const FORMAT = { 'goal-judge': '(?m)^\\d+ GOAL (ok|wrong)' };
test('pool: spreads over members, disables a member that breaks the format or hits a rate limit, retries elsewhere', async () => {
  const t = await setup({
    a: fakeUp('good'), b: fakeUp('good'), nf: fakeUp('noformat'), rl: fakeUp('limited', { retry: { max: 3, baseMs: 10, maxWaitMs: 60000 } }),
    pool: { kind: 'pool', members: ['a', 'b', 'nf', 'rl'], answerFormats: FORMAT },
  }, { extra: { lanes: { timers: false, start: 2, health: { maxFormatFailures: 2 }, members: { a: { lanes: 2 }, b: { lanes: 2 } } } } });
  try {
    // a caller that waits for capacity and names the pool as its fallback: a member's 429 still goes back to the pool at once
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => chat(t.base, '/u/pool/v1/chat/completions', `item ${i} WRONGCASE`, { 'x-pworker-task-kind': 'goal-judge', 'x-pworker-wait-for-capacity': '1', 'x-pworker-fallback-to': 'pool' })));
    for (const r of answers) { assert.equal(r.status, 200); assert.match((await r.json()).choices[0].message.content, /GOAL wrong/); assert.match(r.headers.get('x-pworker-pool-member'), /^(a|b)$/); }
    const m = await laneStates(t.base);
    assert.equal(m.rl.enabled, false); assert.match(m.rl.reason, /rate limited/);
    assert.equal(m.nf.enabled, false); assert.match(m.nf.reason, /answer format/);
    assert.ok(m.a.served > 0 && m.b.served > 0, 'both good members served');
  } finally { await t.close(); }
});

test('a used-up daily quota is a 429 quota_exhausted with a long retry-after, and switches the lane off', async () => {
  const t = await setup({ q: fakeUp('quota'), g: fakeUp('good'), pool: { kind: 'pool', members: ['q', 'g'], mode: 'first' } }, { extra: { lanes: { timers: false } } });
  try {
    // through the pool first (a direct call would pause q's queue for the hour, and the pool would then skip it unasked)
    const r = await chat(t.base, '/u/pool/v1/chat/completions', 'x');
    assert.equal(r.status, 200); assert.equal(r.headers.get('x-pworker-pool-member'), 'g');
    const q = (await laneStates(t.base)).q;
    assert.equal(q.enabled, false); assert.match(q.reason, /quota is used up/);
    assert.ok(Date.parse(q.disabled_until) - Date.now() > 3000_000);
    const recs = readFileSync(join(t.dataDir, readdirSync(t.dataDir).find((f) => f.startsWith('requests-'))), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(recs.some((x) => x.upstream === 'q' && x.status === 429 && /quota_exhausted/.test(String(x.error))));
  } finally { await t.close(); }
});

test('pool: quality bars per task kind route only to members above the bar', async () => {
  const t = await setup({
    hi: fakeUp('good'), lo: fakeUp('good'),
    pool: { kind: 'pool', members: [{ upstream: 'hi', quality: { 'goal-judge': 0.9 } }, { upstream: 'lo', quality: { 'goal-judge': 0.5, refs: 0.9 } }], bars: { 'goal-judge': 0.8 } },
  }, { extra: { lanes: { timers: false } } });
  try {
    for (let i = 0; i < 4; i++) assert.equal((await chat(t.base, '/u/pool/v1/chat/completions', 'x', { 'x-pworker-task-kind': 'goal-judge' })).headers.get('x-pworker-pool-member'), 'hi');
    const r = await chat(t.base, '/u/pool/v1/chat/completions', 'x', { 'x-pworker-task-kind': 'unknown-kind' });
    assert.equal(r.status, 200);
  } finally { await t.close(); }
});

test('pool: canaries catch a drifting member, a test after the cool-down brings it back', async () => {
  rmSync(FLAG, { force: true });
  const t = await setup({
    good: fakeUp('good'), liar: fakeUp('liar'),
    pool: { kind: 'pool', members: ['good', 'liar'], answerFormats: FORMAT },
  }, { extra: { lanes: { timers: false, canaries: { file: canaryFile, every: 1, window: 4, minSamples: 4, minAccuracy: 0.75, probe: 4 }, health: { cooldownMs: 1 } } } });
  try {
    for (let i = 0; i < 24; i++) await chat(t.base, '/u/pool/v1/chat/completions', 'x', { 'x-pworker-task-kind': 'goal-judge' });
    let liar;
    for (let k = 0; k < 50; k++) { liar = (await laneStates(t.base)).liar; if (!liar.enabled) break; await new Promise((r) => setTimeout(r, 50)); }
    assert.equal(liar.enabled, false); assert.match(liar.reason, /canary accuracy/);
    writeFileSync(FLAG, 'fixed');
    // the probe passes only when every canary kind is answered right: canaries are random, so a few ticks may be needed
    const health = async () => (await laneStates(t.base)).liar;
    for (let k = 0; k < 5 && !(await health()).enabled; k++) { await new Promise((r) => setTimeout(r, 5)); await t.p.lanes().tick(); }
    assert.equal((await health()).enabled, true);
  } finally { rmSync(FLAG, { force: true }); await t.close(); }
});

test('pool: two members must agree; a split is decided by a third; no majority is a 409', async () => {
  rmSync(FLAG, { force: true });
  const t = await setup({
    g1: fakeUp('good'), g2: fakeUp('good'), liar: fakeUp('liar'),
    pool: { kind: 'pool', members: ['g1', 'liar', 'g2'], agreeKeys: { 'goal-judge': '(?m)^\\d+ GOAL (ok|wrong)' } },
    duo: { kind: 'pool', members: ['g1', 'liar'], agreeKeys: { 'goal-judge': '(?m)^\\d+ GOAL (ok|wrong)' } },
  }, { extra: { lanes: { timers: false } } });
  try {
    for (let i = 0; i < 3; i++) {
      const r = await chat(t.base, '/u/pool/v1/chat/completions', 'WRONGCASE', { 'x-pworker-task-kind': 'goal-judge', 'x-pworker-agree': '2' });
      assert.equal(r.status, 200);
      assert.match((await r.json()).choices[0].message.content, /GOAL wrong/);
      assert.match(r.headers.get('x-pworker-consensus'), /^(agree|arbiter)$/);
    }
    const s = await chat(t.base, '/u/duo/v1/chat/completions', 'WRONGCASE', { 'x-pworker-task-kind': 'goal-judge', 'x-pworker-agree': '2' });
    assert.equal(s.status, 409);
    assert.equal((await s.json()).error.type, 'agreement_split');
  } finally { await t.close(); }
});

test('request fallback: a dead or held upstream sends the request to the pool; overflow too', async () => {
  const dead = http.createServer(); const deadPort = await listen(dead); dead.close();
  const holds = { busy: ['gpu window'] };
  const control = { admit: async () => ({ ok: true, heldMs: 0 }), holds: () => holds, onRecord() {}, levelOf: () => null, purposeOf: () => null };
  const slow = http.createServer((req, res) => { setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: 'slow answer' }, finish_reason: 'stop' }] })); }, 300); });
  const slowPort = await listen(slow);
  const t = await setup({
    dead: { baseUrl: `http://127.0.0.1:${deadPort}`, noKey: true, retry: { max: 0, max5xx: 0 } },
    busy: { baseUrl: `http://127.0.0.1:${slowPort}`, noKey: true, limits: { maxConcurrent: 1 } },
    a: fakeUp('good'),
    pool: { kind: 'pool', members: ['a'] },
  }, { control, extra: { lanes: { timers: false } } });
  try {
    const r = await chat(t.base, '/u/dead/v1/chat/completions', 'x', { 'x-pworker-fallback-to': 'pool' });
    assert.equal(r.status, 200, await r.clone().text()); assert.equal(r.headers.get('x-pworker-pool-member'), 'a');
    const n = await chat(t.base, '/u/dead/v1/chat/completions', 'x');
    assert.equal(n.status, 502, 'without the header there is no fallback');
    const h = await chat(t.base, '/u/busy/v1/chat/completions', 'x', { 'x-pworker-fallback-to': 'pool', 'x-pworker-wait-for-capacity': '1' });
    assert.equal(h.status, 200); assert.equal(h.headers.get('x-pworker-pool-member'), 'a', 'a held upstream goes to the fallback at once');
    delete holds.busy;
    const plain = await chat(t.base, '/u/busy/v1/chat/completions', 'x', { 'x-pworker-fallback-to': 'pool' });
    assert.equal((await plain.json()).choices[0].message.content, 'slow answer', 'a healthy upstream answers itself');
    // overflow: one slot, busy; a request that may wait at most 50 ms goes to the pool
    await chat(t.base, '/u/busy/v1/chat/completions', 'x'); // a latency to measure the queue with
    const first = chat(t.base, '/u/busy/v1/chat/completions', 'x');
    await new Promise((r) => setTimeout(r, 30));
    const second = chat(t.base, '/u/busy/v1/chat/completions', 'x', { 'x-pworker-fallback-to': 'pool', 'x-pworker-overflow-ms': '50', 'x-pworker-wait-for-capacity': '1' });
    const [f, o] = await Promise.all([first, second]);
    assert.equal(f.status, 200); assert.equal(o.headers.get('x-pworker-pool-member'), 'a');
  } finally { await t.close(); slow.close(); slow.closeAllConnections?.(); }
});

test('pool modes: first keeps order; consensus asks the arbiter on a split and records every answer', async () => {
  rmSync(FLAG, { force: true });
  const KEY = { 'goal-judge': '(?m)^\\d+ GOAL (ok|wrong)' };
  const t = await setup({
    g1: fakeUp('good'), g2: fakeUp('good'), liar: fakeUp('liar'), arb: fakeUp('good'),
    firsts: { kind: 'pool', mode: 'first', members: ['g2', 'g1'] },
    judge: { kind: 'pool', mode: 'consensus', members: ['g1', 'liar'], arbiter: 'arb', agreeKeys: KEY },
    pair: { kind: 'pool', mode: 'consensus', members: ['g1', 'g2'], arbiter: 'arb', agreeKeys: KEY },
  }, { extra: { lanes: { timers: false } } });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await chat(t.base, '/u/firsts/v1/chat/completions', 'x')).headers.get('x-pworker-pool-member'), 'g2');
    const r = await chat(t.base, '/u/judge/v1/chat/completions', 'WRONGCASE', { 'x-pworker-task-kind': 'goal-judge', 'x-pworker-purpose': 'test-judge' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-pworker-consensus'), 'arbiter');
    assert.match((await r.json()).choices[0].message.content, /GOAL wrong/, 'the arbiter sides with the right engine');
    const a = await chat(t.base, '/u/pair/v1/chat/completions', 'WRONGCASE', { 'x-pworker-task-kind': 'goal-judge' });
    assert.equal(a.headers.get('x-pworker-consensus'), 'agree');
    const file = readdirSync(t.dataDir).find((f) => f.startsWith('consensus-'));
    const recs = readFileSync(join(t.dataDir, file), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(recs.length, 2);
    assert.equal(recs[0].outcome, 'arbiter'); assert.equal(recs[0].purpose, 'test-judge'); assert.equal(recs[0].answers.length, 2); assert.equal(recs[0].arbiter.upstream, 'arb'); assert.equal(recs[0].chosen, 'g1');
    assert.equal(recs[1].outcome, 'agree'); assert.equal(recs[1].arbiter, undefined);
  } finally { await t.close(); }
});

test('virtual models: a request naming a pool as its model is served by that pool, the URL upstream last', async () => {
  const t = await setup({ local: fakeUp('good'), down: fakeUp('broken'), g1: fakeUp('good'), 'sg-x': { kind: 'pool', members: ['g1'] }, 'sg-dead': { kind: 'pool', members: ['down'] } }, { extra: { lanes: { timers: false } } });
  try {
    const r = await chat(t.base, '/u/local/v1/chat/completions', 'x', {}, { model: 'sg-x' });
    assert.equal(r.status, 200); assert.equal(r.headers.get('x-pworker-upstream'), 'g1'); assert.equal(r.headers.get('x-pworker-pool'), 'sg-x');
    const g = await fetch(t.base + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'sg-x', messages: [{ role: 'user', content: 'x' }] }) });
    assert.equal(g.headers.get('x-pworker-upstream'), 'g1', 'the generic endpoint too');
    const d = await chat(t.base, '/u/local/v1/chat/completions', 'x', {}, { model: 'sg-dead' });
    assert.equal(d.status, 200); assert.equal(d.headers.get('x-pworker-upstream'), 'local', 'the URL upstream is the last resort');
    const plain = await chat(t.base, '/u/local/v1/chat/completions', 'x', {}, { model: 'qwen-whatever' });
    assert.equal(plain.headers.get('x-pworker-upstream'), 'local');
  } finally { await t.close(); }
});

test('consensus per item, no arbiter, onSplit mark: agreed items as answered, a split item is never accepted', async () => {
  const t = await setup({ g1: fakeUp('good'), liar: fakeUp('liar'),
    'sg-judge': { kind: 'pool', mode: 'consensus', members: ['g1', 'liar'], unit: 'item', onSplit: 'mark', agreeKeys: { 'goal-judge': '(?m)^\\W*(\\d+)\\W+GOAL\\W+(ok|wrong)' } } }, { extra: { lanes: { timers: false } } });
  try {
    const r = await chat(t.base, '/u/g1/v1/chat/completions', 'MULTI', { 'x-pworker-task-kind': 'goal-judge' }, { model: 'sg-judge' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-pworker-consensus'), 'split'); assert.equal(r.headers.get('x-pworker-split-items'), '1,2');
    assert.equal((await r.json()).choices[0].message.content, '1 g1 ok good\n1 GOAL wrong\n2 g1 ok liar\n2 GOAL wrong');
  } finally { await t.close(); }
});

test('dailyMax caps the calls of a client per day', async () => {
  const t = await setup({ c: fakeUp('good', { dailyMax: 2 }) });
  try {
    for (let i = 0; i < 2; i++) assert.equal((await chat(t.base, '/u/c/v1/chat/completions', 'x' + i, { 'x-pworker-cache': 'off' })).status, 200);
    const r = await chat(t.base, '/u/c/v1/chat/completions', 'y', { 'x-pworker-cache': 'off' });
    assert.equal(r.status, 429); assert.equal((await r.json()).error.type, 'quota_exhausted');
  } finally { await t.close(); }
});

test('pool mode confirm: the first judges, the next confirms only what it accepted; failures move down the list', async () => {
  rmSync(FLAG, { force: true });
  const KEY = { 'goal-judge': '(?m)^\\W*(\\d+)\\W+GOAL\\W+(ok|wrong)' };
  const t = await setup({ local: fakeUp('good'), down: fakeUp('broken'), g1: fakeUp('good'), liar: fakeUp('liar'), half: fakeUp('half'),
    judge: { kind: 'pool', mode: 'confirm', members: ['down', 'liar', 'g1'], agreeKeys: KEY, maxTries: 5 },
    rej: { kind: 'pool', mode: 'confirm', members: ['half', 'g1'], agreeKeys: KEY } }, { extra: { lanes: { timers: false } } });
  try {
    // down fails -> liar judges (1 ok, 2 wrong) -> g1 confirms item 1: it says wrong, so item 1 is a split, not accepted
    const r = await chat(t.base, '/u/local/v1/chat/completions', 'MULTI', { 'x-pworker-task-kind': 'goal-judge' }, { model: 'judge' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-pworker-upstream'), 'liar,g1'); assert.equal(r.headers.get('x-pworker-split-items'), '1');
    assert.equal((await r.json()).choices[0].message.content, '1 g1 ok good\n1 GOAL wrong\n2 g1 ok liar\n2 GOAL wrong');
    // the first rejects everything: no second call
    const q = await chat(t.base, '/u/local/v1/chat/completions', 'MULTI', { 'x-pworker-task-kind': 'goal-judge' }, { model: 'rej' });
    assert.equal(q.headers.get('x-pworker-upstream'), 'half'); assert.equal(q.headers.get('x-pworker-consensus'), 'first-rejects');
  } finally { await t.close(); }
});

test('pool mode overflow: the first member while it has a free lane, the next one takes the rest', async () => {
  const slowUp = (extra = {}) => ({ kind: 'cli', adapter: 'command', command: process.execPath, args: [FAKE, '{promptFile}', 'slow'], model: 'slow', workdir: dir, retry: { max: 0, max5xx: 0 }, ...extra });
  const t = await setup({ main: slowUp(), extra1: slowUp(), w: { kind: 'pool', mode: 'overflow', members: ['main', 'extra1'] } },
    { extra: { lanes: { timers: false, start: 2, members: { main: { lanes: 2 }, extra1: { lanes: 2 } } } } });
  try {
    const one = await chat(t.base, '/u/w/v1/chat/completions', 'x');
    assert.equal(one.headers.get('x-pworker-upstream'), 'main');
    const rs = await Promise.all(Array.from({ length: 4 }, () => chat(t.base, '/u/w/v1/chat/completions', 'x')));
    const by = rs.map((r) => r.headers.get('x-pworker-upstream')).sort();
    assert.deepEqual(by, ['extra1', 'extra1', 'main', 'main']);
  } finally { await t.close(); }
});

test('consensus per line: only the differing lines go to the arbiter', async () => {
  rmSync(FLAG, { force: true });
  const t = await setup({
    g1: fakeUp('good'), liar: fakeUp('liar'), arb: fakeUp('good'),
    judge: { kind: 'pool', mode: 'consensus', members: ['g1', 'liar'], arbiter: 'arb', unit: 'line' },
  }, { extra: { lanes: { timers: false } } });
  try {
    const r = await chat(t.base, '/u/judge/v1/chat/completions', 'WRONGCASE');
    assert.equal(r.status, 200);
    assert.equal((await r.json()).choices[0].message.content, '1 g1 ok\n1 GOAL wrong none it says nothing');
    const file = readdirSync(t.dataDir).find((f) => f.startsWith('consensus-'));
    const rec = JSON.parse(readFileSync(join(t.dataDir, file), 'utf8').trim());
    assert.equal(rec.outcome, 'arbiter-lines'); assert.equal(rec.differing_lines, 1);
  } finally { await t.close(); }
});

test('consensus per item: the arbiter decides only the items whose verdicts differ', async () => {
  const t = await setup({
    g1: fakeUp('good'), liar: fakeUp('liar'), arb: fakeUp('half'),
    judge: { kind: 'pool', mode: 'consensus', members: ['g1', 'liar'], arbiter: 'arb', unit: 'item', agreeKeys: { 'goal-judge': '(?m)^\\W*(\\d+)\\W+GOAL\\W+(ok|wrong)' } },
  }, { extra: { lanes: { timers: false } } });
  try {
    const r = await chat(t.base, '/u/judge/v1/chat/completions', 'MULTI', { 'x-pworker-task-kind': 'goal-judge' });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).choices[0].message.content, '1 g1 ok good\n1 GOAL wrong\n2 g1 ok liar\n2 GOAL wrong');
    const file = readdirSync(t.dataDir).find((f) => f.startsWith('consensus-'));
    const rec = JSON.parse(readFileSync(join(t.dataDir, file), 'utf8').trim());
    assert.equal(rec.outcome, 'arbiter-items'); assert.equal(rec.split_items, 2); assert.deepEqual(rec.chosen, { 1: 'g1', 2: 'liar' });
  } finally { await t.close(); }
});

test('routes: a purpose goes to its engine chain; the named upstream is the last resort', async () => {
  rmSync(FLAG, { force: true });
  const t = await setup({
    local: fakeUp('good'), down: fakeUp('broken'), g1: fakeUp('good'),
  }, { extra: { lanes: { timers: false }, routes: { 'judge-*': { mode: 'spread', members: ['g1'] }, 'dead-*': { members: ['down'] }, 'mix-*': { byKind: { 'goal-judge': { members: ['g1'] }, precheck: null } } } } });
  try {
    const r = await chat(t.base, '/u/local/v1/chat/completions', 'x', { 'x-pworker-purpose': 'judge-goals' });
    assert.equal(r.headers.get('x-pworker-pool-member'), 'g1');
    assert.equal(r.headers.get('x-pworker-pool'), 'route:judge-*');
    assert.equal(r.headers.get('x-pworker-upstream'), 'g1', 'the engine that answered');
    const o = await chat(t.base, '/u/local/v1/chat/completions', 'x', { 'x-pworker-purpose': 'other' });
    assert.equal(o.status, 200); assert.equal(o.headers.get('x-pworker-pool'), null, 'a purpose without a route goes where it was sent');
    const d = await chat(t.base, '/u/local/v1/chat/completions', 'x', { 'x-pworker-purpose': 'dead-x' });
    assert.equal(d.status, 200, 'a route whose engines fail falls back to the upstream the client named');
    assert.equal(d.headers.get('x-pworker-upstream'), 'local');
    const kj = await chat(t.base, '/u/local/v1/chat/completions', 'x', { 'x-pworker-purpose': 'mix-a', 'x-pworker-task-kind': 'goal-judge' });
    assert.equal(kj.headers.get('x-pworker-upstream'), 'g1');
    const kp = await chat(t.base, '/u/local/v1/chat/completions', 'x', { 'x-pworker-purpose': 'mix-a', 'x-pworker-task-kind': 'precheck' });
    assert.equal(kp.headers.get('x-pworker-upstream'), 'local', 'a kind routed to null goes where it was sent');
    const kn = await chat(t.base, '/u/local/v1/chat/completions', 'x', { 'x-pworker-purpose': 'mix-a' });
    assert.equal(kn.headers.get('x-pworker-upstream'), 'local', 'no kind and no "*": not routed');
    assert.match((await d.json()).choices[0].message.content, /GOAL ok/);
  } finally { await t.close(); }
});

test('vibe adapter: one turn, no tools, price from the configured rate when vibe reports none', () => {
  const d = mkdtempSync(join(tmpdir(), 'pworker-vibe-'));
  try {
    const up = { price: { inputPerM: 1, cachedPerM: 0.1, outputPerM: 2 } };
    const b = ADAPTERS.vibe.build({ up, model: 'deepseek-x', prompt: 'hi', dir: d });
    assert.deepEqual(b.args.slice(b.args.indexOf('--enabled-tools'), b.args.indexOf('--enabled-tools') + 2), ['--enabled-tools', 'none']);
    assert.ok(b.args.includes('--max-turns') && b.args[b.args.indexOf('--max-turns') + 1] === '1');
    require_mkdir(join(d, 'out'));
    writeFileSync(join(d, 'out', 'export.json'), JSON.stringify({ usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 10 }, cost_usd: 0, steps: 1, error: null }));
    const r = ADAPTERS.vibe.parse({ stdout: 'Blue\n', stderr: '', code: 0, dir: d, up });
    assert.equal(classify('Error: Upgrade to Pro to access this model (https://devin.ai/pricing)'), 'plan');
    assert.equal(r.text, 'Blue'); assert.equal(r.usd, +((600 * 1 + 400 * 0.1 + 10 * 2) / 1e6).toFixed(6));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('phase request options: fallback, overflowMs, taskKind, agree', () => {
  validateTask({ begin: { tier: 'small', template: 'x ${a}', request: { fallback: 'free-pool', overflowMs: 30000, taskKind: 'goal-judge', agree: 2 } } });
  assert.throws(() => validateTask({ begin: { tier: 'small', template: 'x ${a}', request: { agree: 5 } } }), /agree/);
  assert.throws(() => validateTask({ begin: { tier: 'small', template: 'x ${a}', request: { fallback: 'a b' } } }), /fallback/);
});

test('canary expectations and agreement keys', () => {
  assert.equal(canaryPasses('1 GOAL wrong none', { match: '(?m)GOAL wrong' }), true);
  assert.equal(canaryPasses('1 GOAL ok', { match: '(?m)GOAL wrong' }), false);
  assert.equal(canaryPasses('1 g1 ok\n1 GOAL ok', { noMatch: 'wrong' }), true);
  assert.equal(agreementKey('1 g1 ok\n1 GOAL Wrong merged', '(?m)^\\d+ GOAL (ok|wrong)'), 'wrong');
  assert.equal(agreementKey('  A  b ', null), 'a b');
});

test('agy adapter: one print-mode turn, plan mode, sandboxed, no auto-approval; json answer and tokens', () => {
  const b = ADAPTERS.agy.build({ up: { timeoutMs: 120_000 }, model: 'gemini-4-hydrogen-medium', prompt: 'hi' });
  assert.equal(b.args[0], '-p'); assert.equal(b.args[1], 'hi');
  assert.ok(b.args.includes('--sandbox')); assert.equal(b.args[b.args.indexOf('--mode') + 1], 'plan');
  assert.ok(!b.args.some((a) => /dangerously|skip-permissions/.test(a)));
  assert.equal(b.args[b.args.indexOf('--print-timeout') + 1], '120s');
  const out = JSON.stringify({ conversation_id: 'c1', status: 'SUCCESS', response: 'Blue\n', num_turns: 1, usage: { input_tokens: 100, output_tokens: 3, thinking_tokens: 2, cache_read_tokens: 40 } });
  const r = ADAPTERS.agy.parse({ stdout: out + '\n', stderr: '', code: 0, up: {} });
  assert.equal(r.text, 'Blue'); assert.deepEqual(r.usage, { in: 100, cached: 40, out: 5 }); assert.equal(r.toolCalls, 0);
  assert.deepEqual(r.cleanup, ['agy', ['conversations', 'clean', '--yes', 'c1']]);
  const e = ADAPTERS.agy.parse({ stdout: '', stderr: 'Error: quota exceeded for this model', code: 1, up: {} });
  assert.equal(e.error.kind, 'rate_limit');
});

test('pool spill: a first-mode member with no free lane yields to the next; waiting rounds retry and wait while all are down', async () => {
  const slowUp = (extra = {}) => ({ kind: 'cli', adapter: 'command', command: process.execPath, args: [FAKE, '{promptFile}', 'slow'], model: 'slow', workdir: dir, retry: { max: 0, max5xx: 0 }, ...extra });
  const t = await setup({ main: slowUp(), second: slowUp(), br: fakeUp('broken'), q: fakeUp('quota'),
    f: { kind: 'pool', mode: 'first', members: ['main', 'second'] },
    again: { kind: 'pool', mode: 'first', members: ['br'], rounds: 3, retryPauseMs: 50 },
    waits: { kind: 'pool', mode: 'first', members: ['q'], waitWhenDownMs: 1200, retryPauseMs: 100 } },
    { extra: { lanes: { timers: false, start: 1, members: { main: { lanes: 1 }, second: { lanes: 1 } } } } });
  try {
    const rs = await Promise.all(Array.from({ length: 2 }, () => chat(t.base, '/u/f/v1/chat/completions', 'x')));
    assert.deepEqual(rs.map((r) => r.headers.get('x-pworker-upstream')).sort(), ['main', 'second']);
    const a = await chat(t.base, '/u/again/v1/chat/completions', 'x');
    assert.equal(a.status, 503);
    assert.equal(records(t.dataDir).filter((x) => x.upstream === 'br').length, 3);
    const t0 = Date.now();
    const w = await chat(t.base, '/u/waits/v1/chat/completions', 'x');
    assert.equal(w.status, 503); assert.ok(Date.now() - t0 >= 1100, 'waited for a member to come back');
  } finally { await t.close(); }
});

test('spillMembers: busy work spills only among the first members; a late fallback serves only when they fail', async () => {
  const slowUp = (extra = {}) => ({ kind: 'cli', adapter: 'command', command: process.execPath, args: [FAKE, '{promptFile}', 'slow'], model: 'slow', workdir: dir, retry: { max: 0, max5xx: 0 }, ...extra });
  const t = await setup({ a: slowUp(), b: slowUp(), late: slowUp(), br: fakeUp('broken'),
    p: { kind: 'pool', mode: 'overflow', members: ['a', 'b', 'late'], spillMembers: 2 },
    q: { kind: 'pool', mode: 'first', members: ['br', 'late'], spillMembers: 1 } },
    { extra: { lanes: { timers: false, start: 1, members: { a: { lanes: 1 }, b: { lanes: 1 }, late: { lanes: 1 } } } } });
  try {
    const rs = await Promise.all(Array.from({ length: 4 }, () => chat(t.base, '/u/p/v1/chat/completions', 'x')));
    assert.ok(!rs.some((r) => r.headers.get('x-pworker-upstream') === 'late'));
    const q = await chat(t.base, '/u/q/v1/chat/completions', 'x');
    assert.equal(q.headers.get('x-pworker-upstream'), 'late');
  } finally { await t.close(); }
});

test('onAllDown fail: every engine down ends the request at once with all_engines_down and fails its job', async () => {
  const { createControl } = await import('../lib/control.mjs');
  const home = mkdtempSync(join(tmpdir(), 'pworker-down-'));
  const control = createControl({ home });
  const t = await setup({ local: fakeUp('good'), q: fakeUp('quota'), br: fakeUp('broken'),
    v: { kind: 'pool', mode: 'first', members: ['q', 'br'], onAllDown: 'fail', rounds: 2, retryPauseMs: 50 } }, { control, extra: { lanes: { timers: false } } });
  try {
    const job = control.create({ purpose: 'test:down' });
    const r = await chat(t.base, '/u/local/v1/chat/completions', 'x', { 'x-pworker-job': job.id }, { model: 'v' });
    assert.equal(r.status, 503);
    const e = await r.json();
    assert.equal(e.error.type, 'all_engines_down'); assert.match(e.error.message, /q off \(.*quota/);
    assert.equal(control.get(job.id).state, 'failed'); assert.match(control.get(job.id).error, /all engines down/);
    // a later request of the failed job is refused, not sent
    const again = await chat(t.base, '/u/local/v1/chat/completions', 'x', { 'x-pworker-job': job.id }, { model: 'v' });
    assert.notEqual(again.status, 200);
  } finally { await t.close(); rmSync(home, { recursive: true, force: true }); }
});

test('throttle: a quota refusal of a throttled engine is retried on the same engine after a pause, one lane less, logged', async () => {
  rmSync(join(dir, 'thr-count'), { force: true });
  const t = await setup({ th: fakeUp('throttle2', { quotaRetryAfterMs: 50, retryAfterMs: 50 }), other: fakeUp('good'),
    p: { kind: 'pool', mode: 'first', members: ['th', 'other'], onAllDown: 'fail' } },
    { extra: { lanes: { timers: false, start: 3, members: { th: { lanes: 3, throttle: { backoffMs: [100, 200], jitter: 0, budgetMs: 60_000 } }, other: { lanes: 2 } } } } });
  try {
    const r = await chat(t.base, '/u/p/v1/chat/completions', 'x');
    assert.equal(r.status, 200); assert.equal(r.headers.get('x-pworker-upstream'), 'th', 'the same engine answered after its throttling');
    const st = (await laneStates(t.base)).th;
    assert.equal(st.enabled, true); assert.equal(st.lanes, 1, 'one lane less per throttle event');
    assert.equal(st.throttle_events.length, 2); assert.match(st.throttle_events[0].text, /quota/);
    assert.equal(st.throttled, null, 'not throttled after it answered');
  } finally { await t.close(); }
});

test('throttle: a refusal that names a reset time shorter than the backoff step is retried at that time', async () => {
  rmSync(join(dir, 'reset-count'), { force: true });
  const t = await setup({ th: fakeUp('resetsoon', { retryAfterMs: 50 }), p: { kind: 'pool', mode: 'first', members: ['th'], onAllDown: 'fail' } },
    { extra: { lanes: { timers: false, members: { th: { lanes: 2, throttle: { backoffMs: [60_000], jitter: 0, budgetMs: 120_000 } } } } } });
  try {
    const t0 = Date.now();
    const r = await chat(t.base, '/u/p/v1/chat/completions', 'x');
    assert.equal(r.status, 200); assert.equal(r.headers.get('x-pworker-upstream'), 'th');
    const ms = Date.now() - t0;
    assert.ok(ms >= 1900 && ms < 20_000, `retried after the named reset (2 s), not the 60 s step: ${ms} ms`);
  } finally { await t.close(); }
});

test('spending limits: an engine past its `until` is never used; one at its daily cap yields to the next engine', async () => {
  const t = await setup({ old: fakeUp('good'), capped: fakeUp('good'), other: fakeUp('good'), p: { kind: 'pool', mode: 'first', members: ['old', 'capped', 'other'], onAllDown: 'fail' } },
    { extra: { lanes: { timers: false, members: { old: { until: '2020-01-31' }, capped: { dailyCap: { calls: 1 } } } } } });
  try {
    const a = await chat(t.base, '/u/p/v1/chat/completions', 'x');
    assert.equal(a.headers.get('x-pworker-upstream'), 'capped', 'the expired engine is skipped');
    const b = await chat(t.base, '/u/p/v1/chat/completions', 'y');
    assert.equal(b.headers.get('x-pworker-upstream'), 'other', 'the capped engine is skipped after its daily cap');
    const st = await laneStates(t.base);
    assert.match(st.old.limited, /period ended 2020-01-31/); assert.match(st.capped.limited, /daily cap of 1 calls/); assert.equal(st.capped.today.calls, 1);
  } finally { await t.close(); }
});

test('neverModels: a forbidden model is never created nor called, whatever a provider lists', async () => {
  const t = await setup({ fam: { ...fakeUp('good'), model: undefined, models: { a: 'good', b: 'claude-opus-9' } }, solo: fakeUp('gpt-9-astra') },
    { extra: { neverModels: ['opus', 'astra', 'fable'] } });
  try {
    const a = await chat(t.base, '/u/fam-a/v1/chat/completions', 'x');
    assert.equal(a.status, 200);
    const b = await chat(t.base, '/u/fam-b/v1/chat/completions', 'x');
    assert.notEqual(b.status, 200, 'the forbidden model has no upstream');
    const c = await chat(t.base, '/u/fam/v1/chat/completions', 'x', {}, { model: 'claude-opus-9' });
    assert.equal(c.status, 200); assert.doesNotMatch(JSON.stringify(await c.json()), /claude-opus-9/, 'a named forbidden model falls to the allowed one');
    const d = await chat(t.base, '/u/solo/v1/chat/completions', 'x');
    assert.notEqual(d.status, 200, 'a provider of only a forbidden model is not created');
  } finally { await t.close(); }
});

test('rate pacing: engines of one account share an even rate; a refusal keeps the lanes and teaches no rate in the first window', async () => {
  rmSync(join(dir, 'reset-count'), { force: true });
  const t = await setup({ a: fakeUp('good'), b: fakeUp('good'), r: fakeUp('resetsoon', { retryAfterMs: 50 }),
    p: { kind: 'pool', mode: 'spread', members: ['a', 'b'] }, q: { kind: 'pool', mode: 'first', members: ['r'], onAllDown: 'fail' } },
    { extra: { lanes: { timers: false, start: 3, members: { a: { lanes: 3, rate: { account: 'acc', perMinute: 300 } }, b: { lanes: 3, rate: { account: 'acc' } },
      r: { lanes: 3, start: 3, rate: { min: 5 }, throttle: { backoffMs: [60_000], jitter: 0, budgetMs: 120_000 } } } } } });
  try {
    const t0 = Date.now();
    await Promise.all([1, 2, 3, 4, 5].map((k) => chat(t.base, '/u/p/v1/chat/completions', 'x' + k)));
    assert.ok(Date.now() - t0 >= 750, `5 requests at 300 a minute over two engines of one account take 0.8 s: ${Date.now() - t0} ms`);
    const r = await chat(t.base, '/u/q/v1/chat/completions', 'y');
    assert.equal(r.status, 200);
    const st = (await laneStates(t.base)).r;
    assert.equal(st.lanes, 3, 'lanes stay fixed under rate pacing'); assert.equal(st.rate.per_minute, null, 'nothing learned before the server has sent for a whole window');
    assert.equal((await laneStates(t.base)).a.rate.account, 'acc'); assert.equal((await laneStates(t.base)).a.items_per_request, 1);
  } finally { await t.close(); }
});

test('throttle: while an engine with throttle waits for its reset, other requests queue on it instead of moving to a later engine', async () => {
  rmSync(join(dir, 'reset-count'), { force: true });
  const t = await setup({ th: fakeUp('resetsoon', { retryAfterMs: 2000 }), late: fakeUp('good'), p: { kind: 'pool', mode: 'first', spill: false, members: ['th', 'late'], onAllDown: 'fail' } },
    { extra: { lanes: { timers: false, members: { th: { lanes: 2, throttle: { backoffMs: [60_000], jitter: 0, budgetMs: 120_000 } } } } } });
  try {
    const a = chat(t.base, '/u/p/v1/chat/completions', 'a');
    await new Promise((r) => setTimeout(r, 700));
    const b = await chat(t.base, '/u/p/v1/chat/completions', 'b');
    assert.equal(b.headers.get('x-pworker-upstream'), 'th', 'the later engine did not take it');
    assert.equal((await a).headers.get('x-pworker-upstream'), 'th');
  } finally { await t.close(); }
});

test('answer formats: a batched request is not held to the single-item answer format', async () => {
  const t = await setup({ a: fakeUp('good'), b: fakeUp('good'), p: { kind: 'pool', mode: 'first', members: ['a', 'b'], taskKind: 'goal-judge' } },
    { extra: { lanes: { timers: false, answerFormats: { 'goal-judge': '(?m)^NEVER$' } } } });
  try {
    for (const k of [1, 2, 3, 4]) { const r = await chat(t.base, '/u/p/v1/chat/completions', 'x' + k, { 'x-pworker-batch-size': '3' }); assert.equal(r.status, 200); }
    assert.equal((await laneStates(t.base)).a.enabled, true, 'not switched off for the batch envelope');
  } finally { await t.close(); }
});

test('throttle: past its budget the engine is switched off and the request moves to the next engine', async () => {
  const t = await setup({ q: fakeUp('quota', { quotaRetryAfterMs: 50 }), g: fakeUp('good'), p: { kind: 'pool', mode: 'first', members: ['q', 'g'] } },
    { extra: { lanes: { timers: false, members: { q: { lanes: 2, throttle: { backoffMs: [100], jitter: 0, budgetMs: 350 } } } } } });
  try {
    const t0 = Date.now();
    const r = await chat(t.base, '/u/p/v1/chat/completions', 'x');
    assert.equal(r.status, 200); assert.equal(r.headers.get('x-pworker-upstream'), 'g');
    assert.ok(Date.now() - t0 >= 300, 'the throttled engine was asked again for its budget first');
    const q = (await laneStates(t.base)).q;
    assert.equal(q.enabled, false); assert.match(q.reason, /throttled for/);
  } finally { await t.close(); }
});

// A fake Agent Client Protocol agent: JSON-RPC lines; asks for a permission on every prompt (refused by pworker), answers
// "ok <model> <session>", deletes sessions, reports the model it runs.
const FAKE_ACP = join(dir, 'fake-acp.mjs');
writeFileSync(FAKE_ACP, `
const model = process.argv[process.argv.indexOf('--model') + 1];
let buf = '', n = 0, sid = 0; const waits = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); const m = JSON.parse(l); handle(m); } });
function handle(m) {
  if (m.id != null && !m.method) { waits.get(m.id)?.(m); return; }
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: {} } } } });
  else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's' + (++sid), models: { currentModelId: model === 'wrongmodel' ? 'other' : model }, modes: { availableModes: [{ id: 'ask' }, { id: 'code' }] } } });
  else if (m.method === 'session/set_mode') send({ jsonrpc: '2.0', id: m.id, result: {} });
  else if (m.method === 'session/delete') send({ jsonrpc: '2.0', id: m.id, result: {} });
  else if (m.method === 'session/prompt') {
    const sessionId = m.params.sessionId, pid = 1000 + (++n), ptxt = m.params.prompt[0].text;
    const echo = ptxt.includes('ECHO') ? ' ' + (ptxt.includes('RULESBLOCK') ? 'primed' : 'next') : '';
    waits.set(pid, (r) => {
      const denied = r.result?.outcome?.outcome === 'cancelled';
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Info: tools off' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok ' + model + ' ' + sessionId + (denied ? ' denied' : ' ALLOWED') + echo } } } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } } });
    });
    send({ jsonrpc: '2.0', id: pid, method: 'session/request_permission', params: { sessionId, options: [{ optionId: 'allow', kind: 'allow_once' }] } });
  }
}
`);

test('acp adapter: warm processes, a new session per request, permission requests refused, the model checked', async () => {
  const acpUp = (model) => ({ kind: 'cli', adapter: 'acp', command: process.execPath, args: [FAKE_ACP, '--model', '{model}'], sessionMode: 'ask', ignoreChunk: '^Info: ', model, workdir: dir, limits: { maxConcurrent: 2 }, retry: { max: 0, max5xx: 0 } });
  const t = await setup({ a: acpUp('m1'), w: acpUp('wrongmodel') });
  try {
    const one = await (await chat(t.base, '/u/a/v1/chat/completions', 'x')).json();
    const two = await (await chat(t.base, '/u/a/v1/chat/completions', 'y')).json();
    assert.equal(one.choices[0].message.content, 'ok m1 s1 denied');
    assert.equal(two.choices[0].message.content, 'ok m1 s2 denied', 'a new session, the same warm process');
    assert.equal(two.x_cli.warm_process_requests, 2); assert.equal(two.x_cli.permissions_denied, 1);
    const bad = await chat(t.base, '/u/w/v1/chat/completions', 'x');
    assert.equal(bad.status, 502); assert.match((await bad.json()).error.message, /runs model other, not wrongmodel/);
  } finally { await t.close(); }
});

test('acp adapter: session reuse primes a session once per fixed part, then sends only the items, within its turn budget', async () => {
  const up = { kind: 'cli', adapter: 'acp', command: process.execPath, args: [FAKE_ACP, '--model', '{model}'], sessionMode: 'ask', ignoreChunk: '^Info: ', model: 'm1', workdir: dir,
    limits: { maxConcurrent: 1 }, retry: { max: 0, max5xx: 0 }, sessions: { reuse: true, maxTurns: 3 } };
  const t = await setup({ a: up });
  const rules = 'RULESBLOCK ' + 'r'.repeat(1200);
  const ask = async (item, sys = rules) => (await (await fetch(t.base + '/u/a/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'system', content: sys }, { role: 'user', content: 'ECHO ' + item }] }) })).json());
  try {
    const got = [];
    for (const k of [1, 2, 3, 4]) got.push((await ask('item' + k)).choices[0].message.content);
    assert.deepEqual(got, ['ok m1 s1 denied primed', 'ok m1 s1 denied next', 'ok m1 s1 denied next', 'ok m1 s2 denied primed'], 'primed once, reused, a fresh session after maxTurns');
    const other = await ask('x', 'RULESBLOCK other ' + 'o'.repeat(1200));
    assert.equal(other.choices[0].message.content, 'ok m1 s3 denied primed', 'another fixed part primes its own session');
    assert.equal(other.x_cli.session_turn, 1);
  } finally { await t.close(); }
});

test('pool tiers: the first tier shares the work, a later tier serves only when the first fails', async () => {
  const slowUp = (extra = {}) => ({ kind: 'cli', adapter: 'command', command: process.execPath, args: [FAKE, '{promptFile}', 'slow'], model: 'slow', workdir: dir, retry: { max: 0, max5xx: 0 }, ...extra });
  const t = await setup({ a: slowUp(), b: slowUp(), c: slowUp(), br: fakeUp('broken'),
    p: { kind: 'pool', tiers: [{ mode: 'spread', members: ['a', 'b'] }, { mode: 'first', members: ['c'] }] },
    q: { kind: 'pool', tiers: [{ mode: 'spread', members: ['br'] }, { mode: 'first', members: ['c'] }] } },
    { extra: { lanes: { timers: false, start: 1, members: { a: { lanes: 1 }, b: { lanes: 1 }, c: { lanes: 1 } } } } });
  try {
    const rs = await Promise.all(Array.from({ length: 4 }, () => chat(t.base, '/u/p/v1/chat/completions', 'x')));
    const by = rs.map((r) => r.headers.get('x-pworker-upstream'));
    assert.ok(by.includes('a') && by.includes('b') && !by.includes('c'), by.join(','));
    const q = await chat(t.base, '/u/q/v1/chat/completions', 'x');
    assert.equal(q.headers.get('x-pworker-upstream'), 'c');
  } finally { await t.close(); }
});

test('rate pacing: a refusal after a whole window teaches a rate below the sending, at most halving it', async () => {
  const { createLanes } = await import('../lib/pool.mjs');
  let t = 1_000_000;
  const lanes = createLanes({ config: { members: { e: { rate: { account: 'x', perMinute: 40 }, throttle: { backoffMs: [1000] } } } }, upstreams: { e: {} }, limiters: {}, forward: async () => {}, now: () => t, timers: false });
  const m = lanes.get('e');
  for (let k = 0; k < 30; k++) { await lanes.attempt({ headers: {} }, m, '/x', {}, new AbortController()).catch(() => {}); t += 2000; }
  lanes.book(m, { status: 429, json: { error: { type: 'rate_limited', message: 'limit' } }, text: '', raw: '' }, 'default');
  assert.equal(lanes.status().members[0].rate.per_minute, 25, '30 sent in the last minute x 0.85');
  t += 1000;
  lanes.book(m, { status: 429, json: { error: { type: 'rate_limited', message: 'limit' } }, text: '', raw: '' }, 'default');
  assert.ok(lanes.status().members[0].rate.per_minute >= 12, 'at most halved by one refusal');
});
