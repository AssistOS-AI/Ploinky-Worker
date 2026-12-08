// Upstreams of kind `cli`: a command-line AI client the owner installed and logged in (GitHub Copilot CLI, OpenCode, Devin),
// used without agency: the chat messages become one prompt, the client runs once with every tool it allows switched off, and
// its text answer comes back as an OpenAI chat completion. The fetch built here is what core.mjs calls instead of an HTTP
// request, so a cli upstream has the same queue, limits, retries, fallback, log, cache and usage accounting as any other.
//
// Provider fields (config `providers.<name>`):
//   kind: "cli", adapter: "copilot" | "opencode" | "devin" | "acp" | "devin-acp" (warm Agent Client Protocol processes, cli-acp.mjs) | "vibe" | "agy" | "command"
//   command:    the program (default: copilot, opencode2, devin, vibe; required for "command")
//   model:      the model it runs; `models: {alias: model}` makes one upstream per model, `<name>-<alias>` (each with its own
//               queue and limits; `perModel: {alias: {limits, timeoutMs, ...}}` overrides fields of one)
//   workdir:    the folder the client runs in (default ~/.pworker/cli-work; devin needs a folder it trusts)
//   timeoutMs:  the duration cap of one call (core.mjs applies it; default 300000)
//   promptSuffix: a line added to every prompt (default: answer from the text only, use no tools)
//   price:      {inputPerM, cachedPerM, outputPerM} in USD, for clients that report tokens but no cost (devin, vibe); creditUsd: USD per
//               reported credit (copilot's AI credits)
//   thinking, maxPricePerCall: for vibe (Mistral Vibe CLI, e.g. a DeepSeek model): reasoning level (default low) and price cap
//   dailyMax:   at most this many calls a UTC day (then 429 quota_exhausted): a paid client kept for rare use
//   adapter "copilot-completion": Copilot's code completion through its language server (lib/cli-completion.mjs)
//   retryAfterMs: the wait reported with a rate-limit refusal that names none (default 60000); quotaRetryAfterMs the wait after
//               a used-up daily quota (default 3600000)
//   args, env:  for adapter "command": the arguments, with {prompt}, {promptFile} and {model} replaced; extra environment
// A rate-limit refusal answers 429 (core.mjs pauses the upstream and retries or falls back), another failure 502, an empty answer
// 502. The child is killed when the request is cancelled or cut by timeoutMs.
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expandHome } from './settings.mjs';
import { createCompletionFetch } from './cli-completion.mjs';
import { createAcpRunner } from './cli-acp.mjs';

const NO_TOOLS = 'Answer from the text above only. Do not use any tools: do not read files, search, browse or run commands.';
const RATE_LIMIT = /rate[ _-]?limit|too many requests|\b429\b|quota|usage limit|limit (?:was |has been )?(?:reached|exceeded)|try again (?:later|in)/i;
const AUTH = /not (?:logged|signed) in|unauthori[sz]ed|\b401\b|\b403\b|authenticat|login required|please (?:log|sign) in/i;
const PLAN = /upgrade to (?:pro|a paid|premium)|not (?:available|included) (?:on|in|with) your (?:plan|subscription)|requires? (?:a )?(?:pro|paid) plan/i;
const MAX_ARG = 120_000; // a single argv string must stay under Linux's 128 KiB MAX_ARG_STRLEN

// OpenCode 2.0 preview: every tool that reads, writes, runs or fetches is denied. The preview stalls when no tool at all is
// left, so `execute` (its confined JavaScript runtime: no imports, no filesystem, no network, only the other tools, all denied) stays.
export const OPENCODE_DENY = Object.freeze(['read', 'edit', 'write', 'bash', 'glob', 'grep', 'list', 'webfetch', 'websearch', 'task', 'skill', 'todowrite', 'question', 'external_directory', 'lsp', 'patch']);

/** The prompt of a chat request: one user message as is; otherwise system text first, then the turns with their roles. */
export function promptOf(messages = []) {
  const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('') : String(c ?? ''));
  const ms = messages.filter((m) => m && text(m.content).trim());
  if (ms.length === 1 && ms[0].role === 'user') return text(ms[0].content);
  const sys = ms.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => text(m.content));
  const turns = ms.filter((m) => m.role !== 'system' && m.role !== 'developer');
  const parts = [];
  if (sys.length) parts.push(sys.join('\n\n'));
  if (turns.length === 1 && turns[0].role === 'user') parts.push(text(turns[0].content));
  else for (const m of turns) parts.push(`${m.role === 'assistant' ? 'ASSISTANT' : 'USER'}:\n${text(m.content)}`);
  return parts.join('\n\n');
}

/** Error kind of a failed run from its text: plan (the account's plan lacks the model), rate_limit, auth or failed. */
export function classify(text) {
  if (PLAN.test(text)) return 'plan';
  if (RATE_LIMIT.test(text)) return 'rate_limit';
  if (AUTH.test(text)) return 'auth';
  return 'failed';
}

const jsonLines = (s) => String(s).split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

/** The adapters: build(ctx) -> {command, args, env?, cwd?}; parse({stdout, stderr, code, dir}) -> {text, usage?, usd?, credits?, toolCalls?, error?}. */
export const ADAPTERS = {
  copilot: {
    command: 'copilot',
    build({ up, model, prompt, dir }) {
      if (prompt.length > MAX_ARG) throw Object.assign(new Error(`prompt of ${prompt.length} characters is longer than copilot -p accepts (${MAX_ARG})`), { kind: 'too_large' });
      // -p: one non-interactive turn; --available-tools= : no tool at all; no custom instructions, MCP servers, user questions, telemetry.
      return { args: ['-p', prompt, ...(model ? ['--model', model] : []), '--available-tools=', '--silent', '--no-custom-instructions', '--disable-builtin-mcps', '--no-ask-user',
        '--no-auto-update', '--stream', 'off', '--disable-client-telemetry', '--usage-output-file', join(dir, 'usage.json'), ...(up.extraArgs || [])] };
    },
    parse({ stdout, stderr, code, dir, up }) {
      let u = null;
      try { u = JSON.parse(readFileSync(join(dir, 'usage.json'), 'utf8')); } catch { /* no usage file */ }
      const t = u?.tokenDetails;
      const usage = t ? { in: (t.input?.tokenCount ?? 0) + (t.cache_read?.tokenCount ?? 0), out: t.output?.tokenCount ?? 0, cached: t.cache_read?.tokenCount ?? 0 } : null;
      const credits = u?.totalNanoAiu != null ? u.totalNanoAiu / 1e9 : null;
      const text = stdout.trim();
      if (code !== 0 || !text) return { error: { kind: classify(stderr + stdout), message: (stderr || stdout || `exit ${code}`).trim().slice(-500) }, usage, credits };
      return { text, usage, credits, usd: credits != null && up.creditUsd != null ? credits * up.creditUsd : null, premium: u?.totalPremiumRequestCost ?? null };
    },
  },
  opencode: {
    command: 'opencode2',
    build({ up, model, prompt }) {
      if (prompt.length > MAX_ARG) throw Object.assign(new Error(`prompt of ${prompt.length} characters is longer than one argument may be (${MAX_ARG})`), { kind: 'too_large' });
      const permission = Object.fromEntries((up.deny || OPENCODE_DENY).map((t) => [t, 'deny']));
      // --standalone: a private server per call (the background service would not see this call's configuration).
      return { args: ['run', '--standalone', ...(model ? ['-m', model] : []), '--format', 'json', ...(up.extraArgs || []), prompt],
        env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission, ...(up.opencodeConfig || {}) }), OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_AUTOUPDATE: '1' } };
    },
    parse({ stdout, stderr, code }) {
      const events = jsonLines(stdout);
      const texts = new Map(); // message id -> text of its parts
      let input = 0, output = 0, cached = 0, usd = 0, toolCalls = 0, last = null, error = null;
      for (const e of events) {
        if (e.type === 'text' && e.part?.text != null) { const id = e.part.messageID ?? 'm'; texts.set(id, (texts.get(id) ?? '') + e.part.text); last = id; }
        else if (e.type === 'tool_use') toolCalls++;
        else if (e.type === 'step_finish') { const t = e.part?.tokens ?? {}; input += t.input ?? 0; output += (t.output ?? 0) + (t.reasoning ?? 0); cached += t.cache?.read ?? 0; usd += e.part?.cost ?? 0; }
        else if (e.type === 'error') error = e.error?.message ?? JSON.stringify(e.error ?? e).slice(0, 300);
      }
      const usage = events.some((e) => e.type === 'step_finish') ? { in: input, out: output, cached } : null;
      const text = last ? texts.get(last).trim() : '';
      if (error || code !== 0 || !text) return { error: { kind: classify(`${error ?? ''} ${stderr}`), message: (error || stderr || `exit ${code}, no text`).trim().slice(-500) }, usage, usd, toolCalls };
      return { text, usage, usd, toolCalls };
    },
  },
  devin: {
    command: 'devin',
    build({ up, model, prompt, dir }) {
      writeFileSync(join(dir, 'prompt.txt'), prompt);
      // normal permission mode approves only read-only tools; the prompt says to use none and tool calls are counted
      return { args: [...(model ? ['--model', model] : []), '--permission-mode', 'normal', '--export', join(dir, 'export.json'), '-p', '--prompt-file', join(dir, 'prompt.txt'), ...(up.extraArgs || [])] };
    },
    parse({ stdout, stderr, code, dir, up }) {
      let usage = null, toolCalls = 0, answer = null, session = null;
      try {
        const e = JSON.parse(readFileSync(join(dir, 'export.json'), 'utf8'));
        session = e.session_id ?? null;
        const m = e.final_metrics ?? {};
        usage = { in: m.total_prompt_tokens ?? 0, cached: m.total_cached_tokens ?? 0, out: m.total_completion_tokens ?? 0 };
        const agent = (e.steps ?? []).filter((s) => s.source === 'agent');
        toolCalls = agent.reduce((n, s) => n + (s.tool_calls?.length ?? 0), 0);
        answer = agent.at(-1)?.message ?? null;
      } catch { /* no export */ }
      const text = (typeof answer === 'string' && answer.trim() ? answer : stdout.replace(/\n?Conversation exported:.*$/su, '')).trim();
      const usd = usage ? priced(up.price, usage) : null;
      const cleanup = session ? [up.command || 'devin', ['rm', '--force', session]] : null;
      if (code !== 0 || !text) return { error: { kind: classify(stderr + stdout), message: (stderr || stdout || `exit ${code}`).trim().slice(-500) }, usage, usd, toolCalls, cleanup };
      return { text, usage, usd, toolCalls, cleanup };
    },
  },
  vibe: {
    command: 'vibe',
    build({ up, model, prompt, dir }) {
      writeFileSync(join(dir, 'prompt.txt'), prompt);
      // one turn, no tools, a price cap per call; the session folder is the call's scratch folder, removed after the call
      return { args: ['-p', '--prompt-file', join(dir, 'prompt.txt'), ...(model ? ['--model', model] : []), '--thinking', up.thinking ?? 'low', '--max-turns', '1',
        '--max-price', String(up.maxPricePerCall ?? 0.5), '--enabled-tools', 'none', '--output', 'text', '--output-dir', join(dir, 'out'), '--workdir', dir, '--trust', ...(up.extraArgs || [])] };
    },
    parse({ stdout, stderr, code, dir, up }) {
      let usage = null, usd = null, error = null, toolCalls = 0;
      try {
        const e = JSON.parse(readFileSync(join(dir, 'out', 'export.json'), 'utf8'));
        const u = e.usage ?? {};
        usage = { in: u.input_tokens ?? 0, cached: u.cached_input_tokens ?? 0, out: u.output_tokens ?? 0 };
        // vibe reports 0 for models it has no price for; the configured price is used then
        usd = e.cost_usd > 0 ? e.cost_usd : priced(up.price, usage);
        if (e.error) error = typeof e.error === 'string' ? e.error : JSON.stringify(e.error);
        toolCalls = Array.isArray(e.steps) ? e.steps.reduce((n, st) => n + (st?.tool_calls?.length ?? 0), 0) : 0;
      } catch { /* no export */ }
      const text = stdout.trim();
      if (error || code !== 0 || !text) return { error: { kind: classify(`${error ?? ''} ${stderr} ${stdout}`), message: (error || stderr || stdout || `exit ${code}`).trim().slice(-500) }, usage, usd, toolCalls };
      return { text, usage, usd, toolCalls };
    },
  },
  agy: {
    command: 'agy',
    build({ up, model, prompt }) {
      if (prompt.length > MAX_ARG) throw Object.assign(new Error(`prompt of ${prompt.length} characters is longer than agy -p accepts (${MAX_ARG})`), { kind: 'too_large' });
      // Google's agent CLI, one print-mode turn: plan mode (no edits), sandboxed terminal, no permission auto-approval, so a tool
      // request is refused, never run; the prompt says to use none and extra turns are counted as tool calls.
      return { args: ['-p', prompt, ...(model ? ['--model', model] : []), '--mode', 'plan', '--sandbox', '--output-format', 'json',
        '--print-timeout', `${Math.round((up.timeoutMs ?? 300_000) / 1000)}s`, ...(up.extraArgs || [])] };
    },
    parse({ stdout, stderr, code, up }) {
      let e = null;
      for (const l of String(stdout).split('\n').reverse()) { try { e = JSON.parse(l); break; } catch { /* not the result line */ } }
      if (!e) { try { e = JSON.parse(stdout); } catch { /* no json */ } }
      const u = e?.usage ?? null;
      const usage = u ? { in: u.input_tokens ?? 0, cached: u.cache_read_tokens ?? 0, out: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0) } : null;
      const toolCalls = Math.max(0, (e?.num_turns ?? 1) - 1);
      const cleanup = e?.conversation_id ? [up.command || 'agy', ['conversations', 'clean', '--yes', e.conversation_id]] : null;
      const text = typeof e?.response === 'string' ? e.response.trim() : '';
      if (code !== 0 || !text || (e?.status && e.status !== 'SUCCESS')) return { error: { kind: classify(`${e?.error ?? ''} ${stderr} ${stdout}`), message: (e?.error || stderr || stdout || `exit ${code}`).toString().trim().slice(-500) }, usage, toolCalls, cleanup };
      return { text, usage, usd: usage ? priced(up.price, usage) : null, toolCalls, cleanup };
    },
  },
  command: {
    command: null,
    build({ up, model, prompt, dir }) {
      const file = join(dir, 'prompt.txt');
      writeFileSync(file, prompt);
      const fill = (a) => String(a).replaceAll('{promptFile}', file).replaceAll('{model}', model ?? '').replaceAll('{prompt}', prompt);
      return { args: (up.args || ['{prompt}']).map(fill), env: up.env || {} };
    },
    parse({ stdout, stderr, code }) {
      const text = stdout.trim();
      if (code !== 0 || !text) return { error: { kind: classify(stderr + stdout), message: (stderr || stdout || `exit ${code}`).trim().slice(-500) } };
      return { text };
    },
  },
};

const priced = (p, u) => (p ? +(((u.in - (u.cached ?? 0)) * (p.inputPerM ?? 0) + (u.cached ?? 0) * (p.cachedPerM ?? p.inputPerM ?? 0) + u.out * (p.outputPerM ?? 0)) / 1e6).toFixed(6) : null);

/**
 * Expands cli providers with `models: {alias: model}` into one upstream per model (`<name>-<alias>`), each with its own queue and
 * limits; the provider itself stays, serving its `model` (or the first of `models`). Other upstreams pass unchanged.
 */
export function expandCliProviders(upstreams, { neverModels = [] } = {}) {
  // `neverModels` (config, regexes, case ignored): models that may never be called, whatever a provider lists. A listed model
  // that matches is dropped, a single-model provider whose model matches is not created, and every cli upstream refuses it.
  const never = neverModels.map((r) => new RegExp(r, 'i'));
  const banned = (m) => m != null && never.some((r) => r.test(String(m)));
  const out = {};
  for (const [name, up0] of Object.entries(upstreams)) {
    const up = up0?.kind === 'cli' ? { ...up0, neverModels } : up0;
    if (up?.kind === 'cli' && !(up.models && typeof up.models === 'object' && !Array.isArray(up.models)) && banned(up.model)) { console.error(`pworker: ${name} not created: its model ${up.model} matches neverModels`); continue; }
    if (up?.kind !== 'cli' || !up.models || typeof up.models !== 'object' || Array.isArray(up.models)) { out[name] = up; continue; }
    const { models, perModel = {}, ...base } = up;
    if (banned(base.model)) delete base.model;
    const entries = Object.entries(models).filter(([a, m]) => !a.startsWith('_') && !(banned(m) && (console.error(`pworker: ${name}-${a} not created: its model ${m} matches neverModels`), true)));
    // the family entry (any of its models by name) starts no warm processes of its own: `warm` is meant per model
    out[name] = { ...base, warm: 0, model: base.model ?? entries[0]?.[1] ?? null, modelList: entries.map(([, m]) => m) };
    for (const [alias, model] of entries) out[`${name}-${alias}`] = { ...base, ...(perModel[alias] || {}), model, modelList: [model], cliFamily: name };
  }
  return out;
}

/** The OpenAI chat completion (or its event stream) for a cli answer. */
function completion({ text, usage, usd, model, stream, extra }) {
  const id = 'chatcmpl-cli-' + randomUUID().slice(0, 12), created = Math.floor(Date.now() / 1000);
  const u = usage ? { prompt_tokens: usage.in ?? 0, completion_tokens: usage.out ?? 0, total_tokens: (usage.in ?? 0) + (usage.out ?? 0), prompt_tokens_details: { cached_tokens: usage.cached ?? 0 }, ...(usd != null ? { cost: usd } : {}) } : undefined;
  if (!stream) return { ctype: 'application/json', body: JSON.stringify({ id, object: 'chat.completion', created, model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], ...(u ? { usage: u } : {}), x_cli: extra }) };
  const ev = (o) => `data: ${JSON.stringify(o)}\n\n`;
  const chunk = (delta, finish = null) => ({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] });
  return { ctype: 'text/event-stream', body: ev(chunk({ role: 'assistant', content: text })) + ev(chunk({}, 'stop')) + (u ? ev({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: u }) : '') + 'data: [DONE]\n\n' };
}

const errorResponse = (status, type, message, headers = {}) => new Response(JSON.stringify({ error: { type, message } }), { status, headers: { 'content-type': 'application/json', ...headers } });

/**
 * The fetch of one cli upstream: `fetch(url, {body, signal})` runs the client once and answers like an OpenAI endpoint.
 * `spawn` is injectable (tests use a fake CLI script through the "command" adapter or a fake spawn).
 */
export function createCliFetch(up, opts = {}) {
  const inner = up.adapter === 'copilot-completion' ? createCompletionFetch(up, { promptOf, spawn: opts.spawn, home: opts.home }) : createChatCliFetch(up, opts);
  if (!(up.dailyMax > 0)) return inner;
  // dailyMax: at most this many calls a UTC day (a paid client used only now and then); beyond it a 429 quota_exhausted
  let day = '', n = 0;
  return async (url, init) => {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== day) { day = today; n = 0; }
    if (n >= up.dailyMax) return errorResponse(429, 'quota_exhausted', `${up.name}: its daily cap of ${up.dailyMax} calls is used up (dailyMax)`, { 'retry-after': '3600' });
    n++;
    return inner(url, init);
  };
}

function createChatCliFetch(up, { spawn = nodeSpawn, env = process.env, home = null } = {}) {
  // devin-acp: warm `devin acp` processes (cli-acp.mjs), one fresh session per request, instead of a process per call
  const acp = up.adapter === 'acp' || up.adapter === 'devin-acp' ? createAcpRunner(up, { spawn, env, workdir: expandHome(up.workdir || (home ? join(home, 'cli-work') : '~/.pworker/cli-work')), classify, sessionsFile: home ? join(home, 'data', 'acp-sessions', `${up.name.replace(/[^A-Za-z0-9._-]/g, '_')}.json`) : null }) : null;
  const adapter = acp ? { command: up.command || 'acp', acp: true } : ADAPTERS[up.adapter];
  if (!adapter) throw new Error(`provider ${up.name}: unknown cli adapter "${up.adapter}" (one of ${Object.keys(ADAPTERS).join(', ')})`);
  const command = up.command || adapter.command;
  if (!command) throw new Error(`provider ${up.name}: adapter "${up.adapter}" needs a command`);
  const workdir = expandHome(up.workdir || (home ? join(home, 'cli-work') : '~/.pworker/cli-work'));
  const scratch = join(workdir, '.calls');
  const suffix = up.promptSuffix === undefined ? NO_TOOLS : up.promptSuffix;
  const run = (cmd, args, { cwd, extraEnv, signal }) => new Promise((resolve) => {
    let stdout = '', stderr = '', done = false;
    let child;
    try { child = spawn(cmd, args, { cwd, env: { ...env, ...(extraEnv || {}) }, stdio: ['ignore', 'pipe', 'pipe'], detached: true }); }
    catch (e) { return resolve({ code: -1, stdout: '', stderr: String(e?.message ?? e) }); }
    const kill = () => { try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } } setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 3000).unref(); };
    const onAbort = () => kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; if (stderr.length > 200_000) stderr = stderr.slice(-100_000); });
    const end = (code) => { if (done) return; done = true; signal?.removeEventListener('abort', onAbort); resolve({ code, stdout, stderr }); };
    child.on('error', (e) => { stderr += String(e?.message ?? e); end(-1); });
    child.on('close', (code) => end(code));
  });

  return async function cliFetch(_url, init = {}) {
    let body;
    try { body = JSON.parse(typeof init.body === 'string' ? init.body : Buffer.from(init.body ?? '').toString('utf8')); } catch { return errorResponse(400, 'invalid_request', 'the body is not JSON'); }
    // The request names a model of this upstream, or any other name (a client written for another server): the upstream's own model.
    const model = (body.model && (up.modelList || [up.model]).includes(body.model)) ? body.model : (up.model ?? null);
    if (model && (up.neverModels || []).some((r) => new RegExp(r, 'i').test(model))) return errorResponse(403, 'model_forbidden', `${up.name}: the model ${model} may never be called (neverModels)`);
    let prompt = promptOf(body.messages);
    if (!prompt.trim()) return errorResponse(400, 'invalid_request', 'no message text');
    if (suffix) prompt += '\n\n' + suffix;
    if (acp) {
      const started = Date.now();
      if (init.signal?.aborted) throw init.signal.reason ?? new DOMException('aborted', 'AbortError');
      // the fixed part of the request (system and developer messages) and the item part, for sessions that are primed once
      const ms = Array.isArray(body.messages) ? body.messages : [];
      const isSys = (m) => m?.role === 'system' || m?.role === 'developer';
      const prefix = ms.some(isSys) ? promptOf(ms.filter(isSys)) : null;
      const item = prefix ? promptOf(ms.filter((m) => !isSys(m))) + (suffix ? '\n\n' + suffix : '') : null;
      const p = await acp.call({ model, prompt, prefix, item, signal: init.signal });
      if (init.signal?.aborted) throw init.signal.reason ?? new DOMException('aborted', 'AbortError');
      if (p.error?.kind === 'timeout') return errorResponse(504, 'cli_timeout', `${up.name}: ${p.error.message}`);
      return answer(p, { model, body, started });
    }
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, 'c-'));
    const started = Date.now();
    try {
      let spec;
      try { spec = adapter.build({ up: { ...up, command }, model, prompt, dir }); }
      catch (e) { return errorResponse(e.kind === 'too_large' ? 413 : 400, e.kind || 'invalid_request', e.message); }
      const r = await run(command, spec.args, { cwd: spec.cwd || workdir, extraEnv: spec.env, signal: init.signal });
      if (init.signal?.aborted) throw init.signal.reason ?? new DOMException('aborted', 'AbortError');
      const p = adapter.parse({ ...r, dir, up: { ...up, command } });
      if (p.cleanup) await run(p.cleanup[0], p.cleanup[1], { cwd: spec.cwd || workdir }).catch(() => {});
      return answer(p, { model, body, started });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  function answer(p, { model, body, started }) {
      const seconds = (Date.now() - started) / 1000;
      const extra = { adapter: up.adapter, model, seconds, ...(p.toolCalls ? { tool_calls: p.toolCalls } : {}), ...(p.credits != null ? { credits: p.credits } : {}), ...(p.premium != null ? { premium_requests: p.premium } : {}), ...(p.extra || {}) };
      const headers = { 'x-pworker-cli-seconds': String(seconds), ...(p.toolCalls ? { 'x-pworker-cli-tool-calls': String(p.toolCalls) } : {}), ...(p.credits != null ? { 'x-credit-cost': String(p.credits) } : {}) };
      if (p.error) {
        // a used-up daily or monthly quota is not a short rate limit: the client is asked again only after quotaRetryAfterMs
        const quota = /(?:daily|monthly|usage) (?:usage )?quota|quota (?:has been |was )?(?:exhausted|exceeded|used up)/i.test(p.error.message);
        // a refusal that names when its limit resets ("Your limit will reset in 4 seconds") passes that wait on as a hint
        const reset = /reset in (\d+) (second|minute|hour)/i.exec(p.error.message);
        const hint = reset ? { 'x-pworker-reset-ms': String(Number(reset[1]) * { second: 1000, minute: 60_000, hour: 3_600_000 }[reset[2].toLowerCase()]) } : {};
        if (p.error.kind === 'rate_limit') return errorResponse(429, quota ? 'quota_exhausted' : 'rate_limited', `${up.name}: ${p.error.message}`, { ...headers, ...hint, 'retry-after': String(Math.ceil((quota ? up.quotaRetryAfterMs ?? 3_600_000 : up.retryAfterMs ?? 60_000) / 1000)) });
        if (p.error.kind === 'plan') return errorResponse(403, 'cli_plan', `${up.name}: ${p.error.message}`, headers);
        return errorResponse(p.error.kind === 'auth' ? 401 : 502, p.error.kind === 'auth' ? 'cli_not_logged_in' : 'cli_failed', `${up.name}: ${p.error.message}`, headers);
      }
      const c = completion({ text: p.text, usage: p.usage, usd: p.usd ?? (p.usage ? priced(up.price, p.usage) : null), model: model ?? up.name, stream: !!body.stream, extra });
      return new Response(c.body, { status: 200, headers: { 'content-type': c.ctype, ...headers } });
  }
}
