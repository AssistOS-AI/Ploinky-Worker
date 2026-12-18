// GPU windows: the local model server gives the GPU to one command (a training) and gets it back, with nothing lost.
//
// `open({reason, run, cwd})` does, in order, and records each step in <home>/control/gpu-window.json and the log
// <home>/control/gpu-windows.log (the command's own output goes to <home>/logs/gpu-window-<id>.log):
//   1. hold   the configured upstream is held (new requests to it wait in the proxy) and every running job that uses it is paused;
//   2. drain  wait until no request to it is queued or running in this proxy (and, with `waitServerIdle`, until the server's
//             /slots shows no busy slot: clients that do not go through this proxy); past `drainTimeoutMs` the window is given
//             up and everything is resumed, without stopping the server;
//   3. stop   the configured stop command (the owner's script: tools/local-llm.sh stop), never a signal of ours to the server;
//   4. run    the command, through the configured GPU launcher (tools/gpu-run.sh: the machine's GPU lock and memory watchdog),
//             in a process group of its own;
//   5. start  the configured start command (tools/local-llm.sh start --wait), then wait for the server's health; tried
//             `startAttempts` times;
//   6. resume the hold is released and the jobs this window paused are resumed (a job a person paused stays paused).
// With neverStartModels, step 5 restores only an upstream healthy before step 3. Step 6 always runs. A second window is refused while one is open. A server
// restarted in the middle continues the window from its record: a command still running is waited for, then 5 and 6 follow.
// Nothing here starts or stops a model by itself: only `open` (a person's or a coordinator's request) does, through the scripts.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { httpFetch } from './http-fetch.mjs';

const OPEN_STATES = new Set(['holding', 'draining', 'stopping', 'running', 'starting', 'resuming']);
const sleepFor = (ms) => new Promise((r) => setTimeout(r, ms));

/** The start time of a process (Linux /proc/<pid>/stat field 22), or null when there is no such process. */
export function processStart(pid) {
  try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[19] ?? null; } catch { return null; }
}

export function validateGpuWindow(c) {
  if (!c) return null;
  const argv = (v, where) => { if (!Array.isArray(v) || !v.length || !v.every((a) => typeof a === 'string' && a)) throw new Error(`gpuWindow.${where} must be a non-empty list of strings`); };
  if (typeof c.upstream !== 'string' || !c.upstream) throw new Error('gpuWindow.upstream names the upstream of the local server');
  for (const k of ['stop', 'start']) { if (!c[k] || typeof c[k] !== 'object') throw new Error(`gpuWindow.${k} must be {argv, cwd, env?}`); argv(c[k].argv, `${k}.argv`); if (typeof c[k].cwd !== 'string' || !path.isAbsolute(c[k].cwd)) throw new Error(`gpuWindow.${k}.cwd must be an absolute directory`); }
  argv(c.launcher, 'launcher');
  if (typeof c.health !== 'string' || !/^https?:\/\//.test(c.health)) throw new Error('gpuWindow.health must be the server\'s health URL');
  return c;
}

/**
 * `config`: the `gpuWindow` section; `control`: the control plane; `inFlight(upstream)`: requests queued or running in this proxy;
 * `home`: the Pworker home. Seams for tests: `fetchImpl`, `sleep`, `pollMs`.
 */
export function createGpuWindow({ config, restoreOnlyIfHealthy = false, control, inFlight, home, fetchImpl = httpFetch, sleep = sleepFor, pollMs = 1000, log = () => {} }) {
  const c = validateGpuWindow(config);
  const dir = path.join(home, 'control');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const recordFile = path.join(dir, 'gpu-window.json');
  const historyFile = path.join(dir, 'gpu-windows.log');
  const logDir = path.join(home, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  let current = null; // the record of the open window
  let task = null; // its running procedure
  const runners = new Map(); // window id -> the scheduler's step runner

  const save = () => { const tmp = recordFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, recordFile); };
  const note = (text) => {
    const line = `${new Date().toISOString()} ${current?.id ?? '-'} ${text}`;
    fs.appendFileSync(historyFile, line + '\n');
    if (current) { current.steps.push({ at: new Date().toISOString(), text }); save(); }
    log(`gpu window: ${text}`);
  };
  const step = (state) => { current.state = state; note(`state ${state}`); };
  const readRecord = () => { try { return JSON.parse(fs.readFileSync(recordFile, 'utf8')); } catch { return null; } };

  /** Runs one command (argv, cwd, env additions) with its output appended to the window's log; resolves {code, signal}. */
  function command(argv, { cwd, env = {}, timeoutMs = null, record = null }) {
    return new Promise((resolve) => {
      const out = fs.openSync(current.logFile, 'a', 0o600);
      fs.writeSync(out, `\n${new Date().toISOString()} $ ${JSON.stringify(argv)} (cwd ${cwd})\n`);
      let child;
      try { child = spawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', out, out] }); }
      catch (e) { fs.closeSync(out); resolve({ code: null, error: e.message }); return; }
      fs.closeSync(out);
      if (record) record(child.pid);
      let timer = null;
      if (timeoutMs) timer = setTimeout(() => { note(`time limit ${timeoutMs} ms reached for ${argv[0]}: SIGTERM to its process group`); try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } }, timeoutMs);
      child.once('error', (e) => { clearTimeout(timer); resolve({ code: null, error: e.message }); });
      child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    });
  }
  /** A server command outside any window (the scheduler's rules): its output goes to the history log's folder. */
  function commandOutside(argv, { cwd, env = {} }) {
    return new Promise((resolve) => {
      const out = fs.openSync(path.join(logDir, 'gpu-scheduler-commands.log'), 'a', 0o600);
      fs.writeSync(out, `\n${new Date().toISOString()} $ ${JSON.stringify(argv)} (cwd ${cwd})\n`);
      let child;
      try { child = spawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', out, out] }); } catch (e) { fs.closeSync(out); resolve({ code: null, error: e.message }); return; }
      fs.closeSync(out);
      fs.appendFileSync(historyFile, `${new Date().toISOString()} - rule command ${JSON.stringify(argv)}\n`);
      child.once('error', (e) => resolve({ code: null, error: e.message }));
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
  }
  async function healthy() { try { const r = await fetchImpl(c.health, { signal: AbortSignal.timeout(3000) }); await r.text?.().catch?.(() => {}); return r.ok; } catch { return false; } }
  async function busySlots() {
    if (!c.slots) return 0;
    try { const r = await fetchImpl(c.slots, { signal: AbortSignal.timeout(3000) }); const s = await r.json(); return Array.isArray(s) ? s.filter((x) => x.is_processing).length : 0; } catch { return 0; }
  }

  async function holdAndPause() {
    step('holding');
    control.hold(c.upstream, `gpu-window:${current.id}`);
    for (const j of control.list()) {
      if (j.state === 'running' && (j.upstreams ?? []).includes(c.upstream)) { control.pause(j.id, `gpu-window:${current.id}`); current.paused.push(j.id); }
    }
    note(`held ${c.upstream}; paused jobs: ${current.paused.join(', ') || 'none'}`);
  }
  async function resume() {
    step('resuming');
    control.release(c.upstream, `gpu-window:${current.id}`);
    for (const id of current.paused) { try { control.resume(id, `gpu-window:${current.id}`); } catch (e) { note(`job ${id} not resumed: ${e.message}`); } }
    note(`released ${c.upstream}; resumed jobs: ${current.paused.join(', ') || 'none'}`);
  }
  async function drain() {
    step('draining');
    const limit = c.drainTimeoutMs ?? 30 * 60_000, t0 = Date.now();
    for (;;) {
      const mine = inFlight(c.upstream), others = c.waitServerIdle ? await busySlots() : 0;
      if (!mine && !others) { note(`drained after ${Date.now() - t0} ms`); return true; }
      if (Date.now() - t0 > limit) { note(`not drained after ${limit} ms (${mine} requests of this proxy, ${others} busy server slots): the window is given up`); return false; }
      await sleep(pollMs);
    }
  }
  async function startServer() {
    step('starting');
    const attempts = c.startAttempts ?? 3;
    for (let k = 1; k <= attempts; k++) {
      // `startEnv` of the window (the scheduler's slot-count rule) overrides the configured start environment, only at this start.
      const r = await command(c.start.argv, { cwd: c.start.cwd, env: { ...(c.start.env ?? {}), ...(current.startEnv ?? {}) }, timeoutMs: c.startTimeoutMs ?? 30 * 60_000 });
      note(`start command (attempt ${k}) exit ${r.code ?? r.signal ?? r.error}`);
      const t0 = Date.now();
      while (Date.now() - t0 < (c.healthTimeoutMs ?? 10 * 60_000)) { if (await healthy()) { note('server healthy'); return true; } await sleep(pollMs * 5); }
      note(`server not healthy after attempt ${k}`);
    }
    current.error = (current.error ? current.error + '; ' : '') + 'the server did not come back: start it with the start command';
    return false;
  }
  async function waitForPid(pid, start) {
    note(`waiting for the command, pid ${pid}, started before this server`);
    while (processStart(pid) === start && start != null) await sleep(pollMs * 5);
  }

  /** The procedure from `from` on (a fresh window starts at 'holding'; a recovered one where its record says). */
  async function procedure(from) {
    let stopped = ['running', 'starting', 'resuming'].includes(from) || (from === 'stopping');
    try {
      if (from === 'holding' || from === 'draining') {
        await holdAndPause();
        if (!(await drain())) { current.result = 'given up: not drained'; return; }
        from = 'stopping';
      } else control.hold(c.upstream, `gpu-window:${current.id}`);
      if (from === 'stopping') {
        // Record before the stop so recovery keeps an intentionally offline
        // upstream offline even if this proxy restarts during a long job.
        if (restoreOnlyIfHealthy && current.restoreServer == null) current.restoreServer = await healthy();
        step('stopping');
        stopped = true;
        const r = await command(c.stop.argv, { cwd: c.stop.cwd, env: c.stop.env ?? {}, timeoutMs: c.stopTimeoutMs ?? 5 * 60_000 });
        note(`stop command exit ${r.code ?? r.signal ?? r.error}`);
        if (r.code !== 0) { current.error = 'the stop command failed; the command was not run'; current.result = 'stop failed'; return; }
        from = 'running';
      }
      if (from === 'running') {
        if (current.commandPid && current.commandStart) await waitForPid(current.commandPid, current.commandStart);
        else if (current.jobId && runners.has(current.id)) {
          // A scheduler job (gpu-scheduler.mjs) runs its own step: it spawns it through the launcher, follows its progress and stall.
          step('running');
          const r = await runners.get(current.id)({ record: (pid) => { current.commandPid = pid; current.commandStart = processStart(pid); save(); } });
          current.commandExit = r?.code ?? null;
          note(`job ${current.jobId} step ended: exit ${r?.code ?? r?.signal ?? 'unknown'}`);
          if (r?.code !== 0) current.error = `job ${current.jobId} step failed (exit ${r?.code ?? r?.signal ?? 'unknown'})`;
        } else if (current.jobId) {
          note(`job ${current.jobId}: its step is no longer running here; the window closes`);
        } else {
          step('running');
          const argv = [...c.launcher, 'bash', '-c', current.run];
          const r = await command(argv, { cwd: current.cwd, timeoutMs: c.runTimeoutMs ?? 24 * 3600_000, record: (pid) => { current.commandPid = pid; current.commandStart = processStart(pid); save(); } });
          current.commandExit = r.code ?? null; current.commandSignal = r.signal ?? null;
          note(`command exit ${r.code ?? r.signal ?? r.error}`);
          if (r.code !== 0) current.error = `the command failed (exit ${r.code ?? r.signal ?? r.error}); see ${current.logFile}`;
        }
      }
    } catch (e) {
      current.error = (current.error ? current.error + '; ' : '') + (e?.message ?? String(e));
      note(`error: ${e?.message ?? e}`);
    } finally {
      // Always resume the jobs. Only restore a server that was meant to run.
      try { if (stopped && current.restoreServer !== false && !(await healthy())) await startServer(); } catch (e) { current.error = (current.error ? current.error + '; ' : '') + `start: ${e.message}`; }
      try { await resume(); } catch (e) { current.error = (current.error ? current.error + '; ' : '') + `resume: ${e.message}`; }
      current.state = current.error ? 'failed' : 'done';
      current.result ??= current.error ? 'failed' : 'done';
      current.endedAt = new Date().toISOString();
      note(`window ${current.state}${current.error ? `: ${current.error}` : ''}`);
      try { fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ at: new Date().toISOString(), id: current.id, type: 'gpu-window', name: current.reason, state: current.state, why: current.error ?? current.result }) + '\n'); } catch { /* best effort */ }
      save();
    }
  }

  /** `runFn({record})` (the scheduler): runs a job's step instead of `run` and resolves {code}; `jobId` names the job; `startEnv` adds to the start command's environment. */
  function open({ reason, run, cwd, runFn = null, jobId = null, startEnv = null }) {
    if (typeof reason !== 'string' || !reason.trim()) throw Object.assign(new Error('a reason is required'), { status: 400 });
    if (typeof run !== 'string' || !run.trim()) throw Object.assign(new Error('a command to run is required'), { status: 400 });
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) throw Object.assign(new Error('cwd must be an existing absolute directory'), { status: 400 });
    if (current && OPEN_STATES.has(current.state)) throw Object.assign(new Error(`a GPU window is already open: ${current.id} (${current.reason}, ${current.state})`), { status: 409 });
    const id = 'gw-' + new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + '-' + randomBytes(3).toString('hex');
    current = { id, reason: reason.slice(0, 300), run, cwd, upstream: c.upstream, state: 'holding', paused: [], steps: [], openedAt: new Date().toISOString(), endedAt: null,
      commandPid: null, commandStart: null, commandExit: null, error: null, result: null, logFile: path.join(logDir, `gpu-window-${id}.log`),
      ...(jobId ? { jobId } : {}), ...(startEnv ? { startEnv } : {}) };
    if (runFn) runners.set(id, runFn);
    save();
    note(`opened: ${current.reason}; command: ${run}`);
    task = procedure('holding').finally(() => { task = null; runners.delete(id); });
    return { ...current };
  }
  /** After a server start: a window left open by the previous process continues from its record. */
  function recover() {
    const r = readRecord();
    if (!r || !OPEN_STATES.has(r.state)) { current = r; return null; }
    current = r;
    note(`recovered in state ${r.state} after a server restart`);
    task = procedure(r.state === 'resuming' ? 'starting' : r.state).finally(() => { task = null; });
    return { ...current };
  }
  const recent = (n = 10) => { try { return fs.readFileSync(historyFile, 'utf8').trim().split('\n').slice(-n); } catch { return []; } };
  /** Whether the server should be up as far as windows know (no window has it stopped). */
  const serverExpected = () => !(current && ['stopping', 'running', 'starting'].includes(current.state));
  return { config: c, open, recover, serverExpected, command: (argv, o) => (current ? command(argv, o) : commandOutside(argv, o)), status: () => ({ current: current ? { ...current } : null, open: !!current && OPEN_STATES.has(current.state), recent: recent() }), wait: () => task ?? Promise.resolve(), get: (id) => (current?.id === id ? { ...current } : null) };
}
