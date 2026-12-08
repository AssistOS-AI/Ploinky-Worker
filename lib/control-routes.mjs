// HTTP routes of the control plane (all under /v1/control) and the status view.
//   GET  /v1/control/status                    jobs, upstreams (slots, queues, held requests, the server's own /metrics and /slots),
//                                              the GPU window, and the cost per purpose of paid upstreams over 24 h
//   GET  /v1/control/jobs[?all=1]              jobs (live and those ended in the last 24 h; all=1: every job)
//   POST /v1/control/jobs                      {kind: external|workflow, purpose, priority, name, upstreams, total, paused,
//                                              workflow only: task | taskFile, rows | rowsFile | input, cwd, parallel}
//   GET  /v1/control/jobs/<id>                 one job; GET /v1/control/jobs/<id>/results?limit=N the last results of a workflow
//   POST /v1/control/jobs/<id>/<action>        pause | resume | cancel | finish {state, error} | progress {done, failed, total, note, add}
//   GET  /v1/control/host-ops                  the allow-listed host operations
//   POST /v1/control/gpu-window                {reason, run, cwd}: opens a GPU window (409 when one is open)
//   GET  /v1/control/gpu-window                the open or last window and the recent history
//   GET  /v1/control/slot-cache                the slot view and prompt-cache measures of each llama.cpp upstream (slot-cache.mjs)
//   POST /v1/control/slot-cache                {upstream, enabled}: switches prompt-cache-aware slot placement at runtime
import { sharedBatchCalibrator } from './batch-calibration.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { loadTask } from './pworker/task.mjs';
import { loadKind, loadWorkflow, instantiate } from './job-templates.mjs';
import { ControlError } from './control.mjs';
import { httpFetch } from './http-fetch.mjs';

/**
 * The llama-server figures of an upstream that sets `serverStats: true`: busy slots of /slots (and the context of a slot), the
 * gauges and counters of /metrics, and with `props` the model of /props (the server's configuration: slots, context, model).
 */
export async function serverStats(baseUrl, { fetchImpl = httpFetch, props = false } = {}) {
  const out = {};
  try {
    const r = await fetchImpl(baseUrl + '/slots', { signal: AbortSignal.timeout(2000) });
    const s = r.ok ? await r.json() : null;
    if (Array.isArray(s)) out.slots = { total: s.length, busy: s.filter((x) => x.is_processing).length, nCtx: Number(s[0]?.n_ctx) || null };
  } catch (e) { out.slotsError = e.message; }
  if (props) {
    try {
      const r = await fetchImpl(baseUrl + '/props', { signal: AbortSignal.timeout(2000) });
      const p = r.ok ? await r.json() : null;
      if (p) out.props = { model: p.model_alias || p.model_path || null, totalSlots: Number(p.total_slots) || null };
    } catch (e) { out.propsError = e.message; }
  }
  try {
    const r = await fetchImpl(baseUrl + '/metrics', { signal: AbortSignal.timeout(2000) });
    const text = r.ok ? await r.text() : '';
    const want = { 'llamacpp:requests_processing': 'requestsProcessing', 'llamacpp:requests_deferred': 'requestsDeferred', 'llamacpp:predicted_tokens_seconds': 'predictedTokensPerSecond',
      'llamacpp:prompt_tokens_seconds': 'promptTokensPerSecond', 'llamacpp:tokens_predicted_total': 'tokensPredictedTotal', 'llamacpp:tokens_predicted_seconds_total': 'tokensPredictedSecondsTotal', 'llamacpp:prompt_tokens_total': 'promptTokensTotal', 'llamacpp:n_busy_slots_per_decode': 'busySlotsPerDecode' };
    const m = {};
    for (const line of text.split('\n')) { const [k, v] = line.split(' '); if (want[k]) m[want[k]] = Number(v); }
    if (Object.keys(m).length) out.metrics = m;
  } catch (e) { out.metricsError = e.message; }
  return out;
}

/** Exit codes of `pworker wait`: what a finished job, GPU job or window ended as. */
export const WAIT_CODES = Object.freeze({ completed: 0, done: 0, failed: 1, cancelled: 2, stalled: 3, timeout: 4, unknown: 6 });

export function createControlRoutes({ control, workflows, gpuWindow, hostOps, core, scheduler = null, priorities = null, home = null, kindsDir = null, fetchImpl = httpFetch }) {
  /** The state of a job (job-...), a GPU job or chain (gpu-...) or a GPU window (gw-...), and whether it has ended. */
  function outcome(id) {
    if (/^job-/.test(id)) { const j = control.get(id); return j ? { id, type: 'job', state: j.state, ended: ['completed', 'failed', 'cancelled'].includes(j.state), why: j.error ?? null } : null; }
    if (/^gpu-/.test(id)) { const j = scheduler?.get(id); return j ? { id, type: 'gpu-job', state: j.state, ended: ['done', 'failed', 'cancelled', 'stalled'].includes(j.state), why: j.why, step: j.steps[j.step]?.name ?? null } : null; }
    if (/^gw-/.test(id)) { const w = gpuWindow?.status().current; if (!w || w.id !== id) return null; return { id, type: 'gpu-window', state: w.state, ended: ['done', 'failed'].includes(w.state), why: w.error ?? w.result }; }
    return null;
  }
  function events(since, limit = 500) {
    const file = path.join(home ?? '', 'control', 'events.jsonl');
    let lines = [];
    try { lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* none yet */ }
    const t = since ? Date.parse(since) : 0;
    return lines.filter((e) => Date.parse(e.at) >= t).slice(-limit);
  }
  /** A chain from a request: {workflow: file, params} (a workflow of kinds), {kind, params} (one job of a kind), or {steps} as they are. */
  function chainOf(body) {
    const dir = body.kindsDir ?? kindsDir;
    if (body.workflow) { if (!dir) throw new ControlError(400, 'invalid_job', 'no kinds folder (scheduler.kindsDir)'); const w = loadWorkflow(body.workflow, body.params ?? {}, { kindsDir: dir }); return { name: body.name ?? w.name, steps: w.steps, priority: body.priority ?? w.steps.find((s) => s.priority)?.priority ?? 'normal', source: body.workflow }; }
    if (body.kind) { if (!dir) throw new ControlError(400, 'invalid_job', 'no kinds folder (scheduler.kindsDir)'); const st = instantiate(loadKind(dir, body.kind), body.params ?? {}); return { name: body.name ?? body.kind, steps: [st], priority: body.priority ?? st.priority ?? 'normal', source: body.kind }; }
    return { name: body.name, steps: body.steps, priority: body.priority ?? 'normal' };
  }
  async function status() {
    const now = Date.now();
    const upstreams = {};
    for (const [name, l] of Object.entries(core.limiters)) {
      const up = core.config.upstreams[name];
      // idle upstreams are left out, except the engines of pools (lanes) that served in the last 10 minutes
      const recentLane = core.lanes?.()?.status?.().members?.some((m) => m.upstream === name && m.enabled) && Object.keys(l.byPurpose?.(now) ?? {}).length > 0;
      if (!up?.serverStats && !l.active && !l.depth && !control.heldCount(name) && !recentLane) continue;
      upstreams[name] = { byPurpose: l.byPurpose?.(now) ?? {}, fairShare: l.fairShare ?? false, slotsBusy: l.active, maxConcurrent: l.maxConcurrent, backgroundReserve: l.backgroundReserve, lowCap: l.lowCap ?? null, lowBelow: l.lowBelow ?? null, queued: l.queued(), headWait: l.headWait?.(now) ?? null, held: control.heldCount(name),
        holds: control.holds()[name] ?? [], pausedUntil: l.pausedUntil > now ? new Date(l.pausedUntil).toISOString() : null,
        ...(up?.serverStats ? { server: await serverStats(core.upstreams[name].baseUrl, { fetchImpl }) } : {}),
        ...(core.slotCaches?.[name] ? { slotCache: core.slotCaches[name].view() } : {}) };
    }
    // Cost per purpose of the paid upstreams (those with a key, and the command-line clients) over the last 24 hours, from the
    // request log: USD, the clients' own credits (Copilot AI credits) and the split per upstream.
    const cost = {};
    for (const r of core.monitor.records) {
      if (r.t < now - 86400_000 || !r.upstream || r.upstream === 'cache' || r.upstream === 'proxy') continue;
      const u = core.upstreams[r.upstream];
      if (!u || (u.noKey && u.kind !== 'cli')) continue;
      const e = (cost[r.purpose || '-'] ??= { requests: 0, usd: 0, credits: 0, inTokens: 0, outTokens: 0, byUpstream: {} });
      e.requests += 1; e.usd = +(e.usd + (r.usd || 0)).toFixed(6); e.credits = +(e.credits + (r.credit_cost || 0)).toFixed(4); e.inTokens += r.in_tokens || 0; e.outTokens += r.out_tokens || 0;
      const b = (e.byUpstream[r.upstream] ??= { requests: 0, errors: 0, usd: 0, credits: 0 });
      b.requests += 1; if (r.status >= 400) b.errors += 1; b.usd = +(b.usd + (r.usd || 0)).toFixed(6); b.credits = +(b.credits + (r.credit_cost || 0)).toFixed(4);
    }
    // Use per virtual model (a pool named as the request's model, e.g. sg-judge), last 24 hours: calls per engine, failures, cost.
    const virtual = {};
    for (const r of core.monitor.records) {
      if (r.t < now - 86400_000 || !r.model || !core.pools?.[r.model] || !r.upstream || r.upstream === 'cache') continue;
      const e = (virtual[r.model] ??= { calls: 0, errors: 0, usd: 0, credits: 0, byUpstream: {} });
      e.calls += 1; if (r.status >= 400) e.errors += 1; e.usd = +(e.usd + (r.usd || 0)).toFixed(6); e.credits = +(e.credits + (r.credit_cost || 0)).toFixed(4);
      const b = (e.byUpstream[r.upstream] ??= { calls: 0, errors: 0, meanMs: 0 });
      b.meanMs = Math.round((b.meanMs * b.calls + (r.latency_ms || 0)) / (b.calls + 1)); b.calls += 1; if (r.status >= 400) b.errors += 1;
    }
    // the batch sizes of batched phases (batch-calibration.mjs): chosen size, the table of sizes tried, running calibrations
    const batching = home ? sharedBatchCalibrator(path.join(home, 'control', 'batch-sizes.json')).view() : null;
    return { at: new Date(now).toISOString(), jobs: control.list().map(control.view), upstreams, batching, scheduler: scheduler ? scheduler.status() : { configured: false }, gpuWindow: gpuWindow ? gpuWindow.status() : { configured: false }, costByPurpose24h: cost, virtualModels24h: virtual, lanes: core.lanesStatus?.() ?? null, priorities: { file: priorities?.file ?? null, error: priorities?.error?.() ?? null } };
  }

  function resolveSubmission(body) {
    if (body.kind !== 'workflow') return control.create(body);
    let task = body.task;
    if (task == null && typeof body.taskFile === 'string') {
      if (!path.isAbsolute(body.taskFile) || !fs.existsSync(body.taskFile)) throw new ControlError(400, 'invalid_job', `task file not found: ${body.taskFile}`);
      return loadTask(body.taskFile).then((t) => workflows.submit({ ...body, task: t, file: body.taskFile }));
    }
    return workflows.submit({ ...body, task });
  }

  return async function routes(req, res, url, { sendJson, readJson }) {
    const p = url.pathname;
    if (!p.startsWith('/v1/control/')) return false;
    try {
      if (req.method === 'GET' && p === '/v1/control/status') return sendJson(res, 200, await status());
      if (p === '/v1/control/slot-cache') {
        const all = core.slotCaches ?? {};
        if (req.method === 'GET') return sendJson(res, 200, { data: Object.values(all).map((c) => c.view()) });
        if (req.method === 'POST') {
          const body = (await readJson(req)) ?? {};
          const c = all[body.upstream];
          if (!c) return sendJson(res, 404, { error: { type: 'not_found', message: `no slot cache for upstream ${body.upstream} (slotCache or serverStats in its provider)` } });
          if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { error: { type: 'invalid_request', message: 'enabled must be true or false' } });
          c.setEnabled(body.enabled);
          return sendJson(res, 200, c.view());
        }
      }
      if (req.method === 'GET' && p === '/v1/control/jobs') return sendJson(res, 200, { data: control.list({ all: url.searchParams.get('all') === '1' }).map(control.view) });
      if (req.method === 'POST' && p === '/v1/control/jobs') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ControlError(400, 'invalid_job', 'a job object is required');
        const job = await resolveSubmission(body);
        return sendJson(res, 201, control.view(job));
      }
      const m = /^\/v1\/control\/jobs\/([^/]+)(?:\/([a-z]+))?$/.exec(p);
      if (m) {
        const id = decodeURIComponent(m[1]), action = m[2] ?? null;
        if (req.method === 'GET' && !action) { const j = control.get(id); return j ? sendJson(res, 200, control.view(j)) : sendJson(res, 404, { error: { type: 'not_found', message: `no job ${id}` } }); }
        if (req.method === 'GET' && action === 'results') return sendJson(res, 200, { data: workflows.resultsOf(id, { limit: Math.min(10000, Number(url.searchParams.get('limit')) || 100) }) });
        if (req.method === 'POST') {
          const body = (await readJson(req)) ?? {};
          const by = typeof body.by === 'string' && body.by ? body.by.slice(0, 80) : undefined;
          const j = action === 'pause' ? control.pause(id, by ?? 'user') : action === 'resume' ? control.resume(id, by ?? null) : action === 'cancel' ? control.cancel(id)
            : action === 'finish' ? control.finish(id, body) : action === 'progress' ? control.progress(id, body) : null;
          if (!j) return sendJson(res, 404, { error: { type: 'not_found', message: `unknown action ${action}` } });
          return sendJson(res, 200, control.view(j));
        }
      }
      if (p.startsWith('/v1/control/gpu-jobs') || p === '/v1/control/scheduler') {
        if (!scheduler) return sendJson(res, 404, { error: { type: 'not_configured', message: 'no GPU scheduler (scheduler and gpuWindow sections)' } });
        if (req.method === 'GET' && p === '/v1/control/scheduler') return sendJson(res, 200, scheduler.status());
        if (req.method === 'GET' && p === '/v1/control/gpu-jobs') return sendJson(res, 200, { data: scheduler.list() });
        if (req.method === 'POST' && (p === '/v1/control/gpu-jobs' || p === '/v1/control/gpu-jobs/plan')) {
          const body = (await readJson(req)) ?? {};
          let chain;
          try { chain = chainOf(body); } catch (e) { throw e instanceof ControlError ? e : new ControlError(400, 'invalid_job', e.message); }
          if (p.endsWith('/plan')) return sendJson(res, 200, scheduler.plan(chain));
          return sendJson(res, 201, scheduler.submit(chain));
        }
        const g = /^\/v1\/control\/gpu-jobs\/([^/]+)(?:\/(cancel))?$/.exec(p);
        if (g && req.method === 'GET' && !g[2]) { const j = scheduler.get(decodeURIComponent(g[1])); return j ? sendJson(res, 200, j) : sendJson(res, 404, { error: { type: 'not_found', message: `no GPU job ${g[1]}` } }); }
        if (g && req.method === 'POST' && g[2] === 'cancel') return sendJson(res, 200, scheduler.cancel(decodeURIComponent(g[1])));
      }
      if (req.method === 'GET' && p === '/v1/control/events') return sendJson(res, 200, { data: events(url.searchParams.get('since'), Math.min(5000, Number(url.searchParams.get('limit')) || 500)) });
      if (req.method === 'GET' && p === '/v1/control/priorities') return sendJson(res, 200, { file: priorities?.file ?? null, error: priorities?.error?.() ?? null, priorities: priorities?.get() ?? null });
      const pr = /^\/v1\/control\/priority\/([^/]+)$/.exec(p);
      if (pr && req.method === 'POST') {
        // A runtime change of the priority of a job (job-...) or a GPU job or workflow chain (gpu-...): {priority: 1..100 | class, by}.
        const id = decodeURIComponent(pr[1]), body = (await readJson(req)) ?? {};
        const by = typeof body.by === 'string' && body.by.trim() ? body.by.trim().slice(0, 80) : 'http';
        if (/^job-/.test(id)) { const j = control.setPriority(id, body.priority, { by }); return sendJson(res, 200, { id, type: 'job', priority: control.levelOf(id), log: j.priorityLog }); }
        if (/^gpu-/.test(id) && scheduler) { const j = scheduler.setPriority(id, body.priority, { by }); return sendJson(res, 200, { id, type: 'gpu-job', priority: j.priorityOverride, log: j.priorityLog }); }
        return sendJson(res, 404, { error: { type: 'not_found', message: `nothing named ${id}` } });
      }
      const w = /^\/v1\/control\/wait\/([^/]+)$/.exec(p);
      if (w && req.method === 'GET') {
        // A long poll: answers when the thing ended, or after `seconds` (at most 60) with ended false.
        const id = decodeURIComponent(w[1]), until = Date.now() + Math.min(60, Math.max(0, Number(url.searchParams.get('seconds')) || 0)) * 1000;
        let o = outcome(id);
        while (o && !o.ended && Date.now() < until) { await new Promise((r) => setTimeout(r, 1000)); o = outcome(id); }
        return o ? sendJson(res, 200, { ...o, code: o.ended ? WAIT_CODES[o.state] ?? 1 : null }) : sendJson(res, 404, { error: { type: 'not_found', message: `nothing named ${id}` } });
      }
      if (req.method === 'GET' && p === '/v1/control/host-ops') return sendJson(res, 200, { data: hostOps ? hostOps.list() : [] });
      if (p === '/v1/control/gpu-window') {
        if (!gpuWindow) return sendJson(res, 404, { error: { type: 'not_configured', message: 'no gpuWindow section in the configuration' } });
        if (req.method === 'GET') return sendJson(res, 200, gpuWindow.status());
        if (req.method === 'POST') { const body = (await readJson(req)) ?? {}; return sendJson(res, 202, gpuWindow.open(body)); }
      }
      return sendJson(res, 404, { error: { type: 'not_found', message: `${req.method} ${p}` } });
    } catch (e) {
      const status = e instanceof ControlError ? e.status : e.status ?? 400;
      return sendJson(res, status, { error: { type: e.type ?? (status === 409 ? 'conflict' : 'invalid_request'), message: e.message } });
    }
  };
}
