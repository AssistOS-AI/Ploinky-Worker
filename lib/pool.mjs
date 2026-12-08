// Upstreams of kind `pool`: one name (/u/<pool>) whose requests are spread over member upstreams as parallel lanes, each member still
// addressable alone (/u/<member>). The pool keeps every member honest while it works:
//   lanes      each member runs at most `lanes` requests at once (its limiter's maxConcurrent). Calibration starts at `lanes.start`
//              (1) and doubles after `lanes.upAfter` answers in a row per lane while the member was full, up to `lanes.max` or the
//              member's own `lanes`; a rate limit or a timeout halves it and the halved value becomes its ceiling (it stops growing).
//   health     a member is disabled for `health.cooldownMs` after a rate-limit refusal (at least the provider's Retry-After), after
//              `health.maxErrors` failures in a row (errors, timeouts), after `health.maxFormatFailures` answers in a row that break the
//              answer format of the request's task kind, and at once when its client is not logged in.
//   canaries   known-answer requests (`canaries.file`, JSONL {kind, messages, expect: {match?, noMatch?}}) are sent to a member in the
//              background after every `canaries.every` live answers it gave; a member whose canary accuracy over the last
//              `canaries.window` canaries of a task kind falls under `canaries.minAccuracy` (with at least `canaries.minSamples`) is
//              disabled for drift.
//   re-enable  every `health.probeEveryMs` a disabled member past its cool-down is tested with `canaries.probe` canaries (or a short
//              health prompt without canaries); it comes back at one lane when it passes, else its cool-down doubles (up to 6 h).
//   routing    a request names its task kind (header x-pworker-task-kind, default "default"); a member serves it only when its
//              `quality[kind]` (else quality.default, else 0) reaches the pool's `bars[kind]` (no bar: every member). Among those, the
//              member with the most free share of its lanes goes first. A failed attempt moves to another member (`maxTries`).
//   agreement  header x-pworker-agree: 2 sends the request to two members at once and answers only when their answers agree on the
//              task kind's `agreeKeys[kind]` (a global regex; the matches joined; default: the whole answer, spaces and case ignored);
//              on a split a third member decides by majority (agree: 3 asks three at once); no majority answers 409 agreement_split.
// Answers carry x-pworker-pool-member (and x-pworker-agreement). The pool's state (lanes, ceilings, disabled members, canary windows)
// is kept in <dataDir>/pool-<name>.json, so a restart keeps what was learned.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const DEFAULTS = Object.freeze({
  lanes: { start: 1, max: 8, upAfter: 4 },
  health: { maxErrors: 3, maxFormatFailures: 3, cooldownMs: 10 * 60_000, rateLimitCooldownMs: 5 * 60_000, authCooldownMs: 6 * 3600_000, probeEveryMs: 60_000, maxCooldownMs: 6 * 3600_000 },
  canaries: { file: null, every: 20, window: 10, minSamples: 5, minAccuracy: 0.6, probe: 3 },
  maxTries: 3,
  onSplit: 'error',
});

const textOf = (j) => j?.choices?.[0]?.message?.content ?? '';
const regex = (spec, flags = '') => {
  if (!spec) return null;
  if (spec instanceof RegExp) return spec;
  const m = /^\(\?([a-z]+)\)/.exec(spec); // an inline "(?m)" / "(?i)" prefix becomes the flags
  return new RegExp(m ? spec.slice(m[0].length) : spec, [...new Set((flags + (m ? m[1] : '')).split(''))].join(''));
};

/** Whether an answer meets a canary's expectation {match?, noMatch?} (regexes; flags with an inline (?i) / (?m) prefix). */
export function canaryPasses(text, expect = {}) {
  if (expect.match && !regex(expect.match).test(text)) return false;
  if (expect.noMatch && regex(expect.noMatch).test(text)) return false;
  return true;
}

/** The agreement key of an answer: the matches of `keySpec` (a regex, applied globally) joined, or the normalized whole text. */
export function agreementKey(text, keySpec) {
  if (!keySpec) return String(text).toLowerCase().replace(/\s+/g, ' ').trim();
  const re = regex(keySpec, 'gi');
  return [...String(text).matchAll(re)].map((m) => (m.length > 1 ? m.slice(1).join(' ') : m[0]).toLowerCase().replace(/\s+/g, ' ').trim()).join('\n');
}

/**
 * `forward(req, res, up, path, body, ctx)` is the core's forwarder; `upstreams` and `limiters` the core's maps; `respond(res, status,
 * obj, headers)` writes JSON. `now`, `random`, `timers` are injectable for tests.
 */
export function createPool({ name, config, upstreams, limiters, forward, respond, dataDir = null, log = () => {}, now = Date.now, random = Math.random, timers = true }) {
  const cfg = { ...DEFAULTS, ...config, lanes: { ...DEFAULTS.lanes, ...(config.lanes || {}) }, health: { ...DEFAULTS.health, ...(config.health || {}) }, canaries: { ...DEFAULTS.canaries, ...(config.canaries || {}) } };
  const stateFile = dataDir ? join(dataDir, `pool-${name}.json`) : null;
  let saved = {};
  try { if (stateFile && existsSync(stateFile)) saved = JSON.parse(readFileSync(stateFile, 'utf8')).members ?? {}; } catch { saved = {}; }
  const members = (config.members || []).map((m) => (typeof m === 'string' ? { upstream: m } : m)).filter((m) => {
    if (!upstreams[m.upstream]) { log(`pool ${name}: member ${m.upstream} is not a configured upstream; left out`); return false; }
    if (upstreams[m.upstream].kind === 'pool') { log(`pool ${name}: member ${m.upstream} is a pool; left out`); return false; }
    return true;
  }).map((m) => {
    const s = saved[m.upstream] ?? {};
    const max = Math.max(1, Math.min(m.lanes ?? cfg.lanes.max, cfg.lanes.max));
    return { ...m, max, quality: m.quality ?? {}, lanes: Math.min(s.lanes ?? Math.min(cfg.lanes.start, max), max), ceiling: s.ceiling ?? null, enabled: s.enabled ?? (m.enabled !== false),
      disabledUntil: s.disabledUntil ?? 0, reason: s.reason ?? null, cooldownMs: s.cooldownMs ?? cfg.health.cooldownMs, canary: s.canary ?? {},
      active: 0, okStreak: 0, errors: 0, formatFailures: 0, sinceCanary: 0, full: false, served: s.served ?? 0, failed: s.failed ?? 0, rateLimited: s.rateLimited ?? 0, probing: false };
  });
  const byName = new Map(members.map((m) => [m.upstream, m]));
  for (const m of members) if (limiters[m.upstream]) limiters[m.upstream].maxConcurrent = m.lanes;
  let canaries = [];
  if (cfg.canaries.file) { try { canaries = readFileSync(cfg.canaries.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => Array.isArray(c.messages) && c.expect); } catch (e) { log(`pool ${name}: canaries not read (${e.message})`); } }
  const formatOf = (kind) => regex(cfg.answerFormats?.[kind] ?? null);
  const barOf = (kind) => cfg.bars?.[kind] ?? null;
  const qualityOf = (m, kind) => m.quality[kind] ?? m.quality.default ?? 0;

  let saveTimer = null;
  const save = () => {
    if (!stateFile || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try { writeFileSync(stateFile, JSON.stringify({ pool: name, at: new Date(now()).toISOString(), members: Object.fromEntries(members.map((m) => [m.upstream, { lanes: m.lanes, ceiling: m.ceiling, enabled: m.enabled, disabledUntil: m.disabledUntil, reason: m.reason, cooldownMs: m.cooldownMs, canary: m.canary, served: m.served, failed: m.failed, rateLimited: m.rateLimited }])) }, null, 1)); } catch { /* the state is a help, never a failure */ }
    }, 200);
    saveTimer.unref?.();
  };
  const setLanes = (m, n) => { m.lanes = Math.max(1, Math.min(n, m.max, m.ceiling ?? Infinity)); if (limiters[m.upstream]) limiters[m.upstream].maxConcurrent = m.lanes; };
  const disable = (m, reason, ms) => {
    m.enabled = false; m.reason = reason; m.disabledUntil = now() + ms; m.okStreak = 0;
    log(`pool ${name}: ${m.upstream} disabled for ${Math.round(ms / 1000)} s: ${reason}`); save();
  };
  const enable = (m, why) => { m.enabled = true; m.reason = null; m.errors = 0; m.formatFailures = 0; m.cooldownMs = cfg.health.cooldownMs; setLanes(m, 1); log(`pool ${name}: ${m.upstream} enabled (${why})`); save(); };

  /** The members that may serve `kind`, best first: enabled, above the kind's bar, not tried; then the freest share of lanes. */
  function candidates(kind, exclude) {
    const bar = barOf(kind);
    const ok = members.filter((m) => m.enabled && !exclude.has(m.upstream) && (bar == null || qualityOf(m, kind) >= bar));
    return ok.map((m) => ({ m, load: m.active / m.lanes, r: random() })).sort((a, b) => a.load - b.load || qualityOf(b.m, kind) - qualityOf(a.m, kind) || a.r - b.r).map((x) => x.m);
  }

  /** One attempt on member `m`: the captured answer {status, json, text, headers, retryAfterMs}. */
  async function attempt(req, m, path, body, abort) {
    const cap = { status: 0, chunks: [], headers: {}, headersSent: false, writableEnded: false, on() { return cap; }, once() { return cap; }, setHeader(k, v) { cap.headers[k.toLowerCase()] = v; },
      writeHead(st, h = {}) { cap.status = st; cap.headersSent = true; for (const [k, v] of Object.entries(h)) cap.headers[k.toLowerCase()] = v; return cap; }, write(c) { cap.chunks.push(Buffer.from(c)); return true; },
      end(c) { if (c) cap.chunks.push(Buffer.from(c)); cap.writableEnded = true; }, destroy() { if (!cap.status || cap.status === 200) cap.status = 502; cap.writableEnded = true; } };
    const up = upstreams[m.upstream];
    const out = { ...body, stream: false, ...(m.model ? { model: m.model } : {}) };
    delete out.stream_options;
    m.active++;
    if (m.active >= m.lanes) m.full = true;
    try { await forward(req, cap, up, path, Buffer.from(JSON.stringify(out)), { abort, noRetry: true }); }
    finally { m.active--; }
    const raw = Buffer.concat(cap.chunks).toString('utf8');
    let json = null; try { json = JSON.parse(raw); } catch { /* not JSON */ }
    return { status: cap.status || 502, json, raw, text: textOf(json), retryAfterMs: Number(cap.headers['retry-after']) > 0 ? Number(cap.headers['retry-after']) * 1000 : null };
  }

  /** Books an attempt's outcome on its member; -> 'ok' | 'format' | 'retry' (another member may answer) | 'final' (the request's own fault). */
  function book(m, r, kind) {
    if (r.status === 200) {
      const fmt = formatOf(kind);
      if (fmt && !fmt.test(r.text)) {
        m.formatFailures++; m.failed++;
        if (m.formatFailures >= cfg.health.maxFormatFailures) disable(m, `${m.formatFailures} answers in a row break the ${kind} answer format`, m.cooldownMs);
        save(); return 'format';
      }
      m.formatFailures = 0; m.errors = 0; m.served++; m.okStreak++;
      if (m.full && m.okStreak >= cfg.lanes.upAfter * m.lanes && m.lanes < Math.min(m.max, m.ceiling ?? Infinity)) { setLanes(m, m.lanes * 2); m.okStreak = 0; m.full = false; log(`pool ${name}: ${m.upstream} up to ${m.lanes} lanes`); }
      save(); return 'ok';
    }
    m.failed++; m.okStreak = 0;
    if (r.status === 429) {
      m.rateLimited++;
      m.ceiling = Math.max(1, Math.floor(m.lanes / 2)); setLanes(m, m.ceiling);
      disable(m, 'rate limited', Math.max(r.retryAfterMs ?? 0, cfg.health.rateLimitCooldownMs));
      return 'retry';
    }
    if (r.status === 401) { disable(m, 'the command-line client is not logged in', cfg.health.authCooldownMs); return 'retry'; }
    if (r.status === 504) { m.ceiling = Math.max(1, Math.floor(m.lanes / 2)); setLanes(m, m.ceiling); }
    if (r.status >= 500 || r.status === 504) {
      m.errors++;
      if (m.errors >= cfg.health.maxErrors) disable(m, `${m.errors} failures in a row (last status ${r.status})`, m.cooldownMs);
      save(); return 'retry';
    }
    return 'final';
  }

  /** A canary on member `m` (background; never delivered): its pass or fail goes to the member's window of that kind. */
  async function runCanary(m, kind, { probe = false } = {}) {
    const pick = canaries.filter((c) => (c.kind ?? 'default') === kind);
    const list = pick.length ? pick : canaries;
    if (!list.length) return null;
    const c = list[Math.floor(random() * list.length)];
    const ck = c.kind ?? 'default';
    const req = { trusted: true, method: 'POST', url: `/u/${m.upstream}/v1/chat/completions`, headers: { 'content-type': 'application/json', 'x-pworker-purpose': 'pworker:canary', 'x-pworker-priority': 'low', 'x-client-name': 'pworker-pool' } };
    const r = await attempt(req, m, '/v1/chat/completions', { model: m.model ?? 'canary', messages: c.messages, temperature: 0 }, new AbortController());
    const fmt = formatOf(ck);
    const pass = r.status === 200 && (!fmt || fmt.test(r.text)) && canaryPasses(r.text, c.expect);
    if (!probe && r.status !== 200) book(m, r, ck);
    const w = (m.canary[ck] ??= []);
    if (r.status === 200) { w.push(pass ? 1 : 0); while (w.length > cfg.canaries.window) w.shift(); }
    save();
    if (!probe && m.enabled && w.length >= cfg.canaries.minSamples) {
      const acc = w.reduce((s, x) => s + x, 0) / w.length;
      if (acc < cfg.canaries.minAccuracy) disable(m, `canary accuracy ${Math.round(acc * 100)}% on ${ck} (${w.length} canaries) is under ${Math.round(cfg.canaries.minAccuracy * 100)}%`, m.cooldownMs);
    }
    return r.status === 200 ? pass : false;
  }

  /** The test of a disabled member past its cool-down: canaries (or one health prompt); pass -> enabled at one lane. */
  async function probe(m) {
    if (m.probing) return;
    m.probing = true;
    try {
      let passed = 0, n = 0;
      const kinds = Object.keys(m.quality).filter((k) => canaries.some((c) => (c.kind ?? 'default') === k));
      if (canaries.length) {
        for (let i = 0; i < cfg.canaries.probe; i++) { n++; if (await runCanary(m, kinds.length ? kinds[i % kinds.length] : (canaries[0].kind ?? 'default'), { probe: true })) passed++; }
      } else {
        n = 1;
        const req = { trusted: true, method: 'POST', url: `/u/${m.upstream}/v1/chat/completions`, headers: { 'content-type': 'application/json', 'x-pworker-purpose': 'pworker:health', 'x-pworker-priority': 'low' } };
        const r = await attempt(req, m, '/v1/chat/completions', { model: m.model ?? 'health', messages: [{ role: 'user', content: 'Reply with the single word OK.' }], temperature: 0 }, new AbortController());
        if (r.status === 200 && /\bok\b/i.test(r.text)) passed = 1;
      }
      if (passed / n >= cfg.canaries.minAccuracy) { m.canary = {}; enable(m, `passed ${passed} of ${n} test requests after its cool-down`); }
      else { m.cooldownMs = Math.min(m.cooldownMs * 2, cfg.health.maxCooldownMs); disable(m, `${m.reason ?? 'disabled'}; test after cool-down passed ${passed} of ${n}`, m.cooldownMs); }
    } finally { m.probing = false; }
  }
  async function tick() { for (const m of members) if (!m.enabled && now() >= m.disabledUntil && m.reason !== 'disabled in the configuration') await probe(m).catch((e) => log(`pool ${name}: probe of ${m.upstream} failed: ${e.message}`)); }
  let timer = null;
  if (timers) { timer = setInterval(() => { tick(); }, cfg.health.probeEveryMs); timer.unref?.(); }
  for (const m of members) if (m.enabled === false && !m.reason) { m.reason = 'disabled in the configuration'; m.disabledUntil = Infinity; }

  /** One answer from the pool for `kind`, trying members until one answers well; -> {r, m, tried} or {error}. */
  async function one(req, path, body, kind, abort, exclude) {
    const tried = [];
    for (let t = 0; t < cfg.maxTries; t++) {
      const m = candidates(kind, exclude)[0];
      if (!m) break;
      exclude.add(m.upstream); tried.push(m.upstream);
      const r = await attempt(req, m, path, body, abort);
      if (abort.signal.aborted) return { aborted: true };
      const b = book(m, r, kind);
      if (b === 'ok') {
        if (canaries.length && ++m.sinceCanary >= cfg.canaries.every) { m.sinceCanary = 0; runCanary(m, kind).catch(() => {}); }
        return { r, m, tried };
      }
      if (b === 'final') return { r, m, tried };
    }
    return { error: tried.length ? `no member answered well (tried ${tried.join(', ')})` : `no member of pool ${name} is enabled and above the bar for task kind "${kind}"`, tried };
  }

  const reply = (res, client, r, headers) => {
    const text = r.text;
    if (r.status === 200 && client.stream) {
      const id = r.json?.id ?? 'chatcmpl-pool-' + randomUUID().slice(0, 12), created = Math.floor(now() / 1000), model = r.json?.model ?? name;
      const ev = (o) => `data: ${JSON.stringify(o)}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', ...headers });
      res.write(ev({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] }));
      res.write(ev({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...(r.json?.usage ? { usage: r.json.usage } : {}) }));
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(r.status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(r.raw || JSON.stringify(r.json ?? {}));
  };

  async function serve(req, res, path, rawBody, ctx = {}) {
    let body;
    try { body = JSON.parse(Buffer.from(rawBody).toString('utf8')); } catch { return respond(res, 400, { error: { type: 'invalid_request', message: 'the body is not JSON' } }); }
    const kind = String(req.headers['x-pworker-task-kind'] || 'default').slice(0, 60);
    const agree = Math.min(3, Math.max(1, Number(req.headers['x-pworker-agree']) || 1));
    const abort = ctx.abort || new AbortController();
    if (!ctx.abort) res.on?.('close', () => { if (!res.writableEnded) abort.abort(); });
    const exclude = new Set();
    if (agree === 1) {
      const o = await one(req, path, body, kind, abort, exclude);
      if (o.aborted) return;
      if (o.error) return respond(res, 503, { error: { type: 'pool_unavailable', message: `pool ${name}: ${o.error}` } }, { 'x-pworker-pool': name });
      return reply(res, body, o.r, { 'x-pworker-pool': name, 'x-pworker-pool-member': o.m.upstream });
    }
    // agreement: `agree` members at once (each its own retries on other members); on a 2-member split a third decides
    const keySpec = cfg.agreeKeys?.[kind] ?? null;
    const answers = (await Promise.all(Array.from({ length: agree }, () => one(req, path, body, kind, abort, exclude)))).filter((o) => o.r?.status === 200);
    if (abort.signal.aborted) return;
    const majority = () => {
      const groups = new Map();
      for (const o of answers) { const k = agreementKey(o.r.text, keySpec); groups.set(k, [...(groups.get(k) ?? []), o]); }
      const best = [...groups.values()].sort((a, b) => b.length - a.length)[0] ?? [];
      return best.length >= 2 && best.length > answers.length / 2 ? best : null;
    };
    let win = majority();
    if (!win && answers.length === 2) {
      const third = await one(req, path, body, kind, abort, exclude);
      if (abort.signal.aborted) return;
      if (third.r?.status === 200) answers.push(third);
      win = majority();
    }
    const note = answers.map((o) => o.m.upstream).join(',');
    if (!win) {
      if (answers.length && cfg.onSplit === 'first') return reply(res, body, answers[0].r, { 'x-pworker-pool': name, 'x-pworker-pool-member': answers[0].m.upstream, 'x-pworker-agreement': `split ${answers.length}` });
      return respond(res, answers.length < 2 ? 503 : 409, { error: { type: answers.length < 2 ? 'pool_unavailable' : 'agreement_split', message: `pool ${name}: ${answers.length < 2 ? `only ${answers.length} member(s) answered` : 'the members did not agree'} (${note})` } }, { 'x-pworker-pool': name, 'x-pworker-agreement': `split ${answers.length}` });
    }
    return reply(res, body, win[0].r, { 'x-pworker-pool': name, 'x-pworker-pool-member': win.map((o) => o.m.upstream).join(','), 'x-pworker-agreement': `${win.length}/${answers.length}` });
  }

  function status() {
    return { name, members: members.map((m) => ({ upstream: m.upstream, enabled: m.enabled, reason: m.reason, disabled_until: m.enabled ? null : m.disabledUntil === Infinity ? 'configuration' : new Date(m.disabledUntil).toISOString(),
      lanes: m.lanes, max_lanes: m.max, ceiling: m.ceiling, active: m.active, served: m.served, failed: m.failed, rate_limited: m.rateLimited, quality: m.quality,
      canary: Object.fromEntries(Object.entries(m.canary).map(([k, w]) => [k, { n: w.length, accuracy: w.length ? +(w.reduce((s, x) => s + x, 0) / w.length).toFixed(2) : null }])) })),
      lanes_total: members.filter((m) => m.enabled).reduce((s, m) => s + m.lanes, 0), bars: cfg.bars ?? {}, canaries: canaries.length };
  }
  const close = () => { if (timer) clearInterval(timer); };
  return { serve, status, tick, probe: (u) => probe(byName.get(u)), close, members: byName };
}
