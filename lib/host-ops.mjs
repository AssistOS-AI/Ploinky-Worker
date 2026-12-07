// Host operations: the commands of the owner's own tools that a task phase may run, and nothing else.
//
// A phase never runs a command of its own: it names an operation of the allow-list in the configuration (`hostOps`) and gives
// its arguments. The configuration fixes everything else: the exact argv (a template; each argument stays one argument, no
// shell), the working directory, the environment additions, the time limit and which argument is the output file.
//
//   "hostOps": {
//     "syntax-local-judge": {
//       "argv": ["node", "tests/benchmark/syntax/local-judge/judge.mjs", "${input}", "--out", "${output}"],
//       "cwd": "/abs/soplang-nlu",
//       "params": { "input": "path", "output": "path" },
//       "output": "output",
//       "env": { "SOP_LLM_URL": "${proxy}/u/qwen", "SOP_LLM_JOB": "${job}" },
//       "timeoutMs": 21600000,
//       "enabled": true
//     }
//   }
//
// Parameter types: `path` (resolved against the task's working directory and refused outside it, links resolved), `name`
// (letters, digits and . _ : - only), `int` (a whole number), `enum:<a>|<b>` (one of the listed words). Every parameter of the
// operation must be given and nothing else. In `env`, `${job}`, `${purpose}`, `${priority}` and `${proxy}` are the task's job id,
// purpose and priority class and this server's URL, so the command's own model requests, sent to `${proxy}`, count on the job and
// wait while it is paused. An operation with `"enabled": false` is refused. The command runs in a process group of its own; a
// time limit or a cancelled task ends the group (SIGTERM, then SIGKILL after 10 s). Its output is appended to a log file of the
// home (<home>/logs/hostop-<name>.log); the result keeps the last 4000 characters of each stream. The folder of the output file is
// created before the command runs.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PARAM_NAME = /^[A-Za-z_][\w]*$/;
const NAME_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const TEMPLATE = /\$\{([A-Za-z_][\w]*)\}/g;
const TAIL = 4000;

/** Checks the `hostOps` section; throws on the first problem, naming it. */
export function validateHostOps(ops = {}) {
  if (!ops || typeof ops !== 'object' || Array.isArray(ops)) throw new Error('hostOps must be an object of operations');
  for (const [name, op] of Object.entries(ops)) {
    if (name.startsWith('_')) continue;
    const where = `hostOps.${name}`;
    if (!NAME_VALUE.test(name)) throw new Error(`${where}: invalid operation name`);
    if (!Array.isArray(op?.argv) || !op.argv.length || !op.argv.every((a) => typeof a === 'string' && a.length)) throw new Error(`${where}: argv must be a non-empty list of strings`);
    if (typeof op.cwd !== 'string' || !path.isAbsolute(op.cwd)) throw new Error(`${where}: cwd must be an absolute directory`);
    const params = op.params ?? {};
    for (const [p, type] of Object.entries(params)) {
      if (!PARAM_NAME.test(p)) throw new Error(`${where}: invalid parameter name ${p}`);
      if (!['path', 'name', 'int'].includes(type) && !/^enum:[A-Za-z0-9._-]+(\|[A-Za-z0-9._-]+)*$/.test(type)) throw new Error(`${where}: parameter ${p} has an unknown type ${type}`);
    }
    for (const a of op.argv) for (const [, v] of a.matchAll(TEMPLATE)) if (!Object.hasOwn(params, v)) throw new Error(`${where}: argv names \${${v}}, which is not a parameter`);
    if (op.output != null && params[op.output] !== 'path') throw new Error(`${where}: output must name a path parameter`);
    if (op.env != null && (typeof op.env !== 'object' || !Object.values(op.env).every((v) => typeof v === 'string'))) throw new Error(`${where}: env values must be strings`);
    for (const v of Object.values(op.env ?? {})) for (const [, k] of v.matchAll(TEMPLATE)) if (!['job', 'purpose', 'priority', 'proxy'].includes(k)) throw new Error(`${where}: env may use \${job}, \${purpose}, \${priority} and \${proxy} only (found \${${k}})`);
    if (op.timeoutMs != null && (!Number.isSafeInteger(op.timeoutMs) || op.timeoutMs < 1)) throw new Error(`${where}: timeoutMs must be a positive whole number`);
  }
  return ops;
}

/** Whether `target` is `root` or inside it, after resolving links of the deepest existing parent. */
function inside(root, target) {
  const real = (p) => { let cur = p; const rest = []; while (!fs.existsSync(cur)) { rest.unshift(path.basename(cur)); const up = path.dirname(cur); if (up === cur) break; cur = up; } return path.join(fs.realpathSync(cur), ...rest); };
  const r = fs.realpathSync(root), t = real(target);
  return t === r || t.startsWith(r + path.sep);
}

/**
 * `ops`: the configured allow-list; `logDir`: where the command output is appended; `proxyUrl()`: this server's URL.
 * `run(name, args, {cwd, tags, signal})` resolves {ok, exitCode, signal, ms, stdout, stderr, output} and rejects only on a refusal.
 */
export function createHostOps({ ops = {}, logDir, proxyUrl = () => '', env = process.env, killGraceMs = 10_000 } = {}) {
  validateHostOps(ops);
  const list = () => Object.entries(ops).filter(([n]) => !n.startsWith('_')).map(([name, op]) => ({ name, enabled: op.enabled !== false, params: op.params ?? {}, output: op.output ?? null, timeoutMs: op.timeoutMs ?? null, note: op.note ?? null }));
  function prepare(name, args, { cwd, tags }) {
    const op = Object.hasOwn(ops, name) && !name.startsWith('_') ? ops[name] : null;
    if (!op) throw new Error(`host operation ${name} is not in the allow-list (hostOps)`);
    if (op.enabled === false) throw new Error(`host operation ${name} is disabled in the configuration${op.note ? ` (${op.note})` : ''}`);
    const params = op.params ?? {};
    args = args ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) throw new Error(`host operation ${name}: arguments must be an object`);
    for (const k of Object.keys(args)) if (!Object.hasOwn(params, k)) throw new Error(`host operation ${name}: unknown argument ${k}`);
    const values = {};
    for (const [k, type] of Object.entries(params)) {
      const v = args[k];
      if (v === undefined || v === null || v === '') throw new Error(`host operation ${name}: argument ${k} is required`);
      if (type === 'path') {
        if (typeof v !== 'string') throw new Error(`host operation ${name}: ${k} must be a path`);
        if (!cwd) throw new Error(`host operation ${name}: path arguments need the task's working directory`);
        const abs = path.resolve(cwd, v);
        if (!inside(cwd, abs)) throw new Error(`host operation ${name}: ${k} is outside the task's working directory`);
        values[k] = abs;
      } else if (type === 'int') {
        if (!Number.isSafeInteger(typeof v === 'string' ? Number(v) : v) || String(v).trim() === '') throw new Error(`host operation ${name}: ${k} must be a whole number`);
        values[k] = String(Number(v));
      } else if (type === 'name') {
        if (typeof v !== 'string' || !NAME_VALUE.test(v)) throw new Error(`host operation ${name}: ${k} must be a name (letters, digits, . _ : -)`);
        values[k] = v;
      } else {
        const allowed = type.slice(5).split('|');
        if (!allowed.includes(String(v))) throw new Error(`host operation ${name}: ${k} must be one of ${allowed.join(', ')}`);
        values[k] = String(v);
      }
    }
    const argv = op.argv.map((a) => a.replace(TEMPLATE, (_, k) => values[k]));
    const extra = { job: tags?.job ?? '', purpose: tags?.purpose ?? '', priority: tags?.priority ?? '', proxy: proxyUrl() };
    const childEnv = { ...env, ...Object.fromEntries(Object.entries(op.env ?? {}).map(([k, v]) => [k, v.replace(TEMPLATE, (_, n) => extra[n])])) };
    return { op, argv, env: childEnv, output: op.output ? values[op.output] : null };
  }

  async function run(name, args, { cwd = null, tags = null, signal = null } = {}) {
    const { op, argv, env: childEnv, output } = prepare(name, args, { cwd, tags });
    if (output) fs.mkdirSync(path.dirname(output), { recursive: true }); // the output file's folder is made, inside the task directory
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, `hostop-${name}.log`);
    const logFd = fs.openSync(logFile, 'a', 0o600);
    fs.writeSync(logFd, `${new Date().toISOString()} start ${JSON.stringify(argv)} cwd ${op.cwd}${tags?.job ? ` job ${tags.job}` : ''}\n`);
    const t0 = Date.now();
    let stdout = '', stderr = '';
    const keep = (prev, chunk) => (prev + chunk).slice(-TAIL);
    try {
      return await new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error(`host operation ${name}: cancelled before it started`));
        const child = spawn(argv[0], argv.slice(1), { cwd: op.cwd, env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let ended = false, why = null, killTimer = null;
        const stop = (reason) => {
          if (ended || why) return; why = reason;
          try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
          killTimer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, killGraceMs);
          killTimer.unref?.();
        };
        const timer = op.timeoutMs ? setTimeout(() => stop(`time limit of ${op.timeoutMs} ms`), op.timeoutMs) : null;
        const onAbort = () => stop('cancelled');
        signal?.addEventListener('abort', onAbort, { once: true });
        child.stdout.on('data', (d) => { stdout = keep(stdout, d.toString('utf8')); try { fs.writeSync(logFd, d); } catch { /* log only */ } });
        child.stderr.on('data', (d) => { stderr = keep(stderr, d.toString('utf8')); try { fs.writeSync(logFd, d); } catch { /* log only */ } });
        child.once('error', (e) => { ended = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(new Error(`host operation ${name}: ${e.message}`)); });
        child.once('close', (exitCode, sig) => {
          ended = true; clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener('abort', onAbort);
          try { fs.writeSync(logFd, `${new Date().toISOString()} end ${name} exit ${exitCode ?? sig}${why ? ` (${why})` : ''} after ${Date.now() - t0} ms\n`); } catch { /* log only */ }
          resolve({ ok: exitCode === 0 && !why, exitCode, signal: sig, stopped: why, ms: Date.now() - t0, stdout, stderr, output, log: logFile });
        });
      });
    } finally { fs.closeSync(logFd); }
  }
  return { run, list, prepare };
}
