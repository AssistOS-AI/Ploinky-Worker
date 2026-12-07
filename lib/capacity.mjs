// The learned capacity of the local model server: what it produces at each concurrency level of the proxy.
//
// The GPU scheduler measures the server's output over windows of `sampleTicks` ticks from the llama.cpp counters
// tokens_predicted_total and tokens_predicted_seconds_total:
//   aggregate rate   = delta tokens / delta wall seconds        (what the whole machine produces)
//   per-request rate = delta tokens / delta generation seconds  (what one request sees; the seconds are summed over slots)
// A window becomes a sample of its level when demand saturated the level for the whole window (requests queued in the proxy, or
// at least level - 1 running) and the level did not change in it. Samples go into a table per mode ("alone": only the model server
// on the GPU; "shared": a GPU job shares it) and per level: an exponentially weighted moving average (EWMA) of both rates and a
// sample weight that halves every `halfLifeHours`, so old samples fade and the table re-learns after changes. A level is known
// while its weight is at least `knownSamples`; below that it is stale (or unexplored when it has no entry).
//
// The table is persisted in <home>/control/capacity.json (it survives restarts of the proxy) with the server's configuration
// (slots, context of a slot, model). When that configuration changes, the table starts again empty.
import fs from 'node:fs';

export const CAPACITY_DEFAULTS = Object.freeze({ alpha: 0.3, knownSamples: 2, maxSamples: 20, halfLifeHours: 6 });

/** The configuration of the server as one comparable object; null fields are unknown. */
export const fingerprintOf = (s) => ({ slots: s?.slots?.total ?? s?.props?.totalSlots ?? null, ctx: s?.slots?.nCtx ?? null, model: s?.props?.model ?? null });
const differs = (a, b) => !!a && !!b && ['slots', 'ctx', 'model'].some((k) => a[k] != null && b[k] != null && a[k] !== b[k]);
const round = (x, d = 2) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);

export function createCapacity({ file, config = {}, now = Date.now }) {
  const c = { ...CAPACITY_DEFAULTS, ...config };
  const HL = c.halfLifeHours * 3600_000;
  const fresh = (fingerprint = null) => ({ version: 1, fingerprint, since: new Date(now()).toISOString(), modes: {} });
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); if (data?.version !== 1 || typeof data.modes !== 'object') data = fresh(); } catch { data = fresh(); }
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, file); } catch { /* the table is a help, never a stop */ } };

  /** The weight of an entry now: its sample count, halved every `halfLifeHours` since its last sample. */
  const weight = (e, t = now()) => (e ? e.n * 0.5 ** (Math.max(0, t - e.at) / HL) : 0);
  const entry = (mode, level) => data.modes[mode]?.levels?.[level] ?? null;
  const known = (mode, level) => weight(entry(mode, level)) >= c.knownSamples;

  /** Compares the server's configuration with the table's; a change starts an empty table. Returns {reset, from, to}. */
  function setFingerprint(fp) {
    if (!fp || (fp.slots == null && fp.ctx == null && fp.model == null)) return { reset: false };
    if (differs(data.fingerprint, fp)) { const from = data.fingerprint; data = fresh(fp); save(); return { reset: true, from, to: fp }; }
    const merged = { ...(data.fingerprint ?? {}) };
    for (const k of ['slots', 'ctx', 'model']) if (fp[k] != null) merged[k] = fp[k];
    if (JSON.stringify(merged) !== JSON.stringify(data.fingerprint)) { data.fingerprint = merged; save(); }
    return { reset: false };
  }
  /**
   * One sample of `level` in `mode`: the EWMA moves by max(alpha, w / weight), so a new or faded entry learns fast. `w` (default 1) is
   * the sample's weight: a calibration measurement (a level held for minutes under saturation) counts as `knownSamples`.
   */
  function observe(mode, level, agg, per, w = 1) {
    const t = now();
    const m = (data.modes[mode] ??= { levels: {}, peak: null });
    const e = m.levels[level];
    const n = Math.min(c.maxSamples, weight(e, t) + w), a = Math.min(1, Math.max(c.alpha, w / n));
    const next = e ? { agg: e.agg + a * (agg - e.agg), per: per == null ? e.per : e.per == null ? per : e.per + a * (per - e.per), n, at: t } : { agg, per, n: w, at: t };
    next.agg = round(next.agg); next.per = round(next.per); next.n = round(next.n, 3);
    m.levels[level] = next;
    if (!m.peak || next.agg > m.peak.agg) m.peak = { agg: next.agg, level, at: new Date(t).toISOString() };
    if (next.per != null && next.per > decayedPeakPer(m, t)) m.peakPer = { per: next.per, level, at: t };
    save();
    return next;
  }
  /** The known level of the highest aggregate rate in `mode`, or null. */
  function best(mode) {
    let b = null;
    for (const [k, e] of Object.entries(data.modes[mode]?.levels ?? {})) if (weight(e) >= c.knownSamples && (!b || e.agg > b.agg)) b = { level: Number(k), agg: e.agg, per: e.per };
    return b;
  }
  /** The highest per-request rate seen, fading with the same half-life (so slow samples do not pull the floor down at once). */
  const decayedPeakPer = (m, t = now()) => (m?.peakPer ? m.peakPer.per * 0.5 ** (Math.max(0, t - m.peakPer.at) / HL) : 0);
  /**
   * The best per-request rate in `mode` (it is reached at low load): the highest of the known levels, or the highest seen, faded
   * by the half-life, when that is higher; null when nothing is known.
   */
  function bestPer(mode) {
    const p = decayedPeakPer(data.modes[mode]);
    let b = p > 0 ? round(p) : null;
    for (const e of Object.values(data.modes[mode]?.levels ?? {})) if (weight(e) >= c.knownSamples && e.per != null) b = Math.max(b ?? 0, e.per);
    return b;
  }
  /** A finished calibration of `mode` (the levels tried and what was chosen); the last 10 are kept. */
  function recordCalibration(mode, rec) {
    const m = (data.modes[mode] ??= { levels: {}, peak: null });
    (m.calibrations ??= []).push(rec); while (m.calibrations.length > 10) m.calibrations.shift();
    save();
  }
  const lastCalibration = (mode) => data.modes[mode]?.calibrations?.at(-1) ?? null;
  /** The number of known levels of `mode`. */
  const knownLevels = (mode) => Object.values(data.modes[mode]?.levels ?? {}).filter((e) => weight(e) >= c.knownSamples).length;
  function view() {
    const modes = {};
    for (const [mode, m] of Object.entries(data.modes)) {
      modes[mode] = { best: best(mode), peak: m.peak ?? null, bestPer: bestPer(mode), calibrations: (m.calibrations ?? []).slice(-3),
        levels: Object.entries(m.levels).map(([k, e]) => ({ level: Number(k), agg: e.agg, per: e.per, samples: round(weight(e), 1), known: weight(e) >= c.knownSamples, at: new Date(e.at).toISOString() })).sort((a, b) => a.level - b.level) };
    }
    return { fingerprint: data.fingerprint, since: data.since, modes };
  }
  return { setFingerprint, observe, entry, known, weight, best, bestPer, view, file, recordCalibration, lastCalibration, knownLevels };
}
