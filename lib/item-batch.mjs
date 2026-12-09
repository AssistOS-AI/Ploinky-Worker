// The pure parts of batching independent items into one model request: the combined prompt (JSON envelope or compact lines), the
// parsing of a combined answer, how an answer is read as a value, and agreement between two answers. Used by the phase batching of
// tasks (lib/pworker/task.mjs) and by the live batching experiment (test/live/batch-experiment.mjs).
//
// itemOf, groupOf and itemCompletion describe a planned item mode of raw proxy requests (a client marks an OpenAI chat request with
// `x-pworker-batch-key`: the messages before the last are the shared instructions, the last user message is the item); the proxy does
// not batch such requests yet.
import { createHash } from 'node:crypto';

export const BATCH_HEADERS = Object.freeze({ key: 'x-pworker-batch-key', compare: 'x-pworker-batch-compare', max: 'x-pworker-batch-max' });

/** The rule sentence of a combined request; the same wording as the phase batching of tasks (task.mjs batchPrompt). */
export const BATCH_RULE = 'Several independent requests follow, each with an id. Apply the instructions above to each request on its own, as if it were the only one; requests share no context. Return only a JSON object {"results": {"<id>": <the answer you would give to that request alone>}} with one entry for every id.';

/** The rule of the compact answer format: one line per request, `<id> <answer>`; for short answers it saves output tokens. */
export const LINES_RULE = 'Several independent requests follow, each with an id. Apply the instructions above to each request on its own, as if it were the only one; requests share no context. Answer with exactly one line per request, in any order: the id, one space, then the answer you would give to that request alone, written on that one line. Write nothing else.';
export const BATCH_FORMATS = Object.freeze(['json', 'lines']);

export const canonical = (v) => (Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content) && content.every((p) => p?.type === 'text') ? content.map((p) => p.text).join('') : null);

/**
 * The parts of an item request: {prefix (messages before the item), input (text of the last user message), maxTokens, params (the body
 * without messages and max_tokens: model, temperature, ...)}, or {error} when it cannot be an item (streamed, no user message last, not
 * text, tools, several choices).
 */
export function itemOf(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || !body.messages.length) return { error: 'an item request needs messages' };
  if (body.stream) return { error: 'an item request cannot be streamed' };
  if (body.tools || body.functions || (body.n != null && body.n !== 1)) return { error: 'an item request cannot use tools or several choices' };
  const last = body.messages.at(-1);
  const input = last?.role === 'user' ? textOf(last.content) : null;
  if (input == null) return { error: 'the last message of an item request must be a user message with text' };
  const { messages, max_tokens, max_completion_tokens, ...params } = body;
  return { prefix: messages.slice(0, -1), input, maxTokens: Number(max_tokens ?? max_completion_tokens) || null, params };
}

/** The group of an item: items share a request only when everything but the item text is the same. */
export const groupOf = ({ upstream, path, key, purpose, level, prefix, params, compare }) =>
  sha(JSON.stringify([upstream, path, key, purpose ?? null, level ?? null, canonical(prefix), canonical(params), compare ?? null])).slice(0, 24);

/** The calibration key of a batch key: the work kind and the model that answers it (the results of one never apply to another). */
export const calibrationKey = (key, upstream, model) => `${key}|${upstream}/${model ?? '-'}`;

/** The messages of a combined request: the shared instructions, then one user message with the rule and the items as JSON. */
export function combinedMessages(prefix, items, format = 'json') {
  const list = items.map((it) => ({ id: it.id, input: it.input }));
  return [...prefix, { role: 'user', content: `${format === 'lines' ? LINES_RULE : BATCH_RULE}\nRequests:\n${JSON.stringify(list)}` }];
}

/**
 * The compact answer for `ids`: one line per id, `<id> <answer>` (the answer read as JSON when it is JSON, else as text). The same
 * outcome shape as parseCombined. Problems (the batch is split): a truncated reply, a line naming an id that was not asked (an id
 * of the same shape as the asked ones: `r7` when r1..r5 were asked), no usable answer at all. Per item: an id answered twice with
 * different answers is left out (asked again, with the ids that have no line: `missing`); the other answers are kept.
 * Tolerated: code fences, headings and prose lines (lines that do not start with an id are ignored), `**r1**`, `[r1]`, `r1:`;
 * an id alone on its line with the answer on the next lines; a JSON answer spread over several lines (`r1 {` ... `}`); several
 * requests written on one line, each after " | " and its id (ids with a letter only: `r2`, never a bare number); and the whole
 * reply written as one JSON object keyed by the ids (or {"results": {...}}) instead of lines.
 */
export function parseLines(content, ids, finish = 'stop') {
  if (finish === 'length' || finish === 'max_tokens') return { results: new Map(), problem: 'truncated', missing: [...ids] };
  const want = new Set(ids);
  const shapeOf = (id) => String(id).replace(/\d+/g, '#');
  const shapes = new Set(ids.map(shapeOf));
  const strange = (id) => /^[\w-]{1,80}$/.test(id) && /\d/.test(id) && shapes.has(shapeOf(id)) && !want.has(id);
  const text = clean(content);
  // several requests on one line: "r1 ... | r2 ... | r3 ..." (only ids with a letter, so a number inside an answer never cuts it)
  const lettered = ids.filter((id) => /[a-z]/i.test(id)).map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const inline = lettered.length ? new RegExp(`\\s*\\|\\s*(?=(?:\\*\\*)?\\[?(?:${lettered.join('|')})\\]?(?:\\*\\*)?[:.)]?\\s)`, 'g') : null;
  const lines = text.split('\n').flatMap((l) => (inline ? l.split(inline) : [l]));
  const head = /^(?:\*\*|__)?\[?([^\s\]:*).]+)\]?(?:\*\*|__)?[:.)]?(?:\s+([\s\S]*))?$/;
  const segments = []; // {id, text}
  let cur = null;
  const open = (s) => { // a JSON answer whose brackets are not closed yet
    const t = s.trim(); if (!/^[[{]/.test(t)) return false;
    let depth = 0, inStr = false, esc = false;
    for (const ch of t) { if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; } else if (ch === '"') inStr = true; else if (ch === '{' || ch === '[') depth++; else if (ch === '}' || ch === ']') depth--; }
    return depth > 0;
  };
  for (const raw of lines) {
    const line = raw.trim().replace(/^[-*]\s+/, '');
    const m = line ? head.exec(line) : null;
    if (m && want.has(m[1])) { cur = { id: m[1], text: (m[2] ?? '').trim() }; segments.push(cur); continue; }
    if (m && strange(m[1])) return { results: new Map(), problem: 'unexpected id', missing: [...ids] };
    // a line without an id continues the answer before it only when that answer is still empty (the id stood alone) or is an open JSON
    if (cur && (cur.text === '' || open(cur.text))) { if (line || cur.text) cur.text += (cur.text ? '\n' : '') + raw; continue; }
    cur = null;
  }
  const results = new Map(), clash = new Set();
  for (const { id, text: t } of segments) {
    if (!t.trim()) continue;
    const v = answerValue(t);
    if (results.has(id) && JSON.stringify(canonical(results.get(id))) !== JSON.stringify(canonical(v))) clash.add(id);
    results.set(id, v);
  }
  for (const id of clash) results.delete(id);
  if (!results.size && !segments.length) {
    // the whole reply as one JSON object keyed by the ids (a model that answered in the JSON envelope)
    const obj = answerValue(text);
    const res = obj && typeof obj === 'object' && !Array.isArray(obj) ? (obj.results && typeof obj.results === 'object' && !Array.isArray(obj.results) ? obj.results : obj) : null;
    const keys = res ? Object.keys(res) : [];
    if (keys.length && keys.every((k) => want.has(k))) {
      for (const k of keys) if (res[k] != null) results.set(k, typeof res[k] === 'string' ? answerValue(res[k]) : res[k]);
    } else if (keys.some(strange)) return { results: new Map(), problem: 'unexpected id', missing: [...ids] };
  }
  if (!results.size) return { results, problem: 'malformed', missing: [...ids] };
  return { results, problem: null, missing: ids.filter((id) => !results.has(id)) };
}

/** The answer of a combined request in either format. */
export const parseBatch = (format, content, ids, finish) => (format === 'lines' ? parseLines(content, ids, finish) : parseCombined(content, ids, finish));

/** Conservative token estimate of a text (3 characters a token). */
export const tokensOf = (s) => Math.ceil(String(s ?? '').length / 3);

/** The text of a reply without a thinking block and code fences. */
const clean = (text) => String(text ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<think>[\s\S]*$/g, '').replace(/```[\w-]*/g, '').trim();

/** One answer as a value: its JSON when it is JSON (an object, an array, a number...), else its text. */
export function answerValue(text) {
  const s = clean(text);
  try { return JSON.parse(s); } catch { /* below */ }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { /* text */ } }
  return s;
}

/**
 * The combined answer for `ids`: {results: Map(id -> value), problem: null | 'truncated' | 'malformed' | 'unexpected id', missing: [ids]}.
 * A truncated or malformed reply, or one naming an id that was not asked, is a problem (the batch is split); ids absent from a valid
 * reply are `missing` (asked again).
 */
export function parseCombined(content, ids, finish = 'stop') {
  if (finish === 'length' || finish === 'max_tokens') return { results: new Map(), problem: 'truncated', missing: [...ids] };
  const s = clean(content);
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  let obj = null;
  if (a >= 0 && b > a) { try { obj = JSON.parse(s.slice(a, b + 1)); } catch { obj = null; } }
  const res = obj && typeof obj === 'object' && !Array.isArray(obj) ? (obj.results && typeof obj.results === 'object' && !Array.isArray(obj.results) ? obj.results : null) : null;
  if (!res) return { results: new Map(), problem: 'malformed', missing: [...ids] };
  const want = new Set(ids);
  if (Object.keys(res).some((id) => !want.has(id))) return { results: new Map(), problem: 'unexpected id', missing: [...ids] };
  const results = new Map(Object.entries(res).filter(([, v]) => v !== undefined && v !== null));
  return { results, problem: null, missing: ids.filter((id) => !results.has(id)) };
}

/** Whether two answers agree: canonical equality of the whole value, or of the named top-level fields of two objects (text trimmed, case kept). */
export function agree(a, b, fields = null) {
  const norm = (v) => (typeof v === 'string' ? v.trim() : canonical(v));
  if (fields?.length) {
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
    return fields.every((f) => JSON.stringify(norm(a[f] ?? null)) === JSON.stringify(norm(b[f] ?? null)));
  }
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/** The compare fields of a header value: "verdict, cause" -> ['verdict', 'cause'] (at most 20, plain names). */
export const compareFields = (h) => (h ? String(h).split(',').map((x) => x.trim()).filter((x) => /^[\w.-]{1,64}$/.test(x)).slice(0, 20) : null);

/** An OpenAI chat completion carrying one item's answer (the content is the answer: JSON text, or the text itself). */
export function itemCompletion({ value, model, size, key, usage = null }) {
  return { id: `chatcmpl-item-${sha(String(Math.random())).slice(0, 12)}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: { role: 'assistant', content: typeof value === 'string' ? value : JSON.stringify(value) }, finish_reason: 'stop' }],
    usage, x_pworker_batch: { key, size } };
}
