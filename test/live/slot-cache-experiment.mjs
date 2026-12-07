#!/usr/bin/env node
// Live experiment: prompt-cache-aware slot placement (lib/slot-cache.mjs) on and off, through a running proxy. Raw chat requests of
// several prompt families (few-shot prompts: instructions and labeled training rows, then one message) are sent in phases; before each
// phase the proxy's placement is switched (POST /v1/control/slot-cache), and each phase uses fresh families the server has never seen,
// so no phase starts warm. The phases alternate off, on, off, on, ... Measured per phase from the server's timings of each answer: the
// cache-hit share (cache_n over all prompt tokens), the mean prompt time, requests per minute (wall), and the proxy's own measures. The
// placement is left as it was found. Opt-in, not part of `npm test`; it calls a real model.
//
//   node test/live/slot-cache-experiment.mjs --data <dir of training CSVs> --out <result.json> [--proxy http://127.0.0.1:18080]
//        [--upstream qwen] [--phases 4] [--families 6] [--requests 60] [--parallel 12] [--examples 50] [--priority normal]
//        [--model qwen4-35b-a3b] [--seed 23]
//
// Use training-side data only, never an eval/ folder.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2), opt = {};
for (let i = 0; i < args.length; i++) if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[++i];
if (!opt.data || !opt.out) { console.error('usage: slot-cache-experiment.mjs --data DIR --out FILE [...]'); process.exit(2); }
if (/(^|\/)eval(\/|$)/.test(path.resolve(opt.data))) { console.error('refused: an eval/ folder'); process.exit(2); }
const proxy = (opt.proxy ?? 'http://127.0.0.1:18080').replace(/\/+$/, ''), upstream = opt.upstream ?? 'qwen';
const url = `${proxy}/u/${upstream}/v1/chat/completions`;
const PHASES = Number(opt.phases ?? 4), FAM = Number(opt.families ?? 6), REQ = Number(opt.requests ?? 60), PAR = Number(opt.parallel ?? 12), EXAMPLES = Number(opt.examples ?? 50);
const MODEL = opt.model ?? 'qwen4-35b-a3b';
let seed = Number(opt.seed ?? 23);
const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const shuffle = (a) => a.map((x) => [rand(), x]).sort((p, q) => p[0] - q[0]).map((x) => x[1]);

function csv(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ',') { row.push(f); f = ''; } else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; } else if (c !== '\r') f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}
const files = [];
(function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== 'eval') walk(p); } else if (e.name.endsWith('.csv')) files.push(p); } })(path.resolve(opt.data));
const pool = [];
for (const f of shuffle(files).slice(0, 300)) {
  const [head, ...rows] = csv(fs.readFileSync(f, 'utf8'));
  const ti = head.indexOf('text'), si = head.indexOf('sop');
  for (const r of rows) {
    const clause = (r[si] ?? '').split('\n').find((l) => / syntax\.clause /.test(l));
    if (!clause || !r[ti] || r[ti].length > 200) continue;
    const form = /form=(\w+)/.exec(clause)?.[1] ?? null, verb = /verb="([^"]+)"/.exec(clause)?.[1] ?? null;
    if (form) pool.push({ text: r[ti].replace(/\s+/g, ' '), form, verb });
  }
}
const need = PHASES * (FAM * EXAMPLES + REQ);
if (pool.length < need) { console.error(`only ${pool.length} rows found, ${need} needed`); process.exit(2); }
const rows = shuffle(pool);
let next = 0;
const take = (n) => rows.slice(next, (next += n));
const INSTRUCTIONS = [
  'You label English messages written to an assistant with the sentence form of the main clause and its main verb.',
  'Classify each message by the form of its main clause and name the verb that carries it.',
  'For the message below, give its clause form and the main verb, as in the examples.',
  'Read the message and answer with its sentence form and its main verb in lower case.',
  'Label the message: which sentence form it has, and which verb is its main verb.',
  'Decide the grammatical form of the message and its main verb, following the labeled examples.',
];
/** A fresh family: a system message (instructions and EXAMPLES labeled rows never used before). */
function family(k) {
  const ex = take(EXAMPLES).map((x) => `Message: ${x.text}\nAnswer: ${JSON.stringify({ form: x.form, verb: x.verb ?? null })}`).join('\n\n');
  return `${INSTRUCTIONS[k % INSTRUCTIONS.length]} Forms: declarative, interrogative, imperative, fragment; the verb is null for a fragment.\nAnswer with one JSON object only.\n\n${ex}`;
}
const headers = { 'content-type': 'application/json', 'x-pworker-purpose': 'pworker:slot-cache-experiment', 'x-pworker-priority': opt.priority ?? 'normal', 'x-pworker-cache': 'off', 'x-client-name': 'slot-cache-experiment' };
async function control(method, body) {
  const r = await fetch(`${proxy}/v1/control/slot-cache`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!r.ok) throw new Error(`slot-cache control: status ${r.status} ${await r.text()}`);
  return r.json();
}
async function call(system, text) {
  const t0 = Date.now();
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ model: MODEL, messages: [{ role: 'system', content: system }, { role: 'user', content: `Message: ${text}\nAnswer:` }], temperature: 0, max_tokens: 40, chat_template_kwargs: { enable_thinking: false } }), signal: AbortSignal.timeout(900_000) });
  const j = await res.json().catch(() => null), t = j?.timings ?? {};
  return { ok: res.ok && !!j?.choices?.[0], seconds: (Date.now() - t0) / 1000, promptN: t.prompt_n ?? null, cacheN: t.cache_n ?? null, promptMs: t.prompt_ms ?? null };
}

const initial = (await control('GET')).data.find((v) => v.upstream === upstream);
if (!initial) { console.error(`no slot cache for upstream ${upstream}`); process.exit(2); }
const phases = [];
try {
  for (let k = 0; k < PHASES; k++) {
    const on = k % 2 === 1;
    await control('POST', { upstream, enabled: on });
    const fams = Array.from({ length: FAM }, (_, f) => family(k * FAM + f));
    const work = take(REQ).map((x, i) => ({ system: fams[i % FAM], text: x.text }));
    const queue = [...work], out = [];
    const t0 = Date.now();
    await Promise.all(Array.from({ length: PAR }, async () => { while (queue.length) { const w = queue.shift(); out.push(await call(w.system, w.text)); } }));
    const wall = (Date.now() - t0) / 1000, ok = out.filter((r) => r.ok && r.promptN != null);
    const sum = (key) => ok.reduce((a, r) => a + (r[key] ?? 0), 0);
    const view = (await control('GET')).data.find((v) => v.upstream === upstream);
    phases.push({ phase: k + 1, placement: on ? 'on' : 'off', requests: out.length, ok: ok.length, wallSeconds: wall, requestsPerMinute: +(out.length / (wall / 60)).toFixed(1),
      cacheHitShare: sum('promptN') + sum('cacheN') ? +(sum('cacheN') / (sum('promptN') + sum('cacheN'))).toFixed(3) : null, meanPromptMs: ok.length ? Math.round(sum('promptMs') / ok.length) : null,
      meanSeconds: ok.length ? +(ok.reduce((a, r) => a + r.seconds, 0) / ok.length).toFixed(2) : null, proxyCounts: view?.counts ?? null });
    console.error(JSON.stringify(phases.at(-1)));
  }
} finally { await control('POST', { upstream, enabled: initial.enabled }).catch(() => {}); }
const agg = (mode) => { const ps = phases.filter((p) => p.placement === mode); const n = ps.reduce((a, p) => a + p.requests, 0), w = ps.reduce((a, p) => a + p.wallSeconds, 0);
  return { phases: ps.length, requests: n, requestsPerMinute: w ? +(n / (w / 60)).toFixed(1) : null, cacheHitShare: ps.length ? +(ps.reduce((a, p) => a + p.cacheHitShare, 0) / ps.length).toFixed(3) : null, meanPromptMs: ps.length ? Math.round(ps.reduce((a, p) => a + p.meanPromptMs, 0) / ps.length) : null }; };
const result = { at: new Date().toISOString(), proxy, upstream, model: MODEL, families: FAM, requestsPerPhase: REQ, parallel: PAR, examples: EXAMPLES, phases, off: agg('off'), on: agg('on'), restoredTo: initial.enabled };
fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
fs.writeFileSync(opt.out, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ off: result.off, on: result.on }, null, 2));
