// Upstream adapter "acp": a command-line agent kept warm as Agent Client Protocol servers (JSON-RPC over stdio), instead of a
// new process per call. Each server process answers one request at a time; every request gets a NEW session (session/new),
// so answers never see each other's context, and the session is deleted (or closed) after the answer when the agent offers
// it. The processes stay open between requests: the CLI start, login check and model setup are paid once.
//
// Presets (`preset`): "devin" (`devin acp --model M --process-model in-process`, DEVIN_PERMISSION_MODE=normal: read-only tools
// only, sessions in the "ask" mode) and "copilot" (`copilot --acp --model M --available-tools= --disable-builtin-mcps
// --no-custom-instructions ...`: no tools, no GitHub MCP server). Or explicit `command`, `args` (with {model}), `env`,
// `sessionMode`. The adapter name "devin-acp" is the "devin" preset.
//
// Safety for every agent: the client offers no file system and no terminal, every permission request of the agent is refused,
// stdin is ours (no prompt reaches a terminal), and pworker never reads or changes the agent's configuration or login.
//
// Provider fields (kind "cli", adapter "acp"): preset, command, args, env, sessionMode, model, workdir, timeoutMs (one request;
// past it its process is killed and replaced), warm (processes started at once and kept, default 0), maxRequests (a process
// is replaced after this many requests, default 200), extraArgs. At most limits.maxConcurrent processes (one request each).
import { spawn as nodeSpawn } from 'node:child_process';

export const ACP_PRESETS = Object.freeze({
  devin: { command: 'devin', args: ['acp', '--model', '{model}', '--process-model', 'in-process'], env: { DEVIN_PERMISSION_MODE: 'normal' }, sessionMode: 'ask' },
  // copilot reports the switched-off tools as a first message chunk ("Info: Disabled tools: ..."); it is not part of the answer
  copilot: { command: 'copilot', args: ['--acp', '--model', '{model}', '--available-tools=', '--disable-builtin-mcps', '--no-custom-instructions', '--no-auto-update', '--disable-client-telemetry'], env: {}, sessionMode: null, ignoreChunk: '^Info: ' },
});

/** One `devin acp` process: JSON-RPC lines over stdio. */
class AcpProcess {
  constructor({ command, args, cwd, env, spawn, log }) {
    this.id = 0; this.pending = new Map(); this.buf = ''; this.dead = false; this.served = 0; this.sessions = new Map(); this.log = log; this.stderr = '';
    this.proc = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => { this.buf += d; this.drain(); });
    this.proc.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    this.proc.on('exit', (code, sig) => this.die(`the devin acp process exited (${sig ?? code})`));
    this.proc.on('error', (e) => this.die(`the devin acp process did not start (${e.message})`));
    this.proc.stdin.on('error', () => {});
    // a warm process never keeps the proxy (or a test) alive by itself; it ends with the proxy (exit hook below)
    this.proc.unref?.(); this.proc.stdout.unref?.(); this.proc.stderr.unref?.(); this.proc.stdin.unref?.();
    this.busy = 0;
  }
  ref(on) { for (const x of [this.proc, this.proc.stdout, this.proc.stderr, this.proc.stdin]) { try { on ? x.ref?.() : x.unref?.(); } catch { /* closed */ } } }
  die(why) {
    if (this.dead) return;
    this.dead = true;
    for (const p of this.pending.values()) p.reject(Object.assign(new Error(why), { code: 'dead' }));
    this.pending.clear();
  }
  drain() {
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id != null && (m.result !== undefined || m.error) && !m.method) {
        const p = this.pending.get(m.id); if (!p) continue; this.pending.delete(m.id);
        if (!this.pending.size) this.ref(false);
        if (m.error) p.reject(Object.assign(new Error(m.error.message ?? 'error'), { code: m.error.code, data: m.error.data })); else p.resolve(m.result);
        continue;
      }
      if (m.method === 'session/update') { const s = this.sessions.get(m.params?.sessionId); if (s) s.update(m.params.update); continue; }
      if (m.method === '_cognition.ai/agent_stopped') { const s = this.sessions.get(m.params?.sessionId); if (s) s.stats = m.params?.stats ?? null; }
      if (m.id == null) continue;
      // a request of the agent: a permission request is refused (judging needs no tools); file system and terminal are not
      // offered; anything else gets an empty answer
      if (m.method === 'session/request_permission') {
        const s = this.sessions.get(m.params?.sessionId); if (s) s.denied++;
        this.send({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'cancelled' } } });
      } else if (/^(fs|terminal)\//.test(m.method)) this.send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not offered by this client' } });
      else this.send({ jsonrpc: '2.0', id: m.id, result: null });
    }
  }
  send(m) { if (!this.dead) this.proc.stdin.write(JSON.stringify(m) + '\n'); }
  request(method, params, timeoutMs) {
    if (!this.dead && this.pending.size === 0) this.ref(true);
    if (this.dead) return Promise.reject(Object.assign(new Error('the devin acp process is gone'), { code: 'dead' }));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = timeoutMs ? setTimeout(() => { this.pending.delete(id); reject(Object.assign(new Error(`no answer to ${method} in ${Math.round(timeoutMs / 1000)} s`), { code: 'timeout' })); }, timeoutMs) : null;
      this.pending.set(id, { resolve: (v) => { if (t) clearTimeout(t); resolve(v); }, reject: (e) => { if (t) clearTimeout(t); reject(e); } });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  stop() { this.die('stopped'); try { this.proc.stdin.end(); } catch { /* closed */ } try { this.proc.kill('SIGTERM'); } catch { /* gone */ } setTimeout(() => { try { this.proc.kill('SIGKILL'); } catch { /* gone */ } }, 3000).unref?.(); }
}

const all = new Set();
let exitHook = false;
const hookExit = () => { if (exitHook) return; exitHook = true; process.on('exit', () => { for (const p of all) { try { p.proc.kill('SIGTERM'); } catch { /* gone */ } } }); };

/**
 * The warm processes of one devin-acp upstream. `call({model, prompt, signal})` -> the adapter result
 * {text, usage, toolCalls, extra} or {error: {kind, message}} (kind as `classify`, or "timeout").
 */
export function createAcpRunner(up, { spawn = nodeSpawn, env = process.env, workdir, classify, log = () => {} } = {}) {
  hookExit();
  const preset = ACP_PRESETS[up.preset ?? (up.adapter === 'devin-acp' ? 'devin' : '')] ?? {};
  const command = up.command || preset.command;
  if (!command) throw new Error(`provider ${up.name}: adapter acp needs a preset (${Object.keys(ACP_PRESETS).join(', ')}) or a command`);
  const argsOf = (model) => (up.args ?? preset.args ?? []).flatMap((a, i, arr) => (a === '{model}' ? (model ? [model] : []) : a === '--model' && arr[i + 1] === '{model}' && !model ? [] : [a]));
  const sessionMode = up.sessionMode !== undefined ? up.sessionMode : preset.sessionMode ?? null;
  const extraEnv = { ...(preset.env || {}), ...(up.env || {}) };
  const ignore = (up.ignoreChunk ?? preset.ignoreChunk) ? new RegExp(up.ignoreChunk ?? preset.ignoreChunk) : null;
  const max = Math.max(1, up.limits?.maxConcurrent ?? 2);
  const idle = [];
  let live = 0;
  const make = async (model) => {
    const p = new AcpProcess({ command, args: [...argsOf(model), ...(up.extraArgs || [])], cwd: workdir, env: { ...env, ...extraEnv }, spawn, log });
    p.model = model; all.add(p); live++;
    p.proc.on('exit', () => { all.delete(p); live--; });
    try {
      const r = await p.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60_000);
      p.canDelete = !!r?.agentCapabilities?.sessionCapabilities?.delete; p.canClose = !!r?.agentCapabilities?.sessionCapabilities?.close;
    } catch (e) { p.stop(); throw e; }
    return p;
  };
  const take = async (model) => {
    while (idle.length) { const p = idle.pop(); if (!p.dead && p.model === model) return p; if (!p.dead) p.stop(); }
    return make(model);
  };
  const give = (p) => {
    if (p.dead) return;
    if (p.served >= (up.maxRequests ?? 200) || idle.length >= max) { p.stop(); return; }
    idle.push(p);
  };
  if (up.warm > 0) for (let i = 0; i < Math.min(up.warm, max); i++) make(up.model).then(give, (e) => log(`${up.name}: a warm devin acp process did not start: ${e.message}`));

  async function call({ model, prompt, signal }) {
    let p;
    try { p = await take(model); } catch (e) { return { error: { kind: classify(e.message), message: e.message } }; }
    const timeoutMs = up.timeoutMs ?? 300_000, t0 = Date.now();
    let sessionId = null;
    const onAbort = () => p.stop();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const s = await p.request('session/new', { cwd: workdir, mcpServers: [] }, 60_000);
      sessionId = s?.sessionId;
      const sess = { text: '', denied: 0, toolCalls: 0, stats: null, update(u) {
        if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') { if (!(ignore && ignore.test(u.content.text))) this.text += u.content.text; }
        else if (u?.sessionUpdate === 'tool_call') this.toolCalls++;
      } };
      p.sessions.set(sessionId, sess);
      // the session must run the model asked for (an agent that ignores --model would answer with another one)
      // (models.currentModelId: Copilot; Devin's model option uses other names, its turn statistics name the model: model_label)
      const current = s?.models?.currentModelId ?? null;
      if (model && current && current !== model) throw Object.assign(new Error(`the session runs model ${current}, not ${model}`), { code: 'config' });
      const modes = (s?.modes?.availableModes ?? []).map((m) => m.id);
      if (sessionMode && modes.includes(sessionMode)) await p.request('session/set_mode', { sessionId, modeId: sessionMode }, 30_000);
      else if (sessionMode && modes.length) throw Object.assign(new Error(`the agent offers no "${sessionMode}" session mode (${modes.join(', ')})`), { code: 'config' });
      const r = await p.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, Math.max(1000, timeoutMs - (Date.now() - t0)));
      p.served++;
      const u = r?.usage ?? {};
      const usage = { in: u.inputTokens ?? sess.stats?.inputTokens ?? 0, cached: u.cachedReadTokens ?? 0, out: u.outputTokens ?? sess.stats?.outputTokens ?? 0 };
      const extra = { acp: true, model_label: sess.stats?.modelLabel ?? null, ttft_ms: sess.stats?.ttftMs ?? null, warm_process_requests: p.served, ...(sess.denied ? { permissions_denied: sess.denied } : {}), ...(r?._meta ? { acp_meta: r._meta } : {}) };
      const end = p.canDelete ? p.request('session/delete', { sessionId }, 30_000) : p.canClose ? p.request('session/close', { sessionId }, 30_000) : Promise.resolve();
      end.catch(() => {}).finally(() => { p.sessions.delete(sessionId); give(p); });
      const text = sess.text.trim();
      if (r?.stopReason !== 'end_turn' || !text) return { error: { kind: 'failed', message: `stop reason ${r?.stopReason ?? '-'}${text ? '' : ', no text'}` }, usage, toolCalls: sess.toolCalls };
      return { text, usage, toolCalls: sess.toolCalls, extra };
    } catch (e) {
      // a protocol error: the process is replaced (a hang or crash must not be reused)
      p.stop();
      const msg = `${e.message}${e.data ? ' ' + JSON.stringify(e.data).slice(0, 300) : ''}${p.stderr && e.code === 'dead' ? ' ' + p.stderr.slice(-300) : ''}`;
      return { error: { kind: e.code === 'timeout' ? 'timeout' : classify(msg), message: msg } };
    } finally { signal?.removeEventListener('abort', onAbort); }
  }
  const status = () => ({ processes: live, idle: idle.filter((p) => !p.dead).length });
  const close = () => { for (const p of [...idle]) p.stop(); idle.length = 0; };
  return { call, status, close };
}
