// Per-upstream priority queue (FIFO within a priority): max concurrency, max starts per second, minute and hour, a pause for 429 backoff,
// optional even pacing, a safety margin, and an adaptive rate that drops after a 429 and recovers slowly (AIMD). Requests are never
// dropped: they wait. A start is counted when the attempt is sent (every attempt: first tries, 429 and 5xx retries, fallbacks on their
// own upstream), never when it completes.
//
// limits: {maxConcurrent, maxPerSecond, maxPerMinute, maxPerHour,
//          pacing: 'burst' (default: a sliding window only) | 'even' (one start every 60 s / maxPerMinute, so 15/min is one start every 4 s),
//          safetyMargin: 0..0.9 (fraction kept free below every rate, default 0),
//          windowSlackMs: added to the minute and hour windows (absorbs network jitter at the provider's window edge, default 0),
//          abortHoldMs: an attempt aborted after it was sent keeps its concurrency slot this long (the provider may still be working on it),
//          backgroundReserve: concurrency slots that background work (priority 2) never takes, kept for interactive and normal work
//            (default 0: background fills every free slot; a higher class still goes first in the queue, but waits for a slot to free),
//          (runtime only) lowCap / lowBelow: at most `lowCap` requests below priority `lowBelow` run at once (null: no cap); the GPU
//            scheduler sets it while the measured speed of higher-priority requests is below its target (rule concurrency.lowcap of
//            gpu-scheduler.mjs); a job may answer {gen: {n, ms}} (tokens generated and the time spent generating them): the limiter keeps
//            them per priority and purpose for 15 minutes (speedWithin, byPurpose),
//          adaptive: false | {decrease: 0.7, min: 0.2, cooldownMs: 300000, increase: 0.1},
//          fairShare: true (default) | false: among queued requests of the same base priority, the next to start is the one whose purpose
//            (meta.purpose) has the fewest requests running, weighted by fairWeights {purpose: weight} (default 1); equal: the oldest.
//            Priorities still decide first: fairness only reorders requests of one priority, so every purpose of it progresses.}
import { bandOf, levelOfClass } from './priorities.mjs';

const ADAPTIVE = Object.freeze({ decrease: 0.7, min: 0.2, cooldownMs: 300_000, increase: 0.1, gapMs: 5000 });

export class Limiter {
  constructor(limits = {}) {
    this.#settings(limits);
    this.factor = 1; // the adaptive share of the configured rates (1 = as configured)
    this.adaptedAt = 0; this.lastDecrease = 0;
    this.queue = [];
    this.active = 0;
    this.starts = [];
    this.pausedUntil = 0;
    this.timer = null;
    this.gate = null; // (job, activeMetas) => {wait, reason}: plan-limit check before a job starts
    this.gateReason = null;
    this.activeMeta = new Set();
    this.running = new Map(); // started job -> its priority level when it started
    this.lowCap = null; this.lowBelow = 60;
    // Fair sharing between purposes of one priority: requests running per purpose, and the starts and ends of the last 15 minutes.
    this.purposeActive = new Map();
    this.purposeLog = []; // {t, purpose, kind: 'start' | 'end'}
    this.genLog = []; // {t, level, purpose, n, ms}: the decode speed of each ended request that reported one (llama.cpp timings)
    // Numeric priorities (priorities.mjs), when set: {levelOf(job) -> its priority now (1..100, runtime changes included),
    // aged(level, waitedMs), cap(level, maxConcurrent, backgroundReserve) -> slots it may fill, isBackground(level)}.
    // Without it the classes 0/1/2 order the queue and only the background reserve caps.
    this.policy = null;
    // The slot placement of a model server (slot-cache.mjs), when set: {choose(head, pool, limiter) -> {job, slot}, started(slot, job),
    // ended(slot)}: it may start another queued request of the head's base priority (and purpose, with fair sharing) instead of the head,
    // and names the server slot the request runs on (job.fn gets {slot}).
    this.placer = null;
  }
  /** The configured limits (constructor and hot reload); the queue, the running requests and the start history are not touched. */
  #settings({ maxConcurrent = 4, maxPerSecond = null, maxPerMinute = null, maxPerHour = null, pacing = 'burst', safetyMargin = 0, windowSlackMs = 0, abortHoldMs = 0, backgroundReserve = 0, adaptive = {}, fairShare = true, fairWeights = {} } = {}) {
    this.maxConcurrent = maxConcurrent;
    this.maxPerSecond = maxPerSecond;
    this.maxPerMinute = maxPerMinute;
    this.maxPerHour = maxPerHour;
    this.pacing = pacing === 'even' ? 'even' : 'burst';
    this.safetyMargin = Math.min(0.9, Math.max(0, Number(safetyMargin) || 0));
    this.windowSlackMs = Math.max(0, Number(windowSlackMs) || 0);
    this.abortHoldMs = Math.max(0, Number(abortHoldMs) || 0);
    this.backgroundReserve = Math.max(0, Math.floor(Number(backgroundReserve) || 0));
    this.adaptive = adaptive === false ? null : { ...ADAPTIVE, ...(adaptive || {}) };
    this.fairShare = fairShare !== false;
    this.fairWeights = fairWeights && typeof fairWeights === 'object' ? fairWeights : {};
  }
  /**
   * Hot reload (`pworker reload`): new limits in place. Queued and running requests, the start history (the rate windows), a 429 pause
   * and the adaptive factor are kept (the factor resets to 1 only when the adaptive rate is switched off); the queue is pumped again.
   */
  reconfigure(limits = {}) {
    this.#settings(limits);
    if (!this.adaptive) this.factor = 1;
    else this.factor = Math.max(this.adaptive.min, this.factor);
    this.#pump();
  }
  /** The queued requests the placer may start instead of `head`: the head's base priority and, with fair sharing, its purpose. */
  #placeable(head, now) {
    const base = this.#base(head), purpose = Limiter.purposeOf(head);
    return (this.policy ? this.ordered(now) : this.queue).filter((j) => this.#base(j) === base && (!this.fairShare || Limiter.purposeOf(j) === purpose));
  }

  /** The priority of a queued job now (rules P1-P3 of priorities.mjs), or its legacy level. */
  #level(job, now = Date.now()) {
    if (!this.policy) return levelOfClass(job.priority);
    return this.policy.aged(this.policy.levelOf(job), now - job.queuedAt);
  }
  /** The queue in start order: higher priority first, then the one waiting longer (rule P4). */
  ordered(now = Date.now()) {
    if (!this.policy) return this.queue;
    return this.queue.map((j) => ({ j, l: this.#level(j, now) })).sort((a, b) => b.l - a.l || a.j.queuedAt - b.j.queuedAt).map((x) => x.j);
  }
  /** The purpose of a queued or running job (meta.purpose; '-' without one). */
  static purposeOf(job) { return job?.meta?.purpose ?? '-'; }
  #weight(p) { const w = Number(this.fairWeights[p]); return w > 0 ? w : 1; }
  /** The base priority of a job, before aging (fair sharing compares requests of the same base priority). */
  #base(job) { return this.policy ? this.policy.levelOf(job) : job.priority; }
  /**
   * The next job to start: the head of the queue in priority order (rule P4); with fair sharing, among the queued jobs of the head's base
   * priority, the one whose purpose has the fewest running requests per weight (equal: the one first in priority order, the oldest).
   */
  next(now = Date.now()) {
    if (!this.queue.length) return null;
    const order = this.policy ? this.ordered(now) : this.queue;
    const head = order[0];
    if (!this.fairShare) return head;
    const base = this.#base(head);
    let best = head, bestShare = (this.purposeActive.get(Limiter.purposeOf(head)) ?? 0) / this.#weight(Limiter.purposeOf(head));
    for (const j of order) {
      if (j === head || this.#base(j) !== base) continue;
      const p = Limiter.purposeOf(j), share = (this.purposeActive.get(p) ?? 0) / this.#weight(p);
      if (share < bestShare) { best = j; bestShare = share; }
    }
    return best;
  }
  #trimLog(now = Date.now()) {
    const cut = now - 15 * 60_000;
    let i = 0; while (i < this.purposeLog.length && this.purposeLog[i].t < cut) i += 1; if (i) this.purposeLog.splice(0, i);
    let k = 0; while (k < this.genLog.length && this.genLog[k].t < cut) k += 1; if (k) this.genLog.splice(0, k);
  }
  /** Records the decode speed of an ended request ({n, ms}: tokens generated, milliseconds spent generating them). */
  recordGen(level, purpose, gen, now = Date.now()) {
    const n = Number(gen?.n), ms = Number(gen?.ms);
    if (!(n > 0 && ms > 0)) return;
    this.genLog.push({ t: now, level, purpose, n, ms }); this.#trimLog(now);
  }
  /**
   * The decode speed per request of the requests that ended within `ms` (at most 15 minutes) and reported one, optionally only those of
   * priority >= `atLeast` or < `below`, or of one `purpose`: {requests, tokens, per (tokens/s per request: tokens / seconds generating)}.
   */
  speedWithin(ms, { atLeast = null, below = null, purpose = null } = {}, now = Date.now()) {
    let requests = 0, tokens = 0, msSum = 0;
    for (const e of this.genLog) {
      if (now - e.t >= ms) continue;
      if (atLeast != null && !(e.level >= atLeast)) continue;
      if (below != null && !(e.level < below)) continue;
      if (purpose != null && e.purpose !== purpose) continue;
      requests += 1; tokens += e.n; msSum += e.ms;
    }
    return { requests, tokens, per: msSum > 0 ? +(tokens / (msSum / 1000)).toFixed(2) : null };
  }
  /** Requests that ended per purpose within `ms` (the calibration's requests per minute per purpose). */
  endedWithin(ms, now = Date.now()) { const out = {}; for (const e of this.purposeLog) if (e.kind === 'end' && now - e.t < ms) out[e.purpose] = (out[e.purpose] ?? 0) + 1; return out; }
  /**
   * The share of each purpose: running now, queued, started and ended in the last 10 minutes, its share of the running requests and of
   * the starts of the last 10 minutes, and its base priority (the highest of its queued or running requests).
   */
  byPurpose(now = Date.now()) {
    this.#trimLog(now);
    const out = {};
    const e = (p) => (out[p] ??= { running: 0, queued: 0, started10m: 0, ended10m: 0, priority: null });
    for (const [j, lvl] of this.running) { const x = e(Limiter.purposeOf(j)); x.running += 1; x.priority = Math.max(x.priority ?? 0, lvl); }
    for (const j of this.queue) { const x = e(Limiter.purposeOf(j)); x.queued += 1; x.priority = Math.max(x.priority ?? 0, this.#base(j) ?? 0); }
    for (const l of this.purposeLog) if (now - l.t < 600_000) e(l.purpose)[l.kind === 'start' ? 'started10m' : 'ended10m'] += 1;
    const gen = {};
    for (const g of this.genLog) if (now - g.t < 600_000) { const x = (gen[g.purpose] ??= { n: 0, ms: 0 }); x.n += g.n; x.ms += g.ms; }
    for (const [p, x] of Object.entries(gen)) e(p).tokensPerSec10m = +(x.n / (x.ms / 1000)).toFixed(2);
    const run = this.running.size, starts = Object.values(out).reduce((a, x) => a + x.started10m, 0);
    for (const x of Object.values(out)) { x.runningShare = run ? +(x.running / run).toFixed(3) : 0; x.startShare = starts ? +(x.started10m / starts).toFixed(3) : 0; }
    return out;
  }
  /** The highest priority waiting in the queue, or null. */
  bestQueued(now = Date.now()) { let best = null; for (const j of this.queue) best = Math.max(best ?? 0, this.#level(j, now)); return best; }
  #isBackground(job) { return this.policy ? this.policy.isBackground(this.#level(job)) : job?.priority >= 2; }

  get depth() { return this.queue.length; }
  /** Requests running now whose priority is below `level`, or at or above it with `atLeast`. */
  activeBelow(level) { let n = 0; for (const v of this.running.values()) if (v < level) n += 1; return n; }
  activeAtLeast(level) { return this.running.size - this.activeBelow(level); }
  /** Requests queued now at or above `level`. */
  queuedAtLeast(level, now = Date.now()) { let n = 0; for (const j of this.queue) if (this.#level(j, now) >= level) n += 1; return n; }
  /** Runtime changes of the concurrency and of the cap of low-priority work; queued requests start at once when they now fit. */
  setMaxConcurrent(n) { this.maxConcurrent = n; this.#pump(); }
  setLowCap(cap, below = this.lowBelow) { this.lowCap = cap; this.lowBelow = below; this.#pump(); }
  /** Why the head of the queue does not start now, or null (no queue). The rule that holds it is named. */
  headWait(now = Date.now()) {
    if (!this.queue.length) return null;
    const head = this.next(now);
    const level = this.#level(head, now), max = this.effective(1, now).maxConcurrent;
    if (this.active >= max) return { level, cap: max, rule: 'concurrency', reason: `all ${max} slots of this proxy are busy` };
    if (this.policy) {
      const cap = this.policy.cap(level, max, this.backgroundReserve);
      if (this.active >= cap) return { level, cap, rule: 'P5', reason: `priority ${level} may use ${cap} of ${max} slots (priorities rule P5, \`slots\`; the rest is kept for higher priorities)` };
    } else if (head.priority >= 2 && this.backgroundReserve > 0 && this.active >= Math.max(1, max - this.backgroundReserve)) return { level, cap: max - this.backgroundReserve, rule: 'backgroundReserve', reason: `background keeps ${this.backgroundReserve} slots free` };
    if (this.lowCap != null && level < this.lowBelow && this.activeBelow(this.lowBelow) >= this.lowCap) return { level, cap: this.lowCap, rule: 'concurrency.lowcap', reason: `priority below ${this.lowBelow} capped at ${this.lowCap} slots while the measured speed of higher-priority requests is below its target` };
    if (this.pausedUntil > now) return { level, rule: '429', reason: 'paused after a 429' };
    return { level, rule: 'rate', reason: this.gateReason || 'rate limits or about to start' };
  }
  /** Queued jobs per priority class, and why the head of the queue waits (a held background job shows its reason here). */
  queued() {
    const by = { interactive: 0, normal: 0, background: 0 };
    for (const j of this.queue) by[j.priority === 0 ? 'interactive' : j.priority >= 2 ? 'background' : 'normal'] += 1;
    if (this.policy) { by.byBand = {}; for (const j of this.queue) { const b = bandOf(this.#level(j)); by.byBand[b] = (by.byBand[b] ?? 0) + 1; } by.best = this.bestQueued(); }
    return by;
  }
  /** Per job id (meta.job): requests queued, the queue position of its first one (1 = next to start) and requests running. */
  byJob() {
    const out = {};
    this.ordered().forEach((j, i) => { const id = j.meta?.job; if (!id) return; const e = (out[id] ??= { queued: 0, position: null, active: 0 }); e.queued += 1; e.position ??= i + 1; });
    for (const m of this.activeMeta) { const id = m?.job; if (!id) continue; (out[id] ??= { queued: 0, position: null, active: 0 }).active += 1; }
    return out;
  }

  pause(ms) {
    this.pauseUntil(Date.now()+ms);
  }

  pauseUntil(until){
    this.pausedUntil=Math.max(this.pausedUntil,until);
    this.#arm(Math.max(0,this.pausedUntil-Date.now()));
  }

  // Seeds the start times (for example from the logs after a restart) so the rate limits survive restarts.
  seed(times) { this.starts = [...this.starts, ...times].sort((a, b) => a - b); }

  /** Starts sent in the last `ms` (this process; the proxy is the only sender of its home). */
  sentWithin(ms, now = Date.now()) { return this.starts.filter((t) => now - t < ms).length; }

  /**
   * A 429 from the provider. Returns {underLimit, factor, adapted}: whether our own starts were within every configured rate when it came,
   * and the adaptive factor after it (lowered at most once per `gapMs`, so one burst of 429s counts once).
   */
  throttled(now = Date.now()) {
    const underLimit = (!this.maxPerMinute || this.sentWithin(60_000, now) <= this.maxPerMinute) && (!this.maxPerSecond || this.sentWithin(1000, now) <= this.maxPerSecond) && (!this.maxPerHour || this.sentWithin(3600_000, now) <= this.maxPerHour);
    let adapted = false;
    if (this.adaptive && now - this.lastDecrease >= this.adaptive.gapMs) {
      const before = this.factor;
      this.factor = Math.max(this.adaptive.min, +(this.factor * this.adaptive.decrease).toFixed(4));
      this.lastDecrease = this.adaptedAt = now;
      adapted = this.factor !== before;
    }
    return { underLimit, factor: this.factor, adapted };
  }

  /** Restores an adaptive factor (from the logs after a restart). */
  restoreFactor(factor, at) { if (this.adaptive && factor > 0 && factor < 1) { this.factor = Math.max(this.adaptive.min, factor); this.adaptedAt = this.lastDecrease = at; } }

  #recover(now) {
    // Additive increase: one step per cooldown without a new 429.
    if (!this.adaptive || this.factor >= 1) return;
    const steps = Math.floor((now - this.adaptedAt) / this.adaptive.cooldownMs);
    if (steps > 0) { this.factor = Math.min(1, +(this.factor + steps * this.adaptive.increase).toFixed(4)); this.adaptedAt += steps * this.adaptive.cooldownMs; }
  }

  /** The rates in force now: the configured ones times (1 - safetyMargin) times the adaptive factor (and the background share). */
  effective(share = 1, now = Date.now()) {
    this.#recover(now);
    const k = (1 - this.safetyMargin) * this.factor * share;
    const cap = (x) => (x ? Math.max(1, Math.floor(x * k)) : null);
    return { factor: this.factor, maxConcurrent: Math.max(1, Math.round(this.maxConcurrent * this.factor)), maxPerSecond: cap(this.maxPerSecond), maxPerMinute: cap(this.maxPerMinute), maxPerHour: cap(this.maxPerHour),
      spacingMs: this.pacing === 'even' ? Math.max(this.maxPerMinute ? 60_000 / (this.maxPerMinute * k) : 0, this.maxPerSecond ? 1000 / (this.maxPerSecond * k) : 0) : 0 };
  }

  // How long a new job with this meta would wait before it could start now (rate limits, 429 pause, plan gate), and why.
  // Jobs already queued are not simulated: the estimate is a lower bound when the queue is not empty.
  estimateWait(meta = null, priority = 1) {
    const saved = this.gateReason;
    const wait = this.#wait({ meta, priority });
    const reason = this.gateReason || (this.pausedUntil > Date.now() ? 'paused after 429' : wait > 0 ? 'queue rate limit' : null);
    this.gateReason = saved;
    return { wait, reason };
  }

  // priority: lower runs first (0 = interactive, 1 = normal, 2 = background); FIFO within a priority.
  schedule(fn, meta = null, priority = 1, signal = null) {
    return new Promise((resolve, reject) => {
      if(signal?.aborted)return reject(signal.reason ?? new DOMException('Cancelled', 'AbortError'));
      const job = { fn, resolve, reject, meta, priority, queuedAt: Date.now(), cleanup:()=>signal?.removeEventListener('abort',onAbort) };
      const onAbort=()=>{
        const index=this.queue.indexOf(job);
        if(index<0)return;
        this.queue.splice(index,1);job.cleanup();
        reject(signal.reason ?? new DOMException('Cancelled','AbortError'));
        if(!this.queue.length)clearTimeout(this.timer);
        this.#pump();
      };
      signal?.addEventListener('abort',onAbort,{once:true});
      let i = this.queue.length;
      while (i > 0 && this.queue[i - 1].priority > priority) i -= 1;
      this.queue.splice(i, 0, job);
      this.#pump();
    });
  }

  #arm(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.#pump(), Math.max(5, ms));
    this.timer.unref?.();
  }

  #wait(job) {
    const now = Date.now();
    const slack = this.windowSlackMs;
    this.starts = this.starts.filter((t) => now - t < 3600_000 + slack);
    let wait = Math.max(0, this.pausedUntil - now);
    // Background jobs (priority 2) use only `backgroundShare` of the per-minute and per-hour rates.
    const share = job && this.#isBackground(job) ? (this.backgroundShare ?? 1) : 1;
    const eff = this.effective(1, now), effShared = share === 1 ? eff : this.effective(share, now);
    if (eff.maxPerSecond) {
      const recent = this.starts.filter((t) => now - t < 1000);
      if (recent.length >= eff.maxPerSecond) wait = Math.max(wait, 1000 - (now - recent[recent.length - eff.maxPerSecond]));
    }
    if (effShared.maxPerMinute) {
      const cap = effShared.maxPerMinute;
      const recent = this.starts.filter((t) => now - t < 60_000 + slack);
      if (recent.length >= cap) wait = Math.max(wait, 60_000 + slack - (now - recent[recent.length - cap]));
    }
    const hourCap = effShared.maxPerHour;
    const hour = this.starts.filter((t) => now - t < 3600_000 + slack);
    if (hourCap && hour.length >= hourCap) wait = Math.max(wait, 3600_000 + slack - (now - hour[hour.length - hourCap]));
    // Even pacing: one start per interval, so a provider that meters with a small burst (a token bucket) never sees a burst.
    if (effShared.spacingMs && this.starts.length) wait = Math.max(wait, Math.ceil(this.starts[this.starts.length - 1] + effShared.spacingMs - now));
    this.gateReason = null;
    if (this.gate) {
      const g = this.gate(job, [...this.activeMeta]);
      if (g.wait > wait) { wait = g.wait; this.gateReason = g.reason; }
    }
    return wait;
  }

  #pump() {
    while (this.queue.length && this.active < this.effective().maxConcurrent) {
      // The queue is ordered by priority: a background job at its head means nothing of a higher class waits. It stays queued while
      // starting it would take one of the slots kept for higher classes; a release pumps again.
      const head = this.next();
      if (this.policy) {
        // Rule P5: the head may start only while the busy slots stay under the cap of its priority; lower priorities have no larger
        // cap, so nothing behind it could start either. A release pumps again.
        if (this.active >= this.policy.cap(this.#level(head), this.effective().maxConcurrent, this.backgroundReserve)) return;
      } else if (head.priority >= 2 && this.backgroundReserve > 0 && this.active >= Math.max(1, this.effective().maxConcurrent - this.backgroundReserve)) return;
      // The dynamic cap of low-priority work: a low head means nothing higher waits, so nothing behind it could start either.
      const headLevel = this.#level(head);
      if (this.lowCap != null && headLevel < this.lowBelow && this.activeBelow(this.lowBelow) >= this.lowCap) return;
      const wait = this.#wait(head);
      if (wait > 0) { this.#arm(wait); return; }
      let job = head, slot = null, matched = null;
      if (this.placer) { const pick = this.placer.choose(head, this.#placeable(head), this) ?? {}; if (pick.job && this.queue.includes(pick.job)) job = pick.job; slot = pick.slot ?? null; matched = pick.matched ?? null; }
      this.queue.splice(this.queue.indexOf(job), 1);
      job.cleanup();
      this.active += 1;
      this.activeMeta.add(job.meta);
      this.running.set(job, headLevel);
      // Reserve a rate slot before dispatch. A local refusal returns that slot immediately.
      let started = Date.now();
      this.starts.push(started);
      const unsent = () => {
        if (started == null) return;
        const i = this.starts.indexOf(started);
        started = null;
        if (i >= 0) this.starts.splice(i, 1);
      };
      const purpose = Limiter.purposeOf(job);
      const placer = this.placer;
      if (slot != null) placer?.started(slot, job);
      this.purposeActive.set(purpose, (this.purposeActive.get(purpose) ?? 0) + 1);
      this.purposeLog.push({ t: Date.now(), purpose, kind: 'start' }); this.#trimLog();
      const queueWaitMs = Date.now() - job.queuedAt;
      // A job may answer {holdSlotMs}: its concurrency slot stays taken that long after it returns (an aborted attempt the provider may
      // still be computing must not be overlapped at once by its retry).
      const release = () => {
        if (slot != null) placer?.ended(slot);
        this.active -= 1; this.activeMeta.delete(job.meta); this.running.delete(job);
        const left = (this.purposeActive.get(purpose) ?? 1) - 1; if (left > 0) this.purposeActive.set(purpose, left); else this.purposeActive.delete(purpose);
        this.purposeLog.push({ t: Date.now(), purpose, kind: 'end' });
        this.#pump();
      };
      Promise.resolve().then(() => job.fn({ queueWaitMs, slot, matched, unsent })).then((v) => { job.resolve(v); if (v?.gen) this.recordGen(headLevel, purpose, v.gen); return Number(v?.holdSlotMs) || 0; }, (e) => { job.reject(e); return 0; })
        .then((hold) => { if (hold > 0) setTimeout(release, hold).unref?.(); else release(); });
    }
  }
}
