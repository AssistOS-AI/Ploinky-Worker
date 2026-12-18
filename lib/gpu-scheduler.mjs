// The GPU scheduler: one place that decides what runs on the GPU (the local model server and GPU jobs), by fixed rules of the
// configuration (`scheduler`), every `tickMs`. Every decision is logged with the rule that fired and why
// (<home>/control/decisions.jsonl; the last ones in `status`).
//
// A GPU job is a chain of steps (train -> export -> fit -> evaluate); each step has a command (one of the owner's scripts),
// a mode (`exclusive`: alone on the GPU, inside a GPU window; `shared`: beside the model server, with a declared memory need;
// `cpu`: no GPU), an expected peak memory (the larger of the declared need and the peaks learned from its earlier runs), a
// progress pattern (a regular expression on its output lines), a stall timeout and a priority (1..100, priorities.mjs). GPU steps run through the
// configured launcher (soplang-nlu tools/gpu-run.sh: the machine's GPU lock, the out-of-memory order and the memory watchdog).
// A step's output goes to a log file, its exit code to a file, so a restarted server adopts a step that still runs and resumes
// a chain from its first unfinished step.
//
// The rules, in the order of a tick (rule ids are what the decision log names):
//   order            the queue is ordered by the rules P1-P4 of priorities.mjs (runtime change, file, deadline, aging, age)
//   priority         a runtime change of a job's priority (`pworker priority`), logged with who and when
//   sense            MemAvailable, disk free, GPU use, the model server's /health, /slots, /metrics, the proxy's queues
//   step.exit        a step that ended: the next step of its chain is queued, or the job is done or failed
//   step.stall       no progress line within the step's stall timeout: the job is stalled, a notice is written, the step stopped
//   memory.ladder    MemAvailable below `memory.pressureGiB`: one step per tick, in this order: (1) pause background LLM jobs
//                    (priority below `backgroundBelow`),
//                    (2) halve the proxy's concurrency to the server, (3) stop the lowest-priority running GPU job (it is queued
//                    again), (4) below `memory.criticalGiB` only: stop the model server with its stop script
//   memory.recover   MemAvailable at or above `memory.recoverGiB` for `memory.recoverTicks` ticks: the LLM jobs paused by the
//                    ladder are resumed; a server stopped by the ladder is started again
//   qwen.health      the server should be up and its health failed `qwen.healthFailTicks` ticks in a row, and no other GPU job
//                    holds the GPU lock: it is restarted with its stop and start scripts
//   concurrency      the proxy's concurrency to the server (its level), between `concurrency.minLevel` and the server's slots,
//                    learned from the server's own output (capacity.mjs). Memory first: lowered by `concurrency.step` when
//                    MemAvailable < `memory.lowGiB` (at most once per `concurrency.cooldownTicks` ticks). Then, at the end of each
//                    window of `concurrency.sampleTicks` ticks (the first window after a change only settles):
//                    - the window is a sample of its level when demand saturated it (requests queued that only the level holds
//                      back, not the cap of low work; or level - 1 running);
//                    - a trial (a move to try a level) is judged after `trialSamples` samples: a move up is kept when the
//                      aggregate rose by `raiseGain`, a move down when it fell by less than `downTolerance`; else it goes back;
//                    - lower (or raise, when requests queue) to the best known level when the current level's aggregate is
//                      below (1 - `lowerMargin`) of it;
//                    - with requests queued: try one level up when it is unexplored or stale, move up when it is known
//                      better by `raiseGain`, and probe one level up every `probeEveryMinutes` without a change;
//                    - try one level down when it is unexplored or stale (the lowest level that keeps the output wins).
//                    `concurrency.fillSlots` (default true, owner 2026-12-08: a free server slot under a cap while work waits is a
//                    bug): the level never goes below the server's slots for throughput reasons (no move down to a better-known
//                    level, no trial down, no calibration, no restore of a lower level), and when requests wait that only the
//                    level holds back and no work of priority >= `latencyCutFrom` waits, the level rises to every server slot
//                    (concurrency.fill). Only memory (lowered by `step`) and urgent work (concurrency.latency) lower it then.
//   concurrency.lowcap  the share of the slots that work below `priorityFrom` may use, set from measurements. The target speed is
//                    `latencyFraction` x the best learned per-request rate (the latency floor). The measured speed is the decode
//                    speed per request of the requests of priority >= `priorityFrom` that ended in the window (llama.cpp timings
//                    of each answer; fewer than `highMinSamples` in the window: those of the last `highHorizonMinutes`; none: the
//                    server's per-request rate of the window, the same for every request of one batch). At the end of each window:
//                    - such work waits or runs and its measured speed is below the target: the work below `priorityFrom` is capped
//                      `lowStep` slots under what it runs now (or under the cap, when lower; down to `minLowSlots`); nothing is
//                      cancelled: as its requests end, slots stay free and the batch is smaller;
//                    - a cap is set and its measured speed is at or above the target: the cap rises at once to every slot the
//                      higher-priority requests do not need (the level less those running and queued), and by at least `lowStep`;
//                      without such work in the window, or at the level, the cap goes away;
//                    - such work runs but no speed was measured (nothing ended, no server rate): the cap stays as it is.
//                    Fairness between purposes of one priority is the limiter's (fairShare); the cap only bounds their sum
//   concurrency.latency  the same slowness with the low work already at its minimum, while work of priority >= `latencyCutFrom`
//                    (high, interactive) waits or runs: the level is lowered by 1 (work of one priority only, such as a batch of
//                    normal requests, never trades the machine's output for its own latency); no raise for
//                    `latencyHoldWindows` windows after either
//   capacity.reset   the server's configuration (slots, context of a slot, model) changed: the learned table starts empty
//   capacity.restore at the first measurement after a start, the level is set to the best known level of the learned table
//   admit.disk       no job starts while disk free < `disk.minFreeGiB`
//   admit.shared     a shared step starts when MemAvailable - its need >= `memory.marginGiB` and no exclusive step runs
//   admit.cpu        a CPU step starts when MemAvailable - its need >= `memory.marginGiB`
//   window.open      an exclusive step opens a GPU window when its effective priority is above the highest pending LLM work
//                    on the server's upstream (queued requests and running jobs; `window.outranks`), or when that LLM work was empty for `window.idleMinutes` (`window.idle`);
//                    never while another program holds the GPU lock or a window is open; after a window that was given up,
//                    not before `window.retryAfterMs`
//   qwen.parallel    the server's slot count (--parallel) for its next start in a window: up by `qwen.parallelStep` when
//                    requests were deferred in more than `qwen.deferredShare` of the history and memory stayed above
//                    `memory.lowGiB`; down by the same step after a memory ladder; between `qwen.minParallel` and `qwen.maxParallel`
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { processStart } from './gpu-window.mjs';
import { serverStats } from './control-routes.mjs';
import { httpFetch } from './http-fetch.mjs';
import { createPriorities, levelOf, bandOf, BANDS } from './priorities.mjs';
import { createCapacity, fingerprintOf } from './capacity.mjs';

const GiB = 1024 ** 3;
const LIVE = new Set(['queued', 'running']);

export const SCHEDULER_DEFAULTS = Object.freeze({
  tickMs: 15_000, historyTicks: 240, upstream: 'qwen',
  memory: { pressureGiB: 12, criticalGiB: 6, lowGiB: 20, recoverGiB: 24, recoverTicks: 4, marginGiB: 16 },
  disk: { path: '/', minFreeGiB: 30 },
  concurrency: { fillSlots: true, step: 2, cooldownTicks: 4, sampleTicks: 8, settleWindows: 1, trialSamples: 3, lowerMargin: 0.10, raiseGain: 0.03, downTolerance: 0.02,
    probeEveryMinutes: 30, minLevel: 1, latencyFraction: 0.5, priorityFrom: 60, latencyCutFrom: 80, minLowSlots: 1, lowStep: 2, latencyHoldWindows: 4,
    highMinSamples: 2, highHorizonMinutes: 5,
    alpha: 0.3, knownSamples: 2, halfLifeHours: 6,
    calibrate: { enabled: true, minQueued: 24, levels: [16, 12, 8], minutesPerLevel: 2, settleTicks: 2, maxSettleTicks: 8, minLevel: 4, everyHours: 24, minKnownLevels: 2 } },
  qwen: { healthFailTicks: 4, autoRestart: true, minParallel: 4, maxParallel: 16, parallelStep: 4, deferredShare: 0.25, parallelEnv: 'LOCAL_LLM_PARALLEL' },
  window: { idleMinutes: 20, retryAfterMs: 15 * 60_000, directPriority: 60 },
  gpuJobsDir: '/tmp/soplang-gpu-jobs', stopGraceMs: 30_000,
});
const merge = (a, b) => { const o = { ...a }; for (const [k, v] of Object.entries(b ?? {})) o[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' && !Array.isArray(a[k]) ? merge(a[k], v) : v; return o; };

/** Reads /proc/meminfo, the disk, nvidia-smi and the model server. Every reader is replaceable (tests). */
export function createSensors({ diskPath = '/', serverUrl = null, fetchImpl = httpFetch, nvidiaSmi = 'nvidia-smi', meminfo = '/proc/meminfo' } = {}) {
  const gpu = () => new Promise((resolve) => execFile(nvidiaSmi, ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], { timeout: 5000 }, (e, out) => {
    const n = Number(String(out ?? '').trim().split('\n')[0]); resolve(e || !Number.isFinite(n) ? null : n);
  }));
  return async function read() {
    const s = { t: Date.now() };
    try { const m = fs.readFileSync(meminfo, 'utf8'); const kb = (k) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(m)?.[1]); s.memAvailableGiB = +(kb('MemAvailable') / 1048576).toFixed(2); s.memTotalGiB = +(kb('MemTotal') / 1048576).toFixed(2); } catch { s.memAvailableGiB = null; }
    try { const st = fs.statfsSync(diskPath); s.diskFreeGiB = +((st.bavail * st.bsize) / GiB).toFixed(1); } catch { s.diskFreeGiB = null; }
    s.gpuUtil = await gpu();
    if (serverUrl) {
      try { const r = await fetchImpl(serverUrl + '/health', { signal: AbortSignal.timeout(3000) }); await r.text?.().catch?.(() => {}); s.serverHealthy = r.ok; } catch { s.serverHealthy = false; }
      if (s.serverHealthy) { const st = await serverStats(serverUrl, { fetchImpl, props: true }); s.slots = st.slots ?? null; s.metrics = st.metrics ?? null; s.props = st.props ?? null; }
    }
    return s;
  };
}

/** The programs holding the GPU lock other than the model server (gpu-run.sh registers each job in `dir` as "<pid> <time> <command>"). */
export function lockHolders(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    let line = ''; try { line = fs.readFileSync(path.join(dir, n), 'utf8').trim(); } catch { continue; }
    const pid = Number(line.split(' ')[0]);
    if (!pid || processStart(pid) == null) continue;
    if (/llama-server/.test(line)) continue;
    out.push({ pid, line: line.slice(0, 200) });
  }
  return out;
}

/**
 * `config`: the `scheduler` section (defaults in SCHEDULER_DEFAULTS); `control`: the control plane; `limiter()`: the proxy's limiter
 * of the server's upstream; `gpuWindow`: the window procedure (its stop/start commands are the server's scripts); `launcher`: the
 * GPU launcher argv; `sharedEnv`: environment of shared steps (another lock file, so they do not wait for the server's lock).
 * Seams for tests: `sense`, `now`, `spawnImpl`, `kill`, `lockHoldersImpl`.
 */
export function createGpuScheduler({ config = {}, home, control, limiter = () => null, gpuWindow = null, launcher = [], sharedEnv = {}, sense = null, now = Date.now,
  spawnImpl = spawn, kill = (pid, sig) => process.kill(pid, sig), lockHoldersImpl = null, priorities = createPriorities(), log = () => {} }) {
  const c = merge(SCHEDULER_DEFAULTS, config);
  const dir = path.join(home, 'control');
  const jobsDir = path.join(dir, 'gpu-jobs');
  fs.mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
  const logsDir = path.join(home, 'logs', 'gpu-jobs');
  fs.mkdirSync(logsDir, { recursive: true });
  const decisionsFile = path.join(dir, 'decisions.jsonl'), notifyFile = path.join(dir, 'notifications.log'), stateFile = path.join(dir, 'scheduler-state.json'), peaksFile = path.join(dir, 'gpu-peaks.json');
  const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
  const writeJson = (f, v) => { const tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, f); };
  const state = { qwenStoppedByRule: false, ladderStep: 0, pausedByLadder: [], healthFails: 0, recoverTicks: 0, lastConcurrencyChange: 0, idleSince: null, windowRetryAt: 0, parallelTarget: null, parallelLowered: false, ticks: 0, ...readJson(stateFile, {}) };
  const peaks = readJson(peaksFile, {});
  const capacity = createCapacity({ file: path.join(dir, 'capacity.json'), config: { alpha: c.concurrency.alpha, knownSamples: c.concurrency.knownSamples, halfLifeHours: c.concurrency.halfLifeHours }, now });
  // the runtime side of the capacity rules (not persisted): the open window, the level it belongs to, windows completed since the
  // last change, the running trial, when the level last changed, the last latency action, the latency floor, the last window
  const cap = { win: null, level: null, done: 0, trial: null, changedAt: now(), latencyHold: null, floor: null, last: null, restored: false, mode: 'alone', cal: null };
  const jobs = new Map();
  for (const n of fs.readdirSync(jobsDir)) if (n.endsWith('.json')) { const j = readJson(path.join(jobsDir, n), null); if (j?.id) jobs.set(j.id, j); }
  const children = new Map(); // job id -> {child, done}
  const history = [];
  const decisions = readJson(decisionsFile + '.recent', []);
  let timer = null, ticking = false;
  const lockHolders_ = lockHoldersImpl ?? (() => lockHolders(c.gpuJobsDir));
  const saveJob = (j) => {
    j.updatedAt = new Date(now()).toISOString();
    if (j.state !== j.loggedState && ['done', 'failed', 'stalled', 'cancelled'].includes(j.state)) event(j, j.state, j.why);
    if (j.state === 'queued' && j.loggedState !== 'queued') j.queuedAt = j.updatedAt; // aging (rule P3) counts from here
    j.loggedState = j.state;
    writeJson(path.join(jobsDir, j.id + '.json'), j);
  };
  const saveState = () => writeJson(stateFile, state);

  function decide(rule, action, reason, extra = {}) {
    const d = { at: new Date(now()).toISOString(), rule, action, reason, ...extra };
    decisions.push(d); while (decisions.length > 200) decisions.shift();
    try { fs.appendFileSync(decisionsFile, JSON.stringify(d) + '\n'); writeJson(decisionsFile + '.recent', decisions.slice(-50)); } catch { /* the log never stops a rule */ }
    log(`rule ${rule}: ${action} (${reason})`);
    return d;
  }
  /** An event of the events log (control/events.jsonl): what finished, failed, stalled or was cancelled. */
  function event(j, state, why) { try { fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ at: new Date(now()).toISOString(), id: j.id, type: 'gpu-job', name: j.name, state, why }) + '\n'); } catch { /* best effort */ } }
  function notify(text) { try { fs.appendFileSync(notifyFile, `${new Date(now()).toISOString()} ${text}\n`); } catch { /* best effort */ } }

  // ---- jobs
  const stepOf = (j) => j.steps[j.step];
  const needOf = (j, s = stepOf(j)) => Math.max(s.memGiB ?? 0, ...(peaks[`${j.name}/${s.name}`] ?? []).map((p) => p));
  function submit(spec) {
    const priority = spec.priority ?? 'normal';
    if (levelOf(priority) == null) throw Object.assign(new Error(`priority must be 1..100 or one of ${Object.keys(BANDS).join(', ')}`), { status: 400 });
    if (typeof spec.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(spec.name)) throw Object.assign(new Error('a job name is required (letters, digits, . _ : -)'), { status: 400 });
    const steps = (spec.steps ?? [spec]).map((s, k) => {
      const step = { name: s.name ?? (spec.steps ? `step${k + 1}` : 'run'), command: s.command, cwd: s.cwd ?? spec.cwd, mode: s.mode ?? spec.mode ?? 'exclusive', memGiB: s.memGiB ?? spec.memGiB ?? 0,
        progress: s.progress ?? spec.progress ?? null, stallTimeoutMs: s.stallTimeoutMs ?? spec.stallTimeoutMs ?? 3600_000, env: { ...(spec.env ?? {}), ...(s.env ?? {}) },
        decision: s.decision ?? null, checks: s.checks ?? [], outputs: s.outputs ?? [], inputs: s.inputs ?? {}, kind: s.kind ?? null,
        launcher: s.launcher !== false, progressFile: s.progressFile ?? null };
      if (step.mode === 'decision') step.cwd ??= spec.cwd;
      if (step.decision == null && (typeof step.command !== 'string' || !step.command.trim())) throw Object.assign(new Error(`step ${step.name}: a command is required`), { status: 400 });
      if (!['exclusive', 'shared', 'cpu', 'decision'].includes(step.mode)) throw Object.assign(new Error(`step ${step.name}: mode must be exclusive, shared, cpu or decision`), { status: 400 });
      if (step.mode !== 'decision' && (typeof step.cwd !== 'string' || !path.isAbsolute(step.cwd))) throw Object.assign(new Error(`step ${step.name}: cwd must be an absolute directory`), { status: 400 });
      if (!Number.isFinite(step.memGiB) || step.memGiB < 0) throw Object.assign(new Error(`step ${step.name}: invalid memGiB`), { status: 400 });
      if (step.progress) new RegExp(step.progress);
      return step;
    });
    const id = 'gpu-' + randomBytes(6).toString('hex');
    const t = new Date(now()).toISOString();
    const j = { id, name: spec.name, priority, steps, step: 0, state: 'queued', why: 'queued', createdAt: t, updatedAt: t, runs: steps.map(() => null), source: spec.source ?? null };
    jobs.set(id, j); saveJob(j);
    decide('submit', `queued ${id}`, `${j.name}: ${steps.map((s) => `${s.name} (${s.mode})`).join(' -> ')}, ${priority}`, { job: id });
    return j;
  }
  /** A runtime change of a GPU job's priority: the next tick ranks with it; logged with who and when. */
  function setPriority(id, value, { by = 'user' } = {}) {
    const j = jobs.get(id); if (!j) throw Object.assign(new Error(`no GPU job ${id}`), { status: 404 });
    const to = levelOf(value); if (to == null) throw Object.assign(new Error(`priority must be 1..100 or one of ${Object.keys(BANDS).join(', ')}`), { status: 400 });
    const from = rankOf(j).base, at = new Date(now()).toISOString();
    j.priorityOverride = to; (j.priorityLog ??= []).push({ at, by, from, to }); saveJob(j);
    try { fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ at, id, type: 'priority', name: j.name, state: j.state, from, to, by }) + '\n'); } catch { /* best effort */ }
    decide('priority', `${id} priority ${from} -> ${to}`, `changed by ${by}`, { job: id });
    return j;
  }
  function cancel(id) {
    const j = jobs.get(id); if (!j) throw Object.assign(new Error(`no GPU job ${id}`), { status: 404 });
    if (!LIVE.has(j.state)) return j;
    if (j.state === 'running') stopStep(j, 'cancelled by a person');
    j.state = 'cancelled'; j.why = 'cancelled'; saveJob(j);
    decide('cancel', `cancelled ${id}`, 'a person cancelled it', { job: id });
    return j;
  }

  function startStep(j, { onPid = null, sample } = {}) {
    const s = stepOf(j);
    const logFile = path.join(logsDir, `${j.id}-${j.step}-${s.name}.log`), exitFile = logFile.replace(/\.log$/, '.exit');
    try { fs.rmSync(exitFile, { force: true }); } catch { /* fresh */ }
    const progressFile = s.progressFile ? path.resolve(s.cwd, s.progressFile) : logFile;
    // Never count an earlier attempt's output as progress on a retry.
    const initialOffset = fs.existsSync(progressFile) ? fs.statSync(progressFile).size : 0;
    const fd = fs.openSync(logFile, 'a', 0o600);
    // A script that runs the GPU launcher itself (launcher: false) is not wrapped again: a second hold of the same lock would wait forever.
    const inner = s.mode === 'cpu' || s.launcher === false ? ['bash', '-c', s.command] : [...launcher, 'bash', '-c', s.command];
    const wrapper = 'f="$1"; shift; "$@"; c=$?; echo "$c" > "$f"; exit "$c"';
    const env = { ...process.env, ...(s.mode === 'shared' ? sharedEnv : {}), ...s.env };
    const child = spawnImpl('bash', ['-c', wrapper, 'pworker-gpu-step', exitFile, ...inner], { cwd: s.cwd, env, detached: true, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    const run = { step: j.step, name: s.name, mode: s.mode, pid: child.pid, pidStart: processStart(child.pid), logFile, exitFile, progressFile, offset: initialOffset, startedAt: new Date(now()).toISOString(), lastProgressAt: now(), progress: null, memBaseGiB: sample?.memAvailableGiB ?? null, peakGiB: 0, exit: null };
    j.runs[j.step] = run; j.state = 'running'; saveJob(j);
    let resolveDone; const done = new Promise((r) => { resolveDone = r; });
    child.once?.('exit', (code, signal) => { resolveDone({ code, signal }); });
    child.once?.('error', (e) => resolveDone({ code: null, error: e.message }));
    children.set(j.id, { child, done });
    onPid?.(child.pid);
    return done;
  }
  function stopStep(j, why) {
    const run = j.runs[j.step];
    if (!run?.pid) return;
    try { kill(-run.pid, 'SIGTERM'); } catch { /* gone */ }
    const pid = run.pid, start = run.pidStart;
    const t = setTimeout(() => { if (processStart(pid) === start && start != null) { try { kill(-pid, 'SIGKILL'); } catch { /* gone */ } } }, c.stopGraceMs);
    t.unref?.();
    run.stoppedWhy = why;
  }
  /** New output lines of a running step: progress lines move its heartbeat. */
  function readProgress(j, run) {
    const s = j.steps[run.step];
    let text = '';
    try { const fd = fs.openSync(run.progressFile ?? run.logFile, 'r'); const size = fs.fstatSync(fd).size; if (size < run.offset) run.offset = 0; if (size > run.offset) { const b = Buffer.alloc(Math.min(size - run.offset, 4 << 20)); fs.readSync(fd, b, 0, b.length, run.offset); run.offset += b.length; text = b.toString('utf8'); } fs.closeSync(fd); } catch { return; }
    if (!text) return;
    if (!s.progress) { run.lastProgressAt = now(); return; } // without a pattern any output is a heartbeat
    const re = new RegExp(s.progress);
    for (const line of text.split(/\r?\n|\r/)) { const m = re.exec(line); if (m) { run.lastProgressAt = now(); run.progress = m[0].slice(0, 120); if (m[1] && m[2]) run.fraction = +(Number(m[1]) / Number(m[2])).toFixed(4); } }
  }
  function exitCode(file) {
    // A power loss can leave an empty file. Number('') would report success.
    try {
      const raw = fs.readFileSync(file, 'utf8').trim();
      return /^\d{1,3}$/.test(raw) && Number(raw) <= 255 ? Number(raw) : null;
    } catch { return null; }
  }
  function exited(j, run) {
    if (children.has(j.id)) return null; // the exit event of our own child settles it
    if (run.pidStart != null && processStart(run.pid) === run.pidStart) return null; // an adopted step still runs
    return { code: exitCode(run.exitFile) };
  }
  function finishStep(j, result) {
    const run = j.runs[j.step], s = stepOf(j);
    run.exit = result.code ?? null; run.signal = result.signal ?? null; run.endedAt = new Date(now()).toISOString();
    children.delete(j.id);
    if (run.peakGiB > 0) { const key = `${j.name}/${s.name}`; peaks[key] = [...(peaks[key] ?? []), +run.peakGiB.toFixed(1)].slice(-5); writeJson(peaksFile, peaks); }
    if (j.state === 'cancelled') { saveJob(j); return; }
    if (run.stoppedWhy) {
      if (run.requeue) { j.state = 'queued'; j.why = `queued again: ${run.stoppedWhy}`; } else { j.state = run.stalled ? 'stalled' : 'failed'; j.why = run.stoppedWhy; }
      saveJob(j); return;
    }
    const failedCheck = result.code === 0 ? checkOutputs(s) : null;
    if (result.code !== 0 || failedCheck) { j.state = 'failed'; j.why = failedCheck ?? `step ${s.name} exit ${result.code ?? result.signal ?? result.error}`; decide('step.exit', `failed ${j.id}`, j.why, { job: j.id }); saveJob(j); return; }
    decide('step.exit', `finished ${j.id} step ${s.name}`, `exit 0${run.peakGiB ? `, peak ${run.peakGiB.toFixed(1)} GiB` : ''}`, { job: j.id });
    advance(j);
  }
  /** Moves a chain past finished and decision steps; the job is done after its last step. */
  function advance(j) {
    j.step += 1;
    while (j.step < j.steps.length && stepOf(j).mode === 'decision') {
      const s = stepOf(j);
      const verdict = evaluateDecision(s.decision, s.cwd);
      j.runs[j.step] = { step: j.step, name: s.name, mode: 'decision', decision: verdict, endedAt: new Date(now()).toISOString() };
      decide('workflow.decision', verdict.take ? `take ${s.name}` : `skip after ${s.name}`, verdict.reason, { job: j.id });
      if (!verdict.take) { j.state = 'done'; j.why = `stopped by decision ${s.name}: ${verdict.reason}`; saveJob(j); return; }
      j.step += 1;
    }
    if (j.step >= j.steps.length) { j.state = 'done'; j.why = 'all steps finished'; } else { j.state = 'queued'; j.why = `next step ${stepOf(j).name}`; }
    saveJob(j);
  }
  function checkOutputs(s) {
    for (const ch of s.checks ?? []) {
      const f = path.resolve(s.cwd, ch.path ?? '');
      if (ch.type === 'exists' && !fs.existsSync(f)) return `check failed: ${ch.path} does not exist`;
      if (ch.type === 'nonempty' && (!fs.existsSync(f) || fs.statSync(f).size === 0)) return `check failed: ${ch.path} is missing or empty`;
      if (ch.type === 'json' && (() => { try { JSON.parse(fs.readFileSync(f, 'utf8')); return false; } catch { return true; } })()) return `check failed: ${ch.path} is not JSON`;
    }
    return null;
  }

  // ---- the tick
  function pendingLlm(serverBusy = history.at(-1)?.slotsBusy ?? null) {
    const l = limiter();
    let best = null;
    const up = c.upstream;
    // the highest priority of the LLM work on the server's upstream: running control jobs that use it, and the proxy's queue
    for (const j of control.list()) if (j.state === 'running' && (j.upstreams ?? []).includes(up)) best = Math.max(best ?? 0, control.levelOf?.(j.id) ?? BANDS.normal);
    if (l?.depth) best = Math.max(best ?? 0, l.policy ? l.bestQueued() : (() => { const q = l.queued(); return q.interactive ? 100 : q.normal ? 60 : 20; })());
    // Clients that call the server directly (not through this proxy) are seen only as busy slots; their work counts at
    // `window.directPriority` (normal), so a lower GPU step does not stop the server under them.
    if (serverBusy != null && serverBusy > (l?.active ?? 0)) best = Math.max(best ?? 0, c.window.directPriority ?? 60);
    const held = control.heldCount(up);
    return { best, busy: (l?.active ?? 0) + (l?.depth ?? 0) + held };
  }
  // The effective priority (rules P1-P3 of priorities.mjs): runtime change, file (workflow, purpose, kind), declared; deadline; aging.
  const rankOf = (j) => {
    const waitedMs = j.state === 'queued' ? Math.max(0, now() - Date.parse(j.queuedAt ?? j.createdAt)) : 0;
    return { ...priorities.effective({ override: j.priorityOverride ?? null, workflow: j.name, kind: stepOf(j)?.kind ?? null, purpose: j.purpose ?? null, declared: j.priority }, { waitedMs, now: now() }), waitedMs, createdAt: j.createdAt };
  };
  const className = (l) => (l == null ? 'none' : `${l} (${bandOf(l)})`);
  const rankText = (rk) => `${className(rk.level)}${rk.urgent ? ', deadline near' : ''}${rk.aged ? `, +${rk.aged} for waiting` : ''}`;
  const runningJobs = () => [...jobs.values()].filter((j) => j.state === 'running');
  const queuedJobs = () => [...jobs.values()].filter((j) => j.state === 'queued').sort((a, b) => priorities.compare(rankOf(a), rankOf(b)));
  const windowOpen = () => !!gpuWindow?.status().open;

  async function tick() {
    if (ticking) return null; ticking = true;
    try {
      const s = sense ? await sense() : { t: now() };
      state.ticks += 1;
      const l = limiter();
      const pend = pendingLlm(s.slots?.busy ?? null);
      history.push({ t: s.t ?? now(), mem: s.memAvailableGiB, disk: s.diskFreeGiB, gpu: s.gpuUtil, healthy: s.serverHealthy ?? null, slotsBusy: s.slots?.busy ?? null, deferred: s.metrics?.requestsDeferred ?? null, tps: state.genLast ?? null, concurrency: l?.maxConcurrent ?? null, llmBusy: pend.busy, gpuJobs: runningJobs().map((j) => j.id) });
      while (history.length > c.historyTicks) history.shift();
      const mem = s.memAvailableGiB;

      // step.exit, step.stall, peaks
      for (const j of runningJobs()) {
        const run = j.runs[j.step];
        if (!run) continue; // the exclusive window is still draining
        readProgress(j, run);
        if (mem != null && run.memBaseGiB != null) run.peakGiB = Math.max(run.peakGiB, run.memBaseGiB - mem);
        const ended = exited(j, run);
        if (ended) { finishStep(j, ended); continue; }
        const s = stepOf(j);
        if (!run.stoppedWhy && now() - run.lastProgressAt > s.stallTimeoutMs) {
          run.stalled = true;
          const why = `no progress line for ${Math.round((now() - run.lastProgressAt) / 1000)} s (stall timeout ${s.stallTimeoutMs / 1000} s)`;
          decide('step.stall', `stop ${j.id} step ${s.name}`, why, { job: j.id });
          notify(`GPU job ${j.id} (${j.name}, step ${s.name}) stalled: ${why}; stopped`);
          stopStep(j, `stalled: ${why}`);
        }
        saveJob(j);
      }

      // memory.ladder and memory.recover
      if (mem != null && mem < c.memory.pressureGiB) {
        state.recoverTicks = 0;
        const why = `MemAvailable ${mem} GiB < ${c.memory.pressureGiB} GiB`;
        const bg = control.list().filter((j) => j.state === 'running' && priorities.isBackground(control.levelOf?.(j.id) ?? BANDS.normal));
        const shared = runningJobs().filter((j) => j.runs[j.step]?.pid && !j.runs[j.step].stoppedWhy).sort((a, b) => priorities.compare(rankOf(b), rankOf(a)));
        if (bg.length) { for (const j of bg) { control.pause(j.id, 'rule:memory'); state.pausedByLadder.push(j.id); } decide('memory.ladder', `1: paused background LLM jobs ${bg.map((j) => j.id).join(', ')}`, why); state.parallelLowered = true; }
        else if (l && l.maxConcurrent > 1) { const before = l.maxConcurrent; l.maxConcurrent = Math.max(1, Math.floor(before / 2)); state.lastConcurrencyChange = state.ticks; decide('memory.ladder', `2: concurrency ${before} -> ${l.maxConcurrent}`, why); state.parallelLowered = true; }
        else if (shared.length) { const j = shared[0]; j.runs[j.step].requeue = true; stopStep(j, `memory ladder: ${why}`); decide('memory.ladder', `3: stopped GPU job ${j.id} (priority ${rankOf(j).level}); queued again`, why, { job: j.id }); notify(`GPU job ${j.id} stopped by the memory ladder: ${why}`); }
        else if (mem < c.memory.criticalGiB && gpuWindow && !windowOpen() && !state.qwenStoppedByRule && s.serverHealthy !== false) {
          state.qwenStoppedByRule = true;
          decide('memory.ladder', '4: stop the model server', `MemAvailable ${mem} GiB < critical ${c.memory.criticalGiB} GiB`);
          notify(`model server stopped by the memory ladder: MemAvailable ${mem} GiB`);
          await gpuWindow.command(gpuWindow.config.stop.argv, { cwd: gpuWindow.config.stop.cwd, env: gpuWindow.config.stop.env ?? {} });
        }
      } else if (mem != null && mem >= c.memory.recoverGiB && (state.pausedByLadder.length || state.qwenStoppedByRule)) {
        state.recoverTicks += 1;
        if (state.recoverTicks >= c.memory.recoverTicks) {
          const why = `MemAvailable ${mem} GiB >= ${c.memory.recoverGiB} GiB for ${state.recoverTicks} ticks`;
          if (state.pausedByLadder.length) { for (const id of state.pausedByLadder) { try { control.resume(id, 'rule:memory'); } catch { /* ended */ } } decide('memory.recover', `resumed LLM jobs ${state.pausedByLadder.join(', ')}`, why); state.pausedByLadder = []; }
          if (state.qwenStoppedByRule && !windowOpen() && !lockHolders_().length) {
            state.qwenStoppedByRule = false;
            decide('memory.recover', 'start the model server', why);
            await gpuWindow.command(gpuWindow.config.start.argv, { cwd: gpuWindow.config.start.cwd, env: { ...(gpuWindow.config.start.env ?? {}), ...(state.parallelTarget ? { [c.qwen.parallelEnv]: String(state.parallelTarget) } : {}) } });
          }
          state.recoverTicks = 0;
        }
      } else state.recoverTicks = 0;

      // qwen.health
      const expected = gpuWindow && gpuWindow.serverExpected() && !windowOpen() && !state.qwenStoppedByRule;
      if (expected && s.serverHealthy === false) {
        state.healthFails += 1;
        const holders = lockHolders_();
        if (state.healthFails >= c.qwen.healthFailTicks && c.qwen.autoRestart && !holders.length) {
          decide('qwen.health', 'restart the model server', `health failed ${state.healthFails} ticks in a row`);
          notify(`model server restarted: health failed ${state.healthFails} ticks`);
          state.healthFails = 0;
          await gpuWindow.command(gpuWindow.config.stop.argv, { cwd: gpuWindow.config.stop.cwd, env: gpuWindow.config.stop.env ?? {} });
          await gpuWindow.command(gpuWindow.config.start.argv, { cwd: gpuWindow.config.start.cwd, env: gpuWindow.config.start.env ?? {} });
        } else if (state.healthFails === c.qwen.healthFailTicks && holders.length) decide('qwen.health', 'no restart', `health failed, but another program holds the GPU lock: ${holders[0].line}`);
      } else state.healthFails = 0;

      // concurrency: memory first (safety), then the learned capacity (capacity.mjs), judged once per window
      const cc = c.concurrency, r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
      const m = s.metrics, tNow = s.t ?? now();
      const cur = s.serverHealthy && m?.tokensPredictedTotal != null && m?.tokensPredictedSecondsTotal != null ? { tokens: m.tokensPredictedTotal, secs: m.tokensPredictedSecondsTotal, t: tNow } : null;
      const prev = state.genPrev;
      // the counters fall when the server restarts: the window is dropped
      const counterReset = !!(prev && cur && (cur.tokens < prev.tokens || cur.secs < prev.secs));
      if (prev?.t != null && cur && !counterReset) {
        // per tick, for the history: per-request rate (null when nothing was counted) and aggregate rate
        const dTok = cur.tokens - prev.tokens, dSecs = cur.secs - prev.secs, dt = (cur.t - prev.t) / 1000;
        state.genLast = dTok > 0 && dSecs > 0 ? r2(dTok / dSecs) : null;
        state.aggLast = dt > 0 ? r2(dTok / dt) : null;
      } else { state.genLast = null; state.aggLast = null; }
      state.genPrev = cur;
      Object.assign(history.at(-1), { tps: state.genLast, agg: state.aggLast });
      const mode = runningJobs().some((j) => j.runs[j.step]?.mode === 'shared' && !j.runs[j.step]?.stoppedWhy) ? 'shared' : 'alone';
      cap.mode = mode;
      const pressure = mem != null && mem < c.memory.pressureGiB, low = mem != null && mem < c.memory.lowGiB;
      const setLevel = (to, rule, action, reason) => {
        if (l.setMaxConcurrent) l.setMaxConcurrent(to); else l.maxConcurrent = to;
        state.lastConcurrencyChange = state.ticks; cap.changedAt = now(); cap.level = to; cap.done = 0; cap.win = null;
        decide(rule, action, reason, { level: to });
      };
      // requests queued that only the level holds back: a queue held by the cap of low work (concurrency.lowcap) does not saturate a level
      const queuedRunnable = () => l.depth > 0 && !(l.lowCap != null && l.headWait?.()?.rule === 'concurrency.lowcap');
      if (s.serverHealthy && l) {
        const fp = fingerprintOf(s), r = capacity.setFingerprint(fp);
        const fpText = (f) => `${f?.slots ?? '?'} slots, context ${f?.ctx ?? '?'}, model ${f?.model ?? '?'}`;
        if (r.reset) { decide('capacity.reset', 'the learned table starts empty', `the server's configuration changed: ${fpText(r.from)} -> ${fpText(r.to)}`); cap.trial = null; cap.win = null; cap.done = 0; }
        if (!cap.restored && cur) {
          cap.restored = true;
          const b = capacity.best(mode);
          if (b && b.level !== l.maxConcurrent && b.level <= (s.slots?.total ?? Infinity) && b.level >= cc.minLevel && !low && !(cc.fillSlots && b.level < l.maxConcurrent)) setLevel(b.level, 'capacity.restore', `level ${l.maxConcurrent} -> ${b.level}`, `the best known level (${mode}): aggregate ${b.agg} tokens/s, ${b.per} per request`);
        }
      }
      if (l && s.serverHealthy && low && !pressure && l.maxConcurrent > 1 && state.ticks - state.lastConcurrencyChange >= cc.cooldownTicks) {
        const before = l.maxConcurrent; cap.trial = null;
        setLevel(Math.max(1, before - cc.step), 'concurrency', `lower ${before} -> ${Math.max(1, before - cc.step)}`, `MemAvailable ${mem} GiB < ${c.memory.lowGiB} GiB`);
      }
      if (!l || !cur || counterReset || windowOpen() || pressure) {
        cap.win = null;
        if (cap.cal) { const why = !cur || counterReset ? 'the server\'s counters are not readable or restarted' : windowOpen() ? 'a GPU window opened' : 'memory pressure'; decide('concurrency.calibrate', 'abandoned', why); cap.cal = null; }
      } else if (cap.cal || calibrationWanted()) {
        cap.win = null;
        calibrateTick();
      } else {
        if (cap.level !== l.maxConcurrent) { cap.level = l.maxConcurrent; cap.done = 0; cap.win = null; } // changed by another rule
        if (cap.win && cap.win.mode !== mode) { cap.win = null; cap.done = 0; if (cap.trial) { decide('concurrency', `trial ${cap.trial.from} -> ${cap.trial.to} abandoned`, `the GPU is now ${mode === 'shared' ? 'shared with a GPU job' : 'the model server\'s alone'}`); cap.trial = null; } }
        const highDemand = () => (l.queuedAtLeast?.(cc.priorityFrom) ?? 0) > 0 || (l.activeAtLeast?.(cc.priorityFrom) ?? 0) > 0
          || ((s.slots?.busy ?? 0) > l.active && (c.window.directPriority ?? 60) >= cc.priorityFrom);
        const urgentDemand = () => (l.queuedAtLeast?.(cc.latencyCutFrom) ?? 0) > 0 || (l.activeAtLeast?.(cc.latencyCutFrom) ?? 0) > 0;
        // concurrency.fill: requests wait that only the level holds back, server slots are free, no urgent work: every slot is used
        const slotsTotal = s.slots?.total ?? null;
        if (cc.fillSlots && slotsTotal && l.maxConcurrent < slotsTotal && !low && queuedRunnable() && !urgentDemand() && state.ticks - state.lastConcurrencyChange >= cc.cooldownTicks) {
          const before = l.maxConcurrent; cap.trial = null;
          setLevel(slotsTotal, 'concurrency.fill', `raise ${before} -> ${slotsTotal}`, `${l.depth} requests wait that only the level holds back; the server has ${slotsTotal} slots (${s.slots?.busy ?? '?'} busy); no work of priority >= ${cc.latencyCutFrom} waits (concurrency.fillSlots)`);
        }
        const fresh = () => ({ level: l.maxConcurrent, mode, ticks: 0, tokens: cur.tokens, secs: cur.secs, t: cur.t, saturated: true, queued: false, high: false, urgent: false });
        if (!cap.win) cap.win = fresh();
        else {
          const w = cap.win;
          w.ticks += 1;
          w.saturated &&= queuedRunnable() || l.active >= w.level - 1;
          w.queued ||= queuedRunnable();
          w.high ||= highDemand();
          w.urgent ||= urgentDemand();
          if (w.ticks >= cc.sampleTicks) {
            windowDone(w, cur, { l, s, low });
            cap.win = cap.level === w.level && l.maxConcurrent === w.level ? fresh() : null;
          }
        }
      }
      // concurrency.calibrate: a big workload and a table that knows fewer than `minKnownLevels` levels: hold each level of
      // `levels` for `minutesPerLevel` (after `settleTicks` for running requests above it to end; nothing is cancelled), measure the
      // output, prompt tokens/s and requests per minute per purpose, then go to the best level. Urgent work (>= latencyCutFrom) waiting
      // while a level below the starting one is held ends the calibration at once (its latency comes first).
      function calibrationWanted() {
        const k = cc.calibrate;
        if (!k?.enabled || cc.fillSlots || cap.trial || low || !l.depth || l.depth < k.minQueued) return false;
        if (capacity.knownLevels(mode) >= k.minKnownLevels) return false;
        const lastCal = capacity.lastCalibration(mode);
        if (lastCal && now() - Date.parse(lastCal.at) < k.everyHours * 3600_000) return false;
        if ((l.queuedAtLeast?.(cc.latencyCutFrom) ?? 0) > 0) return false;
        const slots = s.slots?.total ?? l.maxConcurrent;
        const levels = [...new Set(k.levels.map((x) => Math.min(slots, Math.max(cc.minLevel, k.minLevel, Math.floor(x)))))].sort((a, b) => b - a);
        if (levels.length < 2) return false;
        cap.cal = { levels, i: -1, from: l.maxConcurrent, results: [], mode, startedAt: now() };
        decide('concurrency.calibrate', `start: levels ${levels.join(', ')}, ${k.minutesPerLevel} min each`, `${l.depth} requests queued; the learned table knows ${capacity.knownLevels(mode)} level(s) (${mode})`);
        nextLevel();
        return true;
      }
      function nextLevel() {
        const C = cap.cal;
        C.i += 1;
        if (C.i >= C.levels.length) return finishCalibration();
        const to = C.levels[C.i];
        C.phase = 'settle'; C.ticks = 0; C.saturated = true; C.start = null;
        if (l.maxConcurrent !== to) setLevel(to, 'concurrency.calibrate', `level ${l.maxConcurrent} -> ${to}`, `calibration ${C.i + 1}/${C.levels.length}; requests running above it end on their own`);
        cap.level = to;
      }
      function calibrateTick() {
        const C = cap.cal, k = cc.calibrate, L = C.levels[C.i];
        if (C.mode !== mode) { decide('concurrency.calibrate', 'abandoned', `the GPU is now ${mode === 'shared' ? 'shared with a GPU job' : 'the model server\'s alone'}`); return endCalibration(); }
        if (L < C.from && (l.queuedAtLeast?.(cc.latencyCutFrom) ?? 0) > 0) { decide('concurrency.calibrate', 'abandoned', `work of priority >= ${cc.latencyCutFrom} waits while level ${L} (below ${C.from}) is held`); return endCalibration(); }
        C.ticks += 1;
        if (C.phase === 'settle') {
          if ((C.ticks >= k.settleTicks && l.active <= L) || C.ticks >= k.maxSettleTicks) {
            C.phase = 'measure'; C.ticks = 0;
            C.start = { tokens: cur.tokens, secs: cur.secs, prompt: m?.promptTokensTotal ?? null, t: cur.t, ended: l.endedWithin?.(Infinity) ?? {} };
          }
          return;
        }
        C.saturated &&= queuedRunnable() || l.active >= L - 1;
        if (C.ticks * c.tickMs < k.minutesPerLevel * 60_000) return;
        const dt = (cur.t - C.start.t) / 1000, dTok = cur.tokens - C.start.tokens, dSecs = cur.secs - C.start.secs;
        const dPrompt = C.start.prompt != null && m?.promptTokensTotal != null ? m.promptTokensTotal - C.start.prompt : null;
        const endedNow = l.endedWithin?.(Infinity) ?? {}, perPurpose = {};
        for (const [p, n] of Object.entries(endedNow)) { const d = n - (C.start.ended[p] ?? 0); if (d > 0) perPurpose[p] = r2(d / (dt / 60)); }
        const res = { level: L, agg: dt > 0 ? r2(dTok / dt) : null, per: dSecs > 0 ? r2(dTok / dSecs) : null, promptPerSec: dPrompt != null && dt > 0 ? r2(dPrompt / dt) : null, requestsPerMinute: perPurpose, saturated: C.saturated, seconds: Math.round(dt) };
        C.results.push(res);
        if (!C.saturated) { decide('concurrency.calibrate', 'abandoned', `level ${L}: demand fell below the level (queue empty and fewer than ${L - 1} running)`); return endCalibration(); }
        if (res.agg != null && dSecs > 0) capacity.observe(mode, L, res.agg, res.per, cc.knownSamples + 1); // a minutes-long measurement counts as known (and stays known for hours)
        decide('concurrency.calibrate', `measured level ${L}`, `${res.agg} output tokens/s, ${res.per ?? '-'} per request, prompt ${res.promptPerSec ?? '-'} tokens/s, requests/min ${Object.entries(perPurpose).map(([p, n]) => `${p} ${n}`).join(', ') || '-'} over ${res.seconds} s`);
        nextLevel();
      }
      function finishCalibration() {
        const C = cap.cal, ok = C.results.filter((r) => r.agg != null && r.saturated);
        // the best output; a lower level within downTolerance of it wins (each request is faster there)
        const top = ok.length ? Math.max(...ok.map((r) => r.agg)) : null;
        const best = ok.length ? Math.min(...ok.filter((r) => r.agg >= top * (1 - cc.downTolerance)).map((r) => r.level)) : C.from;
        capacity.recordCalibration(C.mode, { at: new Date(now()).toISOString(), from: C.from, chosen: best, results: C.results });
        setLevel(best, 'concurrency.calibrate', `done: level ${best}`, `${C.results.map((r) => `${r.level}: ${r.agg} tokens/s (${r.per ?? '-'} per request)`).join('; ')}; the lowest level within ${Math.round(cc.downTolerance * 100)}% of the best output`);
        cap.cal = null;
      }
      function endCalibration() {
        const C = cap.cal;
        if (C.results.length) capacity.recordCalibration(C.mode, { at: new Date(now()).toISOString(), from: C.from, chosen: C.from, results: C.results, abandoned: true });
        cap.cal = null;
        if (l.maxConcurrent !== C.from) setLevel(C.from, 'concurrency.calibrate', `back to ${C.from}`, 'the calibration ended early');
      }
      function windowDone(w, end, { l, s, low }) {
        const dt = (end.t - w.t) / 1000, dTok = end.tokens - w.tokens, dSecs = end.secs - w.secs;
        const agg = dt > 0 ? r2(dTok / dt) : null, per = dSecs > 0 ? r2(dTok / dSecs) : null;
        const idx = cap.done++, settled = idx >= cc.settleWindows, L = w.level;
        // a window without a counted generation says nothing about the rates (the counters move when requests end)
        const sample = settled && w.saturated && dSecs > 0 && agg != null;
        cap.last = { at: new Date(end.t).toISOString(), level: L, mode: w.mode, agg, per, saturated: w.saturated, queued: w.queued, high: w.high, urgent: w.urgent, settled, sample };
        if (!settled) return;
        if (sample) { capacity.observe(w.mode, L, agg, per); if (cap.trial?.to === L) cap.trial.samples += 1; }
        const entry = (k) => capacity.entry(w.mode, k), known = (k) => capacity.known(w.mode, k), aggOf = (k) => entry(k)?.agg ?? null;
        const pct = (x) => `${Math.round(x * 100)}%`;
        // concurrency.lowcap and concurrency.latency
        const bestPer = capacity.bestPer(w.mode);
        cap.floor = bestPer != null ? r2(cc.latencyFraction * bestPer) : null;
        // the measured speed of the higher-priority requests: their own decode speed (llama.cpp timings), else the server's per-request rate
        const highSpeed = () => {
          const pf = { atLeast: cc.priorityFrom };
          let m1 = l.speedWithin?.(Math.max(1, end.t - w.t), pf) ?? null, span = 'this window';
          if (!m1 || m1.requests < cc.highMinSamples) { m1 = l.speedWithin?.(cc.highHorizonMinutes * 60_000, pf) ?? null; span = `the last ${cc.highHorizonMinutes} min`; }
          if (m1?.requests > 0 && m1.per != null) return { per: m1.per, source: `${m1.requests} requests of priority >= ${cc.priorityFrom} ended in ${span}` };
          return per != null ? { per, source: 'the server\'s per-request rate of the window (no request of that priority reported its own)' } : { per: null, source: 'no measurement' };
        };
        const hs = w.high ? highSpeed() : { per: null, source: '' };
        const slow = w.high && cap.floor != null && hs.per != null && hs.per < cap.floor;
        const lowActive = l.activeBelow?.(cc.priorityFrom) ?? 0;
        if (slow) {
          const why = `speed ${hs.per} tokens/s per request < target ${cap.floor} (${cc.latencyFraction} x best ${bestPer}) while work of priority >= ${cc.priorityFrom} waits or runs (measured: ${hs.source})`;
          const was = l.lowCap ?? null, base = Math.min(was ?? Infinity, lowActive); // below what runs now: a cap above it would change nothing
          cap.latencyHold = 0;
          if (base > cc.minLowSlots && l.setLowCap) {
            const to = Math.max(cc.minLowSlots, base - cc.lowStep);
            l.setLowCap(to, cc.priorityFrom);
            decide('concurrency.lowcap', `cap work below ${cc.priorityFrom} at ${to} slots${was != null ? ` (was ${was})` : ''}`, `${why}; ${lowActive} such requests running`, { lowCap: to });
            return;
          }
          if (L > cc.minLevel && w.urgent) { cap.trial = null; setLevel(L - 1, 'concurrency.latency', `lower ${L} -> ${L - 1}`, `${why}, priority >= ${cc.latencyCutFrom} among it; work below ${cc.priorityFrom} already at ${l.lowCap ?? lowActive} slots`); cap.latencyHold = 0; }
          return;
        }
        if (cap.latencyHold != null) cap.latencyHold += 1;
        const held = low || (cap.latencyHold != null && cap.latencyHold <= cc.latencyHoldWindows);
        // the cap rises when the higher-priority work is not suffering: to every slot it does not need, at once
        if (l.lowCap != null && (!w.high || (hs.per != null && cap.floor != null))) {
          const highNeed = (l.activeAtLeast?.(cc.priorityFrom) ?? 0) + (l.queuedAtLeast?.(cc.priorityFrom) ?? 0);
          const fill = w.high ? Math.max(0, L - highNeed) : L, was = l.lowCap, to = Math.max(was + cc.lowStep, fill);
          const why = !w.high ? 'no work of a higher priority in the last window'
            : `speed ${hs.per} tokens/s per request >= target ${cap.floor} for work of priority >= ${cc.priorityFrom} (measured: ${hs.source}); ${highNeed} such requests running or queued, the other ${fill} of ${L} slots are free for work below it`;
          if (to >= L) { l.setLowCap(null); decide('concurrency.lowcap', `no cap of work below ${cc.priorityFrom} (was ${was})`, why, { lowCap: null }); }
          else { l.setLowCap(to, cc.priorityFrom); decide('concurrency.lowcap', `cap work below ${cc.priorityFrom} at ${to} slots (was ${was})`, why, { lowCap: to }); }
        }
        // a running trial is judged after its samples (abandoned when demand does not come back)
        if (cap.trial) {
          const t = cap.trial;
          if (L !== t.to) { cap.trial = null; return; }
          if (t.samples < cc.trialSamples) {
            if (cap.done > cc.settleWindows + cc.trialSamples * 3) { cap.trial = null; setLevel(t.from, 'concurrency', `back ${t.to} -> ${t.from}`, `trial ${t.kind}: only ${t.samples} saturated windows of ${cc.trialSamples} in ${cap.done}`); }
            return;
          }
          const a = aggOf(t.to), b = aggOf(t.from);
          cap.trial = null;
          const up = t.to > t.from;
          const keep = b == null || (up ? a >= b * (1 + cc.raiseGain) : a >= b * (1 - cc.downTolerance));
          const why = `trial ${t.kind}: aggregate ${a} tokens/s at ${t.to} vs ${b} at ${t.from} (${up ? `a move up needs +${pct(cc.raiseGain)}` : `a move down may lose ${pct(cc.downTolerance)}`})`;
          if (keep) decide('concurrency', `keep ${t.to}`, why, { level: t.to }); else setLevel(t.from, 'concurrency', `back ${t.to} -> ${t.from}`, why);
          return;
        }
        const trial = (to, kind, why) => { setLevel(to, 'concurrency', `trial ${L} -> ${to}`, `${kind}: ${why}`); cap.trial = { from: L, to, kind, samples: 0 }; };
        if (!known(L)) return; // the current level is learned first
        const slots = s.slots?.total ?? L;
        const b = capacity.best(w.mode);
        if (b && b.level !== L && aggOf(L) < (1 - cc.lowerMargin) * b.agg && ((b.level < L && !cc.fillSlots) || (b.level > L && w.queued && !held && b.level <= slots))) {
          setLevel(b.level, 'concurrency', `${b.level < L ? 'lower' : 'raise'} ${L} -> ${b.level}`, `aggregate ${aggOf(L)} tokens/s at ${L} is below ${pct(1 - cc.lowerMargin)} of the best known, ${b.agg} at ${b.level}`);
          return;
        }
        if (w.queued && w.saturated && L < slots && !held) {
          const up = L + 1;
          if (!known(up)) return trial(up, entry(up) ? 'stale level above' : 'unexplored level above', `requests queued at ${L} (aggregate ${aggOf(L)} tokens/s)`);
          if (aggOf(up) >= (1 + cc.raiseGain) * aggOf(L)) { setLevel(up, 'concurrency', `raise ${L} -> ${up}`, `requests queued; aggregate ${aggOf(up)} tokens/s at ${up} >= ${aggOf(L)} at ${L} + ${pct(cc.raiseGain)}`); return; }
          if ((now() - cap.changedAt) / 60_000 >= cc.probeEveryMinutes) return trial(up, 'probe', `no change for ${cc.probeEveryMinutes} min; ${aggOf(up)} tokens/s at ${up} vs ${aggOf(L)} at ${L}`);
        }
        if (!cc.fillSlots && w.saturated && L > cc.minLevel && !known(L - 1)) return trial(L - 1, entry(L - 1) ? 'stale level below' : 'unexplored level below', `aggregate ${aggOf(L)} tokens/s at ${L}; a lower level that keeps it is kept`);
      }

      // admission
      if (pend.busy === 0 && !(s.slots?.busy > 0)) state.idleSince ??= now(); else state.idleSince = null;
      const exclusiveRunning = runningJobs().some((j) => j.runs[j.step]?.mode === 'exclusive');
      let reservedGiB = 0;
      for (const j of queuedJobs()) {
        const st = stepOf(j), need = needOf(j);
        const block = (rule, why) => { if (j.why !== why) { j.why = why; saveJob(j); decide(rule, `wait ${j.id}`, why, { job: j.id }); } };
        if (s.diskFreeGiB != null && s.diskFreeGiB < c.disk.minFreeGiB) { block('admit.disk', `disk free ${s.diskFreeGiB} GiB < ${c.disk.minFreeGiB} GiB`); continue; }
        if (st.mode === 'cpu' || st.mode === 'shared') {
          const rule = st.mode === 'cpu' ? 'admit.cpu' : 'admit.shared';
          if (st.mode === 'shared' && (exclusiveRunning || windowOpen())) { block(rule, 'an exclusive step or a GPU window is running'); continue; }
          if (mem != null && mem - reservedGiB - need < c.memory.marginGiB) { block(rule, `MemAvailable ${mem - reservedGiB} GiB - need ${need} GiB < margin ${c.memory.marginGiB} GiB`); continue; }
          j.why = `started: MemAvailable ${mem} GiB - need ${need} GiB >= margin ${c.memory.marginGiB} GiB`;
          decide(rule, `start ${j.id} step ${st.name}`, j.why, { job: j.id });
          reservedGiB += need;
          startStep(j, { sample: s }).then((r) => { if (jobs.get(j.id)?.state === 'running' || jobs.get(j.id)?.state === 'cancelled') finishStep(j, r); });
          continue;
        }
        // exclusive: a GPU window, opened by rule
        if (runningJobs().some((other) => stepOf(other)?.mode === 'shared')) { block('window.open', 'a shared GPU step is running'); continue; }
        if (reservedGiB) { block('admit.exclusive', 'waiting for a new memory sample after admission'); continue; }
        if (!gpuWindow) { block('window.open', 'no gpuWindow configured'); continue; }
        if (windowOpen() || exclusiveRunning) { block('window.open', 'a GPU window is already open'); continue; }
        const holders = lockHolders_();
        if (holders.length) { block('window.open', `another program holds the GPU lock: ${holders[0].line}`); continue; }
        if (now() < state.windowRetryAt) { block('window.open', `the last window was given up; next try at ${new Date(state.windowRetryAt).toISOString()}`); continue; }
        const rk = rankOf(j);
        const outranks = pend.best == null || rk.level > pend.best;
        const idleMin = state.idleSince != null ? (now() - state.idleSince) / 60_000 : 0;
        const idle = state.idleSince != null && idleMin >= c.window.idleMinutes;
        if (!outranks && !idle) { block('window.open', `pending LLM work (${className(pend.best)}) is not outranked by ${rankText(rk)}, and the LLM queue was idle ${idleMin.toFixed(1)} of ${c.window.idleMinutes} min`); continue; }
        const why = outranks ? `${rankText(rk)} outranks the pending LLM work (${className(pend.best)})` : `the LLM queue was idle for ${idleMin.toFixed(1)} min`;
        j.why = `window: ${why}`;
        const parallel = state.parallelTarget;
        decide(outranks ? 'window.outranks' : 'window.idle', `open a GPU window for ${j.id} step ${st.name}`, why, { job: j.id, ...(parallel ? { parallel } : {}) });
        j.runs[j.step] = null; j.state = 'running'; saveJob(j);
        const w = gpuWindow.open({ reason: `${j.name}/${st.name} (rule ${outranks ? 'window.outranks' : 'window.idle'})`, run: st.command, cwd: st.cwd, jobId: j.id,
          startEnv: parallel ? { [c.qwen.parallelEnv]: String(parallel) } : null,
          runFn: async ({ record }) => {
            // A drain may take minutes, and the server has only just released
            // its memory. Measure here, before starting the actual process.
            let sample;
            try { sample = await sense?.(); } catch { /* defer on a failed reading */ }
            if (j.state !== 'running') return { code: 1 };
            const available = sample?.memAvailableGiB, disk = sample?.diskFreeGiB;
            let wait;
            if (!Number.isFinite(available) || !Number.isFinite(disk)) wait = 'missing memory or disk sample';
            else if (disk < c.disk.minFreeGiB) wait = `disk free ${disk} GiB < ${c.disk.minFreeGiB} GiB`;
            else if (available - need < c.memory.marginGiB) wait = `MemAvailable ${available} GiB - need ${need} GiB < margin ${c.memory.marginGiB} GiB`;
            if (wait) {
              state.windowRetryAt = now() + c.window.retryAfterMs;
              j.state = 'queued'; j.why = wait; saveJob(j); saveState();
              decide('admit.exclusive', `wait ${j.id}`, wait, { job: j.id });
              return { code: 1 };
            }
            decide('admit.exclusive', `start ${j.id} step ${st.name}`, `MemAvailable ${available} GiB, need ${need} GiB, disk free ${disk} GiB`, { job: j.id });
            const result = await startStep(j, { onPid: record, sample });
            finishStep(j, result);
            return result;
          } });
        j.window = w.id; saveJob(j);
        gpuWindow.wait().then(() => {
          const cur = gpuWindow.status().current;
          if (j.state === 'running' && cur?.id === w.id && cur.result === 'given up: not drained') { state.windowRetryAt = now() + c.window.retryAfterMs; j.state = 'queued'; j.why = 'the window was given up (not drained)'; saveJob(j); decide('window.open', `given up for ${j.id}`, 'the LLM work did not drain in time'); saveState(); }
          else if (cur?.id === w.id && j.state === 'running' && !children.has(j.id)) { j.state = 'queued'; j.why = `window ${w.id} ended before the step started (${cur.error ?? cur.result})`; saveJob(j); }
        });
        break; // one window at a time
      }

      // qwen.parallel: the slot count for the next start in a window
      const hist = history.filter((h) => h.deferred != null);
      if (hist.length >= 20 && s.slots?.total) {
        const cur = state.parallelTarget ?? s.slots.total;
        const share = hist.filter((h) => h.deferred > 0).length / hist.length;
        const minMem = Math.min(...hist.map((h) => h.mem ?? Infinity));
        let target = cur;
        if (state.parallelLowered) target = Math.max(c.qwen.minParallel, cur - c.qwen.parallelStep);
        else if (share > c.qwen.deferredShare && minMem >= c.memory.lowGiB) target = Math.min(c.qwen.maxParallel, cur + c.qwen.parallelStep);
        if (target !== (state.parallelTarget ?? s.slots.total)) { decide('qwen.parallel', `next start with ${target} slots (now ${s.slots.total})`, state.parallelLowered ? 'a memory ladder fired since the last start' : `requests deferred in ${(share * 100).toFixed(0)}% of the history, MemAvailable stayed >= ${minMem} GiB`); state.parallelTarget = target; }
        state.parallelLowered = false;
      }
      saveState();
      return s;
    } finally { ticking = false; }
  }

  /** After a server start: steps that still run are adopted (their output and exit files are followed). */
  function recover() {
    for (const j of jobs.values()) {
      if (j.state !== 'running') continue;
      const run = j.runs[j.step];
      if (run?.pid && run.pidStart != null && processStart(run.pid) === run.pidStart) { decide('recover', `adopted ${j.id} step ${run.name}`, `pid ${run.pid} still runs`, { job: j.id }); continue; }
      if (run?.exitFile && fs.existsSync(run.exitFile)) { finishStep(j, { code: exitCode(run.exitFile) }); continue; }
      // An interrupted window with no child is queued like any missing step.
      // windowOpen() prevents a second launch while the proxy restores the server.
      j.state = 'queued'; j.why = 'the server stopped while this step ran; queued again'; saveJob(j);
      decide('recover', `queued ${j.id} again`, 'its step was no longer running after a server restart', { job: j.id });
    }
  }
  const start = () => { recover(); timer = setInterval(() => { tick().catch((e) => log(`scheduler tick failed: ${e.message}`)); }, c.tickMs); timer.unref?.(); };
  const stop = () => { clearInterval(timer); timer = null; };
  function status() {
    return { config: c, state: { ...state }, running: runningJobs().map((j) => ({ id: j.id, name: j.name, step: stepOf(j)?.name, mode: stepOf(j)?.mode, priority: rankOf(j).level, why: j.why, progress: j.runs[j.step]?.progress ?? null, fraction: j.runs[j.step]?.fraction ?? null, lastProgressAt: j.runs[j.step]?.lastProgressAt ? new Date(j.runs[j.step].lastProgressAt).toISOString() : null, peakGiB: j.runs[j.step]?.peakGiB ?? null })),
      queue: queuedJobs().map((j) => { const rk = rankOf(j); return { id: j.id, name: j.name, step: stepOf(j)?.name, mode: stepOf(j)?.mode, priority: rk.level, priorityWhy: `${rk.source}${rk.urgent ? ', +20 deadline' : ''}${rk.aged ? `, +${rk.aged} aging` : ''}`, needGiB: needOf(j), why: j.why }; }),
      recent: [...jobs.values()].filter((j) => !LIVE.has(j.state)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 10).map((j) => ({ id: j.id, name: j.name, state: j.state, why: j.why })),
      history: history.slice(-60), decisions: decisions.slice(-30), peaks,
      capacity: { ...capacity.view(), mode: cap.mode, level: limiter()?.maxConcurrent ?? null, trial: cap.trial, calibration: cap.cal ? { levels: cap.cal.levels, level: cap.cal.levels[cap.cal.i] ?? null, phase: cap.cal.phase, from: cap.cal.from, results: cap.cal.results, startedAt: new Date(cap.cal.startedAt).toISOString() } : null, floor: cap.floor, lowCap: limiter()?.lowCap ?? null, last: cap.last, config: c.concurrency } };
  }
  /**
   * The dry run of a chain: each step with its command, mode, memory need (declared and learned), inputs that are missing, and the
   * rule that would decide its start now, from the latest measurements. Nothing is started.
   */
  function plan({ name, priority = 'normal', steps }) {
    const last = history.at(-1) ?? {};
    const pend = pendingLlm();
    const holders = lockHolders_();
    const eff = priorities.effective({ workflow: name, declared: priority }, { now: now() });
    return { name, priority: eff.level, prioritySource: eff.source + (eff.urgent ? ', +20 deadline' : ''), measured: last.t ? { at: new Date(last.t).toISOString(), memAvailableGiB: last.mem, diskFreeGiB: last.disk, gpuUtil: last.gpu, serverHealthy: last.healthy, llmBusy: pend.busy, llmBestPending: pend.best == null ? null : className(pend.best) } : 'no measurement yet (the scheduler has not ticked)',
      steps: steps.map((st) => {
        const learned = peaks[`${name}/${st.name}`] ?? [];
        const need = Math.max(st.memGiB ?? 0, ...learned);
        const missing = Object.entries(st.inputs ?? {}).filter(([, v]) => typeof v === 'string' && v.startsWith('/') === false && st.cwd && /[/.]/.test(v) && !fs.existsSync(path.resolve(st.cwd, v))).map(([k, v]) => `${k}: ${v}`);
        let rule;
        if (st.mode === 'decision') rule = `workflow.decision: go on when ${st.decision.rule} (values ${Object.entries(st.decision.values ?? {}).map(([k, v]) => `${k}=${v}`).join(', ')})`;
        else if (last.disk != null && last.disk < c.disk.minFreeGiB) rule = `admit.disk: waits, disk free ${last.disk} GiB < ${c.disk.minFreeGiB} GiB`;
        else if (st.mode === 'cpu' || st.mode === 'shared') rule = last.mem == null ? `admit.${st.mode}: needs MemAvailable - ${need} GiB >= ${c.memory.marginGiB} GiB` : `admit.${st.mode}: ${last.mem - need >= c.memory.marginGiB ? 'would start' : 'would wait'} (MemAvailable ${last.mem} GiB - need ${need} GiB vs margin ${c.memory.marginGiB} GiB)`;
        else if (runningJobs().some((other) => stepOf(other)?.mode === 'shared')) rule = 'window.open: waits for the shared GPU step';
        else if (holders.length) rule = `window.open: waits, another program holds the GPU lock (${holders[0].line})`;
        else if (pend.best == null || priorities.effective({ kind: st.kind, declared: priority, workflow: name }, { now: now() }).level > pend.best) rule = `window.outranks: would open a GPU window now (${className(priorities.effective({ kind: st.kind, declared: priority, workflow: name }, { now: now() }).level)} outranks ${pend.best == null ? 'no pending LLM work' : className(pend.best)}): hold and drain LLM work, stop the server, run, start it again${state.parallelTarget ? ` with ${state.parallelTarget} slots (qwen.parallel)` : ''}, resume`;
        else rule = `window.idle: waits until the LLM work (${className(pend.best)}) is idle for ${c.window.idleMinutes} min, then opens a GPU window`;
        if (st.mode === 'exclusive') rule += `. After drain require fresh readings, MemAvailable >= ${need + c.memory.marginGiB} GiB and disk free >= ${c.disk.minFreeGiB} GiB`;
        return { name: st.name, kind: st.kind ?? null, priority: st.mode === 'decision' ? null : priorities.effective({ workflow: name, kind: st.kind, declared: priority }, { now: now() }).level, mode: st.mode, command: st.command ?? null, cwd: st.cwd ?? null, launcher: st.mode === 'decision' ? null : st.mode === 'cpu' || st.launcher === false ? 'none (CPU, or the script runs gpu-run.sh itself)' : launcher.join(' '),
          needGiB: need, learnedPeaksGiB: learned, progress: st.progress ?? null, progressFile: st.progressFile ?? null, stallTimeoutMs: st.stallTimeoutMs ?? null, inputs: st.inputs ?? {}, missingInputs: missing, outputs: st.outputs ?? [], checks: st.checks ?? [], rule };
      }) };
  }
  return { submit, cancel, setPriority, tick, start, stop, recover, status, plan, get: (id) => jobs.get(id) ?? null, list: () => [...jobs.values()], decisions: () => decisions.slice() };
}

// ---- decisions of a workflow: an explicit rule over numbers read from JSON files
/**
 * `decision`: {values: {name: "file.json#path.to.number"}, rule: "a >= b + 0.5 && c >= d", then?: text}. The rule is a small
 * expression language: numbers, the names of `values`, + - * /, comparisons, && || ! and parentheses; nothing else is evaluated.
 */
export function evaluateDecision(decision, cwd) {
  const values = {};
  for (const [name, ref] of Object.entries(decision?.values ?? {})) {
    // A number (or numeric text) is a constant of the workflow, such as a threshold given as a parameter.
    if (typeof ref === 'number' || /^-?\d+(\.\d+)?$/.test(String(ref).trim())) { values[name] = Number(ref); continue; }
    const [file, at = ''] = String(ref).split('#');
    let v;
    try { v = JSON.parse(fs.readFileSync(path.resolve(cwd, file), 'utf8')); for (const k of at.split('.').filter(Boolean)) v = v?.[k]; } catch (e) { return { take: false, reason: `value ${name}: ${ref} unreadable (${e.message})`, values }; }
    if (typeof v !== 'number' || !Number.isFinite(v)) return { take: false, reason: `value ${name}: ${ref} is not a number`, values };
    values[name] = v;
  }
  let take;
  try { take = !!evaluateRule(decision.rule, values); } catch (e) { return { take: false, reason: `rule error: ${e.message}`, values }; }
  return { take, reason: `${decision.rule} is ${take} with ${Object.entries(values).map(([k, v]) => `${k}=${v}`).join(', ')}`, values };
}
export function evaluateRule(rule, values) {
  const tokens = String(rule).match(/\s*(\d+(?:\.\d+)?|[A-Za-z_]\w*|&&|\|\||>=|<=|==|!=|[-+*/()<>!])/gy);
  if (!tokens || tokens.join('').replace(/\s/g, '') !== String(rule).replace(/\s/g, '')) throw new Error(`unreadable rule: ${rule}`);
  const t = tokens.map((x) => x.trim()); let i = 0;
  const peek = () => t[i], take = () => t[i++];
  const primary = () => {
    const x = take();
    if (x === undefined) throw new Error('unexpected end of the rule');
    if (x === '(') { const v = or(); if (take() !== ')') throw new Error('missing )'); return v; }
    if (x === '!') return !primary();
    if (x === '-') return -primary();
    if (/^\d/.test(x)) return Number(x);
    if (/^[A-Za-z_]/.test(x)) { if (!Object.hasOwn(values, x)) throw new Error(`unknown name ${x}`); return values[x]; }
    throw new Error(`unexpected ${x}`);
  };
  const mul = () => { let v = primary(); while (['*', '/'].includes(peek())) { const o = take(), r = primary(); v = o === '*' ? v * r : v / r; } return v; };
  const add = () => { let v = mul(); while (['+', '-'].includes(peek())) { const o = take(), r = mul(); v = o === '+' ? v + r : v - r; } return v; };
  const cmp = () => { let v = add(); while (['<', '>', '<=', '>=', '==', '!='].includes(peek())) { const o = take(), r = add(); v = { '<': v < r, '>': v > r, '<=': v <= r, '>=': v >= r, '==': v === r, '!=': v !== r }[o]; } return v; };
  const and = () => { let v = cmp(); while (peek() === '&&') { take(); const r = cmp(); v = v && r; } return v; };
  const or = () => { let v = and(); while (peek() === '||') { take(); const r = and(); v = v || r; } return v; };
  const v = or();
  if (i !== t.length) throw new Error(`unexpected ${t[i]}`);
  return v;
}
