// Lanes, pools and routes: remote engines (command-line clients of kind `cli`, or any upstream) used as parallel workers.
//
// LANES (`config.lanes`, one registry per server): the state of every upstream that a pool or a route uses, shared by all of them.
//   lanes      an upstream runs at most `lanes` requests at once (its queue's maxConcurrent). Calibration starts at `lanes.start`
//              (1) and doubles after `lanes.upAfter` answers per lane in a row while the upstream was full, up to its own `lanes`
//              (`lanes.members.<upstream>.lanes`) or `lanes.max`; a rate limit or a timeout halves it and the halved value becomes
//              its ceiling (it stops growing there).
//   health     an upstream is disabled for `health.cooldownMs` after `health.maxErrors` failures in a row (errors, timeouts) or
//              `health.maxFormatFailures` answers in a row that break the answer format of their task kind (`answerFormats`), for
//              the provider's Retry-After (at least `health.rateLimitCooldownMs`) after a rate limit, and for `health.authCooldownMs`
//              when its client is not logged in.
//   canaries   known-answer requests (`canaries.file`, JSONL {kind, messages, expect: {match?, noMatch?}}) go to an upstream in the
//              background after every `canaries.every` live answers it gave; when its canary accuracy over the last
//              `canaries.window` canaries of a kind falls under `canaries.minAccuracy` (at least `canaries.minSamples`), it is
//              disabled for drift.
//   re-enable  every `health.probeEveryMs`, a disabled upstream past its cool-down is tested with `canaries.probe` canaries (one
//              short health prompt without canaries); it comes back at one lane when it passes, else its cool-down doubles (up to
//              `health.maxCooldownMs`).
//   quality    `lanes.members.<upstream>.quality: {kind: score}` (from the screens); a pool's `bars: {kind: minimum}` keeps an
//              upstream under the bar of a kind out of that kind's requests.
//   The state is kept in <dataDir>/lanes.json, so a restart keeps lanes, ceilings, disabled upstreams and canary windows.
//
// POOLS (providers of kind `pool`, or a route's spec): one name whose requests go to member upstreams, by `mode`:
//   spread     (default) the member with the largest free share of its lanes; a failed attempt moves to another (`maxTries`)
//   first      the members in their order: the first enabled one above the bar (an ordered engine chain)
//   confirm    a judge: the first available member judges, the next one confirms the items it accepted (both must accept)
//   overflow   the members in their order, the first with a free lane (a main engine, the next ones take what it cannot);
//              when every lane is busy, the least loaded
//   consensus  two members at once; when their answers agree (the kind's `agreeKeys` regex, the matches joined; or `unit: "line"`:
//              line by line) that answer is delivered; on a split the `arbiter` upstream (else a third member) answers too and
//              decides (unit line: the arbiter decides only the lines that differ; unit item: the agreement key has two groups,
//              (item id)(verdict), and the arbiter decides only the items whose verdicts differ: the delivered answer has, per
//              item, the lines (starting with the item id) of an engine whose verdict won; with no arbiter and onSplit "mark",
//              a split item gets the lines of the engine that answered `splitVerdict` (default "wrong": never accepted) and
//              the header x-pworker-split-items lists them). Every consensus request is recorded in
//              <dataDir>/consensus-YYYY-MM-DD.jsonl (each engine's answer, the arbiter's, the outcome).
//   `fallback: [upstream, ...]` is tried, in order, when no member answered (plain upstreams such as the local Qwen; the request
//   goes there unchanged). Header x-pworker-agree: 2|3 asks that many members to agree in any mode.
//   Answers carry x-pworker-pool, x-pworker-pool-member and x-pworker-upstream (the engines whose answer was used), and
//   x-pworker-consensus (agree | arbiter | split).
//
// ROUTES (`routes` of the priorities file, else `config.routes`): {purpose pattern ("sop:judge*"): pool name | pool spec}. A
// request whose purpose matches is served by that pool whatever upstream or tier it named; when the pool cannot answer, it goes
// on to the pool's `fallback`, and finally to the upstream it named (so the local Qwen becomes the fallback of routed purposes).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const DEFAULTS = Object.freeze({
  start: 1, max: 8, upAfter: 4,
  health: { maxErrors: 3, maxFormatFailures: 3, cooldownMs: 10 * 60_000, rateLimitCooldownMs: 5 * 60_000, authCooldownMs: 6 * 3600_000, probeEveryMs: 60_000, maxCooldownMs: 6 * 3600_000 },
  canaries: { file: null, every: 20, window: 10, minSamples: 5, minAccuracy: 0.6, probe: 3 },
});
// Throttling (an engine's `lanes.members.<name>.throttle`, off when absent): a rate-limit or quota refusal (and, with "plan" in
// `on`, a plan refusal) is short-lived throttling: the same request is asked again after growing pauses with jitter, the engine
// loses one lane per event and gets them back one at a time after `restoreAfter` answers in a row; only when it is still
// throttled after `budgetMs` is it switched off and the request moves on.
// Spending limits (an engine's `lanes.members.<name>`): `until` (an ISO time, or a date meaning the end of that UTC day) after
// which pools no longer use the engine (a subscription that ends), and `dailyCap: {calls?, usd?, credits?}`, the answers, money
// (provider-reported USD) and plan credits a pool may spend on it per UTC day. They bind pool traffic, not direct /u/<name> calls.
const untilMs = (v) => { if (!v) return null; const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T23:59:59.999Z` : v); return Number.isFinite(t) ? t : null; };
// Rate pacing (an engine's `lanes.members.<name>.rate`): `{account?, perMinute?, min: 2, max: 120, below: 0.85, raiseAfterMs: 600000,
// raise: 1.1}`. A provider whose limit is a request rate (not concurrency) is paced: the requests of every engine of the same
// `account` are spaced evenly at the account's rate (requests a minute), shared by all their lanes; lanes stay fixed. The rate is
// learned: a rate-limit refusal sets it to `below` x the requests sent in the minute before it (and the request waits for the reset
// the refusal names); after `raiseAfterMs` without a refusal it rises by `raise`, up to `max`. Without `perMinute` the account is
// unpaced until its first refusal. With `rate`, a throttle event no longer lowers the engine's lanes.
// a hold longer than this sends a pool's request on to its next member when there is one (shorter holds are waited out)
export const SPILL_AFTER_MS = 120_000;
// a request waiting in a member's queue moves to another member of its pool (see createLanes' rebalance): checked every
// `lanes.move.checkMs`; a busy (not stuck) member gives a queued request up after `lanes.move.afterMs` of waiting, or at once
// when its lanes shrank since the request was queued, and only to a member with a free lane
const MOVE = Object.freeze({ checkMs: 1000, afterMs: 10_000 });
const RATE = Object.freeze({ min: 2, max: 120, below: 0.85, raiseAfterMs: 10 * 60_000, raise: 1.1 });
const THROTTLE = Object.freeze({ backoffMs: [30_000, 60_000, 120_000, 300_000, 600_000], budgetMs: 15 * 60_000, jitter: 0.25, on: ['rate_limit', 'quota'], restoreAfter: 5, cooldownMs: 10 * 60_000, keepEvents: 50 });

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

/** The agreement key of an answer: the matches of `keySpec` (a regex, applied globally, case ignored) joined, or the normalized whole text. */
export function agreementKey(text, keySpec) {
  if (!keySpec) return String(text).toLowerCase().replace(/\s+/g, ' ').trim();
  const re = regex(keySpec, 'gi');
  return [...String(text).matchAll(re)].map((m) => (m.length > 1 ? m.slice(1).join(' ') : m[0]).toLowerCase().replace(/\s+/g, ' ').trim()).join('\n');
}
const linesOf = (text) => String(text).split('\n').map((l) => l.trim()).filter(Boolean);
const normLine = (l) => l.toLowerCase().replace(/\*\*/g, '').replace(/\s+/g, ' ').replace(/[.;,]$/, '').trim();
/** Per item: {id: verdict} from a two-group key regex (item id, verdict), the last verdict of an item winning. */
function itemVerdicts(text, keySpec) {
  const re = regex(keySpec, 'g'); const out = new Map();
  if (!re) return out;
  re.lastIndex = 0;
  for (const m of String(text).matchAll(re)) if (m.length > 2) out.set(String(m[1]), String(m[2]).toLowerCase().trim());
  return out;
}
/** The lines of each item: a line starting with an item id (digits) opens its item; other lines go with the item before them. */
function itemLines(text) {
  const out = new Map(); let cur = null;
  for (const l of String(text).split('\n')) {
    const m = /^\W*(\d+)\b/.exec(l);
    if (m) cur = m[1];
    if (cur == null || !l.trim()) continue;
    if (!out.has(cur)) out.set(cur, []);
    out.get(cur).push(l);
  }
  return out;
}

/** A captured response (node:http shaped) for an attempt whose answer the pool inspects before anything reaches the client. */
function captureRes() {
  const cap = { status: 0, chunks: [], headers: {}, headersSent: false, writableEnded: false, on() { return cap; }, once() { return cap; }, setHeader(k, v) { cap.headers[k.toLowerCase()] = v; },
    writeHead(st, h = {}) { cap.status = st; cap.headersSent = true; for (const [k, v] of Object.entries(h)) cap.headers[k.toLowerCase()] = v; return cap; }, write(c) { cap.chunks.push(Buffer.from(c)); return true; },
    end(c) { if (c) cap.chunks.push(Buffer.from(c)); cap.writableEnded = true; }, destroy() { if (!cap.status || cap.status === 200) cap.status = 502; cap.writableEnded = true; } };
  return cap;
}

/** The lane registry: the shared state of every upstream used by pools and routes (see the top of this file). */
export function createLanes({ config = {}, upstreams, limiters, forward, dataDir = null, log = () => {}, now = Date.now, random = Math.random, timers = true }) {
  const merge = (c) => ({ ...DEFAULTS, ...c, health: { ...DEFAULTS.health, ...(c.health || {}) }, canaries: { ...DEFAULTS.canaries, ...(c.canaries || {}) }, move: { ...MOVE, ...(c.move || {}) } });
  let cfg = merge(config);
  const stateFile = dataDir ? join(dataDir, 'lanes.json') : null;
  let saved = {}, savedAccounts = {};
  try { if (stateFile && existsSync(stateFile)) { const st = JSON.parse(readFileSync(stateFile, 'utf8')); saved = st.members ?? {}; savedAccounts = st.accounts ?? {}; } } catch { saved = {}; }
  // the paced accounts: {cfg, perMinute (null: not yet learned), next (the earliest next start), sent: [start times], lastRefusal, lastRaise, events}
  const accounts = new Map();
  const accountOf = (name, rc) => {
    const key = rc.account ?? name;
    if (!accounts.has(key)) { const sv = savedAccounts[key] ?? {}; accounts.set(key, { key, cfg: { ...RATE, ...rc }, configured: rc.perMinute ?? null, perMinute: rc.perMinute ?? sv.perMinute ?? null, next: 0, hold: 0, probing: false, probeNeeded: false, sent: [], since: now(), lastRefusal: sv.lastRefusal ?? 0, lastRaise: now(), learned: sv.learned ?? [] }); }
    const a = accounts.get(key);
    // a reload: the account's settings change, its pacing history (sent, hold, probe, learned rate) stays; a newly configured
    // `perMinute` replaces the rate in force
    a.cfg = { ...RATE, ...rc };
    if ((rc.perMinute ?? null) !== a.configured) { a.configured = rc.perMinute ?? null; if (rc.perMinute != null) a.perMinute = rc.perMinute; }
    return a;
  };
  const sleep = (ms, abort) => new Promise((r) => { const t = setTimeout(r, ms); abort?.signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
  const pace = async (a, abort, spill = false) => {
    // even spacing at the account's rate; a slow rise after a clean period
    const t = now();
    if (a.perMinute != null && a.perMinute < a.cfg.max && t - a.lastRefusal >= a.cfg.raiseAfterMs && t - a.lastRaise >= a.cfg.raiseAfterMs) { a.perMinute = Math.min(a.cfg.max, +(a.perMinute * a.cfg.raise).toFixed(2)); a.lastRaise = t; save(); }
    // a gate, not a reservation: a request claims its slot only when its time has come (a sleeper re-checks the hold and the
    // probe after every wake), so a refusal's named reset holds the queued requests too, and after the hold passes one probe
    // goes out alone until it is answered (see book())
    for (;;) {
      const n = now();
      if (a.hold > n && spill && a.hold > n + SPILL_AFTER_MS) throw Object.assign(new Error('account held'), { held: true });
      if (a.hold > n) { await sleep(a.hold - n, abort); }
      else if (a.probing) { await sleep(1000, abort); }
      else if (a.perMinute != null && a.next > n) { await sleep(a.next - n, abort); }
      else break;
      if (abort?.signal?.aborted) throw new Error('aborted');
    }
    if (a.perMinute != null) a.next = now() + 60_000 / a.perMinute;
    const probe = a.probeNeeded;
    if (probe) a.probing = true;
    a.sent.push(now()); while (a.sent.length && a.sent[0] < now() - 15 * 60_000) a.sent.shift();
    return probe;
  };
  const learn = (a, r) => {
    // a refusal whose reset is minutes away is a longer window: the rate is learned over the last 10 minutes, else the last one
    const t = now(), minutes = r?.resetMs >= 120_000 ? 10 : 1, sent = a.sent.filter((x) => x >= t - minutes * 60_000).length;
    // learned only from a whole window of this server's own sending (after a restart the provider's window still holds the
    // sending before it), and at most halved per refusal
    const whole = t - a.since >= minutes * 60_000;
    const rate = Math.max(a.cfg.min, Math.floor((sent / minutes) * a.cfg.below), a.perMinute != null ? Math.floor(a.perMinute / 2) : 0);
    // a refusal after few requests of ours in the window was not caused by our pace (the provider's window still holds earlier
    // sending, or another client of the account): the reset is honoured, the rate is kept
    const ours = a.perMinute == null || sent / minutes >= a.perMinute * 0.5;
    if (whole && ours && (a.perMinute == null || rate < a.perMinute)) { a.perMinute = rate; a.learned.push({ at: new Date(t).toISOString(), window_minutes: minutes, sent_in_window: sent, per_minute: rate }); while (a.learned.length > 20) a.learned.shift(); log(`lanes: account ${a.key} refused after ${sent} requests in ${minutes} min; paced at ${rate} a minute`); }
    a.lastRefusal = t; a.lastRaise = t;
    // the refusal's named reset (or the backoff) holds every engine of the account
    if (r?.resetMs) a.hold = Math.max(a.hold, t + r.resetMs + 1000);
    a.probeNeeded = true; a.probing = false;
    save();
  };
  const states = new Map();
  let canaries = [];
  const canaryFilesOf = (c) => [c.canaries.file, ...Object.values(c.canaries.files || {})].filter(Boolean);
  const readCanaries = () => {
    const out = [];
    for (const f of canaryFilesOf(cfg)) { try { out.push(...readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => Array.isArray(c.messages) && c.expect)); } catch (e) { log(`lanes: canaries of ${f} not read (${e.message})`); } }
    return out;
  };
  canaries = readCanaries();
  const formatOf = (kind, extra = {}) => regex(extra[kind] ?? cfg.answerFormats?.[kind] ?? null);

  function get(name) {
    if (states.has(name)) return states.get(name);
    if (!upstreams[name]) return null;
    const own = cfg.members?.[name] ?? {};
    let s = saved[name] ?? {};
    // a lane the configuration no longer disables starts enabled
    if (own.enabled !== false && s.reason === 'disabled in the configuration') s = { ...s, enabled: true, reason: null, disabledUntil: 0 };
    const max = Math.max(1, Math.min(own.lanes ?? cfg.max, Math.max(cfg.max, own.lanes ?? 0)));
    // an engine's own `start` in the configuration is a floor over the saved state (raising it takes effect at the next start)
    const floor = own.start != null ? Math.min(own.start, max) : 0;
    const m = { upstream: name, max, quality: own.quality ?? {}, lanes: Math.max(floor, Math.min(s.lanes ?? Math.min(own.start ?? cfg.start, max), max)),
      ceiling: s.ceiling != null && s.ceiling >= floor ? s.ceiling : null,
      enabled: own.enabled === false ? false : s.enabled ?? true, reason: own.enabled === false ? 'disabled in the configuration' : s.reason ?? null,
      disabledUntil: own.enabled === false ? Infinity : s.disabledUntil ?? 0, cooldownMs: s.cooldownMs ?? cfg.health.cooldownMs, canary: s.canary ?? {},
      active: 0, okStreak: 0, errors: 0, formatFailures: 0, sinceCanary: 0, full: false, served: s.served ?? 0, failed: s.failed ?? 0, rateLimited: s.rateLimited ?? 0, timeouts: s.timeouts ?? 0, probing: false,
      account: own.rate ? accountOf(name, own.rate === true ? {} : own.rate) : null, items: s.items ?? 0, requests: s.requests ?? 0,
      until: untilMs(own.until), dailyCap: own.dailyCap ?? null, day: s.day ?? { date: null, calls: 0, usd: 0, credits: 0 },
      throttleCfg: own.throttle ? { ...THROTTLE, ...(own.throttle === true ? {} : own.throttle) } : null, thr: { since: null, step: 0, retryAt: 0, okRun: 0, events: s.throttleEvents ?? [] } };
    states.set(name, m);
    if (limiters[name]) limiters[name].maxConcurrent = m.lanes;
    return m;
  }
  for (const name of Object.keys(cfg.members || {})) get(name);

  /**
   * A member's settings from the configuration in force (a hot reload): lanes and their floor, quality, spending limits, throttle and
   * rate settings, and the switch `enabled: false`. Its live state is kept: lanes in use (clamped to the new bounds), ceiling, health,
   * canary windows, counters, throttle events and the account's pacing history. A member whose upstream is gone is `removed`: it
   * takes no new request and the pool requests queued at it move to other members (rebalance).
   */
  function refresh(m) {
    const name = m.upstream, own = cfg.members?.[name] ?? {};
    m.removed = !upstreams[name];
    m.max = Math.max(1, Math.min(own.lanes ?? cfg.max, Math.max(cfg.max, own.lanes ?? 0)));
    const floor = own.start != null ? Math.min(own.start, m.max) : 0;
    if (m.ceiling != null && m.ceiling < floor) m.ceiling = null;
    m.quality = own.quality ?? {};
    m.until = untilMs(own.until); m.dailyCap = own.dailyCap ?? null;
    m.throttleCfg = own.throttle ? { ...THROTTLE, ...(own.throttle === true ? {} : own.throttle) } : null;
    m.account = own.rate ? accountOf(name, own.rate === true ? {} : own.rate) : null;
    if (own.enabled === false && m.reason !== 'disabled in the configuration') { m.enabled = false; m.reason = 'disabled in the configuration'; m.disabledUntil = Infinity; }
    else if (own.enabled !== false && m.reason === 'disabled in the configuration') { m.enabled = true; m.reason = null; m.disabledUntil = 0; m.errors = 0; m.formatFailures = 0; }
    setLanes(m, Math.max(floor, m.lanes));
  }
  /** Hot reload of the lanes configuration (`config.lanes`); see refresh. -> nothing; the core moves queued requests after it. */
  function reconfigure(config = {}) {
    const old = cfg;
    cfg = merge(config);
    if (JSON.stringify(canaryFilesOf(old)) !== JSON.stringify(canaryFilesOf(cfg))) canaries = readCanaries();
    if (timer && cfg.health.probeEveryMs !== old.health.probeEveryMs) { clearInterval(timer); timer = setInterval(() => { tick(); }, cfg.health.probeEveryMs); timer.unref?.(); }
    for (const m of states.values()) refresh(m);
    for (const name of Object.keys(cfg.members || {})) get(name);
    save();
  }

  let saveTimer = null;
  const save = () => {
    if (!stateFile || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try { writeFileSync(stateFile, JSON.stringify({ at: new Date(now()).toISOString(), members: Object.fromEntries([...states.values()].map((m) => [m.upstream, { lanes: m.lanes, ceiling: m.ceiling, enabled: m.enabled, disabledUntil: m.disabledUntil === Infinity ? null : m.disabledUntil, reason: m.reason, cooldownMs: m.cooldownMs, canary: m.canary, served: m.served, failed: m.failed, rateLimited: m.rateLimited, timeouts: m.timeouts, throttleEvents: m.thr.events, day: m.day, items: m.items, requests: m.requests }])), accounts: Object.fromEntries([...accounts.values()].map((a) => [a.key, { perMinute: a.perMinute, lastRefusal: a.lastRefusal, learned: a.learned }])) }, null, 1)); } catch { /* the state is a help, never a failure */ }
    }, 200);
    saveTimer.unref?.();
  };
  const setLanes = (m, n) => { m.lanes = Math.max(1, Math.min(n, m.max, m.ceiling ?? Infinity)); if (limiters[m.upstream]) limiters[m.upstream].maxConcurrent = m.lanes; };
  const disable = (m, reason, ms) => { m.enabled = false; m.reason = reason; m.disabledUntil = now() + ms; m.okStreak = 0; log(`lanes: ${m.upstream} disabled for ${Math.round(ms / 1000)} s: ${reason}`); save(); };
  const enable = (m, why) => { m.enabled = true; m.reason = null; m.errors = 0; m.formatFailures = 0; m.cooldownMs = cfg.health.cooldownMs; setLanes(m, 1); log(`lanes: ${m.upstream} enabled (${why})`); save(); };
  // the spending of the current UTC day (reset when the day changes) and why the engine may not be used now (or null)
  const dayOf = (m) => { const d = new Date(now()).toISOString().slice(0, 10); if (m.day.date !== d) m.day = { date: d, calls: 0, usd: 0, credits: 0 }; return m.day; };
  const spend = (m, r) => { const d = dayOf(m); d.calls++; d.usd += Number(r.json?.usage?.cost) || 0; d.credits += Number(r.json?.x_cli?.credits) || 0; };
  const limited = (m) => {
    // a provider that needs a key (keyVar) and has none is not used: nothing would be sent (api-upstream.mjs answers 401 no_key)
    const u = upstreams?.[m.upstream];
    if (u?.dailyCapUntil > now()) return 'local daily cap';
    if (u && u.keyVar && !u.key && !u.noKey) return `no key (${u.keyVar})`;
    if (u && u.workspaceVar && !u.workspaceId) return `no workspace id (${u.workspaceVar})`;
    if (m.until != null && now() > m.until) return `its period ended ${new Date(m.until).toISOString().slice(0, 16)}Z`;
    const c = m.dailyCap; if (!c) return null;
    const d = dayOf(m);
    if (c.calls != null && d.calls >= c.calls) return `daily cap of ${c.calls} calls reached`;
    if (c.usd != null && d.usd >= c.usd) return `daily cap of $${c.usd} reached`;
    if (c.credits != null && d.credits >= c.credits) return `daily cap of ${c.credits} credits reached`;
    return null;
  };
  const qualityOf = (m, kind, override = null) => (override?.[kind] ?? override?.default ?? m.quality[kind] ?? m.quality.default ?? 0);

  // Requests of pools waiting in a member's limiter queue (tag -> entry). A request moves to another member of its pool when
  // its member is stuck (off, over its limits, held or throttled longer than SPILL_AFTER_MS), or, with the member only busy,
  // when another member has a free lane and the member's lanes shrank since it was queued or it waited `move.afterMs`. It is
  // taken out of the queue synchronously while still queued (the limiter never starts it), so it never runs at both members.
  const queued = new Map();
  let moveTimer = null;
  const armMoves = () => { if (moveTimer || !queued.size) return; moveTimer = setTimeout(rebalance, cfg.move.checkMs); moveTimer.unref?.(); };
  const stuckOf = (m) => (m.removed ? 'removed from the configuration' : !m.enabled ? `off (${m.reason ?? 'disabled'})` : limited(m) ? `not used (${limited(m)})` : heldLong(m) ? 'held or paused' : (retryAt(m.upstream) ?? 0) > now() + SPILL_AFTER_MS ? 'throttled' : null);
  function rebalance() {
    moveTimer = null;
    const byMember = new Map();
    for (const e of queued.values()) if (!e.started && !e.to) { if (!byMember.has(e.m)) byMember.set(e.m, []); byMember.get(e.m).push(e); }
    for (const [m, list] of byMember) {
      const lim = limiters[m.upstream];
      if (!lim) continue;
      // the member's queue in its start order (priority, fairness): its head is offered first
      const order = typeof lim.ordered === 'function' ? lim.ordered() : lim.queue;
      const jobs = new Map(order.map((j, i) => [j.meta?.queueTag, { i, at: j.queuedAt ?? now() }]));
      const stuck = stuckOf(m);
      for (const e of list.filter((x) => jobs.has(x.tag)).sort((a, b) => jobs.get(a.tag).i - jobs.get(b.tag).i)) {
        const why = stuck ?? (e.move.left?.() ? 'left its pool' : null) ?? (m.lanes < e.lanesAt ? `its lanes shrank to ${m.lanes}` : now() - jobs.get(e.tag).at >= cfg.move.afterMs ? `waited ${Math.round((now() - jobs.get(e.tag).at) / 1000)} s` : null);
        if (!why) continue;
        const y = e.move(!!stuck || !!e.move.left?.());
        if (!y || y === m) continue;
        // the target's lane is reserved until the moved request is queued there (see attempt)
        y.incoming = (y.incoming ?? 0) + 1; e.to = y;
        log(`lanes: a request queued at ${m.upstream} moves to ${y.upstream} (${m.upstream} ${why})`);
        e.dequeue.abort();
      }
    }
    armMoves();
  }

  /**
   * One attempt on upstream `m` (through the core's forwarder, without the upstream's own retries or fallbacks). With `move`
   * (a pool's request: `move(stuck)` -> another member's state or null), the request may leave `m`'s queue before it starts:
   * -> {moved: true, to} (nothing was sent to `m`).
   */
  async function attempt(req, m, path, body, abort, model = null, spill = false, move = null) {
    const cap = captureRes();
    const out = { ...body, stream: false, ...(model ? { model } : {}) };
    delete out.stream_options;
    m.active++;
    if (m.active >= m.lanes) m.full = true;
    m.requests++; m.items += Math.max(1, Math.floor(Number(req.headers?.['x-pworker-batch-size']) || 1));
    let probe = false, paced = null;
    if (m.account) { try { probe = await pace(m.account, abort, spill); paced = m.account.sent.at(-1); } catch (e) { m.active--; if (e?.held) { m.requests--; return { held: true, status: 0 }; } throw e; } }
    // A removed member, moved request or local refusal must return its reserved account start.
    const unsent = () => {
      m.requests--; m.items -= Math.max(1, Math.floor(Number(req.headers?.['x-pworker-batch-size']) || 1));
      if (m.account) { if (probe) m.account.probing = false; const i = m.account.sent.lastIndexOf(paced); if (i >= 0) m.account.sent.splice(i, 1); }
    };
    if (!upstreams[m.upstream]) {
      m.active--; unsent();
      return { held: true, status: 0 };
    }
    const t0 = now();
    const e = move ? { tag: randomUUID(), m, move, lanesAt: m.lanes, started: false, to: null, dequeue: new AbortController() } : null;
    if (e) { queued.set(e.tag, e); armMoves(); }
    let localCap = false;
    try { await forward(req, cap, upstreams[m.upstream], path, Buffer.from(JSON.stringify(out)), { abort, noRetry: true, routed: true, onDailyCap: () => { localCap = true; }, ...(e ? { dequeue: e.dequeue.signal, queueTag: e.tag, onStart: () => { e.started = true; } } : {}) }); }
    catch (err) { if (m.account) m.account.probing = false; throw err; }
    finally { m.active--; if (e) queued.delete(e.tag); }
    // Local budget refusals must never disable a lane or teach its account a lower rate.
    if (localCap) {
      unsent();
      return { held: true, localCap: true, status: 0 };
    }
    if (e?.to) {
      e.to.incoming = Math.max(0, (e.to.incoming ?? 0) - 1);
      if (!e.started) { unsent(); return { moved: true, to: e.to.upstream, status: 0 }; }
    }
    const raw = Buffer.concat(cap.chunks).toString('utf8');
    let json = null; try { json = JSON.parse(raw); } catch { /* not JSON */ }
    return { status: cap.status || 502, json, raw, text: textOf(json), ms: now() - t0, upstream: m.upstream, retryAfterMs: Number(cap.headers['retry-after']) > 0 ? Number(cap.headers['retry-after']) * 1000 : null, resetMs: Number(cap.headers['x-pworker-reset-ms']) > 0 ? Number(cap.headers['x-pworker-reset-ms']) : null, batch: Math.max(1, Math.floor(Number(req.headers?.['x-pworker-batch-size']) || 1)) };
  }

  /** Books an attempt's outcome; -> 'ok' | 'format' | 'retry' (another upstream may answer) | 'final' (the request's own fault). */
  function book(m, r, kind, formats = {}) {
    if (r.localCap) return 'retry';
    // the probe's answer ends the probe: success resumes the normal pacing, a refusal (learn) sets the next hold
    if (m.account) { m.account.probing = false; if (r.status === 200) m.account.probeNeeded = false; }
    if (r.status === 200) {
      // a batched request (x-pworker-batch-size > 1) answers in its batch's own envelope, which its client validates: the kind's
      // answer format is checked on single requests only
      const fmt = r.batch > 1 ? null : formatOf(kind, formats);
      if (fmt && !fmt.test(r.text)) {
        m.formatFailures++; m.failed++;
        if (m.formatFailures >= cfg.health.maxFormatFailures) disable(m, `${m.formatFailures} answers in a row break the ${kind} answer format`, m.cooldownMs);
        save(); return 'format';
      }
      m.formatFailures = 0; m.errors = 0; m.served++; m.okStreak++;
      spend(m, r);
      if (m.throttleCfg) {
        // additive increase after throttling: one lane back per `restoreAfter` answers in a row, up to the configured lanes
        if (m.thr.since) { log(`lanes: ${m.upstream} answers again after ${Math.round((now() - m.thr.since) / 1000)} s of throttling`); m.thr.since = null; m.thr.step = 0; m.thr.retryAt = 0; }
        if (!m.account && m.lanes < m.max && ++m.thr.okRun >= m.throttleCfg.restoreAfter) { m.thr.okRun = 0; setLanes(m, m.lanes + 1); }
      }
      if (m.full && m.okStreak >= cfg.upAfter * m.lanes && m.lanes < Math.min(m.max, m.ceiling ?? Infinity)) { setLanes(m, m.lanes * 2); m.okStreak = 0; m.full = false; log(`lanes: ${m.upstream} up to ${m.lanes} lanes`); }
      save(); return 'ok';
    }
    m.failed++; m.okStreak = 0;
    const tc = m.throttleCfg;
    const quota = r.json?.error?.type === 'quota_exhausted';
    if (tc && ((r.status === 429 && tc.on.includes(quota ? 'quota' : 'rate_limit')) || (r.status === 403 && tc.on.includes('plan')))) return throttle(m, r);
    if (r.status === 429) {
      m.rateLimited++;
      m.ceiling = Math.max(1, Math.floor(m.lanes / 2)); setLanes(m, m.ceiling);
      disable(m, r.json?.error?.type === 'quota_exhausted' ? 'its quota is used up' : 'rate limited', Math.max(r.retryAfterMs ?? 0, cfg.health.rateLimitCooldownMs));
      return 'retry';
    }
    if (r.status === 401) { const t = r.json?.error?.type; disable(m, !t || t === 'cli_not_logged_in' ? 'the command-line client is not logged in' : `not authorized (${t}): ${String(r.json?.error?.message ?? '').replace(/\s+/g, ' ').slice(0, 160)}`, cfg.health.authCooldownMs); return 'retry'; }
    if (r.status === 403) { disable(m, `the account cannot use it (${String(r.text || r.raw || '').replace(/\s+/g, ' ').slice(0, 160)})`, cfg.health.authCooldownMs); return 'retry'; }
    if (r.status === 504) { m.timeouts++; m.ceiling = Math.max(1, Math.floor(m.lanes / 2)); setLanes(m, m.ceiling); }
    if (r.status >= 500) {
      m.errors++;
      if (m.errors >= cfg.health.maxErrors) disable(m, `${m.errors} failures in a row (last status ${r.status})`, m.cooldownMs);
      save(); return 'retry';
    }
    return 'final';
  }

  /**
   * A throttle event on `m`: logged with its time and text, one lane less (multiplicative decrease by one slot), the next pause
   * of the backoff (with jitter). Past the budget the engine is switched off. -> 'throttled' (wait and ask the same engine again)
   * or 'retry' (switched off: another engine).
   */
  function throttle(m, r) {
    const tc = m.throttleCfg, t = now();
    m.rateLimited++; m.thr.okRun = 0;
    const text = String(r.json?.error?.message ?? r.text ?? r.raw ?? '').replace(/\s+/g, ' ').slice(0, 300);
    m.thr.events.push({ at: new Date(t).toISOString(), status: r.status, type: r.json?.error?.type ?? null, text, lanes: m.lanes });
    while (m.thr.events.length > tc.keepEvents) m.thr.events.shift();
    m.thr.since ??= t;
    if (t - m.thr.since >= tc.budgetMs) {
      const mins = Math.round((t - m.thr.since) / 60000);
      m.thr.since = null; m.thr.step = 0; m.thr.retryAt = 0;
      disable(m, `throttled for ${mins} min (last: ${text.slice(0, 120)})`, tc.cooldownMs);
      return 'retry';
    }
    if (m.account) learn(m.account, r); else setLanes(m, m.lanes - 1);
    const base = tc.backoffMs[Math.min(m.thr.step, tc.backoffMs.length - 1)];
    m.thr.step++;
    // a refusal that names its reset time is believed (plus a second and the jitter), shorter or longer than the backoff step
    const step = r.resetMs ? r.resetMs + 1000 : base;
    const wait = Math.max(1000, Math.round(step * (1 + (step === base ? random() * 2 - 1 : random()) * tc.jitter)));
    m.thr.retryAt = Math.min(Math.max(t + wait, limiters[m.upstream]?.pausedUntil ?? 0), m.thr.since + tc.budgetMs);
    log(`lanes: ${m.upstream} throttled (${r.status}${r.json?.error?.type ? ' ' + r.json.error.type : ''}: ${text.slice(0, 120)}); ${m.lanes} lanes, retry at ${new Date(m.thr.retryAt).toISOString()}`);
    save();
    return 'throttled';
  }
  /** When a throttled engine (still within its budget) may be asked again, or null. */
  const retryAt = (name) => { const m = states.get(name); return m?.enabled && m.throttleCfg && m.thr.since && now() - m.thr.since < m.throttleCfg.budgetMs ? m.thr.retryAt : null; };

  /** A canary on upstream `m` (background; never delivered): its pass or fail goes to the upstream's window of that kind. */
  async function runCanary(m, kind, { probe = false } = {}) {
    const pick = canaries.filter((c) => (c.kind ?? 'default') === kind);
    const list = pick.length ? pick : canaries;
    if (!list.length) return null;
    const c = list[Math.floor(random() * list.length)];
    const ck = c.kind ?? 'default';
    const req = { trusted: true, method: 'POST', url: `/u/${m.upstream}/v1/chat/completions`, headers: { 'content-type': 'application/json', 'x-pworker-purpose': 'pworker:canary', 'x-pworker-priority': 'low', 'x-client-name': 'pworker-lanes' } };
    const r = await attempt(req, m, '/v1/chat/completions', { model: 'canary', messages: c.messages, temperature: 0 }, new AbortController());
    if (r.localCap) return null;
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
  /** After a live answer: a canary every `canaries.every` answers. */
  const answered = (m, kind) => { if (canaries.length && ++m.sinceCanary >= cfg.canaries.every) { m.sinceCanary = 0; runCanary(m, kind).catch(() => {}); } };

  /** The test of a disabled upstream past its cool-down: canaries (or one health prompt); pass -> enabled at one lane. */
  async function probe(m) {
    if (!m || m.probing) return;
    m.probing = true;
    try {
      let passed = 0, n = 0;
      const kinds = Object.keys(m.quality).filter((k) => canaries.some((c) => (c.kind ?? 'default') === k));
      if (canaries.length) {
        for (let i = 0; i < cfg.canaries.probe; i++) { n++; if (await runCanary(m, kinds.length ? kinds[i % kinds.length] : (canaries[0].kind ?? 'default'), { probe: true })) passed++; }
      } else {
        n = 1;
        const req = { trusted: true, method: 'POST', url: `/u/${m.upstream}/v1/chat/completions`, headers: { 'content-type': 'application/json', 'x-pworker-purpose': 'pworker:health', 'x-pworker-priority': 'low' } };
        const r = await attempt(req, m, '/v1/chat/completions', { model: 'health', messages: [{ role: 'user', content: 'Reply with the single word OK.' }], temperature: 0 }, new AbortController());
        if (r.status === 200 && /\bok\b/i.test(r.text)) passed = 1;
      }
      if (upstreams[m.upstream]?.dailyCapUntil > now()) return;
      if (passed / n >= cfg.canaries.minAccuracy) { m.canary = {}; enable(m, `passed ${passed} of ${n} test requests after its cool-down`); }
      else { m.cooldownMs = Math.min(m.cooldownMs * 2, cfg.health.maxCooldownMs); disable(m, `${String(m.reason ?? 'disabled').replace(/; test after cool-down.*$/, '')}; test after cool-down passed ${passed} of ${n}`, m.cooldownMs); }
    } finally { m.probing = false; }
  }
  async function tick() { for (const m of states.values()) if (!m.removed && !m.enabled && now() >= m.disabledUntil) await probe(m).catch((e) => log(`lanes: probe of ${m.upstream} failed: ${e.message}`)); }
  let timer = null;
  if (timers) { timer = setInterval(() => { tick(); }, cfg.health.probeEveryMs); timer.unref?.(); }

  function status() {
    return { members: [...states.values()].map((m) => ({ upstream: m.upstream, enabled: m.enabled, reason: m.reason, disabled_until: m.enabled ? null : m.disabledUntil === Infinity ? 'configuration' : new Date(m.disabledUntil).toISOString(),
      paused_until: limiters[m.upstream]?.pausedUntil > now() ? new Date(limiters[m.upstream].pausedUntil).toISOString() : null,
      throttled: m.thr.since ? { since: new Date(m.thr.since).toISOString(), retry_at: m.thr.retryAt ? new Date(m.thr.retryAt).toISOString() : null, events: m.thr.events.filter((e) => Date.parse(e.at) >= m.thr.since).length } : null,
      throttle_events: m.thr.events.slice(-5), rate: m.account ? { account: m.account.key, per_minute: m.account.perMinute, sent_last_minute: m.account.sent.filter((x) => x >= now() - 60_000).length, learned: m.account.learned.slice(-3) } : null,
      items_per_request: m.requests ? +(m.items / m.requests).toFixed(2) : null, limited: limited(m), until: m.until != null ? new Date(m.until).toISOString() : null, daily_cap: m.dailyCap, today: m.dailyCap ? dayOf(m) : null,
      ...(m.removed ? { removed: true } : {}), lanes: m.lanes, max_lanes: m.max, ceiling: m.ceiling, active: m.active, served: m.served, failed: m.failed, rate_limited: m.rateLimited, timeouts: m.timeouts, quality: m.quality,
      canary: Object.fromEntries(Object.entries(m.canary).map(([k, w]) => [k, { n: w.length, accuracy: w.length ? +(w.reduce((s, x) => s + x, 0) / w.length).toFixed(2) : null }])) })),
    lanes_enabled: [...states.values()].filter((m) => m.enabled).reduce((s, m) => s + m.lanes, 0), canaries: canaries.length };
  }
  const close = () => { if (timer) clearInterval(timer); if (moveTimer) clearTimeout(moveTimer); };
  /** An engine a pool may send to now: enabled, and its queue not paused by a rate limit another client met. */
  // (an engine with `throttle` stays usable while its queue is paused by a refusal: the request waits in its queue for the
  // retry time instead of moving to a later engine; later engines serve only when it really failed or was switched off)
  // A short hold (under `SPILL_AFTER_MS`) is waited out in the engine's queue; an account held longer (a named reset of
  // minutes) or a queue paused longer makes the engine unusable for new requests, so they go to the next members.
  const heldLong = (m) => (m.account?.hold ?? 0) > now() + SPILL_AFTER_MS || (limiters[m.upstream]?.pausedUntil ?? 0) > now() + SPILL_AFTER_MS;
  const usable = (m) => !m.removed && m.enabled && !limited(m) && !heldLong(m) && (!!m.throttleCfg || !(limiters[m.upstream]?.pausedUntil > now()));
  return { get, usable, limited, attempt, book, answered, runCanary, probe: (u) => probe(get(u)), tick, status, close, qualityOf, formatOf, get cfg() { return cfg; },
    paused: (u) => limiters[u]?.pausedUntil > now(), retryAt, rebalance, reconfigure, has: (u) => states.has(u), queuedCount: () => queued.size };
}

/**
 * A pool over the lane registry. `config`: {members, mode, arbiter, fallback, bars, answerFormats, agreeKeys, unit, maxTries, onSplit};
 * `forward` and `respond` are the core's; `upstreams` its upstream map.
 */
export function createPool({ name, config, lanes, upstreams, forward, respond, dataDir = null, log = () => {}, now = Date.now, onAllDown = null }) {
  // `tiers: [{mode, members}, ...]`: the members of tier 1 share the work by their tier's mode (e.g. spread); a later tier serves
  // only when every member of the tiers before it failed or is off. `members` is then the tiers' members in order.
  // The settings are replaced in place by a hot reload (update): requests in progress read them at each decision, so a request
  // that is still choosing a member sees the new members and order at its next choice.
  let tiers, members, mode, maxTries;
  function settle(spec) {
    config = spec;
    tiers = Array.isArray(config.tiers) ? config.tiers.map((t) => ({ mode: t.mode ?? 'first', members: (t.members || []).map((m) => (typeof m === 'string' ? m : m.upstream)) })) : null;
    members = (tiers ? config.tiers.flatMap((t) => t.members || []) : config.members || []).map((m) => (typeof m === 'string' ? { upstream: m } : m)).filter((m) => {
      if (!upstreams[m.upstream]) { log(`pool ${name}: member ${m.upstream} is not a configured upstream; left out`); return false; }
      if (upstreams[m.upstream].kind === 'pool') { log(`pool ${name}: member ${m.upstream} is a pool; left out`); return false; }
      return true;
    });
    for (const m of members) lanes.get(m.upstream);
    mode = config.mode ?? 'spread';
    maxTries = config.maxTries ?? 3;
  }
  settle(config);
  const isMember = (u) => members.some((m) => m.upstream === u);
  const barOf = (kind) => config.bars?.[kind] ?? null;
  const keyOf = (kind) => config.agreeKeys?.[kind] ?? lanes.cfg.agreeKeys?.[kind] ?? null;
  const unitOf = (kind) => (typeof config.unit === 'object' ? config.unit?.[kind] : config.unit) ?? 'answer';

  const latency = (lanes.latency ??= new Map()); // upstream -> moving mean of its answer time (ms), shared by the pools
  const noteLatency = (u, ms) => { if (!(ms > 0)) return; const m = latency.get(u); latency.set(u, m == null ? ms : m * 0.8 + ms * 0.2); };
  /** The members that may serve `kind`, best first. */
  function candidates(kind, exclude) {
    const bar = barOf(kind);
    const ok = members.map((m) => ({ c: m, s: lanes.get(m.upstream) })).filter(({ c, s }) => lanes.usable(s) && !exclude.has(c.upstream) && (bar == null || lanes.qualityOf(s, kind, c.quality) >= bar));
    if (tiers) return tiers.flatMap((t) => order(ok.filter((x) => t.members.includes(x.c.upstream)), t.mode, kind, t.members.length));
    return order(ok, mode, kind);
  }
  function order(ok, mode, kind, tierSize = null) {
    // first and confirm keep the order, but with `spill` (default on) a member whose lanes are all busy yields to the next one
    // with a free lane, so every engine of the pool works at once; all full: the order as configured
    // `spillMembers: n` limits the spill (and overflow) to the first n members of the list: the later ones (late, capped
    // fallbacks) serve only when the first n failed or are down, never because they are busy
    const spillN = tierSize ?? config.spillMembers ?? members.length;
    const inSpill = (x) => (tierSize != null ? true : members.indexOf(x.c) < spillN);
    if ((mode === 'first' || mode === 'confirm') && config.spill === false) return ok;
    // all busy: the member whose queue clears first (requests in it per lane times its mean answer time), so a fast engine
    // takes more of the work than a slow one instead of the work queueing on the first of the list
    const busy = (x) => x.s.active + (x.s.incoming ?? 0);
    const waitOf = (x) => ((busy(x) + 1) / Math.max(1, x.s.lanes)) * (latency.get(x.c.upstream) ?? 30_000);
    if (mode === 'first' || mode === 'confirm') return ok.map((x, i) => ({ ...x, full: inSpill(x) && busy(x) >= x.s.lanes ? 1 : 0, wait: waitOf(x), late: inSpill(x) ? 0 : 1, i })).sort((a, b) => a.late - b.late || a.full - b.full || (a.full ? a.wait - b.wait : 0) || a.i - b.i);
    // overflow: the members in their order, the first one with a free lane; all full: the one whose queue clears first
    if (mode === 'overflow') return ok.map((x, i) => ({ ...x, full: busy(x) >= x.s.lanes ? 1 : 0, wait: waitOf(x), late: inSpill(x) ? 0 : 1, i })).sort((a, b) => a.late - b.late || a.full - b.full || (a.full ? a.wait - b.wait : 0) || a.i - b.i);
    return ok.map((x, i) => ({ ...x, load: busy(x) / x.s.lanes, i })).sort((a, b) => a.load - b.load || lanes.qualityOf(b.s, kind, b.c.quality) - lanes.qualityOf(a.s, kind, a.c.quality) || a.i - b.i);
  }

  const pause = (ms, abort) => new Promise((r) => { const t = setTimeout(r, ms); abort.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
  /** The earliest retry time of a throttled member (not switched off, within its budget), or null. */
  const throttledUntil = () => { const ts = members.map((m) => lanes.retryAt?.(m.upstream)).filter((x) => x); return ts.length ? Math.min(...ts) : null; };
  /**
   * Where a request queued at member `from` may move now (see the lanes' rebalance), or null. A stuck member (off, held,
   * throttled long): the best other usable member, as for a new request. A busy member: only a member with a free lane that the
   * pool would also give work for being busy (the same tier; within `spillMembers`; never with `spill: false` in modes first
   * and confirm), so priorities between members and late fallbacks are kept.
   */
  function moveTarget(from, kind, exclude, stuck) {
    const list = candidates(kind, exclude).filter((x) => x.c.upstream !== from);
    if (stuck) return list[0]?.s ?? null;
    if (!tiers && (mode === 'first' || mode === 'confirm') && config.spill === false) return null;
    const tierOf = (u) => (tiers ? tiers.findIndex((t) => t.members.includes(u)) : 0);
    const spillN = config.spillMembers ?? members.length;
    const ok = list.filter((x) => x.s.active + (x.s.incoming ?? 0) < x.s.lanes && (tiers ? tierOf(x.c.upstream) === tierOf(from) : mode === 'spread' || members.indexOf(x.c) < spillN));
    return ok[0]?.s ?? null;
  }
  /** One answer from the members for `kind`; -> {r, upstream} or {error}. */
  async function one(req, path, body, kind, abort, exclude, only = null) {
    const tried = [];
    let next = null;
    for (let t = 0; t < maxTries; t++) {
      // a request moved out of a member's queue goes to the member its lane was reserved at, when that one is still usable
      const pick = only ? (exclude.has(only) || !lanes.usable(lanes.get(only)) ? null : { c: { upstream: only }, s: lanes.get(only) }) : (next && !exclude.has(next) && candidates(kind, exclude).find((x) => x.c.upstream === next)) || candidates(kind, exclude)[0];
      next = null;
      if (!pick) break;
      exclude.add(pick.c.upstream); tried.push(pick.c.upstream);
      // with another member left, a request does not wait out a long hold of this one's account: it moves on
      const others = !only && candidates(kind, new Set([...exclude])).length > 0;
      const move = only ? null : Object.assign((stuck) => moveTarget(pick.c.upstream, kind, exclude, stuck), { left: () => !isMember(pick.c.upstream) });
      let r = await lanes.attempt(req, pick.s, path, body, abort, pick.c.model ?? null, others, move);
      if (abort.signal.aborted) return { aborted: true };
      if (r.held) continue;
      // taken out of the member's queue before it started: it goes on to another member (a move is not a failed try)
      if (r.moved) { next = r.to; t--; continue; }
      let b = lanes.book(pick.s, r, kind, config.answerFormats ?? {});
      // a throttled engine: the same request waits for the engine's next retry time and asks it again, until it answers, fails
      // otherwise, or is switched off past its throttle budget
      while (b === 'throttled') {
        if (others && (lanes.retryAt(pick.c.upstream) ?? 0) > now() + SPILL_AFTER_MS) break;
        await pause(Math.max(1000, (lanes.retryAt(pick.c.upstream) ?? now()) - now()), abort);
        if (abort.signal.aborted) return { aborted: true };
        r = await lanes.attempt(req, pick.s, path, body, abort, pick.c.model ?? null, false, move);
        if (abort.signal.aborted) return { aborted: true };
        if (r.moved) break;
        b = lanes.book(pick.s, r, kind, config.answerFormats ?? {});
      }
      if (r.moved) { next = r.to; t--; continue; }
      if (b === 'ok') { lanes.answered(pick.s, kind); noteLatency(pick.c.upstream, r.ms); return { r, upstream: pick.c.upstream, tried }; }
      if (b === 'final') return { r, upstream: pick.c.upstream, tried };
      if (only) break;
    }
    return { error: tried.length ? `no member answered well (tried ${tried.join(', ')})` : `no member of ${name} is enabled and above the bar for task kind "${kind}"`, tried, down: !tried.length };
  }

  const reply = (res, client, r, headers) => {
    if (r.status === 200 && client.stream) {
      const id = r.json?.id ?? 'chatcmpl-pool-' + randomUUID().slice(0, 12), created = Math.floor(now() / 1000), model = r.json?.model ?? name;
      const ev = (o) => `data: ${JSON.stringify(o)}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', ...headers });
      res.write(ev({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: r.text }, finish_reason: null }] }));
      res.write(ev({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...(r.json?.usage ? { usage: r.json.usage } : {}) }));
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(r.status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(r.raw || JSON.stringify(r.json ?? {}));
  };
  /** An answer with another text (a line-merged consensus): the first answer's envelope, the merged content. */
  const withText = (r, text) => { const json = { ...(r.json ?? {}), choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }; return { ...r, json, text, raw: JSON.stringify(json) }; };

  const record = (rec) => {
    if (!dataDir) return;
    try { mkdirSync(dataDir, { recursive: true }); appendFileSync(join(dataDir, `consensus-${new Date(now()).toISOString().slice(0, 10)}.jsonl`), JSON.stringify(rec) + '\n'); } catch { /* the record never breaks a request */ }
  };
  const clip = (s) => (String(s ?? '').length > 4000 ? String(s).slice(0, 4000) + '…' : String(s ?? ''));

  /** Consensus of two members, the arbiter deciding a split; -> {r, upstream, outcome} or {error}. */
  async function consensus(req, path, body, kind, abort, n = 2) {
    const exclude = new Set();
    const keySpec = keyOf(kind), unit = unitOf(kind);
    const first = (await Promise.all(Array.from({ length: n }, () => one(req, path, body, kind, abort, exclude)))).filter((o) => o.r?.status === 200);
    if (abort.signal.aborted) return { aborted: true };
    const rec = { t: new Date(now()).toISOString(), pool: name, purpose: req.headers['x-pworker-purpose'] ?? null, job: req.headers['x-pworker-job'] ?? null, kind, unit,
      prompt_sha: createHash('sha256').update(JSON.stringify(body.messages ?? body)).digest('hex').slice(0, 16), answers: first.map((o) => ({ upstream: o.upstream, ms: o.r.ms, text: clip(o.r.text) })) };
    const arbiterOf = async () => {
      if (config.arbiter) { const a = await one(req, path, body, kind, abort, new Set(), config.arbiter); return a.r?.status === 200 ? a : null; }
      const a = await one(req, path, body, kind, abort, exclude); return a.r?.status === 200 ? a : null;
    };
    if (first.length < 2) {
      // one engine answered: the arbiter is the second opinion
      const a = first.length === 1 ? await arbiterOf() : null;
      if (abort.signal.aborted) return { aborted: true };
      if (!first.length) { record({ ...rec, outcome: 'unavailable' }); return { error: 'no member answered' }; }
      if (!a) { record({ ...rec, outcome: 'single' }); return { r: first[0].r, upstream: first[0].upstream, outcome: 'single' }; }
      rec.arbiter = { upstream: a.upstream, ms: a.r.ms, text: clip(a.r.text) };
      first.push(a);
      if (agreementKey(first[0].r.text, keySpec) === agreementKey(a.r.text, keySpec)) { record({ ...rec, outcome: 'agree-with-arbiter' }); return { r: first[0].r, upstream: `${first[0].upstream},${a.upstream}`, outcome: 'agree' }; }
      record({ ...rec, outcome: 'arbiter' }); return { r: a.r, upstream: a.upstream, outcome: 'arbiter' };
    }
    if (unit === 'item') {
      const [va, vb] = first.slice(0, 2).map((o) => itemVerdicts(o.r.text, keySpec));
      const ids = [...new Set([...va.keys(), ...vb.keys()])];
      const split = ids.filter((id) => va.get(id) !== vb.get(id));
      rec.items = ids.length; rec.split_items = split.length;
      if (ids.length && !split.length) { record({ ...rec, outcome: 'agree' }); return { r: first[0].r, upstream: first.map((o) => o.upstream).join(','), outcome: 'agree' }; }
      if (ids.length) {
        const a = await arbiterOf();
        if (abort.signal.aborted) return { aborted: true };
        if (!a && config.onSplit === 'mark') {
          // no arbiter: agreed items as answered; each split item gets the lines of the engine that gave `splitVerdict`
          // (default "wrong": a split is never accepted), and the header names the split items
          const want = String(config.splitVerdict ?? 'wrong').toLowerCase();
          const [la, lb] = [first[0], first[1]].map((o) => itemLines(o.r.text));
          const merged = ids.map((id) => {
            const src = !split.includes(id) ? (la.has(id) ? la : lb) : vb.get(id) === want && lb.has(id) ? lb : va.get(id) === want && la.has(id) ? la : la.has(id) ? la : lb;
            return (src.get(id) ?? []).join('\n');
          }).filter(Boolean).join('\n');
          record({ ...rec, outcome: 'split-marked', split_ids: split });
          return { r: withText(first[0].r, merged), upstream: first.map((o) => o.upstream).join(','), outcome: 'split', splitItems: split };
        }
        if (!a) { record({ ...rec, outcome: 'split' }); return { split: true, answers: first }; }
        rec.arbiter = { upstream: a.upstream, ms: a.r.ms, text: clip(a.r.text) };
        const vc = itemVerdicts(a.r.text, keySpec);
        const [la, lb, lc] = [first[0], first[1], a].map((o) => itemLines(o.r.text));
        const used = new Set(), chosen = {};
        const merged = ids.map((id) => {
          // agreed items keep the first engine's lines; a split item takes the lines of the engine the arbiter sided with,
          // else the arbiter's own lines
          const pick = !split.includes(id) ? 0 : vc.get(id) === va.get(id) && la.has(id) ? 0 : vc.get(id) === vb.get(id) && lb.has(id) ? 1 : 2;
          const src = [la, lb, lc][pick].has(id) ? [la, lb, lc][pick] : la.has(id) ? la : lb.has(id) ? lb : lc;
          const who = src === la ? first[0].upstream : src === lb ? first[1].upstream : a.upstream;
          used.add(who); if (split.includes(id)) chosen[id] = who;
          return (src.get(id) ?? []).join('\n');
        }).filter(Boolean).join('\n');
        record({ ...rec, outcome: 'arbiter-items', chosen });
        return { r: withText(first[0].r, merged), upstream: [...used].join(','), outcome: 'arbiter' };
      }
    }
    if (unit === 'line') {
      const [la, lb] = first.slice(0, 2).map((o) => linesOf(o.r.text));
      if (la.length === lb.length) {
        const diff = la.map((l, i) => normLine(l) !== normLine(lb[i]));
        if (!diff.some(Boolean)) { record({ ...rec, outcome: 'agree' }); return { r: first[0].r, upstream: first.map((o) => o.upstream).join(','), outcome: 'agree' }; }
        const a = await arbiterOf();
        if (abort.signal.aborted) return { aborted: true };
        if (!a) { record({ ...rec, outcome: 'split', differing_lines: diff.filter(Boolean).length }); return { split: true, answers: first }; }
        rec.arbiter = { upstream: a.upstream, ms: a.r.ms, text: clip(a.r.text) };
        const lc = linesOf(a.r.text);
        if (lc.length !== la.length) { record({ ...rec, outcome: 'arbiter', differing_lines: diff.filter(Boolean).length }); return { r: a.r, upstream: a.upstream, outcome: 'arbiter' }; }
        const merged = la.map((l, i) => (diff[i] ? lc[i] : l)).join('\n');
        record({ ...rec, outcome: 'arbiter-lines', differing_lines: diff.filter(Boolean).length });
        return { r: withText(first[0].r, merged), upstream: [...first.map((o) => o.upstream), a.upstream].join(','), outcome: 'arbiter' };
      }
    }
    const ka = agreementKey(first[0].r.text, keySpec), kb = agreementKey(first[1].r.text, keySpec);
    if (ka === kb) { record({ ...rec, outcome: 'agree' }); return { r: first[0].r, upstream: first.map((o) => o.upstream).join(','), outcome: 'agree' }; }
    const a = await arbiterOf();
    if (abort.signal.aborted) return { aborted: true };
    if (!a) { record({ ...rec, outcome: 'split' }); return { split: true, answers: first }; }
    rec.arbiter = { upstream: a.upstream, ms: a.r.ms, text: clip(a.r.text) };
    const kc = agreementKey(a.r.text, keySpec);
    const win = kc === ka ? first[0] : kc === kb ? first[1] : a;
    record({ ...rec, outcome: 'arbiter', chosen: win.upstream });
    return { r: win.r, upstream: win === a ? a.upstream : `${win.upstream},${a.upstream}`, outcome: 'arbiter' };
  }

  /**
   * mode confirm (a judge): the first available member judges; the items it accepts (`acceptVerdict`, default "ok") go to the
   * next available member to confirm; an item is accepted only when both accept. An item the second rejects, or does not
   * answer, is not accepted (header x-pworker-split-items). With one engine left, its answer alone (outcome single).
   */
  async function confirm(req, path, body, kind, abort) {
    const exclude = new Set(), keySpec = keyOf(kind), okV = String(config.acceptVerdict ?? 'ok').toLowerCase();
    const a = await one(req, path, body, kind, abort, exclude);
    if (abort.signal.aborted) return { aborted: true };
    if (!a.r || a.r.status !== 200) return { error: a.error ?? 'no member answered', down: a.down };
    const rec = { t: new Date(now()).toISOString(), pool: name, purpose: req.headers['x-pworker-purpose'] ?? null, job: req.headers['x-pworker-job'] ?? null, kind, mode: 'confirm',
      prompt_sha: createHash('sha256').update(JSON.stringify(body.messages ?? body)).digest('hex').slice(0, 16), answers: [{ upstream: a.upstream, ms: a.r.ms, text: clip(a.r.text) }] };
    const va = itemVerdicts(a.r.text, keySpec);
    const accepted = [...va].filter(([, v]) => v === okV).map(([id]) => id);
    if (!accepted.length) { record({ ...rec, outcome: 'first-rejects', items: va.size }); return { r: a.r, upstream: a.upstream, outcome: 'first-rejects' }; }
    const b = await one(req, path, body, kind, abort, exclude);
    if (abort.signal.aborted) return { aborted: true };
    if (!b.r || b.r.status !== 200) { record({ ...rec, outcome: 'single', items: va.size }); return { r: a.r, upstream: a.upstream, outcome: 'single' }; }
    rec.answers.push({ upstream: b.upstream, ms: b.r.ms, text: clip(b.r.text) });
    const vb = itemVerdicts(b.r.text, keySpec);
    const la = itemLines(a.r.text), lb = itemLines(b.r.text);
    const ids = [...va.keys()], split = accepted.filter((id) => vb.get(id) !== okV);
    // a split item: the second engine's lines when it answered it (its rejection), else the first's (listed in the header)
    const merged = ids.map((id) => ((split.includes(id) && lb.has(id) ? lb : la).get(id) ?? []).join('\n')).filter(Boolean).join('\n');
    record({ ...rec, outcome: split.length ? 'confirm-split' : 'confirmed', items: ids.length, accepted_first: accepted.length, split_ids: split });
    return { r: withText(a.r, merged), upstream: `${a.upstream},${b.upstream}`, outcome: split.length ? 'split' : 'confirmed', splitItems: split };
  }

  /** Why every member is out: each member with its state (off and why, or the failures of this request). */
  const downWhy = (error) => members.map((m) => { const st = lanes.get(m.upstream); const p = limiters_paused(m.upstream);
    const lim = lanes.limited?.(st);
    return `${m.upstream} ${!st.enabled ? `off (${st.reason ?? 'disabled'})` : lim ? `not used (${lim})` : p ? 'paused after a rate limit' : 'failed'}`; }).join('; ') + (error ? ` [${error}]` : '');
  const limiters_paused = (u) => lanes.paused?.(u) ?? false;
  /**
   * `onAllDown: "fail"`: when every member is down or failed after the retry rounds, the request ends at once with 503
   * all_engines_down (no fallback to the URL's upstream) and the job it belongs to (x-pworker-job) fails at once, with the reason,
   * so `pworker job wait` returns. -> true when it answered.
   */
  function failDown(req, res, error, base) {
    if (config.onAllDown !== 'fail') return false;
    const why = `all engines down: ${name}: ${downWhy(error)}`;
    const job = req.headers['x-pworker-job'];
    if (job && onAllDown) { try { onAllDown(String(job), why); } catch { /* the answer still goes out */ } }
    log(`pool ${name}: ${why}`);
    respond(res, 503, { error: { type: 'all_engines_down', message: why } }, base);
    return true;
  }

  /** Plain upstreams after the members (the pool's `fallback`, then `ctx.lastResort`): the request goes there as it came. */
  async function fallBack(req, res, path, rawBody, ctx, why) {
    const chain = [...(config.fallback || []), ...(ctx.lastResort ? [ctx.lastResort] : [])].filter((u, i, a) => upstreams[u] && a.indexOf(u) === i);
    if (!chain.length) return false;
    const next = chain[0], rest = chain.slice(1);
    // a fallback that fails goes on to the next one through the core's own request fallback
    const headers = { ...req.headers, ...(rest.length ? { 'x-pworker-fallback-to': rest[0] } : {}) };
    log(`pool ${name}: ${why}; to ${next}`);
    await forward({ ...req, headers }, res, upstreams[next], path, rawBody, { ...ctx, routed: true, lastResort: null, fallback: { from: name, model: null, reason: why, kind: 'pool' } });
    return true;
  }

  async function serve(req, res, path, rawBody, ctx = {}) {
    let body;
    try { body = JSON.parse(Buffer.from(rawBody).toString('utf8')); } catch { return respond(res, 400, { error: { type: 'invalid_request', message: 'the body is not JSON' } }); }
    const kind = String(req.headers['x-pworker-task-kind'] || config.taskKind || 'default').slice(0, 60);
    const agree = Math.min(3, Math.max(1, Number(req.headers['x-pworker-agree']) || 1));
    const abort = ctx.abort || new AbortController();
    if (!ctx.abort) res.on?.('close', () => { if (!res.writableEnded) abort.abort(); });
    const base = { 'x-pworker-pool': name };
    // queue, don't fail: when every member is down (disabled, paused by a rate limit or out of quota) the request waits for
    // one to come back, up to `waitWhenDownMs` (default 0: no wait); a round in which every member failed is tried again after
    // `retryPauseMs` (default 15 s), up to `rounds` rounds (default 1). Only then the fallback chain.
    const waitMax = config.waitWhenDownMs ?? 0, pauseMs = config.retryPauseMs ?? 15_000, rounds = config.rounds ?? 1;
    let t0 = now();
    const again = async (o, round) => {
      if (abort.signal.aborted) return false;
      // a member that is only throttled (within its budget) is not down: wait for its retry time, count no round
      const thr = !o.r ? throttledUntil() : null;
      if (thr) { o.down = true; t0 = now(); await pause(Math.max(1000, thr - now()), abort); return !abort.signal.aborted; }
      const down = o.down || (!o.r && !members.some((m) => lanes.usable(lanes.get(m.upstream))));
      if (down ? now() - t0 >= waitMax : round + 1 >= rounds) return false;
      if (down && !waitingLogged) { waitingLogged = true; log(`pool ${name}: every member is down; the request waits (up to ${Math.round(waitMax / 60000)} min)`); }
      await new Promise((r) => { const t = setTimeout(r, down ? Math.min(pauseMs, 5000) : pauseMs); abort.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
      return !abort.signal.aborted;
    };
    let waitingLogged = false;
    if (mode === 'confirm') {
      let o, round = 0;
      for (;;) { o = await confirm(req, path, body, kind, abort); if (o.aborted || o.r || !(await again(o, round))) break; if (!o.down) round++; }
      if (abort.signal.aborted) return;
      if (o.aborted) return;
      if (o.r) return reply(res, body, o.r, { ...base, 'x-pworker-pool-member': o.upstream, 'x-pworker-upstream': o.upstream, 'x-pworker-consensus': o.outcome, ...(o.splitItems?.length ? { 'x-pworker-split-items': o.splitItems.join(',') } : {}) });
      if (failDown(req, res, o.error, base)) return;
      if (await fallBack(req, res, path, rawBody, ctx, o.error)) return;
      return respond(res, 503, { error: { type: 'pool_unavailable', message: `${name}: ${o.error}` } }, base);
    }
    if (mode === 'consensus' || agree > 1) {
      let o, round = 0;
      for (;;) { o = await consensus(req, path, body, kind, abort, mode === 'consensus' ? Math.max(2, agree) : agree); if (o.aborted || o.r || o.split || !(await again(o, round))) break; if (!o.down) round++; }
      if (abort.signal.aborted) return;
      if (o.aborted) return;
      if (o.r) return reply(res, body, o.r, { ...base, 'x-pworker-pool-member': o.upstream, 'x-pworker-upstream': o.upstream, 'x-pworker-consensus': o.outcome, ...(o.splitItems ? { 'x-pworker-split-items': o.splitItems.join(',') } : {}) });
      if (o.split && config.onSplit === 'first') return reply(res, body, o.answers[0].r, { ...base, 'x-pworker-pool-member': o.answers[0].upstream, 'x-pworker-upstream': o.answers[0].upstream, 'x-pworker-consensus': 'split' });
      if (o.split) return respond(res, 409, { error: { type: 'agreement_split', message: `${name}: the engines did not agree and no arbiter answered (${o.answers.map((x) => x.upstream).join(', ')})` } }, { ...base, 'x-pworker-consensus': 'split' });
      if (failDown(req, res, o.error, base)) return;
      if (await fallBack(req, res, path, rawBody, ctx, o.error)) return;
      return respond(res, 503, { error: { type: 'pool_unavailable', message: `${name}: ${o.error}` } }, base);
    }
    let o, round = 0;
    for (;;) { o = await one(req, path, body, kind, abort, new Set()); if (o.aborted || o.r || !(await again(o, round))) break; if (!o.down) round++; }
    if (o.aborted || abort.signal.aborted) return;
    if (o.r) return reply(res, body, o.r, { ...base, 'x-pworker-pool-member': o.upstream, 'x-pworker-upstream': o.upstream });
    if (failDown(req, res, o.error, base)) return;
    if (await fallBack(req, res, path, rawBody, ctx, o.error)) return;
    return respond(res, 503, { error: { type: 'pool_unavailable', message: `${name}: ${o.error}` } }, base);
  }

  function status() {
    return { name, mode, arbiter: config.arbiter ?? null, fallback: config.fallback ?? [], bars: config.bars ?? {}, members: members.map((m) => m.upstream),
      lanes_enabled: members.map((m) => lanes.get(m.upstream)).filter((s) => s.enabled && !s.removed).reduce((s, m) => s + m.lanes, 0) };
  }
  return { serve, status, get members() { return members.map((m) => m.upstream); }, get config() { return config; }, update: settle };
}

/** The pool spec of a route: a pool name (an upstream of kind pool) or an inline spec; `routes` maps purpose patterns to either. */
export function routeFor(routes, purpose) {
  if (!routes || !purpose) return null;
  for (const [pattern, spec] of Object.entries(routes)) {
    if (pattern.startsWith('_')) continue;
    if (pattern.endsWith('*') ? purpose.startsWith(pattern.slice(0, -1)) : purpose === pattern) return { pattern, spec };
  }
  return null;
}
