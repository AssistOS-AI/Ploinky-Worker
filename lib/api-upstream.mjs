// Paid HTTP APIs as upstreams (`api` on an HTTP provider): the fetch built here is what core.mjs calls instead of a plain HTTP
// request, so the provider keeps the same queue, limits, retries, fallback, log, cache and usage accounting as any other.
//
//   api: "anthropic"  The Anthropic Messages API (POST <baseUrl>/v1/messages, header x-api-key). A request in OpenAI chat format
//                     (/v1/chat/completions, what pools send) is translated to a Messages request and its answer back to an OpenAI
//                     chat completion. A request in Anthropic format (/v1/messages) is passed through unchanged, with the key in
//                     x-api-key and an anthropic-version header.
//   api: "openai"     An OpenAI-compatible API (Bearer key), passed through; max_tokens becomes max_completion_tokens and the
//                     fields of `dropParams` are removed (current OpenAI reasoning models refuse them). The provider's `effort`
//                     is sent as reasoning_effort when the request names none.
//
// Anthropic keys that are not scoped to one workspace must name it: `workspaceVar` (e.g. ANTHROPIC_WORKSPACE_ID, read like the key)
// sends header anthropic-workspace-id; while it has no value the provider is off ("no workspace id") and nothing is sent.
// Both: the key comes only from the provider's keyVar (process environment or envFile); a client's Authorization header is never
// sent. Without a key the call is refused at once (401 no_key) and nothing is sent; pools skip such a member ("no key").
// Spending: `price` {inputPerM, cachedPerM, cacheWritePerM, outputPerM} prices each answer (usage.cost); `maxPricePerCall` lowers
// max_tokens so one call cannot cost more (a prompt that alone costs more is refused, 413 price_cap); `dailyMaxUsd` and `dailyMax`
// (calls) stop the provider for the rest of the UTC day (429 quota_exhausted), counted from the request log.
// The key is never written anywhere: not in errors, logs, the audit store or the cache.
import { randomUUID } from 'node:crypto';

export const ANTHROPIC_VERSION = '2023-06-01';
export const DEFAULT_MAX_TOKENS = 8192;
const APIS = ['anthropic', 'openai'];
const CHARS_PER_TOKEN = 3; // a cautious estimate of the prompt's tokens before sending (real tokens are usually fewer)

export const isApi = (up) => APIS.includes(up?.api);
export const apiNames = APIS;

const json = (status, obj, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });
const fail = (status, type, message, headers = {}) => json(status, { error: { type, message } }, headers);
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (typeof p === 'string' ? p : p?.type === 'text' || p?.text != null ? p.text ?? '' : '')).join('') : c == null ? '' : String(c));

/** USD of one answer's usage {in, out, cached, creation} at `price` (per million tokens), or null without a price. */
export function priceUsage(price, u) {
  if (!price || !u) return null;
  const inP = price.inputPerM ?? 0;
  const fresh = Math.max(0, (u.in ?? 0) - (u.cached ?? 0) - (u.creation ?? 0));
  const usd = (fresh * inP + (u.cached ?? 0) * (price.cachedPerM ?? inP) + (u.creation ?? 0) * (price.cacheWritePerM ?? inP * 1.25) + (u.out ?? 0) * (price.outputPerM ?? 0)) / 1e6;
  return +usd.toFixed(6);
}

/** Anthropic content blocks of one OpenAI message content (a string, or parts: text and image_url). */
function blocksOf(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return content == null ? [] : [{ type: 'text', text: String(content) }];
  const out = [];
  for (const p of content) {
    if (typeof p === 'string') { if (p) out.push({ type: 'text', text: p }); continue; }
    if (p?.type === 'text' || (p?.text != null && p?.type == null)) { if (p.text) out.push({ type: 'text', text: p.text }); continue; }
    if (p?.type === 'image_url') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(url ?? ''));
      if (m) out.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
      else if (url) out.push({ type: 'image', source: { type: 'url', url } });
      continue;
    }
    throw Object.assign(new Error(`message part of type ${JSON.stringify(p?.type)} is not supported by the Anthropic adapter`), { status: 400 });
  }
  return out;
}

/**
 * An OpenAI chat request -> an Anthropic Messages request. System and developer messages -> `system`; consecutive turns of one
 * role are merged; the first turn is a user turn (a placeholder user turn is put before a leading assistant turn); a trailing
 * assistant turn (a prefill, refused by current models) is dropped; max_tokens is required (max_completion_tokens, max_tokens,
 * else `defaultMaxTokens`); sampling fields (temperature, top_p, top_k) and every other OpenAI field are dropped; `thinking` is
 * not sent. `reasoning_effort` (or the provider's `effort`) becomes output_config.effort. Tools are not supported (400).
 */
export function toAnthropic(body, { model, defaultMaxTokens = DEFAULT_MAX_TOKENS, effort = null } = {}) {
  const bad = (message) => Object.assign(new Error(message), { status: 400 });
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) throw bad('messages: a list is required');
  if (body.tools?.length || body.functions?.length || body.tool_choice) throw bad('tools are not supported by the Anthropic adapter of pworker');
  const system = [];
  const turns = [];
  for (const m of body.messages) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system' || m.role === 'developer') { const t = textOf(m.content); if (t.trim()) system.push(t); continue; }
    if (m.role !== 'user' && m.role !== 'assistant') throw bad(`a message of role ${JSON.stringify(m.role)} is not supported by the Anthropic adapter of pworker`);
    if (m.tool_calls?.length) throw bad('tool calls are not supported by the Anthropic adapter of pworker');
    const blocks = blocksOf(m.content);
    if (!blocks.length) continue;
    const last = turns.at(-1);
    if (last && last.role === m.role) last.content.push(...blocks);
    else turns.push({ role: m.role, content: blocks });
  }
  while (turns.length && turns.at(-1).role === 'assistant') turns.pop();
  if (!turns.length) throw bad('no user message with text');
  if (turns[0].role !== 'user') turns.unshift({ role: 'user', content: [{ type: 'text', text: '(start of the conversation)' }] });
  // a single text block stays a plain string (smaller, and what most clients send)
  const messages = turns.map((t) => ({ role: t.role, content: t.content.length === 1 && t.content[0].type === 'text' ? t.content[0].text : t.content }));
  const max = Number(body.max_completion_tokens ?? body.max_tokens);
  const out = { model, max_tokens: Number.isInteger(max) && max > 0 ? max : defaultMaxTokens, messages };
  if (system.length) out.system = system.join('\n\n');
  const stops = [].concat(body.stop ?? []).filter((s) => typeof s === 'string' && s.trim());
  if (stops.length) out.stop_sequences = stops;
  const e = ['low', 'medium', 'high', 'xhigh', 'max'].includes(body.reasoning_effort) ? body.reasoning_effort : effort;
  if (e) out.output_config = { effort: e };
  return out;
}

const FINISH = { end_turn: 'stop', stop_sequence: 'stop', pause_turn: 'stop', max_tokens: 'length', model_context_window_exceeded: 'length', refusal: 'content_filter', tool_use: 'tool_calls' };

/** An Anthropic Messages answer -> an OpenAI chat completion (text blocks joined; thinking blocks left out). */
export function fromAnthropic(msg, { price = null, model = null } = {}) {
  const text = (msg?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('');
  const u = msg?.usage ?? {};
  const cached = u.cache_read_input_tokens ?? 0, creation = u.cache_creation_input_tokens ?? 0;
  const inT = (u.input_tokens ?? 0) + cached + creation, outT = u.output_tokens ?? 0;
  const usd = priceUsage(price, { in: inT, out: outT, cached, creation });
  return {
    id: msg?.id ? `chatcmpl-${msg.id}` : 'chatcmpl-anthropic-' + randomUUID().slice(0, 12), object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: msg?.model ?? model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: FINISH[msg?.stop_reason] ?? 'stop' }],
    usage: { prompt_tokens: inT, completion_tokens: outT, total_tokens: inT + outT, prompt_tokens_details: { cached_tokens: cached }, ...(creation ? { cache_creation_tokens: creation } : {}), ...(usd != null ? { cost: usd } : {}) },
    x_anthropic: { stop_reason: msg?.stop_reason ?? null, ...(msg?.stop_details ? { stop_details: msg.stop_details } : {}) },
  };
}

/** A completion as one OpenAI SSE stream: the whole answer in one chunk, the finish, the usage, [DONE]. */
function asStream(c) {
  const ev = (o) => `data: ${JSON.stringify(o)}\n\n`;
  const base = { id: c.id, object: 'chat.completion.chunk', created: c.created, model: c.model };
  const ch = c.choices[0];
  return ev({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: ch.message.content }, finish_reason: null }] })
    + ev({ ...base, choices: [{ index: 0, delta: {}, finish_reason: ch.finish_reason }] })
    + ev({ ...base, choices: [], usage: c.usage }) + 'data: [DONE]\n\n';
}

// Response headers passed on to the core (rate pacing, the provider's request id); never the request's headers.
const PASS = /^(?:retry-after|request-id|x-request-id|anthropic-ratelimit-.*|x-ratelimit-.*)$/i;
const passHeaders = (h) => { const o = {}; for (const [k, v] of h) if (PASS.test(k)) o[k] = v; return o; };

/** Seconds until the next UTC midnight (the retry-after of a used-up daily cap). */
const toMidnight = (t) => { const d = new Date(t); return Math.max(60, Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - t) / 1000)); };

// Only a response created here can be a local refusal. A provider can send any body or header.
const localCaps = new WeakMap();
export const localDailyCap = (response) => localCaps.get(response);
function capResponse(field, message, time) {
  const response = fail(429, 'quota_exhausted', message, { 'retry-after': String(toMidnight(time)) });
  localCaps.set(response, field);
  return response;
}

// Old logs have no origin flag. Match the complete local envelope, upstream, sole header and UTC reset.
// A similar provider error, extra provider headers or an explicit provider origin keeps the cooldown.
export function legacyDailyCap(r) {
  if (r.status !== 429 || r.local_daily_cap !== undefined || typeof r.error !== 'string' || !Number.isFinite(r.deferred_until)) return;
  const retry = Number(r.rate_headers?.['retry-after']);
  if (!Number.isInteger(retry) || retry < 60 || Object.keys(r.rate_headers).length !== 1) return;
  const start = r.t_sent ?? r.t;
  const issued = r.deferred_until - retry * 1000;
  if (!(start <= issued && issued <= r.t && retry <= toMidnight(start) && retry >= toMidnight(issued))) return;
  let message;
  try { message = JSON.parse(r.error)?.error?.message; } catch { return; }
  const prefix = r.upstream + ': its daily ';
  if (typeof message !== 'string' || !message.startsWith(prefix) || r.error !== JSON.stringify({ error: { type: 'quota_exhausted', message } })) return;
  const rest = message.slice(prefix.length);
  if (/^cap of [0-9]+ calls is used up \(dailyMax\)$/.test(rest)) return 'dailyMax';
  if (/^spending cap of \$[0-9]+(?:\.[0-9]+)? is used up \(\$[0-9]+\.[0-9]{4} spent today, dailyMaxUsd\)$/.test(rest)) return 'dailyMaxUsd';
}

/**
 * The fetch of one API upstream. `getKey()` returns the key now (null when none); `spentToday()` -> {calls, usd} of this upstream
 * since UTC midnight (from the request log); `fetchImpl` sends the real request.
 */
export function createApiFetch(up, { fetchImpl, getKey, getWorkspace = () => null, spentToday = () => ({ calls: 0, usd: 0 }), now = Date.now }) {
  if (!isApi(up)) throw new Error(`provider ${up.name}: unknown api ${JSON.stringify(up.api)} (one of ${APIS.join(', ')})`);
  const base = String(up.baseUrl).replace(/\/+$/, '');
  const never = (up.neverModels || []).map((r) => new RegExp(r, 'i'));
  const models = [...new Set([...(up.modelList || []), up.model].filter(Boolean))];
  const noWorkspace = () => fail(401, 'no_workspace_id', `${up.name}: no workspace id: set ${up.workspaceVar} in ${up.envFile ?? 'the environment'}, then run pworker reload; nothing was sent`);
  /** The provider's auth headers (null when the workspace id is missing). */
  const authHeaders = (key) => {
    if (up.api === 'openai') return { authorization: 'Bearer ' + key };
    const ws = up.workspaceVar ? getWorkspace() : null;
    if (up.workspaceVar && !ws) return null;
    return { 'x-api-key': key, 'anthropic-version': up.anthropicVersion ?? ANTHROPIC_VERSION, ...(ws ? { 'anthropic-workspace-id': ws } : {}) };
  };
  const noKey = () => fail(401, 'no_key', `${up.name}: no key: set ${up.keyVar ?? 'its keyVar'} in ${up.envFile ?? 'the environment'}, then run pworker reload; nothing was sent`);

  /** The spending checks before a call: daily caps; -> a refusal Response or null. */
  function capped() {
    const s = spentToday();
    if (up.dailyMax > 0 && s.calls >= up.dailyMax) return capResponse('dailyMax', `${up.name}: its daily cap of ${up.dailyMax} calls is used up (dailyMax)`, now());
    if (up.dailyMaxUsd > 0 && s.usd >= up.dailyMaxUsd) return capResponse('dailyMaxUsd', `${up.name}: its daily spending cap of $${up.dailyMaxUsd} is used up ($${s.usd.toFixed(4)} spent today, dailyMaxUsd)`, now());
    return null;
  }
  /** maxPricePerCall: the most output tokens one call may ask for, given its prompt; -> {max} or {error: Response}. */
  function priceCap(promptChars, asked) {
    const cap = up.maxPricePerCall, p = up.price;
    if (!(cap > 0) || !p?.outputPerM) return { max: asked };
    const inUsd = (promptChars / CHARS_PER_TOKEN) * (p.inputPerM ?? 0) / 1e6;
    const room = Math.floor(((cap - inUsd) / p.outputPerM) * 1e6);
    if (room < 16) return { error: fail(413, 'price_cap', `${up.name}: the prompt alone (about ${Math.round(promptChars / CHARS_PER_TOKEN)} tokens, $${inUsd.toFixed(4)}) leaves no room under maxPricePerCall $${cap}`) };
    return { max: asked == null ? room : Math.min(asked, room) };
  }
  const modelOf = (asked) => (asked && models.includes(asked) ? asked : up.model ?? asked);
  const forbidden = (m) => m && never.some((r) => r.test(String(m))) ? fail(403, 'model_forbidden', `${up.name}: the model ${m} may never be called (neverModels)`) : null;

  async function anthropicError(r) {
    const raw = await r.text().catch(() => '');
    let e = null; try { e = JSON.parse(raw)?.error ?? null; } catch { /* not JSON */ }
    const msg = String(e?.message ?? raw ?? '').replace(/\s+/g, ' ').slice(0, 500) || `status ${r.status}`;
    const h = passHeaders(r.headers);
    if (r.status === 429 || r.status === 529) {
      // overloaded (529) is a short refusal like a rate limit: the core pauses the engine for retry-after and moves on
      return fail(429, r.status === 529 ? 'overloaded' : 'rate_limited', `${up.name}: ${r.status === 529 ? 'overloaded' : 'rate limited'}: ${msg}`, { ...h, 'retry-after': h['retry-after'] ?? (r.status === 529 ? '30' : '60') });
    }
    if (r.status === 401) return fail(401, 'auth_failed', `${up.name}: the API key was refused (401 ${e?.type ?? ''}): ${msg}`.replace(/ \)/, ')'), h);
    if (r.status === 403) return fail(403, 'permission_error', `${up.name}: the account cannot use it (403): ${msg}`, h);
    if (/credit balance/i.test(msg)) return fail(402, 'credit_balance', `${up.name}: ${msg}`, h);
    return fail(r.status, e?.type ?? 'upstream_error', `${up.name}: ${msg}`, h);
  }

  async function chatToAnthropic(body, key, init) {
    const model = modelOf(body.model);
    const no = forbidden(model); if (no) return no;
    let req;
    try { req = toAnthropic(body, { model, defaultMaxTokens: up.defaultMaxTokens ?? DEFAULT_MAX_TOKENS, effort: up.effort ?? null }); }
    catch (e) { return fail(e.status ?? 400, 'invalid_request', `${up.name}: ${e.message}`); }
    const pc = priceCap((req.system ?? '').length + JSON.stringify(req.messages).length, req.max_tokens);
    if (pc.error) return pc.error;
    req.max_tokens = pc.max;
    const r = await fetchImpl(base + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...authHeaders(key) }, body: JSON.stringify(req), signal: init.signal });
    if (!r.ok) return anthropicError(r);
    const msg = await r.json();
    const c = fromAnthropic(msg, { price: up.price, model });
    const h = passHeaders(r.headers);
    if (body.stream) return new Response(asStream(c), { status: 200, headers: { 'content-type': 'text/event-stream', ...h } });
    return json(200, c, h);
  }

  async function nativeAnthropic(url, init, key) {
    let body = null; try { body = JSON.parse(Buffer.from(init.body ?? '').toString('utf8')); } catch { /* sent as is */ }
    const no = forbidden(body?.model); if (no) return no;
    const headers = {};
    for (const [k, v] of new Headers(init.headers ?? {})) if (!/^(?:authorization|x-api-key|anthropic-workspace-id|host|content-length)$/i.test(k)) headers[k] = v;
    const auth = authHeaders(key);
    if (headers['anthropic-version']) delete auth['anthropic-version'];
    Object.assign(headers, auth);
    return fetchImpl(url, { ...init, headers });
  }

  async function openai(url, init, key, body) {
    if (!body) return fail(400, 'invalid_request', `${up.name}: the body is not JSON`);
    const model = modelOf(body.model);
    const no = forbidden(model); if (no) return no;
    const out = { ...body, model };
    for (const k of up.dropParams ?? []) delete out[k];
    if (up.effort && out.reasoning_effort == null) out.reasoning_effort = up.effort;
    const asked = out.max_completion_tokens ?? out.max_tokens;
    delete out.max_tokens;
    const pc = priceCap(JSON.stringify(out.messages ?? '').length, asked ?? null);
    if (pc.error) return pc.error;
    if (pc.max != null) out.max_completion_tokens = pc.max;
    const headers = {};
    for (const [k, v] of new Headers(init.headers ?? {})) if (!/^(?:authorization|x-api-key|host|content-length|anthropic-.*)$/i.test(k)) headers[k] = v;
    headers.authorization = 'Bearer ' + key;
    const r = await fetchImpl(url, { ...init, headers, body: JSON.stringify(out) });
    const ctype = r.headers.get('content-type') || '';
    if (r.status === 401) { const t = await r.text().catch(() => ''); let e = null; try { e = JSON.parse(t)?.error; } catch { /* not JSON */ } return fail(401, 'auth_failed', `${up.name}: the API key was refused (401): ${String(e?.message ?? t).replace(/\s+/g, ' ').slice(0, 300)}`, passHeaders(r.headers)); }
    if (!r.ok || !ctype.includes('application/json') || !up.price) return r;
    // a priced answer gets its cost (usage.cost), so daily caps and the logs count money
    const j = await r.json();
    if (j?.usage && j.usage.cost == null) j.usage.cost = priceUsage(up.price, { in: j.usage.prompt_tokens ?? 0, out: j.usage.completion_tokens ?? 0, cached: j.usage.prompt_tokens_details?.cached_tokens ?? 0 });
    return json(r.status, j, passHeaders(r.headers));
  }

  const apiFetch = async function apiFetch(url, init = {}) {
    const key = getKey();
    if (!key) return noKey();
    if (!authHeaders(key)) return noWorkspace();
    const c = capped(); if (c) return c;
    const path = new URL(url).pathname;
    if (up.api === 'anthropic' && /\/messages$/.test(path)) return nativeAnthropic(url, init, key);
    let body = null;
    try { body = JSON.parse(Buffer.from(typeof init.body === 'string' ? init.body : init.body ?? '').toString('utf8')); } catch { /* checked below */ }
    if (up.api === 'openai') return openai(url, init, key, body);
    if (!body) return fail(400, 'invalid_request', `${up.name}: the body is not JSON`);
    return chatToAnthropic(body, key, init);
  };
  /**
   * A free check of the key: the provider's model list (GET /v1/models) with this provider's headers. -> {upstream, ok, status,
   * models (count), model (the configured one), listed (whether it is in the list), error}. No chat call, no cost; never the key.
   */
  apiFetch.checkModels = async () => {
    const out = { upstream: up.name, api: up.api, model: up.model ?? null };
    const key = getKey();
    if (!key) return { ...out, ok: false, error: 'no key' };
    const h = authHeaders(key);
    if (!h) return { ...out, ok: false, error: 'no workspace id' };
    try {
      const r = await fetchImpl(base + '/v1/models' + (up.api === 'anthropic' ? '?limit=1000' : ''), { headers: { accept: 'application/json', ...h }, signal: AbortSignal.timeout(15_000) });
      const t = await r.text();
      let j = null; try { j = JSON.parse(t); } catch { /* not JSON */ }
      if (!r.ok) return { ...out, ok: false, status: r.status, error: String(j?.error?.message ?? t).replace(/\s+/g, ' ').slice(0, 300) };
      const ids = (j?.data ?? []).map((m) => m?.id).filter(Boolean);
      return { ...out, ok: true, status: r.status, models: ids.length, listed: up.model ? ids.includes(up.model) : null };
    } catch (e) { return { ...out, ok: false, error: 'unreachable: ' + (e.cause?.code || e.message) }; }
  };
  return apiFetch;
}
