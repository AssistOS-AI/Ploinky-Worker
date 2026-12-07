#!/usr/bin/env node
// Live experiment: what does item batching do on a real model server? Judge-like items (one English message each: return its sentence
// form and its main verb as JSON) are sent through a running proxy once alone and once packed by 4, 8 and 16 with the prompt of
// pworker's item batching (lib/item-batch.mjs). Measured per batch size: items per second of one slot (items / summed request seconds:
// all sizes run interleaved, so they see the same load), wall items/s, split rate (unusable combined answers), agreement with the
// single answers, and accuracy against the dataset's labels. Opt-in, not part of `npm test`; it calls a real model.
//
//   node test/live/batch-experiment.mjs --data <dir of training CSVs> --out <result.json> [--url http://127.0.0.1:18080/u/qwen]
//        [--items 48] [--sizes 1,4,8,16] [--format json|lines] [--repeat 16] [--parallel 4] [--priority normal] [--model qwen4-35b-a3b] [--seed 7]
//
// CSV rows: text,sop,... where sop is a syntax circuit; the label is the form and the verb of its first `syntax.clause` line.
// Use training-side data only, never an eval/ folder.
import fs from 'node:fs';
import path from 'node:path';
import { combinedMessages, parseBatch, answerValue, agree } from '../../lib/item-batch.mjs';

const args = process.argv.slice(2), opt = {};
for (let i = 0; i < args.length; i++) if (args[i].startsWith('--')) opt[args[i].slice(2)] = args[++i];
if (!opt.data || !opt.out) { console.error('usage: batch-experiment.mjs --data DIR --out FILE [...]'); process.exit(2); }
if (/(^|\/)eval(\/|$)/.test(path.resolve(opt.data))) { console.error('refused: an eval/ folder'); process.exit(2); }
const url = (opt.url ?? 'http://127.0.0.1:18080/u/qwen').replace(/\/+$/, '') + '/v1/chat/completions';
const N = Number(opt.items ?? 48), SIZES = (opt.sizes ?? '1,4,8,16').split(',').map(Number), REPEAT = Number(opt.repeat ?? 16), PAR = Number(opt.parallel ?? 4);
const MODEL = opt.model ?? 'qwen4-35b-a3b', FORMAT = opt.format ?? 'json';
let seed = Number(opt.seed ?? 7);
const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const shuffle = (a) => a.map((x) => [rand(), x]).sort((p, q) => p[0] - q[0]).map((x) => x[1]);

/** A CSV parser for quoted fields with commas, doubled quotes and newlines. */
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
(function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== 'eval') walk(p); } else if (e.name.endsWith('.csv')) files.push(p); } })(opt.data);
const pool = [];
for (const f of shuffle(files).slice(0, 200)) {
  const [head, ...rows] = csv(fs.readFileSync(f, 'utf8'));
  const ti = head.indexOf('text'), si = head.indexOf('sop');
  for (const r of rows) {
    const clause = (r[si] ?? '').split('\n').find((l) => / syntax\.clause /.test(l));
    if (!clause || !r[ti] || r[ti].length > 300) continue;
    const form = /form=(\w+)/.exec(clause)?.[1] ?? null, verb = /verb="([^"]+)"/.exec(clause)?.[1] ?? null;
    if (form) pool.push({ text: r[ti], label: { form, verb } });
  }
}
const items = shuffle(pool).slice(0, N).map((x, k) => ({ ...x, id: `r${k + 1}` }));
if (items.length < N) { console.error(`only ${items.length} items found`); process.exit(2); }

const INSTRUCTIONS = `You label English messages written to an assistant. For the message, decide:
- form: the sentence form of its main clause, one of "declarative" (a statement), "interrogative" (a question, also without a question mark), "imperative" (a request or command with the bare verb, "please" allowed), "exclamative", or "fragment" (no main verb).
- verb: the main verb of the main clause as written, lower case (for "can you turn it" the main verb is "turn"; an auxiliary such as can, do, will, is never the main verb when another verb follows); null for a fragment.
Answer with one JSON object only: {"form": "...", "verb": "..." | null}. No other text.`;
const headers = { 'content-type': 'application/json', 'x-pworker-purpose': 'pworker:batch-experiment', 'x-pworker-priority': opt.priority ?? 'normal', 'x-pworker-cache': 'off', 'x-client-name': 'batch-experiment' };
async function call(messages, maxTokens) {
  const t0 = Date.now();
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ model: MODEL, messages, temperature: 0, reasoning_effort: 'none', max_tokens: maxTokens }), signal: AbortSignal.timeout(900_000) });
  const j = await res.json().catch(() => null), c = j?.choices?.[0];
  return { ok: res.ok && !!c, content: c?.message?.content ?? '', finish: c?.finish_reason ?? null, usage: j?.usage ?? null, seconds: (Date.now() - t0) / 1000, status: res.status };
}

const stat = Object.fromEntries(SIZES.map((s) => [s, { requests: 0, splits: 0, items: 0, seconds: 0, promptTokens: 0, outTokens: 0, first: null, last: null }]));
const answers = Object.fromEntries(SIZES.map((s) => [s, new Map()]));
/** One group at size s (split in halves on a problem, down to single requests); answers per id go to answers[s]. */
async function group(s, members) {
  const st = stat[s];
  st.first ??= Date.now();
  if (members.length === 1) {
    const r = await call([{ role: 'system', content: INSTRUCTIONS }, { role: 'user', content: members[0].text }], 120);
    st.requests++; st.seconds += r.seconds; st.promptTokens += r.usage?.prompt_tokens ?? 0; st.outTokens += r.usage?.completion_tokens ?? 0;
    if (r.ok) { answers[s].set(members[0].id, answerValue(r.content)); st.items++; }
    st.last = Date.now();
    return;
  }
  const wire = FORMAT === 'lines' ? members.map((m, k) => ({ id: String(k + 1), input: m.text, m })) : members.map((m) => ({ id: m.id, input: m.text, m }));
  const r = await call(combinedMessages([{ role: 'system', content: INSTRUCTIONS }], wire, FORMAT), 60 * members.length + 64);
  st.requests++; st.seconds += r.seconds; st.promptTokens += r.usage?.prompt_tokens ?? 0; st.outTokens += r.usage?.completion_tokens ?? 0;
  const byWire = new Map(wire.map((w) => [w.id, w.m.id]));
  const q = r.ok ? parseBatch(FORMAT, r.content, wire.map((w) => w.id), r.finish) : { problem: `status ${r.status}`, results: new Map(), missing: wire.map((w) => w.id) };
  const p = { problem: q.problem, results: new Map([...q.results].map(([id, v]) => [byWire.get(id), v])), missing: q.missing.map((id) => byWire.get(id)) };
  if (p.problem) { st.splits++; const h = Math.ceil(members.length / 2); await Promise.all([group(s, members.slice(0, h)), group(s, members.slice(h))]); return; }
  for (const [id, v] of p.results) { answers[s].set(id, v); st.items++; }
  if (p.missing.length) { st.splits++; await group(s, members.filter((m) => p.missing.includes(m.id))); }
  st.last = Date.now();
}

// The work: every size gets all items, in groups of its size, in a shuffled order; the groups of all sizes are interleaved.
const jobs = [];
for (const s of SIZES) { const order = shuffle(items); for (let i = 0; i < order.length; i += s) jobs.push(() => group(s, order.slice(i, i + s))); }
const repeatItems = items.slice(0, REPEAT), again = new Map();
for (const it of repeatItems) jobs.push(async () => { const r = await call([{ role: 'system', content: INSTRUCTIONS }, { role: 'user', content: it.text }], 120); if (r.ok) again.set(it.id, answerValue(r.content)); });
const queue = shuffle(jobs), started = Date.now();
await Promise.all(Array.from({ length: PAR }, async () => { while (queue.length) await queue.shift()(); }));
const wallSeconds = (Date.now() - started) / 1000;

const single = answers[SIZES[0]];
const correct = (v, it) => v && typeof v === 'object' && v.form === it.label.form && (it.label.form === 'fragment' || String(v.verb ?? '').toLowerCase() === String(it.label.verb ?? '').toLowerCase());
const baseline = repeatItems.filter((it) => again.has(it.id) && single.has(it.id));
const out = { at: new Date().toISOString(), url, model: MODEL, format: FORMAT, items: items.length, parallel: PAR, wallSeconds,
  baselineSelfAgreement: baseline.length ? baseline.filter((it) => agree(again.get(it.id), single.get(it.id), ['form', 'verb'])).length / baseline.length : null, baselineN: baseline.length, sizes: {} };
for (const s of SIZES) {
  const st = stat[s], a = answers[s];
  const both = items.filter((it) => a.has(it.id) && single.has(it.id));
  out.sizes[s] = { requests: st.requests, splits: st.splits, splitRate: st.requests ? +(st.splits / st.requests).toFixed(3) : null, answered: a.size,
    itemsPerSlotSecond: st.seconds ? +(st.items / st.seconds).toFixed(3) : null, secondsPerRequest: st.requests ? +(st.seconds / st.requests).toFixed(1) : null,
    promptTokensPerItem: st.items ? Math.round(st.promptTokens / st.items) : null, outTokensPerItem: st.items ? Math.round(st.outTokens / st.items) : null,
    agreementWithSingle: both.length ? +(both.filter((it) => agree(a.get(it.id), single.get(it.id), ['form', 'verb'])).length / both.length).toFixed(3) : null,
    accuracy: a.size ? +(items.filter((it) => correct(a.get(it.id), it)).length / items.length).toFixed(3) : null };
}
fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
fs.writeFileSync(opt.out, JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out, null, 2));
