// Host operations (an allow-list of exact commands that task phases may run) and GPU windows (hold, drain, stop the server with
// its own script, run a command through the GPU launcher, start the server again, resume), with fake scripts only: no real
// model server, GPU lock or training is touched.
import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHostOps, validateHostOps } from '../lib/host-ops.mjs';
import { createPworkerServer } from '../lib/server.mjs';
import { createPworkerClient } from '../lib/client.mjs';
import { Pworker, parseTaskSource, formatMarkdownTask } from '../lib/pworker/task.mjs';

const tmp = (name) => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `pworker-${name}-`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, ms = 8000) { const t0 = Date.now(); while (!(await check())) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await sleep(25); } }
const script = (dir, name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, `#!/usr/bin/env bash\nset -u\n${body}\n`, { mode: 0o755 }); return f; };

test('host operations: only allow-listed commands run, with exact argv, paths inside the task directory and the job in the environment', async () => {
  const root = tmp('hostops'), tools = tmp('hostops-tools'), logs = tmp('hostops-logs');
  try {
    const tool = script(tools, 'tool.sh', 'printf "%s|" "$@" > "$2"; echo "job=$SOP_LLM_JOB url=$SOP_LLM_URL"; [ "$1" != fail ] || exit 3');
    const ops = {
      copy: { argv: [tool, '${mode}', '${output}', '${input}', 'fixed arg'], cwd: tools, params: { mode: 'enum:copy|fail', input: 'path', output: 'path' }, output: 'output',
        env: { SOP_LLM_JOB: '${job}', SOP_LLM_URL: '${proxy}/u/qwen' }, timeoutMs: 5000 },
      slow: { argv: ['sleep', '${seconds}'], cwd: tools, params: { seconds: 'int' }, timeoutMs: 200 },
      deepseek: { argv: ['true'], cwd: tools, enabled: false, note: 'until the owner decides' },
    };
    const h = createHostOps({ ops, logDir: logs, proxyUrl: () => 'http://127.0.0.1:18080', killGraceMs: 200 });
    fs.writeFileSync(path.join(root, 'in.txt'), 'x');
    const r = await h.run('copy', { mode: 'copy', input: 'in.txt', output: 'out/o.txt' }, { cwd: root, tags: { job: 'job-0123456789ab' } });
    assert.equal(r.ok, true, r.stderr);
    assert.equal(fs.readFileSync(path.join(root, 'out/o.txt'), 'utf8'), `copy|${path.join(root, 'out/o.txt')}|${path.join(root, 'in.txt')}|fixed arg|`, 'each argument stays one argument');
    assert.match(r.stdout, /job=job-0123456789ab url=http:\/\/127\.0\.0\.1:18080\/u\/qwen/);
    assert.equal(r.output, path.join(root, 'out/o.txt'));
    assert.equal((await h.run('copy', { mode: 'fail', input: 'in.txt', output: 'o.txt' }, { cwd: root })).exitCode, 3);
    await assert.rejects(h.run('copy', { mode: 'copy', input: '../outside', output: 'o.txt' }, { cwd: root }), /outside the task's working directory/);
    await assert.rejects(h.run('copy', { mode: 'rm -rf', input: 'in.txt', output: 'o.txt' }, { cwd: root }), /must be one of/);
    await assert.rejects(h.run('copy', { mode: 'copy', input: 'in.txt', output: 'o.txt', extra: 1 }, { cwd: root }), /unknown argument/);
    await assert.rejects(h.run('rm', {}, { cwd: root }), /not in the allow-list/);
    await assert.rejects(h.run('deepseek', {}, { cwd: root }), /disabled in the configuration \(until the owner decides\)/);
    const slow = await h.run('slow', { seconds: 5 }, { cwd: root });
    assert.equal(slow.ok, false); assert.match(slow.stopped, /time limit/);
    assert.throws(() => validateHostOps({ bad: { argv: ['x', '${nope}'], cwd: '/' } }), /not a parameter/);
    assert.throws(() => validateHostOps({ bad: { argv: ['x'], cwd: '/', env: { A: '${HOME}' } } }), /env may use/);
    // A task phase names the operation; its result is `result` of the phase code.
    const md = '# Host\n\n## begin\n\n### tier:null\n\n### host\n\n```json\n{"op": "copy", "args": {"mode": "copy", "input": "${source}", "output": "res.txt"}}\n```\n\n### code\n\n```javascript\nthis.end({ ok: result.ok, text: await this.readFile("res.txt") })\n```\n';
    const task = parseTaskSource(md, '.md');
    assert.deepEqual(task.begin.host, { op: 'copy', args: { mode: 'copy', input: '${source}', output: 'res.txt' } });
    assert.deepEqual(parseTaskSource(formatMarkdownTask(task), '.md'), task);
    const w = new Pworker({ client: { chat() { throw new Error('no model'); } }, hostOps: h });
    w.enqueue(task, { source: 'in.txt' }, { currentWorkingDirectory: root });
    const [res] = await w.flush();
    assert.equal(res.ok, true, res.error); assert.equal(res.value.ok, true); assert.match(res.value.text, /^copy\|/);
    const none = new Pworker({ client: { chat() {} } });
    none.enqueue(task, { source: 'in.txt' }, { currentWorkingDirectory: root });
    assert.match((await none.flush())[0].error, /host operations are not available/);
    assert.throws(() => parseTaskSource('## begin\n\n### tier:small\n\n### host\n\n```json\n{"op":"copy"}\n```\n', '.md'), /no tier/);
  } finally { for (const d of [root, tools, logs]) fs.rmSync(d, { recursive: true, force: true }); }
});

/** A fake model server whose health follows a flag file: up while the file exists (the fake start script creates it, stop removes it). */
async function fakeServer(flag) {
  const bodies = [];
  let gate = null;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const up = fs.existsSync(flag);
    if (req.method === 'GET' && req.url === '/health') { res.writeHead(up ? 200 : 503, { 'content-type': 'application/json' }); return res.end('{}'); }
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[]}'); }
    if (!up) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"down"}}'); }
    bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (gate) await gate.promise;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, bodies, hold() { let release; gate = { promise: new Promise((r) => { release = r; }), release }; }, release() { gate?.release(); gate = null; },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

async function windowFixture({ command = 'echo trained > "$OUT"' } = {}) {
  const root = tmp('gpuwin'), tools = tmp('gpuwin-tools');
  const flag = path.join(tools, 'up'), events = path.join(tools, 'events.log');
  fs.writeFileSync(flag, '');
  const srv = await fakeServer(flag);
  script(tools, 'llm.sh', `case "$1" in stop) echo "stop" >> ${events}; rm -f ${flag};; start) echo "start $2 parallel=$LOCAL_LLM_PARALLEL" >> ${events}; touch ${flag};; esac`);
  script(tools, 'gpu-run.sh', `echo "gpu-run $*" >> ${events}; exec "$@"`);
  const config = { dataDir: path.join(root, 'data'), taskHome: root, defaultUpstream: 'qwen', neverStartModels: true,
    providers: { qwen: { baseUrl: srv.url, noKey: true, limits: { maxConcurrent: 4 }, retry: { max: 0, max5xx: 0 }, formats: { openai: '/v1/chat/completions' } } },
    tiers: {}, cache: { defaultMode: 'off' }, policy: { allowedPurposes: ['test:*', 'pworker:*', 'sop:*'], untaggedDailyMax: 100 },
    gpuWindow: { upstream: 'qwen', stop: { argv: [path.join(tools, 'llm.sh'), 'stop'], cwd: tools }, start: { argv: [path.join(tools, 'llm.sh'), 'start', '--wait'], cwd: tools, env: { LOCAL_LLM_PARALLEL: '16' } },
      launcher: [path.join(tools, 'gpu-run.sh')], health: srv.url + '/health', drainTimeoutMs: 3000, healthTimeoutMs: 3000, startAttempts: 2 } };
  const server = await createPworkerServer({ config, env: {} });
  // The window's polls are made fast for the test.
  const { port } = await server.listen(0);
  const url = `http://127.0.0.1:${port}`;
  const client = createPworkerClient({ url, purpose: 'test:gpu', autostart: false });
  const post = (headers = {}) => fetch(`${url}/u/qwen/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pworker-purpose': 'test:gpu', ...headers }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: String(Math.random()) }] }) });
  return { root, tools, events, flag, srv, server, client, post, command, url,
    lines: () => (fs.existsSync(events) ? fs.readFileSync(events, 'utf8').trim().split('\n') : []),
    async close() { await server.close(); await srv.close(); for (const d of [root, tools]) fs.rmSync(d, { recursive: true, force: true }); } };
}

test('GPU window: hold and pause, drain the requests in flight, stop, run through the launcher, start, resume; a second window is refused', async () => {
  const t = await windowFixture();
  try {
    const job = await t.client.control.submit({ kind: 'external', purpose: 'sop:label', priority: 'background', upstreams: ['qwen'] });
    const other = await t.client.control.submit({ kind: 'external', purpose: 'sop:other', priority: 'normal', upstreams: ['elsewhere'] });
    t.srv.hold();
    const inFlight = t.post({ 'x-pworker-job': job.id });
    await until(() => t.srv.bodies.length === 1);
    const out = path.join(t.root, 'trained.txt');
    const w = await t.client.control.openGpuWindow({ reason: 'train c25', run: `echo trained > ${out}`, cwd: t.root });
    assert.match(w.id, /^gw-/);
    await assert.rejects(t.client.control.openGpuWindow({ reason: 'again', run: 'true', cwd: t.root }), /already open/);
    await until(async () => (await t.client.control.gpuWindow()).current.state === 'draining');
    assert.equal((await t.client.control.job(job.id)).state, 'paused');
    assert.equal((await t.client.control.job(other.id)).state, 'running', 'a job of another upstream is not paused');
    const heldPlain = t.post();
    await sleep(100);
    assert.equal(t.srv.bodies.length, 1, 'a new request waits while the window is open');
    assert.deepEqual(t.lines(), [], 'nothing is stopped while a request is in flight');
    t.srv.release();
    assert.equal((await inFlight).status, 200, 'the request in flight finished');
    await t.server.gpuWindow.wait();
    const st = await t.client.control.gpuWindow();
    assert.equal(st.current.state, 'done', JSON.stringify(st.current));
    assert.equal(st.current.commandExit, 0);
    assert.equal(fs.readFileSync(out, 'utf8').trim(), 'trained');
    assert.deepEqual(t.lines(), ['stop', `gpu-run bash -c echo trained > ${out}`, 'start --wait parallel=16']);
    assert.equal((await heldPlain).status, 200, 'the held request was sent after the server came back');
    assert.equal((await t.client.control.job(job.id)).state, 'running');
    assert.ok(st.recent.some((l) => l.includes('window done')));
  } finally { t.srv.release(); await t.close(); }
});

test('GPU window: a failing command still gets the server started and the jobs resumed; a job paused by a person stays paused', async () => {
  const t = await windowFixture();
  try {
    const a = await t.client.control.submit({ kind: 'external', purpose: 'sop:a', priority: 'background', upstreams: ['qwen'] });
    const b = await t.client.control.submit({ kind: 'external', purpose: 'sop:b', priority: 'background', upstreams: ['qwen'] });
    await t.client.control.action(b.id, 'pause');
    await t.client.control.openGpuWindow({ reason: 'broken training', run: 'exit 7', cwd: t.root });
    await t.server.gpuWindow.wait();
    const st = (await t.client.control.gpuWindow()).current;
    assert.equal(st.state, 'failed'); assert.equal(st.commandExit, 7); assert.match(st.error, /exit 7/);
    assert.deepEqual(t.lines(), ['stop', 'gpu-run bash -c exit 7', 'start --wait parallel=16']);
    assert.ok(fs.existsSync(t.flag), 'the server was started again');
    assert.equal((await t.client.control.job(a.id)).state, 'running');
    assert.equal((await t.client.control.job(b.id)).state, 'paused');
    assert.equal((await t.post()).status, 200);
  } finally { await t.close(); }
});

test('GPU window: a window that cannot drain is given up without stopping the server', async () => {
  const t = await windowFixture();
  try {
    t.srv.hold();
    const stuck = t.post();
    await until(() => t.srv.bodies.length === 1);
    await t.client.control.openGpuWindow({ reason: 'busy', run: 'true', cwd: t.root });
    await t.server.gpuWindow.wait();
    const st = (await t.client.control.gpuWindow()).current;
    assert.equal(st.result, 'given up: not drained');
    assert.deepEqual(t.lines(), [], 'no stop, no command, no start');
    t.srv.release();
    assert.equal((await stuck).status, 200);
    assert.equal((await t.post()).status, 200, 'the hold was released');
  } finally { t.srv.release(); await t.close(); }
});

test('GPU window: a server restarted in the middle of a window starts the model server again and resumes the jobs', async () => {
  const t = await windowFixture();
  let again = null;
  try {
    const job = await t.client.control.submit({ kind: 'external', purpose: 'sop:a', priority: 'background', upstreams: ['qwen'] });
    await t.client.control.action(job.id, 'pause', { by: 'gpu-window:gw-old' });
    await t.server.close();
    // The previous process died after its command ended, while the model server was down.
    fs.rmSync(t.flag);
    fs.writeFileSync(path.join(t.root, 'control', 'gpu-window.json'), JSON.stringify({ id: 'gw-old', reason: 'train', run: 'true', cwd: t.root, upstream: 'qwen', state: 'starting',
      paused: [job.id], steps: [], openedAt: new Date().toISOString(), commandPid: null, commandStart: null, commandExit: 0, error: null, result: null, logFile: path.join(t.root, 'logs', 'gpu-window-gw-old.log') }));
    again = await createPworkerServer({ config: t.server.core.config, env: {} });
    const { port } = await again.listen(0);
    await again.gpuWindow.wait();
    const client = createPworkerClient({ url: `http://127.0.0.1:${port}`, purpose: 'test:gpu', autostart: false });
    const st = (await client.control.gpuWindow()).current;
    assert.equal(st.state, 'done', JSON.stringify(st));
    assert.deepEqual(t.lines(), ['start --wait parallel=16']);
    assert.equal((await client.control.job(job.id)).state, 'running');
  } finally { if (again) await again.close(); await t.srv.close(); for (const d of [t.root, t.tools]) fs.rmSync(d, { recursive: true, force: true }); }
});

test('neverStartModels keeps an offline server offline when returning the GPU', async () => {
  const t = await windowFixture();
  try {
    fs.unlinkSync(t.flag);
    await t.client.control.openGpuWindow({ reason: 'offline training', run: 'true', cwd: t.root });
    await t.server.gpuWindow.wait();
    const st = (await t.client.control.gpuWindow()).current;
    assert.equal(st.state, 'done');
    assert.equal(st.restoreServer, false);
    assert.deepEqual(t.lines(), ['stop', 'gpu-run bash -c true']);
    assert.equal(fs.existsSync(t.flag), false);
  } finally { await t.close(); }
});
