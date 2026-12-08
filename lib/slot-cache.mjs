// Prompt-cache-aware slot scheduling for a llama.cpp upstream (providers.<name>.slotCache). A llama.cpp server keeps, per slot, the
// KV cache of the last prompt it processed; a request whose prompt starts like that slot's last prompt skips the shared part. Requests
// that the server places itself land on any idle slot, and families of different prompts evict one another. With slotCache enabled, the
// proxy (the only client of the server) places every chat request on a slot itself:
//
//   - the slot view: per slot, whether a request of this proxy runs on it and the prompt it last processed, kept by the proxy as the
//     prefix hashes of the prompt (see below); the server's /slots is polled every `pollMs` to check it: a slot processing a task the
//     proxy did not send is `foreign` (never chosen while it lasts, its cache record dropped), and a slot whose cache is empty (a server
//     restart) loses its record;
//   - the prefix of a request: its prompt text (chat messages: role and text of each, in order; a completion: its prompt) cut into
//     blocks of `blockChars`; block i is named by a hash of everything up to its end, so two prompts share their first k blocks exactly
//     when their first k block hashes are equal. Its family is the hash of its first `familyChars` characters, or of the client header
//     `x-pworker-prefix` when it sends one (an explicit family name);
//   - placement, when the limiter may start a request: among the queued requests it may start (the head's base priority and, with fair
//     sharing, the head's purpose; at most `candidates` of them in priority order), the request and the idle slot with the longest
//     shared prefix (at least `minMatchBlocks` blocks) go first. A request that waited more than `maxBypassMs` longer than the head is
//     never passed over again: then the oldest goes, on its best slot. Without a match, the head goes to a slot chosen by the families'
//     shares: each family's share of the slots follows its demand (requests running and queued); the slot taken is, in order, an empty
//     slot, a slot of a family holding more slots than its share (least recently used first), a slot of a family with no demand now,
//     then the least recently used idle slot. The request is sent with `id_slot` of that idle slot and `cache_prompt: true`, so it never
//     waits behind another request inside the server; when no slot is idle in the view, it goes without id_slot;
//   - measures: the server's timings of each answer (prompt_n: prompt tokens computed, cache_n: reused from the cache, prompt_ms) per
//     family and purpose, split by whether placement was on, for `pworker status` and the comparison of on and off.
//
// The defaults keep everything as before: `enabled: false` (only the measures are taken). It can be switched at runtime
// (POST /v1/control/slot-cache {upstream, enabled}).
import { createHash } from 'node:crypto';
import { httpFetch } from './http-fetch.mjs';

export const SLOT_CACHE_DEFAULTS = Object.freeze({ enabled: false, slots: null, pollMs: 2000, blockChars: 256, maxChars: 131072, familyChars: 1024, maxBypassMs: 15000, minMatchBlocks: 2, candidates: 64, windowMinutes: 30 });

const h16 = (s) => createHash('sha1').update(s).digest('hex').slice(0, 16);

/** The prompt text of a request body: chat messages (role and text of each, in order) or a completion prompt; null otherwise. */
export function promptText(body) {
  if (!body || typeof body !== 'object') return null;
  if (Array.isArray(body.messages)) {
    let out = '';
    for (const m of body.messages) {
      const c = m?.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (typeof p === 'string' ? p : p?.type === 'text' ? p.text ?? '' : `[${p?.type ?? 'part'}]`)).join('') : c == null ? '' : JSON.stringify(c);
      out += `<${m?.role ?? 'user'}>\n${text}\n`;
    }
    return out;
  }
  if (typeof body.prompt === 'string') return body.prompt;
  return null;
}

/** The block hashes of a text: block i names everything up to the end of block i (only whole blocks; at most maxChars characters). */
export function prefixBlocks(text, blockChars = SLOT_CACHE_DEFAULTS.blockChars, maxChars = SLOT_CACHE_DEFAULTS.maxChars) {
  const out = [];
  const end = Math.min(text.length, maxChars);
  let prev = '';
  for (let i = 0; i + blockChars <= end; i += blockChars) { prev = h16(prev + text.slice(i, i + blockChars)); out.push(prev); }
  return out;
}

/** The blocks two prefixes share from their start. */
export function sharedBlocks(a, b) {
  if (!a?.length || !b?.length) return 0;
  // block hashes chain: block k equal means every block before it is equal too, so the shared length is found by bisection
  let lo = 0, hi = Math.min(a.length, b.length);
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (a[mid - 1] === b[mid - 1]) lo = mid; else hi = mid - 1; }
  return lo;
}

/** The prefix of a request: {blocks, family, chars}, or null when it has no prompt text. */
export function prefixOf(body, { header = null, options = SLOT_CACHE_DEFAULTS } = {}) {
  const text = promptText(body);
  if (text == null) return null;
  const family = header ? `h:${h16(String(header)).slice(0, 10)}` : h16(text.slice(0, options.familyChars)).slice(0, 10);
  return { blocks: prefixBlocks(text, options.blockChars, options.maxChars), family, chars: text.length };
}

/**
 * The llama.cpp timings of an answer (a chat completion, or the last event of a stream): {promptN, cacheN, promptMs, predictedN, predictedMs}
 * or null. predictedN / predictedMs are the tokens generated and the time spent generating them (the request's own decode speed).
 */
export function timingsOf(obj) {
  const t = obj?.timings;
  if (!t || typeof t !== 'object') return null;
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return { promptN: n(t.prompt_n), cacheN: n(t.cache_n) ?? n(obj?.usage?.prompt_tokens_details?.cached_tokens), promptMs: n(t.prompt_ms), predictedN: n(t.predicted_n), predictedMs: n(t.predicted_ms) };
}

export function createSlotCache({ name, baseUrl, options = {}, fetchImpl = httpFetch, now = Date.now } = {}) {
  const o = { ...SLOT_CACHE_DEFAULTS, ...options };
  let enabled = o.enabled === true;
  let slots = [];
  const counts = { placed: 0, matched: 0, unplaced: 0, bypass: 0, polls: 0, pollErrors: 0, foreign: 0, resets: 0 };
  const log = []; // {t, on, family, purpose, promptN, cacheN, promptMs, matched}
  let timer = null, lastPoll = null;

  function setSlots(n) {
    if (!Number.isSafeInteger(n) || n < 1 || n === slots.length) return;
    slots = Array.from({ length: n }, (_, id) => ({ id, busy: 0, blocks: [], family: null, lastUsed: 0, lastEnd: 0, foreign: false }));
    counts.resets += 1;
  }
  if (Number.isSafeInteger(o.slots)) setSlots(o.slots);

  /** Checks the view against the server's /slots (and learns the slot count from it). */
  async function poll() {
    try {
      const r = await fetchImpl(`${baseUrl}/slots`, { signal: AbortSignal.timeout(2000) });
      if (!r.ok) { counts.pollErrors += 1; return; }
      const list = await r.json();
      if (!Array.isArray(list)) { counts.pollErrors += 1; return; }
      counts.polls += 1; lastPoll = now();
      if (!Number.isSafeInteger(o.slots)) setSlots(list.length);
      for (const s of list) {
        const slot = slots[Number(s.id)];
        if (!slot) continue;
        const processing = s.is_processing === true;
        // a task this proxy did not send (none of ours runs there, and none ended in the last 2 s, so it is not a late report of ours)
        const foreign = processing && !slot.busy && now() - slot.lastEnd > 2000;
        if (foreign && !slot.foreign) { counts.foreign += 1; slot.blocks = []; slot.family = null; }
        slot.foreign = foreign;
        // an empty cache (the server restarted, or the slot was erased): the record is gone
        if (!processing && !slot.busy && Number(s.n_prompt_tokens ?? s.n_past ?? 1) === 0) { slot.blocks = []; slot.family = null; }
      }
    } catch { counts.pollErrors += 1; }
  }
  function start() { if (!timer && o.pollMs > 0) { timer = setInterval(() => { if (enabled) poll(); }, o.pollMs); timer.unref?.(); } }
  function stop() { clearInterval(timer); timer = null; }

  /** Families' demand: requests running and queued per family. */
  function demandOf(limiter) {
    const d = new Map();
    const add = (job) => { const f = job?.meta?.prefix?.family; if (f) d.set(f, (d.get(f) ?? 0) + 1); };
    for (const j of limiter?.queue ?? []) add(j);
    for (const j of limiter?.running?.keys?.() ?? []) add(j);
    return d;
  }
  /** A slot for a request without a cache match: by the families' shares of the slots. */
  function slotForNew(family, idle, limiter) {
    const empty = idle.filter((s) => !s.family);
    if (empty.length) return empty[0];
    const demand = demandOf(limiter), total = [...demand.values()].reduce((a, b) => a + b, 0) || 1;
    const held = new Map();
    for (const s of slots) if (s.family) held.set(s.family, (held.get(s.family) ?? 0) + 1);
    const share = (f) => Math.max(1, Math.round((slots.length * (demand.get(f) ?? 0)) / total));
    const lru = (list) => list.sort((a, b) => a.lastUsed - b.lastUsed)[0];
    const own = idle.filter((s) => s.family === family);
    if (own.length) return lru(own);
    const surplus = idle.filter((s) => (demand.get(s.family) ?? 0) > 0 && (held.get(s.family) ?? 0) > share(s.family));
    if (surplus.length) return surplus.sort((a, b) => ((held.get(b.family) - share(b.family)) - (held.get(a.family) - share(a.family))) || a.lastUsed - b.lastUsed)[0];
    const idleFamilies = idle.filter((s) => !(demand.get(s.family) > 0));
    if (idleFamilies.length) return lru(idleFamilies);
    return lru(idle);
  }

  /**
   * The request to start and its slot: `head` is the limiter's choice, `pool` the queued requests it may start instead (same base
   * priority, same purpose with fair sharing) in priority order. Returns {job, slot} (slot null: the server chooses).
   */
  function choose(head, pool, limiter) {
    if (!enabled || !slots.length) return { job: head, slot: null };
    const idle = slots.filter((s) => !s.busy && !s.foreign);
    if (!idle.length) { counts.unplaced += 1; return { job: head, slot: null }; }
    const t = now();
    const oldest = pool.reduce((a, j) => (j.queuedAt < a.queuedAt ? j : a), head);
    // bounded reordering: a request waiting longer than maxBypassMs goes next (on its best slot), whatever the others' matches
    const overdue = t - oldest.queuedAt > o.maxBypassMs;
    const candidates = overdue ? [oldest] : pool.slice(0, o.candidates);
    if (!overdue && !candidates.includes(head)) candidates.unshift(head);
    let best = null;
    for (const job of candidates) {
      const p = job.meta?.prefix;
      if (!p?.blocks?.length) continue;
      for (const s of idle) {
        const m = sharedBlocks(p.blocks, s.blocks);
        if (m >= o.minMatchBlocks && (!best || m > best.m || (m === best.m && s.lastUsed > best.s.lastUsed))) best = { job, s, m };
      }
    }
    if (overdue) counts.bypass += 1;
    if (best) { counts.placed += 1; counts.matched += 1; return { job: best.job, slot: best.s.id, matched: best.m }; }
    const job = overdue ? oldest : head;
    if (!job.meta?.prefix) return { job, slot: null };
    counts.placed += 1;
    return { job, slot: slotForNew(job.meta.prefix.family, idle, limiter).id, matched: 0 };
  }
  /** A request started on `slot` (the slot now holds its prompt), and its end. */
  function started(slot, job) {
    const s = slots[slot]; if (!s) return;
    s.busy += 1; s.lastUsed = now();
    const p = job?.meta?.prefix;
    s.blocks = p?.blocks ?? []; s.family = p?.family ?? null;
  }
  function ended(slot) { const s = slots[slot]; if (!s) return; s.busy = Math.max(0, s.busy - 1); s.lastEnd = now(); }

  /** One answer's timings. */
  function record({ family = null, purpose = null, timings = null, matched = null, placed = false }) {
    if (!timings || timings.promptN == null) return;
    log.push({ t: now(), on: placed, family: family ?? '-', purpose: purpose ?? '-', promptN: timings.promptN, cacheN: timings.cacheN ?? 0, promptMs: timings.promptMs ?? 0, matched });
    const cut = now() - o.windowMinutes * 60_000;
    let i = 0; while (i < log.length && log[i].t < cut) i += 1;
    if (i) log.splice(0, i);
  }
  const sum = (list) => {
    const promptN = list.reduce((a, x) => a + x.promptN, 0), cacheN = list.reduce((a, x) => a + x.cacheN, 0), ms = list.reduce((a, x) => a + x.promptMs, 0);
    return { requests: list.length, promptTokens: promptN + cacheN, cachedTokens: cacheN, cacheHitShare: promptN + cacheN ? +(cacheN / (promptN + cacheN)).toFixed(3) : null,
      meanPromptMs: list.length ? Math.round(ms / list.length) : null };
  };
  const groupBy = (key) => { const g = {}; for (const x of log) (g[x[key]] ??= []).push(x); return Object.fromEntries(Object.entries(g).map(([k, v]) => [k, sum(v)]).sort((a, b) => b[1].requests - a[1].requests).slice(0, 20)); };
  function view() {
    return { upstream: name, enabled, slots: slots.map((s) => ({ id: s.id, busy: s.busy > 0, foreign: s.foreign, family: s.family, blocks: s.blocks.length, idleSeconds: s.busy ? 0 : s.lastUsed ? Math.round((now() - s.lastEnd) / 1000) : null })),
      counts: { ...counts }, lastPoll: lastPoll ? new Date(lastPoll).toISOString() : null, windowMinutes: o.windowMinutes,
      placedOn: sum(log.filter((x) => x.on)), placedOff: sum(log.filter((x) => !x.on)), byFamily: groupBy('family'), byPurpose: groupBy('purpose') };
  }
  function setEnabled(on) { enabled = !!on; if (enabled) { start(); poll(); } }
  if (enabled) start();
  return { options: o, get enabled() { return enabled; }, setEnabled, choose, started, ended, record, poll, view, stop, setSlots, prefixOf: (body, header) => prefixOf(body, { header, options: o }) };
}
