// The control plane of a Pworker server: long-running jobs, holds on upstreams, and what both mean for each model request.
//
// A job is a named piece of long work with a purpose and a priority (1..100 or a class name, priorities.mjs). It is stored
// durably under <home>/control/jobs/<id>.json, so it survives a server restart. Two kinds:
//   - `external`: a program of its own (a labelling or judging script) registers the job and sends the header
//     `x-pworker-job: <id>` with each model request; it may report its progress (done/total).
//   - `workflow`: the server itself runs a declared phase map over the rows of an input file (workflow-jobs.mjs).
// Every model request that names a job is checked here before it is sent (`admit`): while its job is paused, or while its
// upstream is held (a GPU window), the request waits in the proxy; requests already sent finish. A cancelled job's waiting
// requests are refused. A request without a job is held only by an upstream hold. The request log records are counted per
// job (requests, errors, tokens, cost), which gives the rate and the tokens per second of `status`.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { levelOf as levelValue, legacyClass, BANDS } from './priorities.mjs';

export const JOB_ID = /^job-[a-f0-9]{12}$/;
export const PRIORITY_NAMES = Object.freeze(['interactive', 'normal', 'background']);
const LIVE = new Set(['running', 'paused']);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,119}$/;
const WINDOW_MS = 5 * 60_000; // rates are measured over the last five minutes

export class ControlError extends Error {
  constructor(status, type, message) { super(message); this.status = status; this.type = type; }
}

/**
 * `home`: the Pworker home; `limiters()`: the core's limiters by upstream (for queue positions and slots); `now`: the clock.
 * Returns the job store, the request gate and the counters. Nothing here starts or stops a model.
 */
export function createControl({ home, limiters = () => ({}), now = Date.now, priorities = null, log = () => {} }) {
  const dir = path.join(home, 'control', 'jobs');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const jobs = new Map(); // id -> record (the file's content, kept in memory)
  const recent = new Map(); // id -> [{t, out, done}] samples of the last WINDOW_MS, for rates
  const holds = new Map(); // upstream -> Set(reason)
  const waiters = new Set(); // {job, upstream, resolve, reject}
  const listeners = new Set(); // (job) => void, told of every state change
  const dirty = new Set();
  let flushTimer = null;

  const fileOf = (id) => { if (!JOB_ID.test(id)) throw new ControlError(400, 'invalid_job_id', `invalid job id ${id}`); return path.join(dir, `${id}.json`); };
  const writeNow = (job) => {
    const file = fileOf(job.id), tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(job, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const flush = () => { clearTimeout(flushTimer); flushTimer = null; for (const id of dirty) { const j = jobs.get(id); if (j) try { writeNow(j); } catch (e) { log(`job ${id}: not saved: ${e.message}`); } } dirty.clear(); };
  const touch = (job, { soon = false } = {}) => {
    job.updatedAt = new Date(now()).toISOString();
    if (!soon) { dirty.delete(job.id); writeNow(job); return; }
    dirty.add(job.id);
    flushTimer ??= setTimeout(flush, 2000);
    flushTimer.unref?.();
  };
  // Jobs of earlier server processes: loaded as they were (a running workflow job is resumed by its runner).
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json') || !JOB_ID.test(name.slice(0, -5))) continue;
    try { const j = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); jobs.set(j.id, j); } catch (e) { log(`job file ${name} unreadable: ${e.message}`); }
  }

  function blockedReason(job, upstream) {
    const j = job ? jobs.get(job) : null;
    if (j?.state === 'cancelled') return { refuse: `job ${job} is cancelled` };
    if (j?.state === 'failed') return { refuse: `job ${job} failed: ${j.error ?? 'failed'}` };
    if (j?.state === 'paused') return { wait: `job ${job} is paused (${(j.pausedBy ?? []).join(', ') || 'paused'})` };
    const h = upstream ? holds.get(upstream) : null;
    if (h?.size) return { wait: `upstream ${upstream} is held (${[...h].join(', ')})` };
    return null;
  }
  function wake() {
    for (const w of [...waiters]) {
      const b = blockedReason(w.job, w.upstream);
      if (b?.wait) { w.reason = b.wait; continue; }
      waiters.delete(w);
      w.cleanup?.();
      if (b?.refuse) w.resolve({ ok: false, reason: b.refuse }); else w.resolve({ ok: true, heldMs: now() - w.since });
    }
  }
  // The events log (control/events.jsonl): every change of a job's state, read by `pworker events` and `pworker wait`.
  const eventsFile = path.join(home, 'control', 'events.jsonl');
  const event = (job) => { if (job.state === job.loggedState) return; job.loggedState = job.state; try { fs.appendFileSync(eventsFile, JSON.stringify({ at: new Date(now()).toISOString(), id: job.id, type: 'job', name: job.name, state: job.state, why: job.error ?? (job.pausedBy?.length ? `paused by ${job.pausedBy.join(', ')}` : null) }) + '\n'); } catch { /* best effort */ } };
  const changed = (job) => { event(job); wake(); for (const f of listeners) { try { f(job); } catch (e) { log(`job listener: ${e.message}`); } } };

  /**
   * Resolves {ok: true, heldMs} when the request may be sent, {ok: false, reason} when its job was cancelled, or {ok: false, aborted}
   * when the client went away while it waited. Never rejects.
   */
  function admit({ job = null, upstream = null, signal = null } = {}) {
    const b = blockedReason(job, upstream);
    if (!b) return Promise.resolve({ ok: true, heldMs: 0 });
    if (b.refuse) return Promise.resolve({ ok: false, reason: b.refuse });
    return new Promise((resolve) => {
      const w = { job, upstream, resolve, reason: b.wait, since: now() };
      const onAbort = () => { if (waiters.delete(w)) resolve({ ok: false, aborted: true }); };
      w.cleanup = () => signal?.removeEventListener('abort', onAbort);
      signal?.addEventListener('abort', onAbort, { once: true });
      waiters.add(w);
      if (signal?.aborted) onAbort();
    });
  }

  function hold(upstream, reason) { if (!holds.has(upstream)) holds.set(upstream, new Set()); holds.get(upstream).add(reason); log(`hold ${upstream}: ${reason}`); }
  function release(upstream, reason) { const h = holds.get(upstream); if (!h) return; h.delete(reason); if (!h.size) holds.delete(upstream); log(`release ${upstream}: ${reason}`); wake(); }

  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
  function create(spec = {}) {
    const kind = spec.kind ?? 'external';
    if (!['external', 'workflow'].includes(kind)) throw new ControlError(400, 'invalid_job', 'kind must be external or workflow');
    const priority = spec.priority ?? 'normal';
    if (levelValue(priority) == null) throw new ControlError(400, 'invalid_job', `priority must be 1..100 or one of ${Object.keys(BANDS).join(', ')}`);
    if (typeof spec.purpose !== 'string' || !NAME.test(spec.purpose)) throw new ControlError(400, 'invalid_job', 'a purpose is required (letters, digits and . _ : @ / + -)');
    const name = spec.name ?? spec.purpose;
    if (typeof name !== 'string' || !NAME.test(name)) throw new ControlError(400, 'invalid_job', 'invalid job name');
    const upstreams = spec.upstreams ?? [];
    if (!Array.isArray(upstreams) || !upstreams.every((u) => typeof u === 'string' && NAME.test(u))) throw new ControlError(400, 'invalid_job', 'upstreams must be a list of upstream names');
    const total = spec.total ?? null;
    if (total != null && (!Number.isSafeInteger(total) || total < 0)) throw new ControlError(400, 'invalid_job', 'total must be a whole number');
    const t = new Date(now()).toISOString();
    const job = { id: 'job-' + randomBytes(6).toString('hex'), kind, name, purpose: spec.purpose, priority, upstreams, state: 'running', pausedBy: [],
      createdAt: t, updatedAt: t, endedAt: null, note: typeof spec.note === 'string' ? spec.note.slice(0, 500) : null,
      progress: { total, done: 0, failed: 0 }, stats: { requests: 0, ok: 0, errors: 0, cacheHits: 0, inTokens: 0, outTokens: 0, usd: 0, lastError: null, lastErrorAt: null },
      ...(spec.workflow ? { workflow: spec.workflow } : {}),
      // what the job writes and, for a command job (`pworker job run`), the command, its folder and log
      ...(Array.isArray(spec.outputs) ? { outputs: spec.outputs.filter((o) => typeof o === 'string').slice(0, 20).map((o) => o.slice(0, 500)) } : {}),
      ...(spec.command && typeof spec.command === 'object' ? { command: { argv: (spec.command.argv ?? []).map(String).slice(0, 200), cwd: String(spec.command.cwd ?? ''), log: String(spec.command.log ?? '') } } : {}) };
    if (spec.paused) { job.state = 'paused'; job.pausedBy = ['submitted paused']; }
    jobs.set(job.id, job);
    writeNow(job);
    log(`job ${job.id} created (${kind}, ${priority}, ${job.purpose})`);
    changed(job);
    return job;
  }
  const get = (id) => { fileOf(id); return jobs.get(id) ?? null; };
  /** The numeric priority of a job now (rule P1 of priorities.mjs: a runtime change, else the file, else what it declared). */
  function levelOf(id) {
    const j = id ? jobs.get(id) : null;
    if (!j) return null;
    if (priorities) return priorities.base({ override: j.priorityOverride ?? null, workflow: j.name, purpose: j.purpose, declared: j.priority }).level;
    return levelValue(j.priorityOverride) ?? levelValue(j.priority) ?? BANDS.normal;
  }
  /** A runtime change of a job's priority, logged in the job and the events log with who changed it and when. */
  function setPriority(id, value, { by = 'user' } = {}) {
    const j = need(id), to = levelValue(value);
    if (to == null) throw new ControlError(400, 'invalid_priority', `priority must be 1..100 or one of ${Object.keys(BANDS).join(', ')}`);
    const from = levelOf(id), at = new Date(now()).toISOString();
    j.priorityOverride = to;
    (j.priorityLog ??= []).push({ at, by, from, to });
    touch(j, { soon: true });
    try { fs.appendFileSync(eventsFile, JSON.stringify({ at, id, type: 'priority', name: j.name, state: j.state, from, to, by }) + '\n'); } catch { /* best effort */ }
    log(`job ${id}: priority ${from} -> ${to} (by ${by})`);
    wake();
    return j;
  }
  const need = (id) => { const j = get(id); if (!j) throw new ControlError(404, 'not_found', `no job ${id}`); return j; };

  /** Pauses a job: `by` names who paused it (user, gpu-window:<id>). A job resumes when every pauser has resumed it. */
  function pause(id, by = 'user') {
    const j = need(id);
    if (!LIVE.has(j.state)) throw new ControlError(409, 'job_ended', `job ${id} is ${j.state}`);
    if (!j.pausedBy.includes(by)) j.pausedBy.push(by);
    j.state = 'paused';
    touch(j); changed(j); return j;
  }
  /** Resumes what `by` paused; `by: null` (the user's resume) clears every pause. */
  function resume(id, by = null) {
    const j = need(id);
    if (!LIVE.has(j.state)) throw new ControlError(409, 'job_ended', `job ${id} is ${j.state}`);
    j.pausedBy = by == null ? [] : j.pausedBy.filter((p) => p !== by);
    if (!j.pausedBy.length) j.state = 'running';
    touch(j); changed(j); return j;
  }
  function cancel(id) {
    const j = need(id);
    if (!LIVE.has(j.state)) return j;
    j.state = 'cancelled'; j.endedAt = new Date(now()).toISOString();
    touch(j); changed(j); return j;
  }
  /** Ends a job: `completed` or `failed` (an external job's own report, or a workflow's runner). */
  function finish(id, { state = 'completed', error = null } = {}) {
    const j = need(id);
    if (!['completed', 'failed'].includes(state)) throw new ControlError(400, 'invalid_request', 'state must be completed or failed');
    if (!LIVE.has(j.state)) return j;
    j.state = state; j.endedAt = new Date(now()).toISOString(); if (error) j.error = String(error).slice(0, 1000);
    touch(j); changed(j); return j;
  }
  /** An external job's progress report: done (and failed) rows so far, optionally the total and a short note. */
  function progress(id, { done = null, failed = null, total = null, note = null, add = false, subtasks = null } = {}) {
    const j = need(id);
    const whole = (v) => v == null || (Number.isSafeInteger(v) && v >= 0);
    if (!whole(done) || !whole(failed) || !whole(total)) throw new ControlError(400, 'invalid_request', 'done, failed and total are whole numbers');
    // a workflow's children (this.fork): {total, done, failed}
    if (subtasks != null) {
      if (typeof subtasks !== 'object' || !['total', 'done', 'failed'].every((k) => Number.isSafeInteger(subtasks[k]) && subtasks[k] >= 0)) throw new ControlError(400, 'invalid_request', 'subtasks is {total, done, failed}');
      j.progress.subtasks = { total: subtasks.total, done: subtasks.done, failed: subtasks.failed };
    }
    if (done != null) j.progress.done = add ? j.progress.done + done : done;
    if (failed != null) j.progress.failed = add ? j.progress.failed + failed : failed;
    if (total != null) j.progress.total = total;
    if (typeof note === 'string') j.note = note.slice(0, 500);
    sample(j);
    touch(j, { soon: true }); return j;
  }
  /** Updates a workflow job's own fields (its runner). */
  function patch(id, change) { const j = need(id); Object.assign(j, change); touch(j, { soon: true }); return j; }

  function sample(j) {
    const list = recent.get(j.id) ?? []; const t = now();
    list.push({ t, out: j.stats.outTokens, done: j.progress.done });
    while (list.length > 2 && t - list[0].t > WINDOW_MS) list.shift();
    recent.set(j.id, list);
  }
  /** A request log record (core.mjs): counted on its job. */
  function onRecord(rec) {
    const j = rec?.job ? jobs.get(rec.job) : null;
    if (!j) return;
    const s = j.stats;
    if (rec.cache === 'hit') s.cacheHits += 1;
    else if (!rec.not_sent) s.requests += 1;
    if (rec.status >= 400 || rec.error) { if (!rec.will_retry) s.errors += 1; s.lastError = String(rec.error ?? `status ${rec.status}`).slice(0, 300); s.lastErrorAt = new Date(now()).toISOString(); }
    else if (rec.status === 200) s.ok += 1;
    s.inTokens += rec.in_tokens || 0; s.outTokens += rec.out_tokens || 0; s.usd = +(s.usd + (rec.usd || 0)).toFixed(6);
    // per engine: which upstreams served the job, with their errors, cost and credits (the summary of `pworker job wait`)
    if (rec.upstream && rec.cache !== 'hit' && !rec.not_sent) {
      const by = (s.byUpstream ??= {}), u = (by[rec.upstream] ??= { requests: 0, ok: 0, errors: 0, usd: 0, credits: 0 });
      u.requests += 1; if (rec.status === 200 && !rec.error) u.ok += 1; else if (!rec.will_retry) u.errors += 1;
      u.usd = +(u.usd + (rec.usd || 0)).toFixed(6); u.credits = +(u.credits + (rec.credit_cost || 0)).toFixed(4);
    }
    sample(j);
    touch(j, { soon: true });
  }
  function rates(j) {
    const list = recent.get(j.id) ?? [];
    if (list.length < 2) return { rowsPerMin: null, outTokensPerSec: null };
    const a = list[0], b = list.at(-1), s = Math.max(1, (b.t - a.t) / 1000);
    return { rowsPerMin: +(((b.done - a.done) / s) * 60).toFixed(2), outTokensPerSec: +((b.out - a.out) / s).toFixed(2) };
  }
  /** The job with what only the running server knows: rates, requests held here, queue positions and running requests per upstream. */
  function view(j) {
    const held = [...waiters].filter((w) => w.job === j.id);
    const queue = {};
    for (const [name, l] of Object.entries(limiters())) { const q = l.byJob?.()[j.id]; if (q) queue[name] = q; }
    const { workflow, ...rest } = j;
    return { ...rest, level: levelOf(j.id), ...(workflow ? { workflow: { file: workflow.file ?? null, cwd: workflow.cwd ?? null, rows: workflow.rows ?? null, parallel: workflow.parallel ?? null, inFlight: workflow.inFlight ?? 0 } } : {}),
      rates: rates(j), held: held.length, heldReason: held[0]?.reason ?? null, queue };
  }
  const list = ({ all = false } = {}) => [...jobs.values()].filter((j) => all || LIVE.has(j.state) || now() - Date.parse(j.endedAt ?? j.updatedAt) < 86400_000)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return {
    dir, create, get, list, levelOf, setPriority, view, pause, resume, cancel, finish, progress, patch, admit, hold, release, onRecord, flush,
    holds: () => Object.fromEntries([...holds].map(([k, v]) => [k, [...v]])),
    heldCount: (upstream) => [...waiters].filter((w) => w.upstream === upstream).length,
    /** The limiter class (0 interactive, 1 normal, 2 background) of a job's requests, or null for no job. */
    priorityOf: (id) => { const l = levelOf(id); return l == null ? null : priorities ? priorities.legacyClass(l) : legacyClass(l); },
    purposeOf: (id) => (id ? jobs.get(id)?.purpose ?? null : null),
    onChange: (f) => { listeners.add(f); return () => listeners.delete(f); },
  };
}
