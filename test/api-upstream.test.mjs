// Paid HTTP APIs as upstreams (lib/api-upstream.mjs): the Anthropic adapter (OpenAI chat <-> Messages API), the OpenAI pass-through,
// keys, spending caps and errors. Only a local mock server is called: no real API, no real key.
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxy } from '../lib/core.mjs';
import { toAnthropic, fromAnthropic, priceUsage, DEFAULT_MAX_TOKENS, legacyDailyCap } from '../lib/api-upstream.mjs';
import { validateConfig } from '../lib/reload.mjs';
import { normalizeConfig } from '../lib/core.mjs';

const KEY = 'sk-ant-test-SECRET-0123456789';
const OKEY = 'sk-openai-test-SECRET-9876543210';
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const readBody = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString())); });
const send = (res, status, obj, h = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(obj)); };

const ANSWER = { id: 'msg_01', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', stop_reason: 'end_turn',
  content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text: 'Hello ' }, { type: 'text', text: 'world' }],
  usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 400, cache_creation_input_tokens: 100 } };

/** A mock provider (Anthropic or OpenAI shaped, as `stub` answers) and a proxy in front of it. */
async function setup({ stub, providers, env = {}, extra = {} }) {
  const seen = [];
  const mock = http.createServer(async (req, res) => { const b = await readBody(req); seen.push({ url: req.url, headers: req.headers, body: b ? JSON.parse(b) : null }); stub(req, res, seen); });
  const port = await listen(mock);
  const base = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'pworker-api-'));
  const config = { defaultUpstream: Object.keys(providers)[0], ...extra, providers: Object.fromEntries(Object.entries(providers).map(([n, p]) => [n, p.kind ? p : { baseUrl: base, ...p }])) };
  const p = createProxy({ config, env: { PWORKER_HOME: dataDir, ...env }, dataDir, cacheDir: dataDir + '-cache', auditDir: dataDir + '-audit' });
  const pport = await listen(p.server);
  const url = `http://127.0.0.1:${pport}`;
  const post = (path, body, headers = {}) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const close = async () => { p.server.close(); p.server.closeAllConnections?.(); mock.close(); mock.closeAllConnections?.(); p.lanes()?.close(); for (const d of [dataDir, dataDir + '-cache', dataDir + '-audit']) rmSync(d, { recursive: true, force: true }); };
  // every file the proxy wrote (request log, audit, cache, lanes state)
  const written = () => [dataDir, dataDir + '-cache', dataDir + '-audit'].filter(existsSync).flatMap(function walk(d) { return readdirSync(d).flatMap((f) => { const x = join(d, f); return statSync(x).isDirectory() ? walk(x) : [readFileSync(x, 'utf8')]; }); }).join('\n');
  return { p, url, post, seen, close, written, dataDir, config };
}
const anth = (extra = {}) => ({ api: 'anthropic', keyVar: 'ANTHROPIC_API_KEY', model: 'claude-haiku-5-5', price: { inputPerM: 0.1, outputPerM: 0.5, cachedPerM: 0.01 }, retry: { max: 0, max5xx: 0 }, ...extra });

test('toAnthropic: system to the top, turns merged, first turn user, prefill and sampling dropped, max_tokens required', () => {
  const r = toAnthropic({ model: 'judge', temperature: 0.2, top_p: 0.9, top_k: 5, frequency_penalty: 1, response_format: { type: 'json_object' }, stream_options: { include_usage: true },
    messages: [{ role: 'system', content: 'Be brief.' }, { role: 'developer', content: [{ type: 'text', text: 'Answer in English.' }] }, { role: 'assistant', content: 'Earlier answer' },
      { role: 'user', content: 'One' }, { role: 'user', content: [{ type: 'text', text: 'Two' }] }, { role: 'assistant', content: 'prefill {' }] }, { model: 'claude-haiku-5-5' });
  assert.deepEqual(Object.keys(r).sort(), ['max_tokens', 'messages', 'model', 'system']);
  assert.equal(r.model, 'claude-haiku-5-5');
  assert.equal(r.system, 'Be brief.\n\nAnswer in English.');
  assert.equal(r.max_tokens, DEFAULT_MAX_TOKENS);
  assert.equal(r.messages.length, 3);
  assert.equal(r.messages[0].role, 'user');
  assert.deepEqual(r.messages[1], { role: 'assistant', content: 'Earlier answer' });
  assert.deepEqual(r.messages[2], { role: 'user', content: [{ type: 'text', text: 'One' }, { type: 'text', text: 'Two' }] });
  assert.equal(toAnthropic({ messages: [{ role: 'user', content: 'x' }], max_tokens: 50, stop: ['END', ' '], reasoning_effort: 'low' }, { model: 'm' }).max_tokens, 50);
  const s = toAnthropic({ messages: [{ role: 'user', content: 'x' }], max_completion_tokens: 70, max_tokens: 50, stop: ['END', ' '], reasoning_effort: 'low' }, { model: 'm' });
  assert.equal(s.max_tokens, 70);
  assert.deepEqual(s.stop_sequences, ['END']);
  assert.deepEqual(s.output_config, { effort: 'low' });
  assert.equal(s.thinking, undefined);
  const img = toAnthropic({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }, { type: 'text', text: 'what?' }] }] }, { model: 'm' });
  assert.deepEqual(img.messages[0].content[0], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
  assert.throws(() => toAnthropic({ messages: [{ role: 'system', content: 'only system' }] }, { model: 'm' }), /no user message/);
  assert.throws(() => toAnthropic({ messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function' }] }, { model: 'm' }), /tools are not supported/);
  assert.throws(() => toAnthropic({ messages: [{ role: 'tool', content: 'x' }] }, { model: 'm' }), /role "tool"/);
});

test('fromAnthropic: text blocks joined, thinking left out, stop reasons, usage with cache tokens, cost', () => {
  const c = fromAnthropic(ANSWER, { price: { inputPerM: 0.1, outputPerM: 0.5, cachedPerM: 0.01 } });
  assert.equal(c.object, 'chat.completion');
  assert.equal(c.choices[0].message.content, 'Hello world');
  assert.equal(c.choices[0].finish_reason, 'stop');
  assert.equal(c.usage.prompt_tokens, 1500);
  assert.equal(c.usage.completion_tokens, 200);
  assert.equal(c.usage.prompt_tokens_details.cached_tokens, 400);
  // 1000 fresh x 0.1 + 400 cached x 0.01 + 100 written x 0.125 + 200 out x 0.5, per million
  assert.equal(c.usage.cost, priceUsage({ inputPerM: 0.1, outputPerM: 0.5, cachedPerM: 0.01 }, { in: 1500, out: 200, cached: 400, creation: 100 }));
  assert.equal(c.usage.cost, +((1000 * 0.1 + 400 * 0.01 + 100 * 0.125 + 200 * 0.5) / 1e6).toFixed(6));
  for (const [stop, fin] of [['max_tokens', 'length'], ['refusal', 'content_filter'], ['stop_sequence', 'stop'], ['end_turn', 'stop']]) assert.equal(fromAnthropic({ ...ANSWER, stop_reason: stop }).choices[0].finish_reason, fin);
  assert.deepEqual(fromAnthropic({ ...ANSWER, stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' } }).x_anthropic.stop_details, { type: 'refusal', category: 'cyber' });
});

test('anthropic adapter through the proxy: x-api-key and version, translated both ways, the key in no file', async () => {
  const t = await setup({ stub: (req, res) => send(res, 200, ANSWER, { 'request-id': 'req_1', 'anthropic-ratelimit-requests-remaining': '49' }), env: { ANTHROPIC_API_KEY: KEY },
    providers: { haiku: anth() }, extra: { audit: { enabled: true, upstreams: ['haiku'] } } });
  try {
    const r = await t.post('/u/haiku/v1/chat/completions', { model: 'judge', temperature: 0, messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'Q' }] }, { authorization: 'Bearer client-token' });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.choices[0].message.content, 'Hello world');
    assert.equal(j.usage.prompt_tokens, 1500);
    assert.ok(j.usage.cost > 0);
    assert.equal(r.headers.get('x-pworker-upstream'), 'haiku');
    const call = t.seen[0];
    assert.equal(call.url, '/v1/messages');
    assert.equal(call.headers['x-api-key'], KEY);
    assert.equal(call.headers.authorization, undefined);
    assert.equal(call.headers['anthropic-version'], '2023-06-01');
    assert.deepEqual(call.body, { model: 'claude-haiku-5-5', max_tokens: 8192, messages: [{ role: 'user', content: 'Q' }], system: 'S' });
    // the request log has the tokens and the cost; no file holds the key
    const log = readdirSync(t.dataDir).filter((f) => f.startsWith('requests-')).map((f) => readFileSync(join(t.dataDir, f), 'utf8')).join('');
    const rec = JSON.parse(log.trim().split('\n').at(-1));
    assert.equal(rec.in_tokens, 1500); assert.equal(rec.out_tokens, 200); assert.ok(rec.usd > 0);
    assert.ok(t.written().includes('Hello world'), 'the audit store recorded the answer');
    assert.ok(!t.written().includes(KEY));
    // health: an api provider with its key
    const h = await (await fetch(t.url + '/health')).json();
    assert.equal(h.upstreams.haiku.kind, 'api'); assert.equal(h.upstreams.haiku.key_configured, true); assert.equal(h.upstreams.haiku.off, undefined);
    assert.ok(!JSON.stringify(h).includes(KEY));
  } finally { await t.close(); }
});

test('anthropic adapter: a streamed request gets the whole answer as one SSE chunk, the usage and [DONE]', async () => {
  const t = await setup({ stub: (req, res) => send(res, 200, { ...ANSWER, stop_reason: 'max_tokens' }), env: { ANTHROPIC_API_KEY: KEY }, providers: { haiku: anth() } });
  try {
    const r = await t.post('/u/haiku/v1/chat/completions', { model: 'x', stream: true, messages: [{ role: 'user', content: 'Q' }] });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/event-stream/);
    const text = await r.text();
    const events = text.split('\n\n').filter(Boolean).map((e) => e.replace(/^data: /, ''));
    assert.equal(events.at(-1), '[DONE]');
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
    assert.equal(chunks[0].choices[0].delta.content, 'Hello world');
    assert.equal(chunks[1].choices[0].finish_reason, 'length');
    assert.equal(chunks[2].usage.completion_tokens, 200);
    assert.equal(t.seen[0].body.stream, undefined, 'the provider is asked without streaming');
  } finally { await t.close(); }
});

test('anthropic adapter: 429 and 529 are rate limits with retry-after, 401 names the refused key without it, 400 passes its message', async () => {
  let mode = '429';
  const t = await setup({ env: { ANTHROPIC_API_KEY: KEY }, providers: { haiku: anth() }, stub: (req, res) => {
    if (mode === '429') return send(res, 429, { type: 'error', error: { type: 'rate_limit_error', message: 'Number of requests has exceeded your rate limit' } }, { 'retry-after': '7' });
    if (mode === '529') return send(res, 529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
    if (mode === '401') return send(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
    return send(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: too large' } });
  } });
  try {
    const ask = () => t.post('/u/haiku/v1/chat/completions', { model: 'x', messages: [{ role: 'user', content: 'Q' }] });
    let r = await ask();
    assert.equal(r.status, 429); assert.equal(r.headers.get('retry-after'), '7');
    assert.equal((await r.json()).error.type, 'rate_limited');
    t.p.limiters.haiku.pausedUntil = 0;
    mode = '529'; r = await ask();
    assert.equal(r.status, 429); assert.equal(r.headers.get('retry-after'), '30');
    assert.equal((await r.json()).error.type, 'overloaded');
    t.p.limiters.haiku.pausedUntil = 0;
    mode = '401'; r = await ask();
    assert.equal(r.status, 401);
    const e = (await r.json()).error;
    assert.equal(e.type, 'auth_failed'); assert.match(e.message, /the API key was refused/); assert.ok(!e.message.includes(KEY));
    mode = '400'; r = await ask();
    assert.equal(r.status, 400); assert.match((await r.json()).error.message, /max_tokens: too large/);
    assert.ok(!t.written().includes(KEY));
  } finally { await t.close(); }
});

test('no key: refused at once with 401 no_key, nothing sent; the provider is off in health and in pools; a key file and a reload switch it on', async () => {
  const keyDir = mkdtempSync(join(tmpdir(), 'pworker-keys-'));
  const envFile = join(keyDir, 'api-test-unique.env');
  const t = await setup({ stub: (req, res) => send(res, 200, ANSWER), providers: { haiku: anth({ envFile }), judge: { kind: 'pool', mode: 'first', members: ['haiku'], onAllDown: 'fail' } },
    extra: { lanes: { timers: false } } });
  try {
    let r = await t.post('/u/haiku/v1/chat/completions', { model: 'x', messages: [{ role: 'user', content: 'Q' }] }, { authorization: 'Bearer client-token' });
    assert.equal(r.status, 401);
    const e = (await r.json()).error;
    assert.equal(e.type, 'no_key'); assert.match(e.message, /no key: set ANTHROPIC_API_KEY in .*api-test-unique\.env/);
    assert.equal(t.seen.length, 0, 'nothing reached the provider (the client token was not sent either)');
    let h = await (await fetch(t.url + '/health')).json();
    assert.equal(h.upstreams.haiku.off, 'no key'); assert.equal(h.upstreams.haiku.key_configured, false);
    r = await t.post('/v1/chat/completions', { model: 'judge', messages: [{ role: 'user', content: 'Q' }] });
    assert.equal(r.status, 503);
    assert.match((await r.json()).error.message, /haiku not used \(no key \(ANTHROPIC_API_KEY\)\)/);
    assert.equal(t.seen.length, 0);
    // the owner writes the key file; a reload finds the key (and says so without printing it)
    writeFileSync(envFile, `ANTHROPIC_API_KEY=${KEY}\n`);
    const rl = t.p.reload(t.p.config);
    assert.ok(rl.ok, rl.errors?.join('; '));
    assert.ok(rl.changes.includes('providers.haiku: key found'));
    assert.ok(!JSON.stringify(rl).includes(KEY));
    h = await (await fetch(t.url + '/health')).json();
    assert.equal(h.upstreams.haiku.key_configured, true);
    r = await t.post('/v1/chat/completions', { model: 'judge', messages: [{ role: 'user', content: 'Q' }] });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-pworker-pool-member'), 'haiku');
    assert.equal(t.seen[0].headers['x-api-key'], KEY);
    assert.ok(!t.written().includes(KEY));
  } finally { await t.close(); rmSync(keyDir, { recursive: true, force: true }); }
});

test('anthropic adapter: the native /v1/messages path passes through with x-api-key, never the client Authorization', async () => {
  const t = await setup({ stub: (req, res) => send(res, 200, ANSWER), env: { ANTHROPIC_API_KEY: KEY }, providers: { haiku: anth() } });
  try {
    const body = { model: 'claude-haiku-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'Q' }] };
    const r = await t.post('/u/haiku/v1/messages', body, { authorization: 'Bearer client-token', 'x-api-key': 'client-key', 'anthropic-beta': 'some-beta' });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).content, ANSWER.content);
    const call = t.seen[0];
    assert.equal(call.url, '/v1/messages');
    assert.deepEqual(call.body, body);
    assert.equal(call.headers['x-api-key'], KEY);
    assert.equal(call.headers.authorization, undefined);
    assert.equal(call.headers['anthropic-version'], '2023-06-01');
    assert.equal(call.headers['anthropic-beta'], 'some-beta');
  } finally { await t.close(); }
});

test('spending: maxPricePerCall lowers max_tokens and refuses a prompt that alone costs more; dailyMaxUsd stops the provider for the day; neverModels', async () => {
  const t = await setup({ stub: (req, res) => send(res, 200, { ...ANSWER, usage: { input_tokens: 1_000_000, output_tokens: 100_000 } }), env: { ANTHROPIC_API_KEY: KEY },
    providers: { sonnet: anth({ model: 'claude-sonnet-5-5', modelList: ['claude-sonnet-5-5', 'claude-opus-5-5'], price: { inputPerM: 2, outputPerM: 10 }, maxPricePerCall: 0.2, dailyMaxUsd: 3 }) }, extra: { neverModels: ['opus'] } });
  try {
    let r = await t.post('/u/sonnet/v1/chat/completions', { model: 'x', messages: [{ role: 'user', content: 'y'.repeat(400_000) }] });
    assert.equal(r.status, 413); assert.equal((await r.json()).error.type, 'price_cap');
    assert.equal(t.seen.length, 0);
    r = await t.post('/u/sonnet/v1/chat/completions', { model: 'x', max_tokens: 100_000, messages: [{ role: 'user', content: 'Q' }] });
    assert.equal(r.status, 200);
    // $0.2 at $10 a million output tokens: at most 20,000 tokens (less the tiny prompt)
    const mt = t.seen[0].body.max_tokens;
    assert.ok(mt < 20_000 && mt > 19_900, String(mt));
    // the first answer cost 1M x $2 + 100k x $10 = $3: the daily cap is used up
    r = await t.post('/u/sonnet/v1/chat/completions', { model: 'x', messages: [{ role: 'user', content: 'Q' }] });
    assert.equal(r.status, 429);
    const e = (await r.json()).error;
    assert.equal(e.type, 'quota_exhausted'); assert.match(e.message, /daily spending cap of \$3/);
    assert.ok(Number(r.headers.get('retry-after')) >= 60);
    assert.equal(t.seen.length, 1);
    assert.equal(t.p.limiters.sonnet.pausedUntil, 0);
    r = await t.post('/u/sonnet/v1/chat/completions', { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'Q' }] });
    assert.ok([403, 429].includes(r.status));
  } finally { await t.close(); }
  const t2 = await setup({ stub: (req, res) => send(res, 200, ANSWER), env: { ANTHROPIC_API_KEY: KEY }, providers: { sonnet: anth({ modelList: ['claude-opus-5-5'] }) }, extra: { neverModels: ['opus'] } });
  try {
    const r = await t2.post('/u/sonnet/v1/chat/completions', { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'Q' }] });
    assert.equal(r.status, 403); assert.equal((await r.json()).error.type, 'model_forbidden');
    assert.equal(t2.seen.length, 0);
  } finally { await t2.close(); }
});

test('openai api: Bearer key (never the client token), max_tokens as max_completion_tokens, dropParams removed, cost added; 401 named', async () => {
  let fail = false;
  const t = await setup({ env: { OPENAI_API_KEY: OKEY }, providers: { openai: { api: 'openai', keyVar: 'OPENAI_API_KEY', model: 'gpt-test', dropParams: ['temperature', 'top_p'], price: { inputPerM: 1, outputPerM: 4 }, maxPricePerCall: 0.2, retry: { max: 0, max5xx: 0 } } },
    stub: (req, res) => fail ? send(res, 401, { error: { message: 'Incorrect API key provided', type: 'invalid_request_error' } })
      : send(res, 200, { id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 100 } }) });
  try {
    let r = await t.post('/u/openai/v1/chat/completions', { model: 'writer', temperature: 0.3, top_p: 1, max_tokens: 500, messages: [{ role: 'user', content: 'Q' }] }, { authorization: 'Bearer client-token' });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.usage.cost, +((1000 * 1 + 100 * 4) / 1e6).toFixed(6));
    const call = t.seen[0];
    assert.equal(call.url, '/v1/chat/completions');
    assert.equal(call.headers.authorization, 'Bearer ' + OKEY);
    assert.deepEqual(call.body, { model: 'gpt-test', max_completion_tokens: 500, messages: [{ role: 'user', content: 'Q' }] });
    fail = true;
    r = await t.post('/u/openai/v1/chat/completions', { model: 'x', messages: [{ role: 'user', content: 'Q' }] });
    assert.equal(r.status, 401);
    const e = (await r.json()).error;
    assert.equal(e.type, 'auth_failed'); assert.ok(!e.message.includes(OKEY));
    assert.ok(!t.written().includes(OKEY));
  } finally { await t.close(); }
  // without a key the client's own token is never sent on
  const t2 = await setup({ stub: (req, res) => send(res, 200, {}), providers: { openai: { api: 'openai', keyVar: 'OPENAI_API_KEY', model: 'gpt-test' } } });
  try {
    const r = await t2.post('/u/openai/v1/chat/completions', { model: 'x', messages: [{ role: 'user', content: 'Q' }] }, { authorization: 'Bearer client-token' });
    assert.equal(r.status, 401); assert.equal((await r.json()).error.type, 'no_key');
    assert.equal(t2.seen.length, 0);
  } finally { await t2.close(); }
});

test('openai api: the provider effort is sent as reasoning_effort unless the request names one', async () => {
  const t = await setup({ env: { OPENAI_API_KEY: OKEY }, providers: { openai: { api: 'openai', keyVar: 'OPENAI_API_KEY', model: 'gpt-test', effort: 'low', retry: { max: 0, max5xx: 0 } } },
    stub: (req, res) => send(res, 200, { id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) });
  try {
    await t.post('/u/openai/v1/chat/completions', { model: 'judge', messages: [{ role: 'user', content: 'Q' }] });
    assert.equal(t.seen[0].body.reasoning_effort, 'low');
    await t.post('/u/openai/v1/chat/completions', { model: 'judge', reasoning_effort: 'high', messages: [{ role: 'user', content: 'Q' }] });
    assert.equal(t.seen[1].body.reasoning_effort, 'high');
  } finally { await t.close(); }
});

test('configuration: api defaults (endpoint, formats) and checks', () => {
  const c = normalizeConfig({ providers: { a: { api: 'anthropic', keyVar: 'K' }, o: { api: 'openai', keyVar: 'K' } } });
  assert.equal(c.upstreams.a.baseUrl, 'https://api.anthropic.com');
  assert.deepEqual(c.upstreams.a.formats, { openai: '/v1/chat/completions', anthropic: '/v1/messages' });
  assert.equal(c.upstreams.o.baseUrl, 'https://api.openai.com');
  const bad = validateConfig(normalizeConfig({ providers: { a: { api: 'gemini', keyVar: 'K' }, b: { api: 'anthropic', maxPricePerCall: -1 } } }));
  assert.match(bad.errors.join('\n'), /providers\.a\.api: "gemini" is not one of/);
  assert.match(bad.errors.join('\n'), /providers\.b\.maxPricePerCall/);
  assert.match(bad.warnings.join('\n'), /providers\.b: an api provider without keyVar/);
});

test('workspace id: without it the provider is off ("no workspace id") and nothing is sent; with it the header goes with every call and the model check', async () => {
  const keyDir = mkdtempSync(join(tmpdir(), 'pworker-keys-'));
  const envFile = join(keyDir, 'api-test-ws.env');
  writeFileSync(envFile, `ANTHROPIC_API_KEY=${KEY}\n`);
  const t = await setup({ providers: { haiku: anth({ envFile, workspaceVar: 'ANTHROPIC_WORKSPACE_ID' }), judge: { kind: 'pool', mode: 'first', members: ['haiku'], onAllDown: 'fail' } }, extra: { lanes: { timers: false } },
    stub: (req, res) => req.url.startsWith('/v1/models') ? send(res, 200, { data: [{ id: 'claude-haiku-5-5' }, { id: 'claude-sonnet-5-5' }], has_more: false }) : send(res, 200, ANSWER) });
  try {
    let r = await t.post('/u/haiku/v1/chat/completions', { model: 'x', messages: [{ role: 'user', content: 'Q' }] });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error.type, 'no_workspace_id');
    let h = await (await fetch(t.url + '/health')).json();
    assert.equal(h.upstreams.haiku.off, 'no workspace id');
    r = await t.post('/v1/chat/completions', { model: 'judge', messages: [{ role: 'user', content: 'Q' }] });
    assert.match((await r.json()).error.message, /no workspace id \(ANTHROPIC_WORKSPACE_ID\)/);
    let c = await (await fetch(t.url + '/u/haiku/v1/models?check=1')).json();
    assert.deepEqual([c.ok, c.error], [false, 'no workspace id']);
    assert.equal(t.seen.length, 0);
    writeFileSync(envFile, `ANTHROPIC_API_KEY=${KEY}\nANTHROPIC_WORKSPACE_ID=wrkspc_test\n`);
    const rl = t.p.reload(t.p.config);
    assert.ok(rl.changes.includes('providers.haiku: workspace id found'));
    h = await (await fetch(t.url + '/health')).json();
    assert.equal(h.upstreams.haiku.off, undefined);
    r = await t.post('/v1/chat/completions', { model: 'judge', messages: [{ role: 'user', content: 'Q' }] });
    assert.equal(r.status, 200);
    assert.equal(t.seen[0].headers['anthropic-workspace-id'], 'wrkspc_test');
    assert.equal(t.seen[0].headers['x-api-key'], KEY);
    const cr = await fetch(t.url + '/u/haiku/v1/models?check=1');
    c = await cr.json();
    assert.equal(cr.status, 200);
    assert.deepEqual({ ok: c.ok, models: c.models, listed: c.listed, model: c.model }, { ok: true, models: 2, listed: true, model: 'claude-haiku-5-5' });
    const mc = t.seen.at(-1);
    assert.match(mc.url, /^\/v1\/models/);
    assert.equal(mc.headers['x-api-key'], KEY); assert.equal(mc.headers['anthropic-workspace-id'], 'wrkspc_test'); assert.equal(mc.headers['anthropic-version'], '2023-06-01');
    assert.ok(!JSON.stringify(c).includes(KEY));
    assert.ok(!t.written().includes(KEY));
  } finally { await t.close(); rmSync(keyDir, { recursive: true, force: true }); }
});

test('model check of an openai provider: Bearer key, a refused key reported without it', async () => {
  let ok = true;
  const t = await setup({ env: { OPENAI_API_KEY: OKEY }, providers: { openai: { api: 'openai', keyVar: 'OPENAI_API_KEY', model: 'gpt-test' } },
    stub: (req, res) => ok ? send(res, 200, { data: [{ id: 'gpt-other' }] }) : send(res, 401, { error: { message: 'Incorrect API key provided: sk-op***' } }) });
  try {
    let c = await (await fetch(t.url + '/u/openai/v1/models?check=1')).json();
    assert.deepEqual({ ok: c.ok, listed: c.listed }, { ok: true, listed: false });
    assert.equal(t.seen[0].headers.authorization, 'Bearer ' + OKEY);
    ok = false;
    const r = await fetch(t.url + '/u/openai/v1/models?check=1');
    c = await r.json();
    assert.equal(r.status, 502); assert.equal(c.status, 401); assert.match(c.error, /Incorrect API key/);
  } finally { await t.close(); }
});

const ask = { model: 'x', messages: [{ role: 'user', content: 'Q' }] };
const path = '/u/sonnet/v1/chat/completions';
const capConfig = (t, more) => ({ ...t.config, providers: { ...t.config.providers, sonnet: { ...t.config.providers.sonnet, ...more } } });
function restored(t, more = {}) {
  const p = createProxy({ config: capConfig(t, more), dataDir: t.dataDir, env: { PWORKER_HOME: t.dataDir, ANTHROPIC_API_KEY: KEY } });
  const l = p.limiters.sonnet;
  p.server.close(); p.lanes()?.close();
  return l;
}

test('dailyMaxUsd: a local refusal is unsent, a raised limit wakes the waiter and prior spend stays counted', { timeout: 5000 }, async () => {
  const t = await setup({ providers: { sonnet: anth({ dailyMaxUsd: 10, price: { inputPerM: 10, outputPerM: 0 } }) },
    env: { ANTHROPIC_API_KEY: KEY }, stub: (req, res) => send(res, 200, { ...ANSWER, usage: { input_tokens: 1_000_000, output_tokens: 0 } }) });
  try {
    assert.equal((await t.post(path, ask)).status, 200);
    assert.equal((await t.post(path, ask)).status, 429);
    const l = t.p.limiters.sonnet;
    const row = t.p.monitor.records.at(-1);
    assert.equal(row.local_daily_cap, 'dailyMaxUsd');
    assert.equal(row.not_sent, true);
    for (const key of ['deferred_until', 'rate_factor', 't_sent', 'under_limit']) assert.equal(row[key], undefined);
    assert.equal(l.pausedUntil, 0); assert.equal(l.factor, 1); assert.equal(l.starts.length, 1);
    const cold = restored(t, { dailyMaxUsd: 100 });
    assert.equal(cold.pausedUntil, 0); assert.equal(cold.factor, 1); assert.equal(cold.starts.length, 1);
    const pending = t.post(path, ask, { 'x-pworker-wait-for-capacity': '1' });
    for (let i = 0; i < 100 && !l.depth; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(l.depth, 1);
    assert.equal(t.seen.length, 1);
    assert.equal(t.p.reload(capConfig(t, { dailyMaxUsd: 20 })).ok, true);
    assert.equal((await pending).status, 200);
    assert.equal((await t.post(path, ask)).status, 429);
    assert.equal(t.seen.length, 2);
    assert.equal(l.starts.length, 2);
  } finally { await t.close(); }
});

test('dailyMax: pool refusal leaves the lane enabled and reload permits one more call', { timeout: 5000 }, async () => {
  const t = await setup({ providers: { sonnet: anth({ dailyMax: 1 }), judge: { kind: 'pool', mode: 'first', members: ['sonnet'], onAllDown: 'fail' } },
    extra: { lanes: { timers: false } }, env: { ANTHROPIC_API_KEY: KEY }, stub: (req, res) => send(res, 200, ANSWER) });
  const query = () => t.post('/v1/chat/completions', { ...ask, model: 'judge' });
  try {
    assert.equal((await t.post(path, ask)).status, 200);
    assert.ok(!(await query()).ok);
    assert.equal(t.p.monitor.records.findLast((r) => r.status === 429).local_daily_cap, 'dailyMax');
    const lane = t.p.lanes().get('sonnet');
    assert.equal(lane.enabled, true);
    assert.equal(lane.rateLimited, 0);
    assert.equal(t.seen.length, 1);
    assert.equal(t.p.reload(capConfig(t, { dailyMax: 2 })).ok, true);
    assert.equal((await query()).status, 200);
    assert.equal(t.seen.length, 2);
    assert.ok(!(await query()).ok);
    assert.equal(t.seen.length, 2);
  } finally { await t.close(); }
});

const envelope = (name) => ({ error: { type: 'quota_exhausted', message: name + ': its daily spending cap of $10 is used up ($10.0067 spent today, dailyMaxUsd)' } });
function oldDailyCap(name, time) {
  const retry = Math.max(60, Math.ceil((86400_000 - time % 86400_000) / 1000));
  return { upstream: name, status: 429, t_sent: time, t: time, error: JSON.stringify(envelope(name)), rate_headers: { 'retry-after': String(retry) },
    deferred_until: time + retry * 1000, rate_factor: 0.7 };
}

test('legacy cap migration requires the exact local error with matching upstream, headers and midnight reset', () => {
  const r = oldDailyCap('anthropic-opus', 1797638400656 - 43329000);
  assert.equal(legacyDailyCap(r), 'dailyMaxUsd');
  assert.equal(legacyDailyCap({ ...r, error: JSON.stringify({ error: { type: 'quota_exhausted', message: 'anthropic-opus: its daily cap of 42 calls is used up (dailyMax)' } }) }), 'dailyMax');
  for (const change of [{ local_daily_cap: false }, { upstream: 'other' }, { deferred_until: r.deferred_until + 10000 },
    { error: r.error.replace('quota_exhausted', 'rate_limited') }, { error: JSON.stringify({ ...envelope(r.upstream), extra: 1 }) },
    { rate_headers: { ...r.rate_headers, 'x-request-id': 'real' } }, { error: envelope(r.upstream).error.message }]) {
    assert.equal(legacyDailyCap({ ...r, ...change }), undefined);
  }
});

test('restart ignores an old synthetic pause and factor, retaining an earlier real provider 429 unchanged', async () => {
  const t = await setup({ providers: { sonnet: anth({ dailyMaxUsd: 100 }) }, env: { ANTHROPIC_API_KEY: KEY }, stub: () => assert.fail('no upstream call') });
  try {
    const now = Date.now();
    const old = oldDailyCap('sonnet', now);
    t.p.monitor.log(old);
    const l = restored(t);
    assert.equal(l.pausedUntil, 0); assert.equal(l.factor, 1); assert.equal(l.starts.length, 0);
    const remote = { ...old, t: now - 1000, t_sent: now - 1000, rate_factor: 0.45, deferred_until: now + 29000, rate_headers: { 'retry-after': '30' }, error: 'Too many requests' };
    t.p.monitor.log(remote); t.p.monitor.log(old);
    const before = t.written();
    const mixed = restored(t);
    assert.equal(mixed.pausedUntil, remote.deferred_until); assert.equal(mixed.factor, 0.45); assert.equal(mixed.starts.length, 1);
    assert.equal(t.written(), before);
  } finally { await t.close(); }
});

test('a real provider 429 copying the local error and retry-after survives a cap increase and restart', async () => {
  const t = await setup({ providers: { sonnet: anth({ dailyMaxUsd: 10 }) }, env: { ANTHROPIC_API_KEY: KEY },
    stub: (req, res) => send(res, 429, envelope('sonnet'), oldDailyCap('sonnet', Date.now()).rate_headers) });
  try {
    const r = await t.post('/u/sonnet/v1/messages', ask);
    assert.equal(r.status, 429);
    const row = t.p.monitor.records.at(-1);
    assert.equal(row.local_daily_cap, false);
    assert.ok(row.t_sent); assert.ok(row.deferred_until > Date.now());
    assert.ok(row.rate_factor < 1);
    assert.equal(t.p.reload(capConfig(t, { dailyMaxUsd: 100 })).ok, true);
    for (const l of [t.p.limiters.sonnet, restored(t, { dailyMaxUsd: 100 })]) {
      assert.equal(l.pausedUntil, row.deferred_until); assert.equal(l.factor, row.rate_factor); assert.equal(l.starts.length, 1);
    }
  } finally { await t.close(); }
});
