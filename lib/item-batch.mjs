// Item batching of proxy requests: independent chat requests that share their instructions are packed into one model request.
//
// A client marks a chat completion request as an item with the header `x-pworker-batch-key: <name>` (a name of the kind of work, such as
// `judge-goal`). Its messages are the instructions (every message but the last; identical for all items of the key) and the item (the
// last message, role user, text content). The answer of an item should be one JSON value; the combined request asks for
// {"results": {"<id>": <answer>}} and each client receives an ordinary chat completion whose content is its own answer.
// Optional headers: `x-pworker-batch-compare: field,field` (the top-level fields of a JSON answer that must agree with a single answer;
// default: the whole answer), `x-pworker-batch-max: N` (the largest batch the client allows).
//
// This file holds the pure parts (prompt, parsing, agreement); lib/item-batcher.mjs collects items, calibrates the batch size and sends.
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
 * outcome shape as parseCombined: a truncated reply, a line naming an id that was not asked, or an id answered twice with different
 * answers is a problem (split); ids without a line are missing (asked again). Blank lines and lines that do not start with an id-like
 * word (a heading the model added) are ignored.
 */
export function parseLines(content, ids, finish = 'stop') {
  if (finish === 'length' || finish === 'max_tokens') return { results: new Map(), problem: 'truncated', missing: [...ids] };
  const want = new Set(ids), results = new Map();
  const idLike = /^[\w-]{1,80}$/;
  for (const raw of clean(content).split('\n')) {
    const line = raw.trim().replace(/^[-*]\s+/, '');
    if (!line) continue;
    const m = /^\[?([^\s\]:]+)\]?[:.)]?\s+(.+)$/.exec(line);
    if (!m) { if (want.has(line)) return { results: new Map(), problem: 'malformed', missing: [...ids] }; continue; }
    const [, id, rest] = m;
    if (!want.has(id)) { if (idLike.test(id) && /\d/.test(id) && !/[a-z]{4,}/i.test(id)) return { results: new Map(), problem: 'unexpected id', missing: [...ids] }; continue; }
    const v = answerValue(rest);
    if (results.has(id) && JSON.stringify(canonical(results.get(id))) !== JSON.stringify(canonical(v))) return { results: new Map(), problem: 'malformed', missing: [...ids] };
    results.set(id, v);
  }
  if (!results.size) return { results, problem: 'malformed', missing: [...ids] };
  return { results, problem: null, missing: ids.filter((id) => !results.has(id)) };
}

/** The answer of a combined request in either format. */
export const parseBatch = (format, content, ids, finish) => (format === 'lines' ? parseLines(content, ids, finish) : parseCombined(content, ids, finish));

/** Conservative token estimate of a text (3 characters a token). */
export const tokensOf = (s) => Math.ceil(String(s ?? '').length / 3);

/** The text of a reply without a thinking block and code fences. */
const clean = (text) => String(text ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<think>[\s\S]*$/g, '').replace(/```(?:json)?/g, '').trim();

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
