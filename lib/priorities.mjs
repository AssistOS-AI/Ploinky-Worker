// Priorities: every piece of work (an LLM request, a control job, a GPU job or workflow step) has a numeric priority from 1 to 100;
// higher goes first. The named classes are bands at steps of 20 and are shorthands:
//
//   background 20 | low 40 | normal 60 | high 80 | interactive 100       (any value in between is allowed: judging c25 at 65)
//
// They are declared up front in one priorities file (Markdown with one ```json block; the rest is description), read again when it
// changes; a broken edit keeps the last good declaration and says so:
//
//   {
//     "purposes": {"sop:check*": "interactive", "sop:syntax-judge*": 60, "sop:label*": "background"},
//     "kinds": {"brainvss-train": 50, "syntax-hybrid-judge": 60},
//     "workflows": {"evaluate-c25": {"priority": 65, "deadline": "2026-12-08T08:00:00Z"}},
//     "aging": {"everyMinutes": 10, "step": 1},
//     "backgroundBelow": 40,
//     "slots": [{"min": 80, "share": 1}, {"min": 40, "share": 0.75}, {"min": 1, "share": "free"}],
//     "urgentHours": 6,
//     "routes": {"sop:goal-judge*": {"mode": "consensus", "members": ["copilot", "devin-flash"], "arbiter": "devin-swe2", "fallback": ["deepseek"]}}
//   }
//
// The rules (applied in this order; each decision names the rule):
//   P1 base: a runtime change (`pworker priority ID N`, logged with who and when) wins; else the file's entry for the workflow, then
//      the purpose, then the kind; else the priority the work declared (a number or a class name); else normal (60).
//   P2 deadline: a workflow whose deadline is within `urgentHours` (or past) gets +20 (one band), at most 100.
//   P3 aging: waiting work gains `step` per `everyMinutes` waited, capped below the next band (20 -> at most 39, 65 -> at most 79),
//      so low work never starves and never overtakes a higher band.
//   P4 order: higher effective priority first; equal: the one that waits longer first.
//   P5 slots (LLM upstreams): a request may start only while the busy slots stay under the cap of its priority: the first rule of
//      `slots` (highest `min` first) with min <= priority; `share` is a fraction of the upstream's slots, `slots` a count, `free` every
//      slot but the upstream's `backgroundReserve`. A lower priority never gets a larger cap than a higher one. With the example and 16
//      slots: >= 80 may take 16, 40..79 up to 12, below 40 up to 12 (and only what is free while nothing higher waits).
//   P6 background: below `backgroundBelow` the work is background: it uses only its share of rate limits, never falls back to another
//      upstream because of a wait, and the GPU scheduler pauses its jobs first under memory pressure.
//   Routes: a purpose matching `routes` is served by that pool (lanes, health, consensus: pool.mjs) whatever upstream the client
//      named; the named upstream is the last fallback. A string value names a pool upstream from the configuration.
//   P7 GPU window: an exclusive GPU step opens a window only when its effective priority is above the best pending LLM work
//      (window.outranks), or when the LLM work was idle long enough (window.idle).
import fs from 'node:fs';

export const BANDS = Object.freeze({ background: 20, low: 40, normal: 60, high: 80, interactive: 100 });
export const DEFAULT_PRIORITIES = Object.freeze({ purposes: {}, kinds: {}, workflows: {}, aging: { everyMinutes: 10, step: 1 }, backgroundBelow: 40,
  slots: [{ min: 40, share: 1 }, { min: 1, share: 'free' }], urgentHours: 6 });

/** A priority value (1..100 number, numeric string or class name) as a number, or null when it is none of these. */
export function levelOf(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'string' && Object.hasOwn(BANDS, v.toLowerCase())) return BANDS[v.toLowerCase()];
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 && n <= 100 ? Math.round(n) : null;
}
/** The class (band) name of a level: the highest band at or below it. */
export const bandOf = (level) => (level >= 100 ? 'interactive' : level >= 80 ? 'high' : level >= 60 ? 'normal' : level >= 40 ? 'low' : 'background');
/** The legacy limiter class of a level: 0 interactive (100), 2 background (below `backgroundBelow`), 1 otherwise. */
export const legacyClass = (level, backgroundBelow = 40) => (level >= 100 ? 0 : level < backgroundBelow ? 2 : 1);
/** The level of a legacy limiter class (0 interactive, 1 normal, 2 background). */
export const levelOfClass = (k) => (k <= 0 ? BANDS.interactive : k >= 2 ? BANDS.background : BANDS.normal);

export function parsePriorities(source, where = 'priorities') {
  const blocks = [...source.matchAll(/^```json\s*\n([\s\S]*?)\n```/gm)];
  if (blocks.length !== 1) throw new Error(`${where}: exactly one json block is required`);
  const raw = JSON.parse(blocks[0][1]);
  const p = { ...DEFAULT_PRIORITIES, ...raw, aging: { ...DEFAULT_PRIORITIES.aging, ...(raw.aging ?? {}) } };
  for (const [k, v] of [...Object.entries(p.purposes), ...Object.entries(p.kinds)]) if (levelOf(v) == null) throw new Error(`${where}: ${k} has no valid priority (${v}); use 1..100 or ${Object.keys(BANDS).join(', ')}`);
  for (const [k, v] of Object.entries(p.workflows)) if (v.priority != null && levelOf(v.priority) == null) throw new Error(`${where}: workflow ${k} has no valid priority (${v.priority})`);
  if (!Array.isArray(p.slots) || !p.slots.every((r) => levelOf(r.min) != null && (r.share === 'free' || (Number(r.share) > 0 && Number(r.share) <= 1) || Number.isInteger(r.slots)))) throw new Error(`${where}: slots must be rules {min, share (0..1 or "free") | slots}`);
  if (levelOf(p.backgroundBelow) == null) throw new Error(`${where}: backgroundBelow must be 1..100`);
  // routes (pool.mjs): purpose pattern -> the name of a pool upstream or an inline pool {members, mode, arbiter, fallback, ...}
  if (p.routes != null) {
    if (typeof p.routes !== 'object' || Array.isArray(p.routes)) throw new Error(`${where}: routes must map purpose patterns to pools`);
    for (const [k, v] of Object.entries(p.routes)) {
      if (k.startsWith('_')) continue;
      const check = (v, at) => {
        if (v == null || typeof v === 'string') return;
        if (typeof v !== 'object' || !Array.isArray(v.members) || !v.members.length) throw new Error(`${where}: route ${at} needs a pool name, {members: [...]} or {byKind: {...}}`);
        if (v.mode != null && !['spread', 'first', 'overflow', 'confirm', 'consensus'].includes(v.mode)) throw new Error(`${where}: route ${at}: mode must be spread, first, overflow or consensus`);
      };
      if (v && typeof v === 'object' && v.byKind) { for (const [kk, vv] of Object.entries(v.byKind)) check(vv, `${k} (${kk})`); continue; }
      check(v, k);
    }
  }
  return p;
}

/** A reader of the priorities file (re-read when its modification time changes) and the rules above. */
export function createPriorities({ file = null, log = () => {} } = {}) {
  let current = DEFAULT_PRIORITIES, mtime = 0, error = null;
  const get = () => {
    if (!file) return current;
    try {
      const m = fs.statSync(file).mtimeMs;
      if (m !== mtime) { mtime = m; current = parsePriorities(fs.readFileSync(file, 'utf8'), file); error = null; log(`priorities read from ${file}`); }
    } catch (e) { if (String(e.message) !== error) { error = String(e.message); log(`priorities file not used: ${error}`); } }
    return current;
  };
  const match = (map, key) => {
    if (!key) return null;
    for (const [pattern, v] of Object.entries(map)) if (pattern.endsWith('*') ? key.startsWith(pattern.slice(0, -1)) : key === pattern) return levelOf(v);
    return null;
  };
  /** P1: the base priority and where it came from. */
  function base({ override = null, workflow = null, purpose = null, kind = null, declared = null } = {}) {
    const p = get();
    const o = levelOf(override); if (o != null) return { level: o, source: 'runtime change' };
    const w = workflow ? levelOf(p.workflows[workflow]?.priority) : null; if (w != null) return { level: w, source: `workflow ${workflow}` };
    const u = match(p.purposes, purpose); if (u != null) return { level: u, source: `purpose ${purpose}` };
    const k = match(p.kinds, kind); if (k != null) return { level: k, source: `kind ${kind}` };
    const d = levelOf(declared); if (d != null) return { level: d, source: 'declared' };
    return { level: BANDS.normal, source: 'default' };
  }
  /** P3: the level after waiting `waitedMs`, capped below the next band. */
  function aged(level, waitedMs) {
    const { everyMinutes, step } = get().aging ?? {};
    if (!everyMinutes || !step || !(waitedMs > 0) || level >= 100) return level;
    const cap = Math.min(100, (Math.floor(level / 20) + 1) * 20 - 1);
    return Math.max(level, Math.min(cap, level + Math.floor(waitedMs / (everyMinutes * 60_000)) * step));
  }
  /** P1-P3 together: {level (effective), base, source, urgent, aged}. */
  function effective(spec = {}, { waitedMs = 0, now = Date.now() } = {}) {
    const b = base(spec), p = get();
    const w = spec.workflow ? p.workflows[spec.workflow] ?? {} : {};
    const urgent = !!(w.deadline && Date.parse(w.deadline) - now <= (p.urgentHours ?? 6) * 3600_000);
    const afterDeadline = urgent ? Math.min(100, b.level + 20) : b.level;
    const level = aged(afterDeadline, waitedMs);
    return { level, base: b.level, source: b.source, urgent, aged: level - afterDeadline };
  }
  /** P5: the slot cap of a level on an upstream with `max` slots and `reserve` slots kept from background work. */
  function slotCap(level, max, reserve = 0) {
    const rules = [...get().slots].sort((a, b) => levelOf(b.min) - levelOf(a.min));
    let cap = max;
    for (const r of rules) {
      const c = r.share === 'free' ? max - reserve : Number.isInteger(r.slots) ? r.slots : Math.floor(max * Number(r.share));
      cap = Math.min(cap, Math.max(1, c));
      if (level >= levelOf(r.min)) return cap;
    }
    return Math.max(1, Math.min(cap, max - reserve));
  }
  return {
    get, error: () => error, file, base, aged, effective, slotCap,
    isBackground: (level) => level < get().backgroundBelow,
    legacyClass: (level) => legacyClass(level, get().backgroundBelow),
    /** P4 on {level, waitedMs | createdAt}: higher first, then the one waiting longer. */
    compare: (a, b) => b.level - a.level || (b.waitedMs ?? 0) - (a.waitedMs ?? 0) || String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')),
  };
}
