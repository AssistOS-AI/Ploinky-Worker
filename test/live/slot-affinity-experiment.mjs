#!/usr/bin/env node
// Live experiment: what does slot affinity (llama.cpp `id_slot` chosen by the prompt prefix, `cache_prompt: true`) gain on a real
// model server? Few-shot prompts with a long stable prefix (instructions and labeled examples drawn from training CSVs) are sent through
// a running proxy in rounds. Each round builds two fresh prefixes the server has never seen, of the same length; one is sent without
// id_slot (the server chooses a slot), the other with pworker's slot picker (lib/pworker/task.mjs createSlotPicker). The order of the
// two alternates between rounds. Measured per mode, from the server's own timings: prompt tokens processed, prompt tokens reused from a
// slot's cache, the prompt tokens per second of the request (all prompt tokens divided by prompt-processing time: what the caller sees),
// and the wall seconds of a request. Opt-in, not part of `npm test`; it calls a real model.
//
//   node test/live/slot-affinity-experiment.mjs --data <dir of training CSVs> --out <result.json> [--url http://127.0.0.1:18080/u/qwen]
//        [--rounds 4] [--requests 16] [--parallel 8] [--examples 60] [--slots 16] [--spread 4] [--priority normal] [--model qwen4-35b-a3b] [--seed 11]
//
// Use training-side data only, never an eval/ folder.
import fs from 'node:fs';
import path from 'node:path';
import { createSlotPicker } from '../../lib/pworker/task.mjs';

const args = process.argv.slice(2), opt = {};
for (let i = 0; i < args.length; i++) if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[++i];
if (!opt.data || !opt.out) { console.error('usage: slot-affinity-experiment.mjs --data DIR --out FILE [...]'); process.exit(2); }
if (/(^|\/)eval(\/|$)/.test(path.resolve(opt.data))) { console.error('refused: an eval/ folder'); process.exit(2); }
const url = (opt.url ?? 'http://127.0.0.1:18080/u/qwen').replace(/\/+$/, '') + '/v1/chat/completions';
const ROUNDS = Number(opt.rounds ?? 4), REQ = Number(opt.requests ?? 16), PAR = Number(opt.parallel ?? 8), EXAMPLES = Number(opt.examples ?? 60);
const SLOTS = Number(opt.slots ?? 16), SPREAD = Number(opt.spread ?? 4), MODEL = opt.model ?? 'qwen4-35b-a3b';
let seed = Number(opt.seed ?? 11);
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
for (const f of shuffle(files).slice(0, 200)) {
  const [head, ...rows] = csv(fs.readFileSync(f, 'utf8'));
  const ti = head.indexOf('text'), si = head.indexOf('sop');
  for (const r of rows) {
    const clause = (r[si] ?? '').split('\n').find((l) => / syntax\.clause /.test(l));
    if (!clause || !r[ti] || r[ti].length > 200) continue;
    const form = /form=(\w+)/.exec(clause)?.[1] ?? null, verb = /verb="([^"]+)"/.exec(clause)?.[1] ?? null;
    if (form) pool.push({ text: r[ti].replace(/\s+/g, ' '), form, verb });
  }
}
const need = ROUNDS * 2 * (EXAMPLES + REQ);
if (pool.length < need) { console.error(`only ${pool.length} rows found, ${need} needed`); process.exit(2); }
const rows = shuffle(pool);
let next = 0;
const take = (n) => rows.slice(next, (next += n));

const INSTRUCTIONS = `You label English messages written to an assistant. For the message, decide:
- form: the sentence form of its main clause, one of "declarative", "interrogative", "imperative", "fragment";
- verb: the main verb of the main clause as written, lower case, or null for a fragment.
Answer with one JSON object only: {"form": "...", "verb": "..." | null}. No other text.
Labeled examples follow.`;
/** A fresh prefix: the instructions and EXAMPLES labeled rows never used before. */
function prefixOf() {
  const ex = take(EXAMPLES).map((x) => `Message: ${x.text}\nAnswer: ${JSON.stringify({ form: x.form, verb: x.verb ?? null })}`).join('\n\n');
  return `${INSTRUCTIONS}\n\n${ex}\n\nMessage: `;
}
const headers = { 'content-type': 'application/json', 'x-pworker-purpose': 'pworker:slot-affinity-experiment', 'x-pworker-priority': opt.priority ?? 'normal', 'x-pworker-cache': 'off', 'x-client-name': 'slot-affinity-experiment' };
const picker = createSlotPicker();

async function call(prefix, text, affinity) {
  const pick = affinity ? picker.pick('qwen', prefix, { slots: SLOTS, spread: SPREAD }) : null;
  const body = { model: MODEL, messages: [{ role: 'user', content: `${prefix}${text}\nAnswer:` }], temperature: 0, max_tokens: 40, chat_template_kwargs: { enable_thinking: false }, cache_prompt: true, ...(pick?.slot != null ? { id_slot: pick.slot } : {}) };
  const t0 = Date.now();
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(900_000) });
    const j = await res.json().catch(() => null);
    const t = j?.timings ?? {}, u = j?.usage ?? {};
    return { ok: res.ok && !!j?.choices?.[0], status: res.status, slot: pick?.slot ?? null, seconds: (Date.now() - t0) / 1000,
      promptTokens: u.prompt_tokens ?? ((t.prompt_n ?? 0) + (t.cache_n ?? 0)), processed: t.prompt_n ?? null, cached: t.cache_n ?? u.prompt_tokens_details?.cached_tokens ?? null, promptMs: t.prompt_ms ?? null };
  } finally { pick?.release(); }
}

const results = { none: [], affinity: [] };
async function runMode(mode, prefix, texts) {
  const queue = [...texts];
  await Promise.all(Array.from({ length: PAR }, async () => { while (queue.length) results[mode].push({ ...(await call(prefix, queue.shift(), mode === 'affinity')), round: round }); }));
}
let round = 0;
const started = Date.now();
for (round = 1; round <= ROUNDS; round++) {
  const order = round % 2 ? ['none', 'affinity'] : ['affinity', 'none'];
  for (const mode of order) { const prefix = prefixOf(); await runMode(mode, prefix, take(REQ).map((x) => x.text)); console.error(`round ${round} ${mode} done`); }
}
const summary = (list) => {
  const ok = list.filter((r) => r.ok);
  const sum = (k) => ok.reduce((n, r) => n + (r[k] ?? 0), 0);
  const ms = sum('promptMs');
  const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
  return { requests: list.length, ok: ok.length, promptTokens: sum('promptTokens'), processedTokens: sum('processed'), cachedTokens: sum('cached'),
    cachedShare: sum('promptTokens') ? +(sum('cached') / sum('promptTokens')).toFixed(3) : null,
    promptTokensPerSecond: ms ? Math.round(sum('promptTokens') / (ms / 1000)) : null,
    processedTokensPerSecond: ms ? Math.round(sum('processed') / (ms / 1000)) : null,
    medianPromptMs: median(ok.map((r) => r.promptMs ?? 0)), medianSeconds: median(ok.map((r) => r.seconds)), meanSeconds: ok.length ? +(sum('seconds') / ok.length).toFixed(2) : null,
    slotsUsed: [...new Set(ok.map((r) => r.slot).filter((x) => x != null))].sort((a, b) => a - b) };
};
const out = { at: new Date().toISOString(), url, model: MODEL, rounds: ROUNDS, requestsPerRound: REQ, parallel: PAR, examples: EXAMPLES, slots: SLOTS, spread: SPREAD,
  wallSeconds: (Date.now() - started) / 1000, none: summary(results.none), affinity: summary(results.affinity), requests: results };
fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
fs.writeFileSync(opt.out, JSON.stringify(out, null, 2) + '\n');
const { requests, ...brief } = out;
console.log(JSON.stringify(brief, null, 2));
