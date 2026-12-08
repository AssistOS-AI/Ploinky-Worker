// Upstream adapter "copilot-completion": GitHub Copilot's code-completion service (the inline suggestions of an editor),
// through the official language server @github/copilot-language-server, installed and signed in by the owner. The chat
// messages become ONE document (promptOf); the completion at its end comes back as the answer text. The client frames its
// task as a document to complete (e.g. a list of solved cases and an open `verdict="`). The server holds the GitHub login:
// this file never reads or sends a token, it only speaks the language-server protocol over stdio.
//
// Provider fields: kind "cli", adapter "copilot-completion", server: path of dist/language-server.js (required),
// languageId (default python), workdir (the documents' folder), limits.maxConcurrent: the number of server processes kept
// (one request at a time each). Completions count no premium requests.
// Answers: 200 with the completion: the text of the LAST line as completed (the server returns the whole line, start included;
// possibly empty). 401 when the server is not signed in;
// 429 when it reports a limit; 502 on a protocol error; the server process is restarted after an error.
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { expandHome } from './settings.mjs';

class Lsp {
  constructor(server, spawn) {
    this.id = 0; this.pending = new Map(); this.buf = Buffer.alloc(0); this.status = null; this.dead = false;
    this.proc = spawn(process.execPath, [server, '--stdio'], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.proc.stdout.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.drain(); });
    this.proc.on('exit', () => { this.dead = true; for (const p of this.pending.values()) p.reject(new Error('the language server exited')); this.pending.clear(); });
    this.proc.on('error', () => { this.dead = true; });
  }
  drain() {
    for (;;) {
      const sep = this.buf.indexOf('\r\n\r\n'); if (sep < 0) return;
      const len = Number(/Content-Length: *(\d+)/i.exec(this.buf.subarray(0, sep).toString())?.[1]);
      if (this.buf.length < sep + 4 + len) return;
      let msg; try { msg = JSON.parse(this.buf.subarray(sep + 4, sep + 4 + len).toString()); } catch { msg = {}; }
      this.buf = this.buf.subarray(sep + 4 + len);
      if (msg.id != null && (msg.result !== undefined || msg.error) && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id); this.pending.delete(msg.id);
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code })); else p.resolve(msg.result);
      } else if (msg.method && msg.id != null) {
        this.send({ jsonrpc: '2.0', id: msg.id, result: msg.method === 'workspace/configuration' ? (msg.params?.items ?? []).map(() => null) : null });
      } else if (msg.method === 'didChangeStatus') this.status = msg.params;
    }
  }
  send(m) { if (this.dead) return; const s = JSON.stringify(m); this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`); }
  request(method, params, timeoutMs = 60_000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(Object.assign(new Error(`timeout ${method}`), { code: 'timeout' })); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method, params) { this.send({ jsonrpc: '2.0', method, params }); }
  stop() { try { this.proc.kill('SIGTERM'); } catch { /* gone */ } }
}

const json = (status, obj, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });

/** The fetch of a copilot-completion upstream. `promptOf` turns the messages into the document. */
export function createCompletionFetch(up, { promptOf, spawn = nodeSpawn, home = null } = {}) {
  if (!up.server) throw new Error(`provider ${up.name}: adapter copilot-completion needs "server" (the path of dist/language-server.js)`);
  const server = expandHome(up.server);
  const folder = join(expandHome(up.workdir || (home ? join(home, 'cli-work') : '~/.pworker/cli-work')), 'completion');
  mkdirSync(folder, { recursive: true });
  const idle = [];
  async function client() {
    while (idle.length) { const c = idle.pop(); if (!c.dead) return c; }
    const c = new Lsp(server, spawn);
    await c.request('initialize', { processId: process.pid, workspaceFolders: [{ uri: pathToFileURL(folder).href, name: 'pworker' }], capabilities: { workspace: { workspaceFolders: true } },
      initializationOptions: { editorInfo: { name: 'pworker', version: '1' }, editorPluginInfo: { name: 'pworker-completion', version: '1' } } }, 30_000);
    c.notify('initialized', {}); c.notify('workspace/didChangeConfiguration', { settings: {} });
    for (let k = 0; k < 150 && !c.status; k++) await new Promise((r) => setTimeout(r, 100));
    const st = await c.request('checkStatus', {}, 30_000).catch(() => null);
    c.signedIn = st?.status === 'OK' || st?.status === 'MaybeOk';
    return c;
  }
  return async function completionFetch(url, init = {}) {
    let body = {}; try { body = JSON.parse(String(init.body ?? '{}')); } catch { /* empty */ }
    const text = promptOf(body.messages ?? []);
    let c;
    try { c = await client(); } catch (e) { return json(502, { error: { type: 'completion_failed', message: `${up.name}: the language server did not start (${e.message})` } }); }
    if (!c.signedIn) { c.stop(); return json(401, { error: { type: 'cli_not_logged_in', message: `${up.name}: the Copilot language server is not signed in` } }); }
    const uri = pathToFileURL(join(folder, `doc-${randomUUID().slice(0, 12)}.${up.extension ?? 'py'}`)).href;
    const lines = text.split('\n'), t0 = Date.now();
    c.notify('textDocument/didOpen', { textDocument: { uri, languageId: up.languageId ?? 'python', version: 1, text } });
    c.notify('textDocument/didFocus', { textDocument: { uri } });
    const onAbort = () => c.stop();
    init.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await c.request('textDocument/inlineCompletion', { textDocument: { uri, version: 1 }, position: { line: lines.length - 1, character: lines.at(-1).length }, context: { triggerKind: 1 }, formattingOptions: { tabSize: 4, insertSpaces: true } }, up.timeoutMs ?? 60_000);
      c.notify('textDocument/didClose', { textDocument: { uri } });
      if (c.status?.kind && c.status.kind !== 'Normal' && /limit|quota|429|rate/i.test(c.status.message ?? '')) { c.stop(); return json(429, { error: { type: 'rate_limited', message: `${up.name}: ${c.status.message}` } }, { 'retry-after': '600' }); }
      idle.push(c);
      const insert = res?.items?.[0]?.insertText ?? '';
      const id = 'chatcmpl-cmp-' + randomUUID().slice(0, 12), created = Math.floor(Date.now() / 1000);
      const seconds = +((Date.now() - t0) / 1000).toFixed(3);
      if (body.stream) {
        const ev = (o) => `data: ${JSON.stringify(o)}\n\n`;
        const chunk = (delta, finish = null) => ({ id, object: 'chat.completion.chunk', created, model: 'copilot-completion', choices: [{ index: 0, delta, finish_reason: finish }] });
        return new Response(ev(chunk({ role: 'assistant', content: insert })) + ev(chunk({}, 'stop')) + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream', 'x-pworker-cli-seconds': String(seconds) } });
      }
      return new Response(JSON.stringify({ id, object: 'chat.completion', created, model: 'copilot-completion', choices: [{ index: 0, message: { role: 'assistant', content: insert }, finish_reason: 'stop' }], x_cli: { adapter: 'copilot-completion', seconds } }),
        { status: 200, headers: { 'content-type': 'application/json', 'x-pworker-cli-seconds': String(seconds) } });
    } catch (e) {
      c.stop();
      if (/429|rate|quota|limit/i.test(e.message)) return json(429, { error: { type: 'rate_limited', message: `${up.name}: ${e.message}` } }, { 'retry-after': '600' });
      return json(e.code === 'timeout' ? 504 : 502, { error: { type: 'completion_failed', message: `${up.name}: ${e.message}` } });
    } finally { init.signal?.removeEventListener('abort', onAbort); }
  };
}
