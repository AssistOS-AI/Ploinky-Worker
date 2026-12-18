// Ploinky Workers core: routing by tier, forwarding (JSON and SSE), rate and plan limits, 429/5xx retry and fallback, usage extraction,
// the request log, the response cache, the audit store, job budgets and the purpose policy, local model servers and prompted JSON
// tiers. `createCore` builds the request handler (`handle(req, res)`, node:http shaped); the server (server.mjs) mounts it on a port
// and the in-process transport (inproc.mjs) calls it without a socket, so both paths have exactly the same semantics.
import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { Limiter } from './limiter.mjs';
import { createSlotCache, timingsOf } from './slot-cache.mjs';
import { Monitor, pickRateHeaders, redact, RATE_HEADER } from './monitor.mjs';
import { DASHBOARD_HTML } from './dashboard.mjs';
import { resolveUpstream } from './settings.mjs';
import { planReport, valueReport, limitWait } from './plan.mjs';
import { planRequests } from './monitor.mjs';
import { createLocalStarter, stopPeers } from './local.mjs';
import { createAudit, responseText } from './audit.mjs';
import { createCache, localIdentity, CACHE_MODES, answerComplete } from './cache.mjs';
import { expandHome, serverHome } from './settings.mjs';
import { isAbsolute } from 'node:path';
import { createJobGuard } from './guard.mjs';
import { httpFetch } from './http-fetch.mjs';
import { createLocalLlmGate } from './local-llm-host/gate.mjs';
import { summarize } from './metrics.mjs';
import { loadTemplate, serveprompted } from './prompted.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { levelOf, legacyClass, levelOfClass } from './priorities.mjs';
import { createCliFetch, expandCliProviders } from './cli-upstream.mjs';
import { createLanes, createPool, routeFor } from './pool.mjs';
import { validateConfig, describeChanges, restartNeeded } from './reload.mjs';
import { createApiFetch, isApi, legacyDailyCap, localDailyCap, priceUsage } from './api-upstream.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

const FORWARD_REQ = ['content-type', 'accept', 'anthropic-version', 'anthropic-beta'];
const MAX_BODY = 32 * 1024 * 1024;
const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const digest = (s) => createHash('sha256').update(String(s)).digest();

/**
 * Whether an upstream serves a client path: one of its `formats` paths, or the canonical /v1/chat/completions (/v1/messages) of a
 * provider whose OpenAI (Anthropic) format lives at another path (e.g. zai's /chat/completions under its base URL).
 */
export function servesPath(up, path) {
  const f = up?.formats || { openai: '/v1/chat/completions' };
  return Object.values(f).includes(path) || (path === '/v1/chat/completions' && !!f.openai) || (path === '/v1/messages' && !!f.anthropic);
}
/** The chat format of a client path on an upstream ('openai' | 'anthropic'), or null for another endpoint. */
export function chatFormat(up, path) {
  const f = up?.formats || { openai: '/v1/chat/completions' };
  if (path === '/v1/messages' || (f.anthropic && path === f.anthropic)) return 'anthropic';
  if (path === '/v1/chat/completions' || (f.openai && path === f.openai)) return 'openai';
  return null;
}
const upstreamPathOf = (up, path) => path === '/v1/chat/completions' ? (up.formats?.openai ?? path) : path === '/v1/messages' ? (up.formats?.anthropic ?? path) : path;

export function extractUsage(fmt, obj) {
  // Returns {in, out, cached} from an OpenAI or Anthropic usage object (or a stream event), or null.
  const u = obj?.usage || obj?.message?.usage;
  if (!u) return null;
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? 0;
  const inT = u.prompt_tokens ?? u.input_tokens;
  const out = u.completion_tokens ?? u.output_tokens;
  return { in: inT, out, cached, creation: u.cache_creation_input_tokens, usd: u.cost ?? null };
}

function mergeUsage(acc, u) {
  if (!u) return acc;
  const r = acc || {};
  if (u.in != null) r.in = u.in;
  if (u.out != null) r.out = u.out;
  if (u.cached) r.cached = u.cached;
  if (u.usd != null) r.usd = u.usd;
  return r;
}

/** The core plus a node:http server around it (the proxy of earlier versions; tests and `pworker serve` use it). */
export function createProxy(options) {
  const core = createCore(options);
  core.boot();
  const server = http.createServer((req, res) => { core.handle(req, res).catch(() => { try { res.destroy(); } catch { /* closed */ } }); });
  server.requestTimeout = 0; server.headersTimeout = 30_000; server.keepAliveTimeout = 5_000;
  core.server = server;
  return core;
}

/**
 * `config`: the Ploinky Workers configuration (providers, tiers, limits, cache, audit, policy, interactive); `configDir`: the folder relative
 * paths of the configuration resolve against (baseDir, promptsDir); `env`: where secrets are read when the env files lack them.
 */
export function createCore({ config, configDir = HERE, env = process.env, dataDir, proxyToken = null, fetchImpl = httpFetch, auditDir = null, cacheDir = null, starterOptions = {}, routes = null, localLlm = null, engineFetchImpl = httpFetch, gateOptions = {}, control = null, priorities = null }) {
  config = normalizeConfig(config);
  const upstreams = {};
  const limiters = {};
  const starters = {}; // local model servers (llama-server or a script service), started on demand or at boot
  const gates = {}; // the provider of kind `local-llm` (at most one): the gate to the engine of lib/local-llm-host
  // The lane registry (pool.mjs): health, lanes and canaries of every upstream a pool or route uses; made when first needed.
  let laneRegistry = null;
  const lanes = () => (laneRegistry ??= createLanes({ config: config.lanes ?? {}, upstreams, limiters, forward, dataDir, log: (line) => console.error(line), timers: config.lanes?.timers !== false }));
  const poolRespond = (res, status, obj, headers) => sendJson(res, status, obj, headers);
  const cliFetches = {}; // upstreams of kind `cli` (cli-upstream.mjs): a command-line client run once per request
  const apiFetches = {}; // HTTP upstreams with `api` (api-upstream.mjs): Anthropic translation, key handling, spending caps
  // The key of an API upstream now: a missing key is looked for again (env file, environment) at most every 10 s, so a key file
  // written after the start is found by the next call; a key found joins the secrets that are redacted from every log.
  const keyChecked = {};
  const keyOf = (name) => {
    const u = upstreams[name];
    if (!u) return null;
    if (!u.key && config.upstreams[name] && Date.now() - (keyChecked[name] ?? 0) >= 10_000) {
      keyChecked[name] = Date.now();
      const k = resolveUpstream(name, config.upstreams[name], env).key;
      if (k) { u.key = k; learnKeys(); }
    }
    return u.key;
  };
  // The workspace id of an API upstream with `workspaceVar` (looked for again like a missing key), else null.
  const workspaceOf = (name) => {
    const u = upstreams[name];
    if (!u?.workspaceVar) return null;
    if (!u.workspaceId && config.upstreams[name] && Date.now() - (keyChecked['ws:' + name] ?? 0) >= 10_000) {
      keyChecked['ws:' + name] = Date.now();
      u.workspaceId = resolveUpstream(name, config.upstreams[name], env).workspaceId ?? null;
    }
    return u.workspaceId;
  };
  // Calls answered (2xx) and USD spent today (UTC) by one upstream, from the request log (kept across restarts): the daily caps.
  const spentToday = (name) => {
    const d = new Date(), t0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    let calls = 0, usd = 0;
    const recs = monitor.records;
    for (let i = recs.length - 1; i >= 0; i--) {
      const r = recs[i];
      if (r.t < t0 - 600_000) break;
      if (r.upstream !== name || r.t < t0 || r.not_sent || !(r.status >= 200 && r.status < 300)) continue;
      calls++;
      usd += r.usd ?? priceUsage(upstreams[name]?.price, { in: r.in_tokens ?? 0, out: r.out_tokens ?? 0, cached: r.cached_tokens ?? 0 }) ?? 0;
    }
    return { calls, usd };
  };
  const pools = {}; // upstreams of kind `pool` (pool.mjs): requests spread over member upstreams, with health, canaries and quality bars
  const slotCaches = {}; // llama.cpp upstreams (slotCache, or serverStats): prompt-cache-aware slot placement (off by default) and its measures
  const baseDir = resolve(configDir, config.baseDir || '.');
  // Wires one upstream: its resolved settings, queue (Limiter), slot placement, priority policy, command-line client or local
  // server, and plan gate. At a hot reload (`prev`: its settings before) an existing queue is reconfigured in place, so its queued and
  // running requests, start history (the rate windows), 429 pause and adaptive factor stay; what did not change is not rebuilt.
  function wireUpstream(name, up, prev = null) {
    upstreams[name] = resolveUpstream(name, up, env);
    // An engine paced by an account rate (`lanes.members.<name>.rate`, pool.mjs) keeps its lanes fixed: its refusals are met by the
    // account pacing and the reset time they name, so the adaptive factor, which would lower its concurrency (also when restored from
    // the logs after a restart), is off for it.
    let limits = config.lanes?.members?.[name]?.rate ? { ...up.limits, adaptive: false } : up.limits;
    const fresh = !limiters[name];
    if (fresh) limiters[name] = new Limiter(limits);
    else {
      // the lanes of a pool member are set by the lane registry, not by its configured maxConcurrent (pool.mjs refresh sets them next)
      if (laneRegistry?.has(name)) limits = { ...(limits || {}), maxConcurrent: limiters[name].maxConcurrent };
      limiters[name].reconfigure(limits);
    }
    const slotSpec = (u) => JSON.stringify([u?.slotCache ?? null, u?.serverStats ?? null, u?.baseUrl ?? null, u?.baseUrlVar ?? null]);
    if (up.slotCache || up.serverStats) {
      if (!slotCaches[name] || slotSpec(prev) !== slotSpec(up)) {
        const options = up.slotCache && typeof up.slotCache === 'object' ? up.slotCache : { enabled: up.slotCache === true };
        slotCaches[name] = createSlotCache({ name, baseUrl: upstreams[name].baseUrl, options, fetchImpl });
      }
      limiters[name].placer = slotCaches[name];
    } else if (slotCaches[name]) { delete slotCaches[name]; limiters[name].placer = null; }
    // Numeric priorities (priorities.mjs): a queued request of a control job takes the job's priority at each start decision, so a
    // runtime change re-ranks it at once; any other request keeps the priority it was queued with.
    if (priorities) limiters[name].policy = { levelOf: (j) => (j.meta?.job ? control?.levelOf(j.meta.job) : null) ?? j.meta?.level ?? levelOfClass(j.priority),
      aged: (l, ms) => priorities.aged(l, ms), isBackground: (l) => priorities.isBackground(l),
      // `limits.fillSlots` (default on for command-line clients, whose lanes are few and calls long): rule P5 keeps no slot idle for
      // higher priorities that might come; the queue order still serves the highest priority first at every free lane
      cap: (up.limits?.fillSlots ?? up.kind === 'cli') ? (l, max) => max : (l, max, reserve) => priorities.slotCap(l, max, reserve) };
    if (up.kind === 'local-llm') {
      if (gates[name]) return fresh;
      if (up.start) throw new Error(`provider ${name}: kind "local-llm" cannot have a start block; the engine starts models itself`);
      if (Object.keys(gates).length) throw new Error(`at most one provider of kind "local-llm" is allowed (found ${Object.keys(gates)[0]} and ${name})`);
      gates[name] = createLocalLlmGate({ host: localLlm, settings: config.localLlm, busy: () => limiters[name].active > 0 || limiters[name].depth > 0, log: (line) => console.error(line), ...gateOptions });
    } else if (up.kind === 'cli') { if (!cliFetches[name] || JSON.stringify(prev) !== JSON.stringify(up)) cliFetches[name] = createCliFetch(upstreams[name], { env, home: serverHome(config, env), ...(starterOptions.cliSpawn ? { spawn: starterOptions.cliSpawn } : {}) }); }
    else if (up.start) { if (!starters[name]) starters[name] = createLocalStarter(upstreams[name], { fetchImpl, baseDir, ...(config.logDir ? { logDir: resolve(configDir, expandHome(config.logDir)) } : {}), beforeStart: () => stopPeers(name, starters, config.upstreams), busy: () => limiters[name].active > 0 || limiters[name].depth > 0, ...starterOptions }); }
    if (up.kind !== 'cli') delete cliFetches[name];
    if (up.kind !== 'cli' && isApi(up)) apiFetches[name] = createApiFetch(upstreams[name], { fetchImpl, getKey: () => keyOf(name), getWorkspace: () => workspaceOf(name), spentToday: () => spentToday(name) });
    else delete apiFetches[name];
    if (!fresh) planGate(name, up);
    return fresh;
  }
  for (const [name, up] of Object.entries(config.upstreams)) wireUpstream(name, up);
  const audit = createAudit(config.audit, { dir: auditDir || (config.auditDir ? resolve(configDir, expandHome(config.auditDir)) : dataDir.replace(/\/+$/, '') + '-audit') });
  const cache = createCache({ dir: cacheDir || (config.cacheDir ? resolve(configDir, expandHome(config.cacheDir)) : dataDir.replace(/\/+$/, '') + '-cache') });
  // What serves a target: a tier's first chain entry (and a local GGUF's size and mtime); an upstream and the requested model.
  // The engine's identity names what would answer (model, runner, runner version, weights sha256) and is null when that cannot be known without the engine.
  const identityOf = (upstreamName, model, entry = null) => {
    if (gates[upstreamName]) { const id = gates[upstreamName].identity(model, entry?.runner ?? null); return id === null ? null : `${upstreamName}/${model}@${id}`; }
    const u = config.upstreams[upstreamName];
    const file = (p) => { const e = expandHome(p); return isAbsolute(e) ? e : join(baseDir, e); };
    // A local GGUF, or the weight files a script upstream names in start.identity (the small-model service's ONNX graphs).
    // A plain upstream may name the files of the model its server runs (`identity`), so a new model there is a new cache key.
    const files = [u?.start?.gguf, ...(u?.start?.identity || []), ...(Array.isArray(u?.identity) ? u.identity : [])].filter(Boolean).map(file);
    // The provider's base URL is part of the identity: another endpoint under the same provider name is another model server.
    return `${upstreamName}/${model}${files.length ? '@' + files.map(localIdentity).join(',') : ''}|${upstreams[upstreamName]?.baseUrl ?? ''}`;
  };
  const secrets = [...Object.values(upstreams).map((u) => u.key), proxyToken].filter(Boolean);
  const learnKeys = () => { for (const u of Object.values(upstreams)) if (u.key && !secrets.includes(u.key)) secrets.push(u.key); };
  // The Hugging Face token and the per-start runner keys never reach a log or an error text.
  const learnSecrets = (gate) => { for (const secret of [...(localLlm?.secretValues?.() ?? []), ...gate.secrets()]) if (secret && !secrets.includes(secret)) secrets.push(secret); };
  const monitor = new Monitor({ dataDir, secrets });
  // A pool whose engines are all down fails the job of the request at once (pool option onAllDown "fail").
  const failJob = (id, why) => { const j = control?.get(id); if (j && ['running', 'paused'].includes(j.state)) control.finish(id, { state: 'failed', error: why }); };
  // The control plane (control.mjs) counts every logged record on the job it names.
  if (control) { const log = monitor.log.bind(monitor); monitor.log = (rec) => { const r = log(rec); try { control.onRecord(rec); } catch { /* counting never breaks a request */ } return r; }; }
  const modelCache = {}; // upstream -> {at, list, byId}
  const modelFailures = {}; // upstream -> {at, error}: the last failed model list
  const allModels = () => Object.assign({}, ...Object.values(modelCache).map((c) => c.byId));
  const creditBalanceModels = (up) => new Set([...(up.creditBalanceModels ?? []), ...monitor.creditModels()]);
  // Job budgets and the purpose policy (jobs.mjs): money is the provider-reported USD, plan use is credits of plan upstreams.
  const guard = createJobGuard({ config: config.policy, dataDir, records: () => monitor.records,
    costOf: (r) => ({ usd: r.usd ?? 0, credits: upstreams[r.upstream]?.plan ? planRequests(allModels()[r.model], r) : 0 }) });

  let backgroundShare = config.background?.share ?? 0.7;
  for (const l of Object.values(limiters)) l.backgroundShare = backgroundShare;
  // Rebuild what the queue needs from the logs (the monitor has already reloaded the records) and gate on plan limits.
  function seedHistory(name) {
    const since = Date.now() - 3600_000;
    const starts = [];
    let adapted;
    for (const r of monitor.records) {
      if (r.upstream !== name) continue;
      // Repair only the in-memory view. Preserve the original request log and spend.
      const cap = isApi(upstreams[name]) && legacyDailyCap(r);
      if (cap) Object.assign(r, { not_sent: true, local_daily_cap: cap });
      if (r.local_daily_cap === 'dailyMax' || r.local_daily_cap === 'dailyMaxUsd') continue;
      if (!r.not_sent && (r.t_sent ?? r.t) > since) starts.push(r.t_sent ?? r.t);
      if (r.rate_factor != null) adapted = r;
      if (r.deferred_until > Date.now()) limiters[name].pausedUntil = Math.max(limiters[name].pausedUntil, r.deferred_until);
    }
    limiters[name].seed(starts);
    if (adapted) limiters[name].restoreFactor(adapted.rate_factor, adapted.t);
  }
  function planGate(name, up) {
    const plan = up.plan?.limits?.length;
    limiters[name].gate = plan || isApi(up) ? (job, active) => {
      // A changed provider gets a fresh settings object before reconfigure wakes this queue.
      // Its adapter checks actual spend again at dispatch, including when the cap is still too low.
      const wait = (upstreams[name]?.dailyCapUntil ?? 0) - Date.now();
      if (job?.meta?.waitDailyCap && wait > 0) return { wait, reason: 'local daily cap' };
      return plan ? limitWait({ upstream: name, limits: up.plan.limits, records: monitor.records, models: allModels(), now: Date.now(), job: job?.meta, active,
        share: job?.meta?.background ? backgroundShare : 1 }) : { wait: 0 };
    } : null;
  }
  for (const [name, up] of Object.entries(upstreams)) { seedHistory(name); planGate(name, up); }

  async function getModels(up) {
    // The engine's list is built fresh from its catalog and deployment on every call: no TTL, no stale ready flag.
    if (gates[up.name]) { const list = gates[up.name].models(); return { at: Date.now(), list, byId: Object.fromEntries(list.data.map((m) => [m.id, m])) }; }
    if (cliFetches[up.name] || pools[up.name] || apiFetches[up.name]) {
      const ids = pools[up.name] ? [up.name] : [...new Set([...(up.modelList || []), up.model].filter(Boolean))];
      const list = { object: 'list', data: ids.map((id) => ({ id, object: 'model', owned_by: up.name })) };
      return { at: Date.now(), list, byId: Object.fromEntries(list.data.map((m) => [m.id, m])) };
    }
    const c = modelCache[up.name];
    const ttl = (config.modelsCacheSeconds ?? 600) * 1000;
    if (c && Date.now() - c.at < ttl) return c;
    // A failed list is not asked again for a minute (a /stats call must not wait on every unreachable provider each time).
    const failed = modelFailures[up.name];
    if (failed && Date.now() - failed.at < 60_000) { if (c) return c; throw failed.error; }
    try {
      const r = await fetchImpl(up.baseUrl + (up.modelsPath || '/v1/models'), { headers: { accept: 'application/json', ...(up.key ? { authorization: `Bearer ${up.key}` } : {}) }, signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error('models status ' + r.status);
      const list = await r.json();
      const byId = Object.fromEntries((list.data || []).map((m) => [m.id, m]));
      return (modelCache[up.name] = { at: Date.now(), list, byId });
    } catch (e) {
      modelFailures[up.name] = { at: Date.now(), error: e };
      if (c) return c; // stale beats nothing
      throw e;
    }
  }
  function pickUpstream(url) {
    const m = /^\/u\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (m && upstreams[m[1]]) return { up: upstreams[m[1]], path: m[2] };
    return { up: upstreams[config.defaultUpstream], path: url.pathname };
  }

  function authorized(req, url) {
    if (!proxyToken || req.trusted === true) return true; // the in-process transport is the server itself
    // The query token serves only the read-only dashboard (GET / and GET /stats?token=...).
    const query = req.method === 'GET' && (url.pathname === '/' || url.pathname === '/stats') ? url.searchParams.get('token') : null;
    const h = req.headers.authorization?.replace(/^Bearer\s+/i, '') || req.headers['x-api-key'] || query;
    return !!h && timingSafeEqual(digest(h), digest(proxyToken));
  }
  // Cross-site protection: a web page in the user's browser can send simple requests to 127.0.0.1 (DNS rebinding, text/plain POSTs).
  // Only a local Host (or one of config.server.allowedHosts), no foreign Origin and no cross-site fetch are accepted; POST bodies are JSON.
  let allowedHosts = new Set((config.server?.allowedHosts || []).map((h) => String(h).toLowerCase()));
  function foreignRequest(req) {
    if (req.trusted === true) return null;
    const host = String(req.headers.host || '').toLowerCase();
    if (!LOCAL_HOST.test(host) && !allowedHosts.has(host)) return 'the Host header is not a local address';
    const origin = req.headers.origin;
    if (origin != null) {
      let o = null;
      try { o = new URL(origin); } catch { /* refused below */ }
      if (!o || o.host.toLowerCase() !== host || !/^https?:$/.test(o.protocol)) return 'cross-origin requests are refused';
    }
    if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') return 'cross-site requests are refused';
    const hasBody = Number(req.headers['content-length'] || 0) > 0 || req.headers['transfer-encoding'] != null;
    if (req.method !== 'GET' && req.method !== 'HEAD' && hasBody && !/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return 'a request body must be application/json';
    return null;
  }

  const sendJson = (res, status, obj, headers = {}) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers });
    res.end(body);
  };

  for (const [name, up] of Object.entries(config.upstreams)) if (up?.kind === 'pool') {
    pools[name] = createPool({ name, config: up, lanes: lanes(), upstreams, forward, respond: poolRespond, dataDir, log: (line) => console.error(line), onAllDown: failJob });
  }
  // Routes per purpose (pool.mjs): the priorities file's `routes`, else config.routes. An inline spec becomes a pool of its own, made
  // once per spec (a changed priorities file makes a new one; the lanes, health and canaries are shared through the registry).
  const routePools = new Map();
  // A route may split by task kind (header x-pworker-task-kind): {"byKind": {"goal-judge": "judge", "*": "writer"}}; a kind
  // without an entry and no "*" is not routed (it goes to the upstream it named), as is a value of null.
  function routedPool(purpose, kind = null) {
    const routes = priorities?.get?.()?.routes ?? config.routes ?? null;
    const hit = routeFor(routes, purpose);
    if (!hit) return null;
    let spec = hit.spec, name = `route:${hit.pattern}`;
    if (spec && typeof spec === 'object' && spec.byKind) {
      const k = kind && Object.hasOwn(spec.byKind, kind) ? kind : '*';
      spec = spec.byKind[k] ?? null; name += `:${k}`;
    }
    if (spec == null) return null;
    if (typeof spec === 'string') return pools[spec] ?? null;
    const key = JSON.stringify(spec);
    if (!routePools.has(key)) routePools.set(key, createPool({ name, config: spec, lanes: lanes(), upstreams, forward, respond: poolRespond, dataDir, log: (line) => console.error(line), onAllDown: failJob }));
    return routePools.get(key);
  }

  async function readBody(req) {
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > MAX_BODY) throw Object.assign(new Error(`request body larger than ${MAX_BODY} bytes`), { status: 413 }); chunks.push(c); }
    return Buffer.concat(chunks);
  }

  // Fallback (config.fallback): when the default upstream is unavailable, a request for a mapped model goes to another
  // upstream and model. Unavailable: unreachable or 5xx after retry.max5xx retries, 429 after retry.max retries or with a
  // retry-after beyond fallback.maxWaitMs, or a queue/plan-gate wait beyond fallback.maxWaitMs. A client opts out with the
  // header `x-pworker-no-fallback: 1` (runs that must stay on one model, e.g. calibrations).
  let fb = config.fallback || null;
  const noFallback = (req) => { const v = String(req.headers['x-pworker-no-fallback'] || '').toLowerCase(); return !!v && v !== '0' && v !== 'false'; };
  // A request may name its own last resort (header x-pworker-fallback-to: an upstream or a pool, e.g. a phase's `fallback: free-pool`):
  // it is used when the upstream's own chain has nothing left, never twice, never for the upstream itself.
  function requestFallback(up, path, model, req, ctx) {
    const name = String(req.headers['x-pworker-fallback-to'] || '').trim();
    if (!name || ctx.noRetry || noFallback(req) || ctx.requestFallbackUsed || name === up.name || !upstreams[name] || !(upstreams[name].key || upstreams[name].noKey) || !servesPath(upstreams[name], path)) return null;
    return { up: upstreams[name], model: model ?? name, rest: [], requested: true, timeoutMs: null, maxWaitMs: Infinity }; // only on failure, a hold, or an overflow the request asks for
  }
  function fallbackFor(up, path, model, req, ctx) {
    const own = chainFallbackFor(up, path, model, req, ctx);
    return own ?? requestFallback(up, path, model, req, ctx);
  }
  function chainFallbackFor(up, path, model, req, ctx) {
    if (ctx.tier) { // a tier request falls back down its own chain
      const next = ctx.chain?.[0];
      if (!next || noFallback(req)) return null;
      return { up: upstreams[next.upstream], model: next.model, entry: next, rest: ctx.chain.slice(1), maxWaitMs: config.tiers?.maxWaitMs, timeoutMs: next.timeoutMs ?? null };
    }
    if (!fb?.upstream || ctx.fallback || !model) return null;
    if (up.name !== (fb.from || config.defaultUpstream)) return null;
    if (noFallback(req)) return null;
    const target = fb.models?.[model];
    const fup = upstreams[fb.upstream];
    if (!target || !fup || !fup.key) return null;
    if (!servesPath(fup, path)) return null;
    return { up: fup, model: target };
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /**
   * The request body for one chain entry: the entry's `extraBody` fills fields the caller did not set (a model's own switches, e.g.
   * reasoning off for a reasoning model that falls back for a non-reasoning one), and `minTokens` raises a smaller max_tokens, so a
   * fallback model never spends a short question's budget thinking (the cut answers of 2026-10-03).
   */
  function entryBody(body, entry) {
    if (!entry || !body || typeof body !== 'object') return body;
    const out = { ...(entry.extraBody || {}), ...body };
    if (entry.minTokens && out.max_tokens != null && out.max_tokens < entry.minTokens) out.max_tokens = entry.minTokens;
    return out;
  }
  const jobOf = (req) => { const v = String(req.headers['x-pworker-job'] || '').trim(); return /^job-[a-f0-9]{12}$/.test(v) ? v : null; };
  const matches = (list, purpose) => (list || []).some((p) => (p.endsWith('*') ? String(purpose || '').startsWith(p.slice(0, -1)) : purpose === p));
  /**
   * The numeric priority (1..100, priorities.mjs) of a request and its limiter class (0 interactive, 1 normal, 2 background).
   * A request of a control job (x-pworker-job) has the job's priority (runtime changes included). Otherwise, with a priorities file,
   * the file's purpose rule wins, then the header x-pworker-priority (a class name or 1..100), then the purpose lists of the
   * configuration; without a file, the header and the purpose lists as before.
   */
  function priorityOf(req, purpose) {
    const fromJob = control?.levelOf?.(jobOf(req));
    const h = levelOf(String(req.headers['x-pworker-priority'] || '').trim());
    const lists = matches(config.background?.purposes, purpose) ? 20 : config.interactive && matches(config.interactive.purposes, purpose) ? 100 : null;
    let level;
    if (fromJob != null) level = fromJob;
    else if (priorities) level = priorities.base({ purpose, declared: h ?? lists }).level;
    else level = h ?? lists ?? 60;
    return { level, key: priorities ? priorities.legacyClass(level) : legacyClass(level) };
  }

  // Tiers (config.tiers): a client asks for `model: "<tier>"` (tiny, small, medium, good, best) on the default path and never for
  // a concrete model. A tier is a chain of {upstream, model} (or the name of another tier); the first entry whose upstream is
  // configured (with a key, unless it needs none) serves the request and the rest is its fallback chain. A tier with no usable
  // entry is an error that names the tier; nothing is substituted silently.
  const TIER_NAMES = ['tiny', 'small', 'medium', 'good', 'best'];
  const tierDefsOf = (c) => Object.fromEntries(Object.entries(c.tiers || {}).filter(([k]) => !k.startsWith('_') && k !== 'maxWaitMs'));
  let tierDefs = tierDefsOf(config);
  const usable = (e) => upstreams[e.upstream] && (upstreams[e.upstream].key || upstreams[e.upstream].noKey);
  function tierChain(name, seen = new Set()) {
    const def = tierDefs[name];
    if (def == null || seen.has(name)) return null;
    seen.add(name);
    if (typeof def === 'string') return tierChain(def, seen);
    return Array.isArray(def) ? def : null;
  }
  function resolveTier(name) {
    const chain = tierChain(name);
    if (!chain || !chain.length) return { error: `tier "${name}" is not configured` };
    const ok = chain.filter(usable);
    if (!ok.length) return { error: `tier "${name}" has no usable upstream (configured: ${chain.map((e) => `${e.upstream}/${e.model}`).join(', ')})` };
    return { first: ok[0], rest: ok.slice(1), skipped: chain.slice(0, chain.indexOf(ok[0])) };
  }
  const isTier = (m) => typeof m === 'string' && (TIER_NAMES.includes(m) || Object.hasOwn(tierDefs, m));
  function tierList() {
    return [...new Set([...TIER_NAMES, ...Object.keys(tierDefs)])].map((id) => {
      const t = resolveTier(id);
      const name = (e) => `${e.upstream}/${e.model}${e.prompt ? `+${e.prompt}` : ''}`;
      return { id, object: 'model', x_tier: t.error ? { error: t.error } : { serves: name(t.first), fallback: t.rest.map(name) } };
    });
  }

  async function forward(req, res, up, path, body, ctx = {}) {
    const limiter = limiters[up.name];
    const retry = {max:3,baseMs:1000,maxWaitMs:60000,...up.retry,...(ctx.noRetry?{max:0,max5xx:0}:{})};
    if (pools[up.name]) return pools[up.name].serve(req, res, path, body, ctx);
    // A virtual model: the request's `model` names a pool (e.g. sg-judge); that pool serves it whatever upstream the URL named,
    // and the named upstream is the last resort.
    if (!ctx.routed && !ctx.noRetry && chatFormat(up, path) === 'openai') {
      let m = null; try { m = JSON.parse(body.toString('utf8'))?.model ?? null; } catch { /* not JSON */ }
      const vm = typeof m === 'string' && pools[m] ? m : null;
      if (vm) return pools[vm].serve(req, res, path, body, { ...ctx, routed: true, lastResort: up.name });
    }
    // A routed purpose goes to its pool first; the upstream it named is the last resort.
    if (!ctx.routed && !ctx.noRetry && chatFormat(up, path) === 'openai') {
      const pool = routedPool(req.headers['x-pworker-purpose'] ? String(req.headers['x-pworker-purpose']) : null, req.headers['x-pworker-task-kind'] ? String(req.headers['x-pworker-task-kind']) : null);
      if (pool) return pool.serve(req, res, path, body, { ...ctx, routed: true, lastResort: up.name });
    }
    const max5xx = retry.max5xx ?? 0;
    const format = chatFormat(up, path) === 'anthropic' ? 'anthropic' : 'openai';
    const client = (req.headers['x-client-name'] || (req.headers['user-agent'] || 'unknown').split(/[\s/]/)[0]).toString().slice(0, 40);
    const tag = (h) => (req.headers[h] ? String(req.headers[h]).slice(0, 120) : undefined);
    const purpose = tag('x-pworker-purpose'), run = tag('x-pworker-run'), job = jobOf(req);

    let parsed = null;
    try { parsed = JSON.parse(body.toString('utf8')); } catch { /* not JSON: forwarded as is */ }
    const stream = !!parsed?.stream;
    const model = parsed?.model ?? null;
    let outBody = body;
    if (parsed && stream && format === 'openai' && config.injectStreamUsage !== false && !parsed.stream_options?.include_usage) {
      parsed.stream_options = { ...(parsed.stream_options || {}), include_usage: true };
      outBody = Buffer.from(JSON.stringify(parsed));
    }
    const est = parsed ? Math.round(JSON.stringify(parsed.messages ?? '').length / 4) : null;
    // the prompt prefix of the request (slot-cache.mjs): its block hashes and family, for slot placement and the cache measures
    const slotCache = slotCaches[up.name] ?? null;
    const prefix = slotCache && parsed ? slotCache.prefixOf(parsed, req.headers['x-pworker-prefix'] ? String(req.headers['x-pworker-prefix']).slice(0, 200) : null) : null;
    const abort = ctx.abort || new AbortController();
    if (!ctx.abort) res.on('close', () => { if (!res.writableEnded) abort.abort(); });
    const fbk = fallbackFor(up, path, model, req, ctx);
    // Interactive purposes (config.interactive: chat, formalize, answer-*) go to the front of the queue and fall back after a
    // short wait, so a person is not kept waiting behind batch jobs.
    // Background work (header x-pworker-priority: background, or a purpose in config.background.purposes) runs only when nothing
    // else waits and, on a plan upstream, only while the plan keeps its headroom (config.background.share); it is held, never refused,
    // and never falls back because of a wait.
    const inter = config.interactive || null;
    const { level, key: priority } = priorityOf(req, purpose);
    const interactive = priority === 0;
    const background = priority >= 2;
    const fbWait = background ? Infinity : (interactive && inter?.maxWaitMs != null) ? inter.maxWaitMs : ((fbk && 'rest' in fbk ? fbk.maxWaitMs : fb?.maxWaitMs) ?? retry.maxWaitMs);
    // A request duration cap (per tier entry `timeoutMs`, else per upstream `timeoutMs`): a model that ignores its token budget is cut
    // off, the cut is reported (504 upstream_timeout, never cached) and the request falls back down its chain when it has one.
    const waitForCapacity=req.headers['x-pworker-wait-for-capacity']==='1'&&!ctx.noRetry; // a pool member's attempt returns its 429 to the pool at once
    const requestedTimeout=Number(req.headers['x-pworker-upstream-timeout-ms']);
    const timeoutMs = waitForCapacity && Number.isSafeInteger(requestedTimeout) && requestedTimeout>0 ? requestedTimeout : ctx.timeoutMs ?? up.timeoutMs ?? null;
    const fallBack = (reason, kind) => forward(req, res, fbk.up, path, Buffer.from(JSON.stringify(entryBody({ ...parsed, model: fbk.model }, fbk.entry))),
      { abort, fallback: { from: up.name, model: ctx.fallback?.model && ctx.tier ? ctx.fallback.model : model, reason, kind }, tier: fbk.requested ? null : ctx.tier, chain: fbk.rest, timeoutMs: fbk.timeoutMs ?? null, entry: fbk.entry ?? null,
        requestFallbackUsed: ctx.requestFallbackUsed || !!fbk.requested });
    const extraHeaders = {
      // the upstream that answered (a pool or route puts its member(s) here), so a client can record which engine wrote or judged
      'x-pworker-upstream': up.name,
      ...(ctx.fallback ? { 'x-pworker-fallback': `${up.name}/${model}`, 'x-pworker-fallback-reason': ctx.fallback.kind } : {}),
      ...(ctx.tier ? { 'x-pworker-tier': ctx.tier, 'x-pworker-model': `${up.name}/${model}` } : {}),
    };
    const fbFields = {
      ...(ctx.fallback ? { fallback_from: ctx.fallback.from, fallback_model: ctx.fallback.model, fallback_reason: ctx.fallback.reason, fallback_kind: ctx.fallback.kind } : {}),
      ...(ctx.tier ? { tier: ctx.tier } : {}),
      ...(purpose ? { purpose } : {}), ...(run ? { run } : {}), ...(job ? { job } : {}), ...(req.untaggedRequest ? { untagged: true } : {}),
      ...(Number(req.headers['x-pworker-batch-size']) > 1 ? { batch_size: Math.min(10000, Math.floor(Number(req.headers['x-pworker-batch-size']))) } : {}),
    };
    const auditing = !!audit && audit.wants({ tier: ctx.tier, upstream: up.name });
    if (model && creditBalanceModels(up).has(model)) {
      const reason = `model ${model} requires a provider credit balance and is excluded from plan-backed tiers`;
      const rec = { id: randomUUID().slice(0, 8), upstream: up.name, client, endpoint: path, format, model, stream, attempt: 1, status: 402, error: reason, credit_billed: true, not_sent: true, ...fbFields };
      if (fbk) {
        rec.fallback_to = `${fbk.up.name}/${fbk.model}`;
        monitor.log(rec);
        return fallBack(reason, 'credit_balance');
      }
      monitor.log(rec);
      return sendJson(res, 402, { error: { type: 'credit_balance_required', message: reason } }, extraHeaders);
    }
    // A provider of kind `local-llm` asks its gate; a refusal (no model ready, an admin's deployment, the engine unavailable) falls back like a local server's.
    const gate = gates[up.name];
    const engine = gate ? await gate.ensure({ model, runner: ctx.entry?.runner ?? null }) : null;
    if (gate) learnSecrets(gate);
    if ((starters[up.name] && !(await starters[up.name].ensure())) || (engine && !engine.ok)) {
      const why = `local server unavailable: ${engine ? engine.reason : (starters[up.name].status().last_refusal?.reason ?? 'not healthy')}`;
      monitor.log({ id: randomUUID().slice(0, 8), upstream: up.name, client, endpoint: path, format, model, stream, attempt: 1, status: 503, error: why, not_sent: true, ...fbFields, ...(fbk ? { fallback_to: `${fbk.up.name}/${fbk.model}` } : {}) });
      if (fbk) return fallBack(why, 'unavailable');
      return sendJson(res, 503, { error: { type: 'local_unavailable', message: why } }, extraHeaders);
    }

    // A held upstream (a GPU window) sends a request that names its own fallback there at once instead of holding it.
    if (fbk?.requested && control?.holds?.()[up.name]?.length) {
      monitor.log({ id: randomUUID().slice(0, 8), upstream: up.name, client, endpoint: path, format, model, stream, attempt: 1, status: 503, error: `upstream ${up.name} is held`, not_sent: true, ...fbFields, fallback_to: `${fbk.up.name}/${fbk.model}` });
      return fallBack(`upstream ${up.name} is held (${control.holds()[up.name].join(', ')})`, 'held');
    }
    // Overflow (header x-pworker-overflow-ms, a phase's `overflowMs`): when the expected queue wait here is longer, the request goes to
    // its fallback, even for a caller that waits for capacity.
    const overflowMs = Number(req.headers['x-pworker-overflow-ms']);
    let n5xx = 0, n429 = 0, waitDailyCap = false;
    for (let attempt = 1; ; attempt++) {
      if(abort.signal.aborted)return;
      // The control plane: a request of a paused job, or to a held upstream (a GPU window), waits here before it is queued; requests
      // already sent are not touched. A cancelled job's request is refused.
      if (control) {
        const admitted = await control.admit({ job, upstream: up.name, signal: abort.signal });
        if (admitted.aborted || abort.signal.aborted) return;
        if (!admitted.ok) {
          monitor.log({ id: randomUUID().slice(0, 8), upstream: up.name, client, endpoint: path, format, model, stream, attempt, status: 409, error: admitted.reason, not_sent: true, ...fbFields });
          return sendJson(res, 409, { error: { type: 'job_cancelled', message: admitted.reason } }, extraHeaders);
        }
      }
      const mEntry = allModels()[model];
      const cost = monitor.creditModels().has(model) ? 0 : mEntry ? planRequests(mEntry, { status: 200, in_tokens: est || 0, format }) : 1;
      if (fbk && (!waitForCapacity || overflowMs > 0)) {
        const w = limiter.estimateWait({ cost, background }, priority);
        const most = overflowMs > 0 ? overflowMs : fbWait;
        // with an overflow limit, a full upstream also counts its queue: (queued + 1) / slots x the mean latency of its recent answers
        if (overflowMs > 0 && limiter.active >= limiter.maxConcurrent) {
          const recent = monitor.records.slice(-400).filter((x) => x.upstream === up.name && x.status === 200 && x.latency_ms > 0).slice(-50);
          const mean = recent.length ? recent.reduce((s, x) => s + x.latency_ms, 0) / recent.length : 0;
          w.wait = Math.max(w.wait, Math.round((limiter.depth + 1) / Math.max(1, limiter.maxConcurrent) * mean)); w.reason ||= `${limiter.depth} queued behind ${limiter.active} running`;
        }
        if (w.wait > most) return fallBack(`wait ${w.wait} ms > ${most} ms: ${w.reason}`, overflowMs > 0 ? 'overflow' : 'wait');
      }
      // A pool's attempt (ctx.dequeue, see pool.mjs rebalance) may be taken out of this queue before it starts, to go to another
      // member of its pool: nothing is sent here then, and nothing is written to the response.
      const outcome = await limiter.schedule(async ({ queueWaitMs, slot = null, matched = null, unsent }) => {
        if(abort.signal.aborted)return {done:true};
        if (ctx.dequeue?.aborted) return { moved: true };
        ctx.onStart?.();
        const t0 = Date.now();
        const rec = { id: randomUUID().slice(0, 8), upstream: up.name, client, endpoint: path, format, model, stream, attempt, t_sent: t0, queue_wait_ms: queueWaitMs, req_bytes: Buffer.byteLength(outBody), est_in_tokens: est, ...fbFields,
          ...(prefix ? { prefix_family: prefix.family } : {}), ...(slot != null ? { slot, slot_match_blocks: matched } : {}) };
        const headers = {};
        for (const h of FORWARD_REQ) if (req.headers[h]) headers[h] = req.headers[h];
        headers['content-type'] ||= 'application/json';
        // The client's Authorization is the proxy token when one is configured: it is never forwarded to a provider.
        // The engine's runner takes the per-start key of this run and nothing else: the client's header is never forwarded to it.
        const target = engine?.target ?? null;
        const auth = target ? (target.apiKey || '') : up.key || (proxyToken ? '' : (req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
        if (auth) headers.authorization = 'Bearer ' + auth;
        // The engine names its model itself (the runner's chat model), whatever the catalog id of the request was.
        // A placed request names its idle slot (id_slot) and keeps the slot's prompt cache (cache_prompt).
        const sendBody = target && parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? Buffer.from(JSON.stringify({ ...(target.requestOptions && typeof target.requestOptions === 'object' ? target.requestOptions : {}), ...parsed, model: target.model }))
          : slot != null && parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Buffer.from(JSON.stringify({ ...parsed, id_slot: slot, cache_prompt: true })) : outBody;
        const current = upstreams[up.name];
        let r;
        try {
          const upstreamPath = upstreamPathOf(up, path);
          const fetchVia = target ? engineFetchImpl : cliFetches[up.name] ?? apiFetches[up.name] ?? fetchImpl;
          r = await fetchVia((target ? target.baseUrl : up.baseUrl) + upstreamPath, { method: 'POST', headers, body: sendBody, ...(target?.socketPath ? { socketPath: target.socketPath } : {}), signal: timeoutMs ? AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]) : abort.signal });
        } catch (e) {
          Object.assign(rec, { status: 502, latency_ms: Date.now() - t0, error: 'upstream unreachable: ' + (e.cause?.code || e.message) });
          // The provider may still be computing an attempt we stopped waiting for: its concurrency slot stays taken for abortHoldMs.
          if (abort.signal.aborted) { Object.assign(rec, { status: 499, aborted: true, error: 'cancelled by the client after it was sent' }); monitor.log(rec); return { done: true, holdSlotMs: limiter.abortHoldMs }; }
          if (timeoutMs && e?.name === 'TimeoutError') {
            Object.assign(rec, { status: 504, timeout: true, error: `upstream timeout: no answer within ${timeoutMs} ms (cut by the duration cap; not cached)` });
            if (fbk) { rec.fallback_to = `${fbk.up.name}/${fbk.model}`; monitor.log(rec); return { fallback: rec.error, kind: 'timeout', holdSlotMs: limiter.abortHoldMs }; }
            monitor.log(rec);
            if (!res.headersSent) sendJson(res, 504, { error: { type: 'upstream_timeout', message: rec.error } }, extraHeaders);
            return { done: true, holdSlotMs: limiter.abortHoldMs };
          }
          if (n5xx < max5xx) { rec.will_retry = true; monitor.log(rec); return { retry5xx: true }; }
          if (fbk) { rec.fallback_to = `${fbk.up.name}/${fbk.model}`; monitor.log(rec); return { fallback: rec.error, kind: 'unreachable' }; }
          monitor.log(rec);
          if (!res.headersSent) sendJson(res, 502, { error: { type: 'proxy_error', message: rec.error } }, extraHeaders);
          return { done: true };
        }
        rec.rate_headers = pickRateHeaders(r.headers);
        rec.status = r.status;
        const ctype = r.headers.get('content-type') || '';

        if (r.status === 429) {
          const rawRetry=r.headers.get('retry-after'),ra=Number(rawRetry);
          const dateWait=rawRetry && !Number.isFinite(ra)?Date.parse(rawRetry)-Date.now():NaN;
          const want = Number.isFinite(ra) && ra > 0 ? ra * 1000 : dateWait>0?dateWait:Math.min(60000,retry.baseMs * 2 ** Math.min(n429,8));
          const local = localDailyCap(r);
          rec.local_daily_cap = local ?? false;
          if (local) {
            rec.not_sent = true;
            delete rec.t_sent;
            unsent();
            ctx.onDailyCap?.();
            if (current) current.dailyCapUntil = Date.now() + want;
          } else {
            // Provider refusals still lower the adaptive rate and survive reload and restart.
            const th = limiter.throttled();
            Object.assign(rec, { deferred_until: Date.now() + want, under_limit: th.underLimit, sent_60s: limiter.sentWithin(60_000), sent_1s: limiter.sentWithin(1000), rate_factor: th.factor, ...(th.adapted ? { rate_adapted: true } : {}) });
            limiter.pauseUntil(rec.deferred_until);
          }
          // A caller that does not wait for capacity is never resent before Retry-After: past retry.maxWaitMs it gets the 429 (or a fallback).
          const canRetry = waitForCapacity || (n429 < retry.max && want <= retry.maxWaitMs);
          const fbNow = !waitForCapacity && fbk && !abort.signal.aborted && (!canRetry || want > fbWait);
          if (canRetry || fbNow) {
            const text = await r.text().catch(() => '');
            Object.assign(rec, { latency_ms: Date.now() - t0, res_bytes: text.length, error: text, will_retry: !fbNow });
            if (fbNow) rec.fallback_to = `${fbk.up.name}/${fbk.model}`;
            monitor.log(rec);
            return fbNow ? { fallback: `429 (wait ${Math.round(want)} ms, after ${n429} retries)`, kind: '429' } : { retry: true, waitDailyCap: !!local };
          }
        }
        if (r.status >= 500 && !abort.signal.aborted && (n5xx < max5xx || fbk)) {
          const text = await r.text().catch(() => '');
          Object.assign(rec, { latency_ms: Date.now() - t0, res_bytes: text.length, error: text || 'status ' + r.status });
          if (n5xx < max5xx) { rec.will_retry = true; monitor.log(rec); return { retry5xx: true }; }
          rec.fallback_to = `${fbk.up.name}/${fbk.model}`;
          monitor.log(rec);
          return { fallback: `status ${r.status} after ${n5xx} retries`, kind: '5xx' };
        }

        const out = { 'content-type': ctype || 'application/json', 'cache-control': 'no-store', ...extraHeaders, ...(ctx.cacheKey ? { 'x-pworker-cache-key': ctx.cacheKey } : {}) };
        for (const [k, v] of r.headers) if (RATE_HEADER.test(k)) out[k] = v;
        let usage = null, bytes = 0, ttft = null, errText = '', buf = '', tail = '', timings = null;
        const isSse = ctype.includes('text/event-stream');
        // Chunks are decoded with one StringDecoder: a multibyte character split across chunks is never corrupted (cache, audit, SSE).
        const decoder = new StringDecoder('utf8');
        const onLine = (line) => {
          if (!line.startsWith('data:')) return;
          const d = line.slice(5).trim();
          if (!d || d === '[DONE]') return;
          try { const o = JSON.parse(d); usage = mergeUsage(usage, extractUsage(format, o)); if (o?.timings) timings = timingsOf(o); } catch { /* ignore */ }
        };
        let early = null; // a non-streamed error body, read whole before anything is sent to the client
        if (!isSse && r.status >= 400) {
          try { early = Buffer.from(await r.arrayBuffer()); } catch (e) { early = Buffer.alloc(0); rec.error = 'stream interrupted: ' + (e.message || e); }
          const text = early.toString('utf8');
          // A credit-balance refusal falls back before the client sees an answer, so the fallback's answer is the one delivered.
          if (/billed from your credit balance|credit balance/i.test(text)) {
            rec.credit_billed = true;
            if (fbk) {
              Object.assign(rec, { latency_ms: Date.now() - t0, res_bytes: early.length, error: text, fallback_to: `${fbk.up.name}/${fbk.model}` });
              monitor.log(rec);
              return { fallback: text || 'provider credit balance required', kind: 'credit_balance' };
            }
          }
        }
        res.writeHead(r.status, out);
        let cut = null;
        try {
          if (early) { ttft = Date.now() - t0; bytes = early.length; res.write(early); tail = early.toString('utf8'); }
          else {
            for await (const chunk of r.body ?? []) {
              if (ttft == null) ttft = Date.now() - t0;
              bytes += chunk.length;
              res.write(chunk);
              const s = decoder.write(Buffer.from(chunk));
              if (isSse) {
                if (auditing && tail.length < 16 * 1024 * 1024) tail += s;
                buf += s; let i;
                while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
              } else if (bytes <= 16 * 1024 * 1024) tail += s;
            }
            const rest = decoder.end();
            if (isSse) { buf += rest; if (auditing) tail += rest; } else tail += rest;
            if (isSse && buf) onLine(buf);
          }
        } catch (e) {
          cut = e;
          rec.error = 'stream interrupted: ' + (e.message || e);
        }
        if (cut && !abort.signal.aborted) {
          // A body cut mid-way (the duration cap, or the provider dropped the connection) is never delivered as a short 200: the client's
          // response is destroyed, so it sees a failed request, and the cut is logged (504 for the duration cap).
          const timedOut = timeoutMs && cut?.name === 'TimeoutError';
          Object.assign(rec, { status: timedOut ? 504 : 502, latency_ms: Date.now() - t0, res_bytes: bytes, error: timedOut ? `upstream timeout: answer cut after ${timeoutMs} ms by the duration cap (not cached)` : rec.error });
          monitor.log(rec);
          try { res.destroy ? res.destroy(cut) : res.end(); } catch { /* closed */ }
          return { done: true, ...(timedOut ? { holdSlotMs: limiter.abortHoldMs } : {}) };
        }
        res.end();
        if (!isSse) {
          try { const o = JSON.parse(tail); usage = extractUsage(format, o); timings = timingsOf(o); } catch { /* not JSON */ }
          if (r.status >= 400) errText = tail;
        } else if (r.status >= 400) errText = buf;
        Object.assign(rec, {
          latency_ms: Date.now() - t0, ttft_ms: stream ? ttft : null, res_bytes: bytes,
          in_tokens: usage?.in ?? null, out_tokens: usage?.out ?? null, cached_tokens: usage?.cached ?? 0, usd: usage?.usd ?? null,
        });
        if (r.status >= 400) rec.error = errText || rec.error;
        if (timings) { Object.assign(rec, { prompt_n: timings.promptN, cache_n: timings.cacheN, prompt_ms: timings.promptMs }); slotCache?.record({ family: prefix?.family, purpose, timings, matched, placed: slot != null }); }
        const num = (h) => { const v = Number(r.headers.get(h)); return r.headers.get(h) != null && Number.isFinite(v) ? v : null; };
        rec.quota_remaining = num('x-quota-remaining'); rec.quota_cost = num('x-quota-cost'); rec.credit_cost = num('x-credit-cost');
        if (r.status >= 400 && /billed from your credit balance|credit balance/i.test(errText)) rec.credit_billed = true;
        monitor.log(rec);
        if (auditing) { try { audit.record(rec, parsed, responseText(format, isSse, tail)); } catch { /* the audit never breaks a request */ } }
        // A cut or empty answer is never cached (finish_reason length / max_tokens, or no content): a retry with a larger budget must reach the model.
        // A JSON endpoint that is not a chat format (the structure and formalizer tiers) is complete when it is JSON without an error.
        const chatPath = chatFormat(up, path) != null;
        const complete = answerComplete(tail, { chat: chatPath, format });
        if (ctx.cacheKey && !isSse && r.status === 200 && !rec.error && complete) { try { cache.put(ctx.cacheKey, { body: tail, content_type: ctype || 'application/json', served: `${up.name}/${model}`, tier: ctx.tier ?? null }); } catch { /* the cache never breaks a request */ } }
        // the request's own decode speed (llama.cpp timings) goes to the limiter: the GPU scheduler measures each priority's speed with it
        const gen = timings?.predictedN > 0 && timings?.predictedMs > 0 ? { n: timings.predictedN, ms: timings.predictedMs } : null;
        return { done: true, ...(gen ? { gen } : {}), ...(cut && abort.signal.aborted ? { holdSlotMs: limiter.abortHoldMs } : {}) };
      }, { cost, background, level, waitDailyCap, ...(purpose ? { purpose } : {}), ...(job ? { job } : {}), ...(prefix ? { prefix } : {}), ...(ctx.queueTag ? { queueTag: ctx.queueTag } : {}) }, priority, ctx.dequeue ? AbortSignal.any([abort.signal, ctx.dequeue]) : abort.signal).catch(error=>{
        if(abort.signal.aborted)return {done:true};
        if (ctx.dequeue?.aborted) return { moved: true };
        throw error;
      });
      if(abort.signal.aborted)return;
      if (outcome.moved) return;
      if (outcome.fallback) return fallBack(outcome.fallback, outcome.kind);
      if (outcome.retry5xx) { n5xx += 1; await sleep(retry.baseMs * 2 ** (n5xx - 1)); continue; }
      if (!outcome.retry) return;
      waitDailyCap = outcome.waitDailyCap;
      n429 += 1;
    }
  }

  // Prompted JSON tiers (prompted.mjs): a tier entry with `prompt` serves /v1/structure or /v1/fol with a chat upstream and a template
  // from promptsDir; every chat call goes through forward() (queued, logged, tagged with the tier), the JSON answer is cached as usual.
  let promptsDir = resolve(configDir, config.promptsDir || 'prompts');
  async function servePromptedTier(req, res, { tier, entry, up, path, body, cacheKey }) {
    if (!body || (path === '/v1/structure' && (typeof body.text !== 'string' || !body.text.trim())) || (path === '/v1/fol' && (!Array.isArray(body.inputs) || !body.inputs.length || !body.inputs.every((x) => typeof x === 'string'))))
      return sendJson(res, 400, { error: { type: 'invalid_request', message: path === '/v1/fol' ? 'inputs must be a non-empty list of sentences' : 'text must be a non-empty string' } });
    let template;
    try { template = loadTemplate(promptsDir, entry.prompt); } catch (e) { return sendJson(res, 500, { error: { type: 'tier_unavailable', message: e.message } }); }
    const chat = async (messages, { temperature, maxTokens }) => {
      const cap = { status: 0, chunks: [], headersSent: false, writableEnded: false, on() {}, writeHead(st) { this.status = st; this.headersSent = true; }, write(c) { this.chunks.push(Buffer.from(c)); }, end(c) { if (c) this.chunks.push(Buffer.from(c)); this.writableEnded = true; }, destroy() { this.status = 502; this.writableEnded = true; } };
      const b = Buffer.from(JSON.stringify({ model: entry.model, messages, temperature, max_tokens: maxTokens, ...(entry.extraBody || {}) }));
      await forward(req, cap, up, '/v1/chat/completions', b, { tier, chain: [], abort: new AbortController(), entry });
      const raw = Buffer.concat(cap.chunks).toString('utf8');
      try {
        const j = JSON.parse(raw);
        if (cap.status !== 200) return { ok: false, status: cap.status, error: j.error?.message || raw.slice(0, 200) };
        const u = j.usage || {}, m = j.choices?.[0]?.message || {};
        return { ok: true, text: m.content ?? '', finish: j.choices?.[0]?.finish_reason ?? null,
          usage: { output_tokens: u.completion_tokens ?? 0, reasoning_tokens: u.completion_tokens_details?.reasoning_tokens ?? null, reasoning_chars: (m.reasoning_content || '').length, content_chars: String(m.content ?? '').length } };
      }
      catch { return { ok: false, status: cap.status || 502, error: raw.slice(0, 200) }; }
    };
    const r = await serveprompted({ path, body, entry, template, chat });
    const served = `${up.name}/${entry.model}+${entry.prompt}`;
    if (r.status === 200 && cacheKey) { try { cache.put(cacheKey, { body: JSON.stringify(r.body), content_type: 'application/json', served, tier }); } catch { /* the cache never breaks a request */ } }
    return sendJson(res, r.status, r.body, { 'x-pworker-tier': tier, 'x-pworker-model': served });
  }

  async function handle(req, res) {
    let url;
    try {
      try { url = new URL(req.url, 'http://x'); } catch { return sendJson(res, 400, { error: { type: 'invalid_request', message: 'invalid request URL' } }); }
      const foreign = foreignRequest(req);
      if (foreign) return sendJson(res, 403, { error: { type: 'forbidden', message: foreign } });
      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, uptime_s: Math.round(process.uptime()), ...(draining ? { draining: true } : {}), fallback: fb ? { from: fb.from || config.defaultUpstream, upstream: fb.upstream, models: fb.models, maxWaitMs: fb.maxWaitMs ?? null } : null, tiers: tierList(), upstreams: Object.fromEntries(Object.values(upstreams).map((u) => [u.name, { base_url: u.baseUrl, key_configured: !!u.key, on_demand: !!u.start || (!!gates[u.name] && gates[u.name].onDemand), ...(gates[u.name] ? { kind: 'local-llm' } : {}), ...(cliFetches[u.name] ? { kind: 'cli', adapter: u.adapter, model: u.model ?? null, max_concurrent: limiters[u.name].maxConcurrent } : {}), ...(apiFetches[u.name] ? { kind: 'api', api: u.api, model: u.model ?? null, ...(!u.key ? { off: 'no key' } : u.workspaceVar && !u.workspaceId ? { off: 'no workspace id' } : {}), max_concurrent: limiters[u.name].maxConcurrent } : {}), ...(pools[u.name] ? { kind: 'pool', pool: pools[u.name].status() } : {}), queue_depth: limiters[u.name].depth }])), ...(laneRegistry ? { lanes: laneRegistry.status() } : {}) });
      }
      if (!authorized(req, url)) return sendJson(res, 401, { error: { type: 'authentication_error', message: 'invalid token' } });
      if (req.method === 'GET' && url.pathname === '/v1/local') return sendJson(res, 200, await localStatus());
      const lm = /^\/v1\/local\/([^/]+)\/(start|stop)$/.exec(url.pathname);
      if (req.method === 'POST' && lm) { const r = await localAction(decodeURIComponent(lm[1]), lm[2]); return sendJson(res, r.error ? 404 : 200, r.error ? { error: { type: 'not_found', message: r.error } } : r); }
      // The server's own endpoints (declared tasks and persistent operations): server.mjs.
      if (routes && (await routes(req, res, url, { sendJson, readJson: async (r) => { try { return JSON.parse((await readBody(r)).toString('utf8')); } catch { return null; } } })) !== false) return;
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(DASHBOARD_HTML);
      }
      if (req.method === 'GET' && url.pathname === '/stats') {
        const info = Object.fromEntries(Object.entries(limiters).map(([n, l]) => [n, { depth: l.depth, queued: l.queued(), held_reason: l.queue.length ? l.gateReason : null, active: l.active, pausedUntil: l.pausedUntil, gateReason: l.gateReason, limits: { maxConcurrent: l.maxConcurrent, maxPerSecond: l.maxPerSecond, maxPerMinute: l.maxPerMinute, maxPerHour: l.maxPerHour, pacing: l.pacing, safetyMargin: l.safetyMargin, windowSlackMs: l.windowSlackMs }, effective: l.effective(), sent_60s: l.sentWithin(60_000) }]));
        // Providers without a key are not asked for their model list; the others are asked together.
        await Promise.all(Object.values(upstreams).filter((u) => (u.key || u.noKey) && !gates[u.name]).map((u) => getModels(u).catch(() => {})));
        const models = allModels(), now = Date.now();
        const st = monitor.stats(info, models);
        st.plan = {}; st.value = {};
        for (const u of Object.values(upstreams)) {
          if (!u.plan?.limits) continue;
          st.plan[u.name] = planReport({ upstream: u.name, plan: u.plan, records: monitor.records, models, now });
          st.value[u.name] = valueReport({ upstream: u.name, plan: u.plan, compare: config.compare, records: monitor.records, models, creditModels: monitor.creditModels(), now });
        }
        const day = monitor.records.filter((r) => r.t > now - 86400000);
        const group = (key) => { const g = {}; for (const r of day) { const k = r[key] || '-'; const e = (g[k] ??= { calls: 0, errors: 0, fallbacks: 0, in_tokens: 0, out_tokens: 0, usd: 0 }); e.calls += 1; if (r.status >= 400) e.errors += 1; if (r.fallback_from) e.fallbacks += 1; e.in_tokens += r.in_tokens || 0; e.out_tokens += r.out_tokens || 0; e.usd += r.usd || 0; } return g; };
        st.last24h = { by_tier: group('tier'), by_purpose: group('purpose'), by_upstream: group('upstream') };
        st.metrics = summarize(monitor.records, { since: now - 86400000, now, limits: Object.fromEntries(Object.entries(config.upstreams).map(([n, u]) => [n, u.limits || {}])) });
        st.tiers = tierList();
        st.audit = audit ? audit.stats() : null;
        st.cache = cache.stats();
        st.local = Object.fromEntries([...Object.entries(starters).map(([n, s]) => [n, s.status()]), ...Object.entries(gates).map(([n, g]) => [n, g.status()])]);
        st.jobs = guard.stats();
        return sendJson(res, 200, st);
      }
      if (url.pathname.startsWith('/jobs')) {
        if (req.method === 'GET' && url.pathname === '/jobs') return sendJson(res, 200, guard.stats());
        if (req.method === 'POST' && (url.pathname === '/jobs/register' || url.pathname === '/jobs/finish')) {
          let b = null;
          try { b = JSON.parse((await readBody(req)).toString('utf8')); } catch { /* reported below */ }
          const r = url.pathname === '/jobs/register' ? guard.register(b) : guard.finish(b);
          return sendJson(res, r.error ? 400 : 200, r.error ? { error: { type: 'invalid_request', message: r.error } } : r);
        }
      }
      const { up, path } = pickUpstream(url);
      // `GET /u/<api provider>/v1/models?check=1`: the provider's own model list (a free call) with the provider's key and
      // headers: whether the key (and workspace) is accepted and the configured model is listed; the key is never in the answer.
      if (req.method === 'GET' && path === '/v1/models' && url.searchParams.get('check') && apiFetches[up.name]) {
        const c = await apiFetches[up.name].checkModels();
        return sendJson(res, c.ok ? 200 : 502, JSON.parse(redact(JSON.stringify(c), secrets)));
      }
      if (req.method === 'GET' && path === '/v1/models') {
        try {
          const list = (await getModels(up)).list;
          const credit = creditBalanceModels(up);
          const tiers = up.name === config.defaultUpstream && !url.pathname.startsWith('/u/') ? tierList() : [];
          return sendJson(res, 200, { ...list, data: [...(list.data || []).map((m) => ({ ...m, x_billing: credit.has(m.id) ? 'credit' : 'plan_or_unknown' })), ...tiers] });
        }
        catch (e) { return sendJson(res, 502, { error: { type: 'proxy_error', message: 'model list unavailable: ' + redact(e.message, secrets) } }); }
      }
      if (req.method === 'POST' && path.startsWith('/v1/')) {
        // `pworker stop --drain`: no new model request is taken; the caller gets a retryable 503 (a client that waits for capacity
        // asks again, and reaches the next proxy once this one has exited)
        // an in-process request (a task of this server) is held until the drain ends, so nothing new is sent and the task is handed
        // to the next proxy (ops.close) instead of failing its phase
        if (draining && req.trusted === true) await drainEnd;
        if (draining) return sendJson(res, 503, { error: { type: 'draining', message: 'the proxy is stopping (pworker stop --drain): it finishes the requests it has and takes no new ones; retry shortly' } }, { 'retry-after': '15' });
        inFlight++;
        try {
        // A request of a control job without its own purpose carries the job's purpose (its accounting and the purpose policy).
        if (!req.headers['x-pworker-purpose'] && control?.purposeOf(jobOf(req))) req.headers['x-pworker-purpose'] = control.purposeOf(jobOf(req));
        const tagOf = (h) => (req.headers[h] ? String(req.headers[h]).slice(0, 120) : null);
        const refusal = guard.admit({ purpose: tagOf('x-pworker-purpose'), run: tagOf('x-pworker-run') });
        if (refusal?.error) {
          // Refusals are logged with the caller's identity, so a misbehaving script is found in the log and in /stats.
          const client = (req.headers['x-client-name'] || (req.headers['user-agent'] || 'unknown').split(/[\s/]/)[0]).toString().slice(0, 40);
          monitor.log({ id: randomUUID().slice(0, 8), upstream: 'proxy', client, endpoint: path, status: refusal.status, refused: refusal.error.type, purpose: tagOf('x-pworker-purpose'), run: tagOf('x-pworker-run'), error: refusal.error.message });
          return sendJson(res, refusal.status, { error: refusal.error });
        }
        if (refusal?.untagged) req.untaggedRequest = true; // logged as `untagged: true`, so the allowance survives a restart
        const raw = await readBody(req);
        let model = null, parsedBody = null;
        try { parsedBody = JSON.parse(raw.toString('utf8')); model = parsedBody.model; } catch { /* not JSON */ }
        // Default mode from config.cache.defaultMode (owner, 2026-10-02: `use`, the chat too); a request opts out with `off`.
        const cacheMode = String(req.headers['x-pworker-cache'] || config.cache?.defaultMode || '').toLowerCase();
        let cacheKey = null;
        if (CACHE_MODES.includes(cacheMode) && parsedBody && !parsedBody.stream) {
          const tierTarget = up.name === config.defaultUpstream && !url.pathname.startsWith('/u/') && isTier(model) ? resolveTier(model) : null;
          const target = tierTarget && !tierTarget.error ? `tier:${model}` : up.name;
          let identity = tierTarget && !tierTarget.error ? identityOf(tierTarget.first.upstream, tierTarget.first.model, tierTarget.first) : identityOf(up.name, model);
          if (identity === null) {
            // What would answer cannot be named without the engine (no model of it is serving): there is no key, so nothing is read or stored,
            // and a strict request, which must not call a model, is a miss.
            if (cacheMode === 'strict') {
              cache.refused();
              return sendJson(res, 409, { error: { type: 'cache_miss', message: 'strict cache: the local model that would answer is not running, so no stored answer can be identified; no model was called' } }, { 'x-pworker-cache': 'miss' });
            }
          } else {
          // A prompted entry's template is part of what serves the request: an edited template is a new key.
          // A tier entry's extraBody and minTokens change the request the model sees: they are part of the key.
          const entry = tierTarget && !tierTarget.error ? tierTarget.first : null;
          if (entry && (entry.extraBody || entry.minTokens)) identity += `|${JSON.stringify({ extraBody: entry.extraBody ?? null, minTokens: entry.minTokens ?? null })}`;
          if (tierTarget?.first?.prompt) { try { identity += `#${tierTarget.first.prompt}@${loadTemplate(promptsDir, tierTarget.first.prompt).hash}`; } catch { /* reported when served */ } }
          cacheKey = cache.key({ path, target, identity, body: parsedBody });
          if (cacheMode !== 'record') {
            // An entry stored before the completeness rules of answerComplete (a cut or interrupted answer) is never replayed.
            const hit = cache.get(cacheKey, { valid: (e) => answerComplete(e.body, { chat: path === '/v1/chat/completions' || path === '/v1/messages', format: path === '/v1/messages' ? 'anthropic' : 'openai' }) });
            if (hit) {
              monitor.log({ id: randomUUID().slice(0, 8), upstream: 'cache', client: String(req.headers['x-client-name'] || 'unknown').slice(0, 40), endpoint: path, model, status: 200, cache: 'hit', served: hit.served, purpose: tagOf('x-pworker-purpose'), run: tagOf('x-pworker-run'), ...(jobOf(req) ? { job: jobOf(req) } : {}), usd: 0 });
              res.writeHead(200, { 'content-type': hit.content_type, 'cache-control': 'no-store', 'x-pworker-cache': 'hit', 'x-pworker-cache-key': cacheKey, ...(hit.served ? { 'x-pworker-model': hit.served } : {}) });
              return res.end(hit.body);
            }
            if (cacheMode === 'strict') {
              cache.refused();
              return sendJson(res, 409, { error: { type: 'cache_miss', message: 'strict cache: no stored answer for this request; no model was called', key: cacheKey } }, { 'x-pworker-cache': 'miss', 'x-pworker-cache-key': cacheKey });
            }
          }
          }
        }
        if (up.name === config.defaultUpstream && !url.pathname.startsWith('/u/') && isTier(model)) {
          const t = resolveTier(model);
          if (t.error) return sendJson(res, 400, { error: { type: 'tier_unavailable', message: t.error } });
          const tup = upstreams[t.first.upstream];
          if (t.first.prompt && path !== '/v1/chat/completions') return await servePromptedTier(req, res, { tier: model, entry: t.first, up: tup, path, body: parsedBody, cacheKey });
          if (!servesPath(tup, path)) return sendJson(res, 400, { error: { type: 'tier_unavailable', message: `tier "${model}" serves ${t.first.upstream}, which has no endpoint ${path}` } });
          if (!modelCache[tup.name] && !tup.start && !gates[tup.name]) getModels(tup).catch(() => {});
          const body = Buffer.from(JSON.stringify(entryBody({ ...JSON.parse(raw.toString('utf8')), model: t.first.model }, t.first)));
          return await forward(req, res, tup, path, body, { tier: model, chain: t.rest, cacheKey, timeoutMs: t.first.timeoutMs ?? null, entry: t.first });
        }
        if (!modelCache[up.name] && !up.start && !gates[up.name]) getModels(up).catch(() => {}); // warm pricing for stats
        return await forward(req, res, up, path, raw, { cacheKey });
        } finally { inFlight--; }
      }
      return sendJson(res, 404, { error: { type: 'not_found', message: `${req.method} ${url.pathname}` } });
    } catch (e) {
      if (!res.headersSent) sendJson(res, e.status === 413 ? 413 : 500, { error: { type: e.status === 413 ? 'request_too_large' : 'proxy_error', message: redact(e.message, secrets) } });
      else res.end();
    }
  }

  // Local model servers: status, explicit start and stop (`pworker models`); slots and idle stop come from `start` in the config.
  // Each provider kind has its own status and action: a `start` provider is a starter, the `local-llm` provider is the engine's gate
  // (its status never creates the engine; the engine is started with `pworker models run`).
  async function localStatus() {
    const healthy = async (u) => { try { return (await fetchImpl(u + '/health', { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; } };
    const up = Object.fromEntries(await Promise.all(Object.keys(starters).map(async (n) => [n, await healthy(upstreams[n].baseUrl)])));
    return Object.fromEntries([...Object.entries(starters).map(([n, st]) => {
      const s = config.upstreams[n].start, l = limiters[n];
      return [n, { ...st.status(), running: up[n], base_url: upstreams[n].baseUrl, model: s.alias ?? null, slots: s.slots ?? null, always_on: !!s.startAtBoot, idle_stop_ms: s.idleStopMs ?? 0,
        exclusive_group: s.exclusiveGroup ?? null, active: l.active, queued: l.depth, max_concurrent: l.maxConcurrent }];
    }), ...Object.entries(gates).map(([n, gate]) => {
      const st = gate.status(), l = limiters[n];
      return [n, { ...st, running: st.ready, base_url: null, model: st.modelId, always_on: false, active: l.active, queued: l.depth, max_concurrent: l.maxConcurrent }];
    })]);
  }
  async function localAction(name, action) {
    const st = starters[name];
    if (!st && gates[name]) {
      if (action === 'stop') { await gates[name].stop(); return { ok: true, status: gates[name].status() }; }
      if (action === 'start') return { error: `${name} is the local-llm engine; start a model with \`pworker models run <id>\`` };
      return { error: `unknown action ${action}` };
    }
    if (!st) return { error: `no local model server ${name} (local: ${[...Object.keys(starters), ...Object.keys(gates)].join(', ') || 'none'})` };
    if (action === 'start') return { ok: await st.ensure(), status: st.status() };
    if (action === 'stop') { await st.stop(); return { ok: true, status: st.status() }; }
    return { error: `unknown action ${action}` };
  }
  // Hot reload (`pworker reload`, SIGHUP; docs/virtual-models.md). The new configuration is checked whole first; on any error nothing
  // changes. Then it is applied in place: upstreams added, changed or removed (their queues reconfigured, never rebuilt), pools and
  // routes, lanes (targets, rate and throttle settings, answer formats, canaries), tiers, fallback, policy and the other settings
  // read per request. Running requests, queues, jobs, account pacing history, holds, throttles, probe state and counters are kept. A
  // removed engine takes no new request; the pool requests queued at it move to other members (the lanes' rebalance), and its running
  // and other queued requests finish there before its queue is dropped. Settings read only at start (RESTART_KEYS, local model
  // servers) keep their running value and are reported as needing a restart.
  const retired = new Set();
  let sweepTimer = null;
  const sweepRetired = () => {
    sweepTimer = null;
    for (const name of [...retired]) {
      if (upstreams[name]) { retired.delete(name); continue; }
      const l = limiters[name];
      if (l && (l.active > 0 || l.depth > 0)) continue;
      delete limiters[name]; delete cliFetches[name]; delete apiFetches[name]; delete slotCaches[name]; retired.delete(name);
    }
    if (retired.size) { sweepTimer = setTimeout(sweepRetired, 1000); sweepTimer.unref?.(); }
  };
  function reload(raw) {
    let next;
    try { next = normalizeConfig(raw); } catch (e) { return { ok: false, errors: [e.message], warnings: [] }; }
    const { errors, warnings } = validateConfig(next);
    if (errors.length) return { ok: false, errors, warnings };
    // what a running proxy cannot take over keeps its running value
    const restart = restartNeeded(config, next);
    next = structuredClone(next);
    for (const key of restart.keys) {
      const path = key.split('.'), last = path.pop();
      let o = next, src = config;
      for (const k of path) { src = src?.[k]; o = (o[k] = { ...(o[k] ?? {}) }); }
      if (src?.[last] === undefined) delete o[last]; else o[last] = structuredClone(src[last]);
    }
    for (const name of Object.keys(restart.providers)) { if (config.upstreams[name]) next.upstreams[name] = config.upstreams[name]; else delete next.upstreams[name]; }
    const changes = describeChanges(config, next);
    const old = config;
    try {
      config = next;
      for (const [name, up] of Object.entries(config.upstreams)) {
        const prev = old.upstreams[name] ?? null;
        if (prev && JSON.stringify(prev) === JSON.stringify(up) && !old.lanes?.members?.[name]?.rate === !config.lanes?.members?.[name]?.rate && limiters[name] && upstreams[name]) {
          // an unchanged provider: its key is read again (a key file written or changed since), never printed
          const { key, workspaceId = null } = resolveUpstream(name, up, env);
          if (key !== upstreams[name].key) { changes.push(`providers.${name}: key ${key ? (upstreams[name].key ? 'changed' : 'found') : 'removed'}`); upstreams[name].key = key; }
          if (up.workspaceVar && workspaceId !== (upstreams[name].workspaceId ?? null)) { changes.push(`providers.${name}: workspace id ${workspaceId ? 'found' : 'removed'}`); upstreams[name].workspaceId = workspaceId; }
          continue;
        }
        const fresh = wireUpstream(name, up, prev);
        retired.delete(name);
        delete modelCache[name]; delete modelFailures[name];
        if (fresh) { limiters[name].backgroundShare = backgroundShare; seedHistory(name); planGate(name, up); }
      }
      for (const name of Object.keys(upstreams)) if (!config.upstreams[name]) { delete upstreams[name]; delete modelCache[name]; retired.add(name); }
      learnKeys();
      backgroundShare = config.background?.share ?? 0.7;
      for (const l of Object.values(limiters)) l.backgroundShare = backgroundShare;
      fb = config.fallback || null;
      allowedHosts = new Set((config.server?.allowedHosts || []).map((h) => String(h).toLowerCase()));
      tierDefs = tierDefsOf(config);
      promptsDir = resolve(configDir, config.promptsDir || 'prompts');
      guard.reconfigure(config.policy);
      // lanes first (members removed, new targets), then the pools over them, then the queued pool requests move where they must
      if (laneRegistry) laneRegistry.reconfigure(config.lanes ?? {});
      for (const [name, up] of Object.entries(config.upstreams)) if (up?.kind === 'pool') {
        if (pools[name]) pools[name].update(up);
        else pools[name] = createPool({ name, config: up, lanes: lanes(), upstreams, forward, respond: poolRespond, dataDir, log: (line) => console.error(line), onAllDown: failJob });
      }
      for (const name of Object.keys(pools)) if (config.upstreams[name]?.kind !== 'pool') delete pools[name];
      for (const p of routePools.values()) p.update(p.config);
      laneRegistry?.rebalance();
      if (retired.size && !sweepTimer) sweepRetired();
    } catch (e) {
      // a failure while applying (a bug, not a configuration error: those are refused above) is reported; the new settings that
      // were applied stay, so the summary says which part may be incomplete
      return { ok: false, partial: true, errors: [`applying the configuration failed: ${e.message}`], warnings, changes };
    }
    const restartList = [...restart.keys, ...Object.entries(restart.providers).map(([n, why]) => `providers.${n} (${why})`)];
    return { ok: true, changes, warnings, restartNeeded: restartList, retired: [...retired] };
  }
  // `pworker stop --drain`: new model requests are refused (503 draining, retryable); the requests in progress finish.
  let draining = null, inFlight = 0, endDrain = null;
  let drainEnd = null;
  const drain = () => { if (draining == null) { draining = Date.now(); drainEnd = new Promise((r) => { endDrain = r; }); } return { inFlight }; };
  const drainDone = () => endDrain?.();

// Always-on local models (start.startAtBoot): started with the core; a server already on the port is reused.
  const boot = () => { for (const [name, st] of Object.entries(starters)) if (config.upstreams[name].start.startAtBoot) st.ensure().catch(() => {}); };
  return { handle, boot, monitor, limiters, slotCaches, upstreams, pools, cliFetches, lanes: () => laneRegistry, lanesStatus: () => (laneRegistry ? { ...laneRegistry.status(), pools: Object.values(pools).map((p) => p.status()), routes: [...routePools.values()].map((p) => p.status()) } : null), guard, starters, gates, cache, audit, get config() { return config; }, tierList, resolveTier, localStatus, localAction, get promptsDir() { return promptsDir; }, control,
    reload, drain, drainDone, get draining() { return draining != null; }, inFlight: () => inFlight };
}

/**
 * Accepts the easy provider form: `providers` is a synonym of `upstreams`; `policy` (the purpose allowance and run budgets) may still be called
 * `jobs`; a local `start.slots` sets llama-server's `--parallel` (and `-c slots*ctxPerSlot`) and the upstream's
 * `limits.maxConcurrent`, so the slot count is written once.
 */
export function normalizeConfig(raw) {
  const config = { ...raw };
  config.upstreams = Object.fromEntries(Object.entries(config.providers ?? config.upstreams ?? {}).filter(([k]) => !k.startsWith('_')));
  config.policy ??= config.jobs ?? {};
  // `neverStartModels: true`: this proxy never starts or loads a model. A `start` block is dropped (the upstream stays a plain
  // OpenAI-compatible endpoint that is used when it answers), a provider of kind `local-llm` is removed, and the local-llm engine
  // host is disabled (no ownership of runners, no reaping).
  if (config.neverStartModels) {
    config.upstreams = Object.fromEntries(Object.entries(config.upstreams).filter(([, up]) => up?.kind !== 'local-llm').map(([name, up]) => {
      if (!up?.start) return [name, up];
      const { start, ...plain } = up;
      return [name, plain];
    }));
    config.localLlm = { ...(config.localLlm || {}), enabled: false };
  }
  for (const [name, up] of Object.entries(config.upstreams)) {
    const s = up.start;
    if (!s?.slots) continue;
    const args = [...(s.args || [])];
    const set = (flag, value) => { const i = args.indexOf(flag); if (i >= 0) args[i + 1] = String(value); else args.push(flag, String(value)); };
    set('--parallel', s.slots);
    if (s.ctxPerSlot) set('-c', s.slots * s.ctxPerSlot);
    config.upstreams[name] = { ...up, start: { ...s, args }, limits: { ...(up.limits || {}), maxConcurrent: up.limits?.maxConcurrent ?? s.slots } };
  }
  // Command-line clients (cli-upstream.mjs) and pools of upstreams (pool.mjs): one upstream per listed model, no key, no URL.
  config.upstreams = expandCliProviders(config.upstreams, { neverModels: config.neverModels ?? [] });
  // Paid HTTP APIs (api-upstream.mjs): the formats they serve and their default endpoint; neverModels is refused at the call.
  for (const [name, up] of Object.entries(config.upstreams)) {
    if (!isApi(up) || up.kind) continue;
    config.upstreams[name] = { baseUrl: up.api === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com', ...up,
      formats: up.formats ?? (up.api === 'anthropic' ? { openai: '/v1/chat/completions', anthropic: '/v1/messages' } : { openai: '/v1/chat/completions' }),
      neverModels: config.neverModels ?? [] };
  }
  for (const [name, up] of Object.entries(config.upstreams)) {
    if (up?.kind !== 'cli' && up?.kind !== 'pool') continue;
    config.upstreams[name] = { formats: { openai: '/v1/chat/completions' }, ...up, baseUrl: up.baseUrl ?? `${up.kind}://${name}`, noKey: true,
      ...(up.kind === 'cli' ? { timeoutMs: up.timeoutMs ?? 300_000, retry: { max: 2, max5xx: 1, baseMs: 2000, maxWaitMs: 120_000, ...(up.retry || {}) }, limits: { maxConcurrent: 2, ...(up.limits || {}) } }
        : { limits: { maxConcurrent: 64, ...(up.limits || {}) }, retry: { max: 0, max5xx: 0, ...(up.retry || {}) } }) };
  }
  return config;
}
