// Batch-size calibration: which number of items per model request gives the most items per second without changing the answers.
//
// Used by the phase batching of tasks (`batch: true`, lib/pworker/task.mjs) and by the item batching of proxy requests
// (lib/item-batcher.mjs). One calibration key names a kind of work and the model that answers it (a phase's instructions on a tier's
// model; a client's batch key on an upstream's model): the results of one never apply to another.
//
// How a calibration runs (when at least `minItems` items of a key wait and the key has no fresh result):
//   - the batcher asks `sizeFor(key)` for the size of each group it sends. The ladder (`sizes`, cut to what the context allows and to
//     sizes the waiting items can fill `minRequests` times) is climbed: size 1 and the first size start together, each larger size
//     when the size below it has all its answers and did not break; while nothing can be handed out the batcher holds its items;
//   - each request is reported with its items, invalid and missing answers and seconds (`report`); throughput is items per
//     slot-second. Cache hits are not timed. An unusable combined answer (malformed, truncated, a wrong id) counts as a split;
//   - `controlsPerSize` items of each size > 1 are also asked alone (controls): agreement = the share whose batched answer equals the
//     single answer (whole answer, or the `compare` fields); a few single answers are asked twice (the baseline). With `relative`
//     (default) agreement is divided by the baseline, so the model's own instability is not counted against batching;
//   - items that carry an expected answer are scored (`score`): with `minScored` scored items at a size and at size 1, the size is
//     judged by accuracy (at least size 1's minus `accuracyMargin`) instead of agreement;
//   - a size breaks on accuracy, agreement (below `tolerance`), split rate (`maxSplitRate`) or invalid rate (`maxInvalidRate`); the
//     climb stops there. The choice is the best throughput among qualifying sizes (ties within `tieMargin`: the largest). Size 1
//     always qualifies, so batching never trades answers for speed.
// After a choice, every `auditEvery`-th batched item is also asked alone (and scored when it carries an expected answer); audits below
// the bar, or an invalid rate above `maxInvalidRate` over `monitorItems` items, lower the size to the next smaller qualifying size
// and the key is calibrated again at the next chance. A result older than `recheckHours` is calibrated again when enough items wait.
// Every decision is logged with its numbers (rules `batch.calibrate`, `batch.audit`). Results persist in
// <home>/control/batch-sizes.json.
import fs from 'node:fs';
import path from 'node:path';

export const BATCH_CALIBRATION_DEFAULTS = Object.freeze({ enabled: true, sizes: [1, 5, 10, 20, 30, 50, 75, 100], minItems: 32, minRequests: 2, controlsPerSize: 12, baselineRepeats: 6,
  tolerance: 0.95, relative: true, accuracyMargin: 0.03, minScored: 10, maxSplitRate: 0.2, maxInvalidRate: 0.1, monitorItems: 100, tieMargin: 0.03, maxMinutes: 10, recheckHours: 6, auditEvery: 50, auditWindow: 20, minAudits: 10 });

const r3 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000);

/**
 * `file`: the JSON store (null: in memory only); `config`: overrides of BATCH_CALIBRATION_DEFAULTS; `decisionsFile`: a JSONL log shared
 * with the GPU scheduler's decisions (optional); `log(line)`; `now()`.
 */
export function createBatchCalibrator({ file = null, config = {}, decisionsFile = null, log = () => {}, now = Date.now } = {}) {
  const base = { ...BATCH_CALIBRATION_DEFAULTS, ...config };
  const read = () => { if (!file) return { version: 1, keys: {}, decisions: [] }; try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); if (d?.version === 1 && d.keys) return { decisions: [], ...d }; } catch { /* fresh */ } return { version: 1, keys: {}, decisions: [] }; };
  let data = read();
  const runs = new Map(); // key -> the running calibration {sizes, stats, started, turn, opts}
  const audits = new Map(); // key -> {count, results: [bool]}
  const save = (key) => {
    if (!file) return;
    try {
      // read-merge-write: another process of the same home (a CLI flush beside the proxy) may have written other keys
      const disk = read();
      if (key) disk.keys[key] = data.keys[key];
      disk.decisions = data.decisions.slice(-50);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(disk, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, file);
      data = { ...disk, keys: { ...disk.keys, ...(key ? { [key]: data.keys[key] } : {}) } };
    } catch { /* the store is a help, never a stop */ }
  };
  function decide(rule, key, action, reason) {
    const d = { at: new Date(now()).toISOString(), rule, key, action, reason };
    data.decisions.push(d); while (data.decisions.length > 50) data.decisions.shift();
    if (decisionsFile) { try { fs.appendFileSync(decisionsFile, JSON.stringify(d) + '\n'); } catch { /* best effort */ } }
    log(`rule ${rule} (${key}): ${action} (${reason})`);
    return d;
  }
  const optsOf = (o = {}) => ({ ...base, ...o });

  /** The stored result of a key: {chosen, at, sizes: {s: {...}}, baseline, reason} or null. */
  const result = (key) => data.keys[key] ?? null;
  const fresh = (key, o) => { const r = result(key); return !!r && !r.recheck && now() - Date.parse(r.at) < o.recheckHours * 3600_000; };

  /**
   * The size of the next group of `key`, with `waiting` items of the key ready now and `maxSize` the largest size the context and
   * the batcher's limits allow. Returns {size, calibrating, controls, baseline, reason}: `controls` items of the group are also to be
   * asked alone (agreement), `baseline` items of a single group are to be asked twice (the stability of single answers). `fallback` is
   * the batcher's own size when nothing is known (its configured or default maxItems).
   */
  function sizeFor(key, { waiting = 0, maxSize = Infinity, fallback = 1, options = {} } = {}) {
    const o = optsOf(options);
    if (!o.enabled) return { size: Math.max(1, Math.min(fallback, maxSize)), calibrating: false, controls: 0, baseline: 0, reason: 'calibration disabled' };
    let run = runs.get(key);
    if (run && now() - run.started > o.maxMinutes * 60_000) { finish(key, 'time budget spent'); run = null; }
    if (!run && !fresh(key, o) && waiting >= o.minItems) {
      // the sizes that fit the context (maxSize) and that the waiting items can fill `minRequests` times
      const sizes = [...new Set(o.sizes.map((s) => Math.max(1, Math.floor(s))).filter((s) => s <= maxSize && s * o.minRequests <= waiting))].sort((a, b) => a - b);
      if (!sizes.includes(1)) sizes.unshift(1);
      if (sizes.length > 1) {
        run = { sizes, started: now(), turn: 0, opts: o, stats: Object.fromEntries(sizes.map((s) => [s, { planned: 0, plannedControls: 0, requests: 0, items: 0, seconds: 0, timed: 0, splits: 0, invalid: 0, missing: 0, scored: 0, correct: 0, controls: 0, agreed: 0, promptTokens: 0, outTokens: 0 }])), baseline: { n: 0, agreed: 0, planned: 0 } };
        runs.set(key, run);
        const prev = result(key);
        decide('batch.calibrate', key, `start: sizes ${sizes.join(', ')}`, `${waiting} items wait; ${prev ? (prev.recheck ? `a recheck was asked: ${prev.recheck}` : `the last result (${prev.at}) is older than ${o.recheckHours} h`) : 'no result yet'}`);
      }
    }
    if (run) {
      // the next size that still needs requests or controls, in rotation; what was handed out but not reported yet counts as done
      // a size that broke (agreement or split rate) ends the sweep: no larger size is started
      // The ladder climbs: size 1 and the first size start together; each larger size starts when the size below it has all its
      // answers and did not break (sweep), so a size that breaks stops the climb before larger ones cost anything.
      const need = (s) => {
        const st = run.stats[s], i = run.sizes.indexOf(s);
        if (run.broken != null && s > run.broken) return false;
        if (i >= 2 && !settled(run, run.sizes[i - 1])) return false;
        return st.planned < o.minRequests || (s > 1 ? st.plannedControls < o.controlsPerSize : run.baseline.planned < o.baselineRepeats);
      };
      for (let k = 0; k < run.sizes.length; k++) {
        const s = run.sizes[(run.turn + k) % run.sizes.length];
        if (!need(s)) continue;
        run.turn = (run.turn + k + 1) % run.sizes.length;
        const st = run.stats[s];
        const perRequest = Math.max(1, Math.ceil(o.controlsPerSize / Math.max(1, o.minRequests)));
        const controls = s > 1 ? Math.max(0, Math.min(s, perRequest, o.controlsPerSize - st.plannedControls)) : 0;
        const baseline = s === 1 && run.baseline.planned < o.baselineRepeats ? 1 : 0;
        st.planned += 1; st.plannedControls += controls; run.baseline.planned += baseline;
        return { size: s, calibrating: true, controls, baseline, reason: 'calibration' };
      }
      if (allDone(run)) finish(key, run.broken != null ? `every size up to ${run.broken} measured` : 'every size measured');
      else return { size: null, wait: true, calibrating: true, controls: 0, baseline: 0, reason: 'calibration: waiting for the answers of its requests' };
    }
    const r = result(key);
    if (r?.chosen != null) {
      const size = Math.max(1, Math.min(r.chosen, maxSize));
      const a = (audits.get(key) ?? { count: 0, results: [] });
      audits.set(key, a);
      let audit = 0;
      if (size > 1 && o.auditEvery > 0) { a.count += size; if (a.count >= o.auditEvery) { a.count -= o.auditEvery; audit = 1; } }
      return { size, calibrating: false, controls: audit, baseline: 0, reason: `calibrated ${r.at}` };
    }
    return { size: Math.max(1, Math.min(fallback, maxSize)), calibrating: false, controls: 0, baseline: 0, reason: waiting < o.minItems ? `not calibrated (${waiting} items wait, calibration needs ${o.minItems})` : 'not calibrated' };
  }

  /** The verdict of one size of a run: its numbers and whether it qualifies (and why not). */
  function evaluate(run, s) {
    const o = run.opts, st = run.stats[s];
    const bl = run.baseline.n ? run.baseline.agreed / run.baseline.n : null;
    const agreement = s === 1 ? 1 : st.controls ? st.agreed / st.controls : null;
    const splitRate = st.requests ? st.splits / st.requests : null;
    const ips = st.seconds > 0 ? st.timed / st.seconds : null;
    const enoughControls = s === 1 || st.controls >= Math.ceil(o.controlsPerSize / 2);
    // with `relative`, the agreement is measured against how often single answers agree with themselves (the baseline)
    const judged = agreement != null && o.relative && bl ? Math.min(1, agreement / bl) : agreement;
    // accuracy against expected answers (items that carry one): when this size and size 1 have `minScored` scored items each, a size
    // qualifies by accuracy (at least size 1's minus accuracyMargin) instead of by agreement with single answers
    const one1 = run.stats[1], acc1 = one1?.scored >= o.minScored ? one1.correct / one1.scored : null;
    const accuracy = st.scored ? st.correct / st.scored : null;
    const byAccuracy = s > 1 && acc1 != null && st.scored >= o.minScored;
    const badAccuracy = byAccuracy && accuracy < acc1 - o.accuracyMargin;
    const badAgreement = !byAccuracy && judged != null && enoughControls && judged < o.tolerance, badSplits = splitRate != null && st.requests >= o.minRequests && splitRate > o.maxSplitRate;
    // invalid or missing answers (the phase's validate, ids without an answer): compared with what single requests get
    const asked = st.items + st.invalid + st.missing, invalidRate = asked ? (st.invalid + st.missing) / asked : null;
    const one = run.stats[1], oneAsked = one ? one.items + one.invalid + one.missing : 0, oneRate = oneAsked ? (one.invalid + one.missing) / oneAsked : 0;
    const badInvalid = s > 1 && invalidRate != null && st.requests >= o.minRequests && invalidRate > Math.max(o.maxInvalidRate, oneRate + 0.05);
    const qualifies = ips != null && (byAccuracy ? !badAccuracy : enoughControls && judged != null && !badAgreement) && !badSplits && !badInvalid;
    const notTried = st.planned === 0 && run.broken != null && s > run.broken;
    return { requests: st.requests, items: st.items, itemsPerSlotSecond: r3(ips), splitRate: r3(splitRate), invalidRate: r3(invalidRate), controls: st.controls, agreement: r3(agreement), accuracy: r3(accuracy), scored: st.scored, judgedBy: s === 1 ? 'reference' : byAccuracy ? 'accuracy' : 'agreement',
      promptTokensPerItem: st.items ? Math.round(st.promptTokens / st.items) : null, outTokensPerItem: st.items ? Math.round(st.outTokens / st.items) : null, qualifies, broken: badAgreement || badAccuracy || badSplits || badInvalid,
      why: qualifies ? 'qualifies' : notTried ? `not tried: size ${run.broken} broke` : badSplits ? `split rate ${Math.round(splitRate * 100)}% > ${Math.round(o.maxSplitRate * 100)}%` : badAccuracy ? `accuracy ${Math.round(accuracy * 100)}% < size 1's ${Math.round(acc1 * 100)}% - ${Math.round(o.accuracyMargin * 100)}%` : badInvalid ? `invalid or missing ${Math.round(invalidRate * 100)}% > ${Math.round(Math.max(o.maxInvalidRate, oneRate + 0.05) * 100)}%` : badAgreement ? `agreement ${Math.round(judged * 100)}%${o.relative ? ' of the baseline' : ''} < ${Math.round(o.tolerance * 100)}%` : ips == null ? 'no timed request' : `only ${st.controls} controls` };
  }
  /** After a report: a size whose numbers are in and broke ends the sweep for every larger size. */
  function sweep(key) {
    const run = runs.get(key); if (!run) return;
    for (const s of run.sizes) {
      if (s === 1 || (run.broken != null && s >= run.broken)) continue;
      const st = run.stats[s];
      const settled = st.requests >= Math.min(st.planned, run.opts.minRequests) && st.requests > 0 && st.controls + (st.lost ?? 0) >= st.plannedControls && st.plannedControls > 0;
      const v = evaluate(run, s);
      if ((settled || (v.splitRate != null && st.requests >= run.opts.minRequests)) && v.broken) {
        run.broken = s;
        decide('batch.calibrate', key, `stop the sweep at ${s}`, `size ${s}: ${v.why}; larger sizes are not tried`);
        break;
      }
    }
  }
  /** A size whose requests and controls were all handed out and all reported (a lost control counts as reported). */
  function settled(run, s) {
    const st = run.stats[s], o = run.opts;
    const handed = st.planned >= o.minRequests && (s > 1 ? st.plannedControls >= o.controlsPerSize : run.baseline.planned >= o.baselineRepeats);
    const back = st.requests >= st.planned && st.controls + (st.lost ?? 0) >= st.plannedControls && (s > 1 || run.baseline.n + (run.baseline.lost ?? 0) >= run.baseline.planned);
    return handed && back;
  }
  /** Every size is settled or above the size that broke. */
  const allDone = (run) => run.sizes.every((s) => (run.broken != null && s > run.broken) || settled(run, s));
  const check = (key) => { sweep(key); const run = runs.get(key); if (run && allDone(run)) finish(key, run.broken != null ? `every size up to ${run.broken} measured` : 'every size measured'); };
  /** A control or baseline repeat that got no answer (its request failed): it no longer holds the calibration. */
  function lost(key, size, kind = 'control') { const run = runs.get(key); if (!run) return; if (kind === 'baseline') run.baseline.lost = (run.baseline.lost ?? 0) + 1; else if (run.stats[size]) run.stats[size].lost = (run.stats[size].lost ?? 0) + 1; check(key); }
  /** One request of `size` with `items` answered, `seconds` long (null for a cache hit), `split` when its answer was unusable. */
  function report(key, { size, items = 0, invalid = 0, missing = 0, seconds = null, split = false, promptTokens = 0, outTokens = 0 }) {
    const run = runs.get(key), st = run?.stats[size];
    if (!st) { monitor(key, size, items, invalid + missing); return; }
    st.requests += 1; st.items += items; st.invalid += invalid; st.missing += missing; if (split) st.splits += 1;
    if (seconds != null && seconds > 0) { st.seconds += seconds; st.timed += items; }
    st.promptTokens += promptTokens || 0; st.outTokens += outTokens || 0;
    check(key);
  }
  /**
   * Normal runs at the chosen size: the share of answers that were invalid or missing over the last `monitorItems` items. Above
   * `maxInvalidRate`, the size drops to the next smaller qualifying size and the key is calibrated again (rule batch.audit).
   */
  function monitor(key, size, ok, bad) {
    const r = result(key);
    if (!r || size <= 1 || r.chosen == null || size !== r.chosen) return;
    const a = (audits.get(key) ?? { count: 0, results: [] }); audits.set(key, a);
    const m = (a.monitor ??= { ok: 0, bad: 0 });
    m.ok += ok; m.bad += bad;
    const o = optsOf(r.options ?? {}), n = m.ok + m.bad;
    if (n < o.monitorItems) return;
    const rate = m.bad / n;
    r.invalidRate = { rate: r3(rate), items: n, at: new Date(now()).toISOString() };
    a.monitor = { ok: 0, bad: 0 };
    if (rate > Math.max(o.maxInvalidRate, (r.sizes?.[1]?.invalidRate ?? 0) + 0.05)) {
      const smaller = Object.entries(r.sizes ?? {}).map(([s, v]) => ({ s: Number(s), ...v })).filter((v) => v.s < r.chosen && v.qualifies).sort((x, y) => y.s - x.s)[0]?.s ?? 1;
      decide('batch.audit', key, `lower ${r.chosen} -> ${smaller}`, `${Math.round(rate * 100)}% of the last ${n} answers at size ${r.chosen} were invalid or missing, above ${Math.round(o.maxInvalidRate * 100)}%; calibrated again when enough items wait`);
      r.chosen = smaller; r.recheck = `invalid rate ${Math.round(rate * 100)}%`;
    }
    save(key);
  }
  /** A control: the batched answer of an item at `size` agreed (or not) with its single answer. Outside a calibration it is an audit. */
  function control(key, size, agreed) {
    const run = runs.get(key);
    if (run?.stats[size]) { run.stats[size].controls += 1; if (agreed) run.stats[size].agreed += 1; check(key); return; }
    const r = result(key);
    if (!r || size <= 1) return;
    const a = (audits.get(key) ?? { count: 0, results: [] }); audits.set(key, a);
    a.results.push(!!agreed); while (a.results.length > base.auditWindow) a.results.shift();
    const o = optsOf(r.options ?? {});
    const share = a.results.filter(Boolean).length / a.results.length;
    r.audit = { n: a.results.length, agreement: r3(share), at: new Date(now()).toISOString() };
    if (a.results.length >= o.minAudits && share < o.tolerance) {
      const smaller = Object.entries(r.sizes ?? {}).map(([s, v]) => ({ s: Number(s), ...v })).filter((v) => v.s < r.chosen && v.qualifies).sort((x, y) => y.s - x.s)[0]?.s ?? 1;
      decide('batch.audit', key, `lower ${r.chosen} -> ${smaller}`, `the last ${a.results.length} audits agree ${Math.round(share * 100)}% with single answers, below ${Math.round(o.tolerance * 100)}%; calibrated again when enough items wait`);
      r.chosen = smaller; r.recheck = `audit agreement ${Math.round(share * 100)}%`; a.results = [];
    }
    save(key);
  }
  /**
   * An answer scored against the item's expected answer (calibrate.expected): `correct` or not, at `size` (single answers, controls
   * included, count for size 1). Outside a calibration, scores of the chosen size are audits: when the last `auditWindow` scores fall
   * below the calibration's size-1 accuracy minus accuracyMargin, the size is lowered and the key calibrated again.
   */
  function score(key, size, correct) {
    const run = runs.get(key);
    if (run?.stats[size]) { run.stats[size].scored += 1; if (correct) run.stats[size].correct += 1; return; }
    const r = result(key);
    if (!r || size <= 1 || size !== r.chosen || r.sizes?.[1]?.accuracy == null) return;
    const o = optsOf(r.options ?? {});
    const a = (audits.get(key) ?? { count: 0, results: [] }); audits.set(key, a);
    const sc = (a.scores ??= []); sc.push(!!correct); while (sc.length > o.auditWindow) sc.shift();
    const acc = sc.filter(Boolean).length / sc.length;
    r.auditAccuracy = { n: sc.length, accuracy: r3(acc), at: new Date(now()).toISOString() };
    if (sc.length >= o.minAudits && acc < r.sizes[1].accuracy - o.accuracyMargin) {
      const smaller = Object.entries(r.sizes ?? {}).map(([s, v]) => ({ s: Number(s), ...v })).filter((v) => v.s < r.chosen && v.qualifies).sort((x, y) => y.s - x.s)[0]?.s ?? 1;
      decide('batch.audit', key, `lower ${r.chosen} -> ${smaller}`, `accuracy of the last ${sc.length} scored answers ${Math.round(acc * 100)}% < size 1's ${Math.round(r.sizes[1].accuracy * 100)}% - ${Math.round(o.accuracyMargin * 100)}%; calibrated again when enough items wait`);
      r.chosen = smaller; r.recheck = `audit accuracy ${Math.round(acc * 100)}%`; a.scores = [];
    }
    save(key);
  }
  /** The baseline: a single answer asked twice agreed (or not) with itself. */
  function baseline(key, agreed) { const run = runs.get(key); if (run) { run.baseline.n += 1; if (agreed) run.baseline.agreed += 1; check(key); } }

  function finish(key, why) {
    const run = runs.get(key);
    if (!run) return null;
    runs.delete(key);
    const o = run.opts, sizes = {};
    const bl = run.baseline.n ? r3(run.baseline.agreed / run.baseline.n) : null;
    for (const s of run.sizes) sizes[s] = evaluate(run, s);
    const ok = Object.entries(sizes).filter(([, v]) => v.qualifies).map(([s, v]) => ({ s: Number(s), ips: v.itemsPerSlotSecond }));
    const top = ok.length ? Math.max(...ok.map((x) => x.ips)) : null;
    const chosen = ok.length ? Math.max(...ok.filter((x) => x.ips >= top * (1 - o.tieMargin)).map((x) => x.s)) : 1;
    const table = Object.entries(sizes).map(([s, v]) => `${s}: ${v.itemsPerSlotSecond ?? '-'} items/slot-s, agreement ${v.agreement ?? '-'}${v.scored ? `, accuracy ${v.accuracy} (${v.scored})` : ''}${v.qualifies ? '' : ` (${v.why})`}`).join('; ');
    data.keys[key] = { chosen, at: new Date(now()).toISOString(), sizes, baseline: bl, baselineN: run.baseline.n, minutes: r3((now() - run.started) / 60_000), ended: why, options: { tolerance: o.tolerance, relative: o.relative, accuracyMargin: o.accuracyMargin, minScored: o.minScored, maxSplitRate: o.maxSplitRate, maxInvalidRate: o.maxInvalidRate, minAudits: o.minAudits, auditWindow: o.auditWindow, monitorItems: o.monitorItems } };
    audits.delete(key);
    decide('batch.calibrate', key, `choose ${chosen}`, `${why}; ${table}; single answers agree with themselves ${bl ?? '-'} (${run.baseline.n} repeats)`);
    save(key);
    return data.keys[key];
  }

  /** What `pworker status` shows: per key the chosen size and the table, and the running calibrations. */
  function view() {
    const keys = {}, disk = read();
    // keys and decisions another process of the home wrote (a CLI flush beside the proxy) are read from the file
    for (const [k, r] of Object.entries({ ...disk.keys, ...data.keys })) keys[k] = { ...r, calibrating: runs.has(k) };
    const seen = new Set(), decisions = [...disk.decisions, ...data.decisions].filter((d) => { const id = `${d.at}|${d.key}|${d.action}`; if (seen.has(id)) return false; seen.add(id); return true; }).sort((a, b) => a.at.localeCompare(b.at));
    for (const [k, run] of runs) keys[k] = { ...(keys[k] ?? {}), calibrating: true, running: { sizes: run.sizes, startedAt: new Date(run.started).toISOString(), stats: run.stats, baseline: run.baseline } };
    return { file, config: base, keys, decisions: decisions.slice(-20) };
  }
  /** Asks a key to be calibrated again at the next chance. */
  function recheck(key, why = 'asked') { const r = result(key); if (r) { r.recheck = why; save(key); } }
  return { sizeFor, report, control, baseline, score, lost, finish, result, view, recheck, running: (key) => runs.has(key) };
}

/** One calibrator per store file in a process (a server's worker and its item batcher share it). */
const shared = new Map();
export function sharedBatchCalibrator(file, options = {}) {
  if (!file) return createBatchCalibrator(options);
  if (!shared.has(file)) shared.set(file, createBatchCalibrator({ file, decisionsFile: path.join(path.dirname(file), 'decisions.jsonl'), ...options }));
  return shared.get(file);
}
