// Workflow jobs: the server runs one declared phase map (JSON or Markdown task) once per input row, as a control job
// (control.mjs) with a purpose and a priority class. The rows are copied into the job's folder at submission
// (<home>/control/data/<id>/inputs.jsonl) and every finished row is appended to results.jsonl ({row, ok, value, error, at}),
// so a restarted server resumes the job with the rows that have no result yet; a row that was running when the server stopped
// runs again (the response cache makes its finished model calls free).
// At most `parallel` rows run at once. A pause starts no new row; the model calls of running rows wait in the proxy (their
// requests carry the job id) and calls already sent finish. A cancel stops the running rows (host operations end their command).
// Fan-out (this.fork in a phase): a row's forks and children are saved under rows/<row>/: fork-<n>.json (the row's state at its n-th
// fork, the items, the start and join phases) and children-<n>.jsonl (each phase a child enters, with its state, and each child's end).
// A restarted server resumes such a row at its last fork: the children that had ended keep their results, the others restart at the
// last phase they entered; the row's phases before that fork do not run again.
import fs from 'node:fs';
import path from 'node:path';
import { validateTask } from './pworker/task.mjs';
import { ControlError } from './control.mjs';

// a line cut by a crash in the middle of a write is skipped
const readChildren = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : []);
const readJsonl = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []);

/**
 * `control`: the control plane; `makeWorker()`: a new task executor (Pworker) for one job; `home`: the Pworker home.
 * `submit(spec)` creates and starts a job; `recover()` restarts the runners of live jobs after a server start; `close()` stops them.
 */
export function createWorkflowRunner({ control, makeWorker, home, log = () => {} }) {
  const dataDir = path.join(home, 'control', 'data');
  const runs = new Map(); // job id -> runner
  let closed = false;

  function submit({ task, file = null, rows = null, rowsFile = null, input = undefined, cwd = null, purpose, priority = 'normal', name = null, parallel = 4, upstreams = [], paused = false, note = null }) {
    validateTask(task);
    if (!Number.isSafeInteger(parallel) || parallel < 1 || parallel > 256) throw new ControlError(400, 'invalid_job', 'parallel must be a whole number from 1 to 256');
    let list;
    if (rowsFile != null) {
      if (typeof rowsFile !== 'string' || !path.isAbsolute(rowsFile) || !fs.existsSync(rowsFile)) throw new ControlError(400, 'invalid_job', `rows file not found: ${rowsFile}`);
      try { list = readJsonl(rowsFile); } catch (e) { throw new ControlError(400, 'invalid_job', `rows file is not JSON lines: ${e.message}`); }
    } else if (rows != null) {
      if (!Array.isArray(rows)) throw new ControlError(400, 'invalid_job', 'rows must be a list');
      list = rows;
    } else list = [input ?? {}];
    let directory = null;
    if (cwd != null) {
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new ControlError(400, 'invalid_job', `working directory not found: ${cwd}`);
      directory = fs.realpathSync(cwd);
    }
    const job = control.create({ kind: 'workflow', purpose, priority, name: name ?? purpose, upstreams, total: list.length, paused, note,
      workflow: { task, file, cwd: directory, parallel, rows: list.length } });
    const dir = path.join(dataDir, job.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'inputs.jsonl'), list.map((r) => JSON.stringify(r)).join('\n') + (list.length ? '\n' : ''), { mode: 0o600 });
    start(job.id);
    return control.get(job.id);
  }

  function start(id) {
    if (closed || runs.has(id)) return;
    const job = control.get(id);
    if (!job || job.kind !== 'workflow' || !['running', 'paused'].includes(job.state)) return;
    const dir = path.join(dataDir, id);
    const inputs = readJsonl(path.join(dir, 'inputs.jsonl'));
    const resultsFile = path.join(dir, 'results.jsonl');
    const finished = new Map(readJsonl(resultsFile).map((r) => [r.row, r.ok]));
    const rowsDir = path.join(dir, 'rows');
    // children of all rows: total (items of every fork), ended ok, failed; counted again from the saved forks after a restart
    const subtasks = { total: 0, done: 0, failed: 0 };
    const forksOf = (row) => { const d = path.join(rowsDir, String(row)); return fs.existsSync(d) ? fs.readdirSync(d).map((f) => f.match(/^fork-(\d+)\.json$/)).filter(Boolean).map((m) => +m[1]).sort((a, b) => a - b) : []; };
    if (fs.existsSync(rowsDir)) for (const name of fs.readdirSync(rowsDir)) {
      if (!/^\d+$/.test(name)) continue;
      for (const seq of forksOf(name)) {
        try { subtasks.total += JSON.parse(fs.readFileSync(path.join(rowsDir, name, `fork-${seq}.json`), 'utf8')).items.length; } catch { continue; }
        for (const line of readChildren(path.join(rowsDir, name, `children-${seq}.jsonl`))) if (line.end) line.end.ok ? subtasks.done++ : subtasks.failed++;
      }
    }
    /** The resume of a row that had forked: its last fork record and what each of its children had reached. */
    function resumeOf(row) {
      const seq = forksOf(row).at(-1);
      if (seq == null) return null;
      const d = path.join(rowsDir, String(row));
      let fork;
      try { fork = JSON.parse(fs.readFileSync(path.join(d, `fork-${seq}.json`), 'utf8')); }
      catch (e) { log(`job ${id}: row ${row}: fork record unreadable, the row starts again: ${e.message}`); return null; }
      const children = new Map();
      for (const line of readChildren(path.join(d, `children-${seq}.jsonl`))) {
        if (line.end) children.set(line.index, { end: line.end });
        else if (!children.get(line.index)?.end) children.set(line.index, { checkpoint: { phase: line.phase, state: line.state, steps: line.steps } });
      }
      return { fork, children };
    }
    /** The row's onFork hook: saves its forks and its children's phases and ends, and counts the children. */
    const recorder = (row) => (event) => {
      if (closed) return;
      const d = path.join(rowsDir, String(row));
      try {
        if (event.type === 'fork') {
          fs.mkdirSync(d, { recursive: true, mode: 0o700 });
          const { type, ...record } = event;
          fs.writeFileSync(path.join(d, `fork-${event.seq}.json`), JSON.stringify(record), { mode: 0o600 });
          subtasks.total += event.items.length; report();
        } else if (event.type === 'phase') {
          fs.appendFileSync(path.join(d, `children-${event.seq}.jsonl`), JSON.stringify({ index: event.index, phase: event.phase, state: event.state, steps: event.steps }) + '\n', { mode: 0o600 });
        } else if (event.type === 'end') {
          fs.appendFileSync(path.join(d, `children-${event.seq}.jsonl`), JSON.stringify({ index: event.index, end: { ok: event.ok, value: event.value, error: event.error }, steps: event.steps, at: new Date().toISOString() }) + '\n', { mode: 0o600 });
          event.ok ? subtasks.done++ : subtasks.failed++; report();
        }
      } catch (e) { log(`job ${id}: row ${row}: fork record not saved: ${e.message}`); }
    };
    const worker = makeWorker();
    const tags = { purpose: job.purpose, priority: job.priority, job: id, client: 'pworker-job' };
    const running = new Map(); // task item id -> row
    let next = 0, ended = false;
    const counts = () => { let ok = 0, failed = 0; for (const v of finished.values()) v ? ok++ : failed++; return { ok, failed }; };
    const report = () => { const c = counts(); control.progress(id, { done: c.ok, failed: c.failed, total: inputs.length, ...(subtasks.total ? { subtasks } : {}) }); control.patch(id, { workflow: { ...control.get(id).workflow, inFlight: running.size } }); };
    function settle() {
      if (ended) return;
      const j = control.get(id);
      if (j.state === 'cancelled' && !running.size) { ended = true; runs.delete(id); report(); log(`job ${id}: cancelled`); return; }
      if (finished.size >= inputs.length && !running.size) {
        ended = true; runs.delete(id); report();
        const c = counts();
        control.finish(id, { state: c.failed && !c.ok ? 'failed' : 'completed', error: c.failed ? `${c.failed} of ${inputs.length} rows failed (results.jsonl)` : null });
        log(`job ${id}: ${c.ok} rows done, ${c.failed} failed`);
      }
    }
    function pump() {
      const j = control.get(id);
      if (ended || closed || j.state !== 'running') return settle();
      while (running.size < (j.workflow.parallel ?? 1) && next < inputs.length) {
        const row = next++;
        if (finished.has(row)) continue;
        let taskId;
        try { taskId = worker.enqueue(j.workflow.task, inputs[row], { currentWorkingDirectory: j.workflow.cwd, tags, onFork: recorder(row), resume: resumeOf(row) }); }
        catch (e) { finished.set(row, false); fs.appendFileSync(resultsFile, JSON.stringify({ row, ok: false, error: e.message, at: new Date().toISOString() }) + '\n'); continue; }
        running.set(taskId, row);
        worker.flush().then((results) => {
          for (const r of results) {
            const at = running.get(r.id); if (at === undefined) continue;
            running.delete(r.id);
            // A row stopped by a cancel or a server shutdown gets no result line: it runs again if the job is resumed.
            if (closed || (!r.ok && control.get(id)?.state === 'cancelled')) continue;
            finished.set(at, r.ok);
            fs.appendFileSync(resultsFile, JSON.stringify({ row: at, ok: r.ok, value: r.ok ? r.value : undefined, error: r.ok ? undefined : r.error, at: new Date().toISOString() }) + '\n');
          }
          report(); pump();
        }, (e) => { log(`job ${id}: flush failed: ${e?.message ?? e}`); running.delete(taskId); pump(); });
      }
      report(); settle();
    }
    const off = control.onChange((j) => {
      if (j.id !== id) return;
      if (j.state === 'cancelled') { for (const taskId of running.keys()) worker.cancel(taskId); settle(); }
      else if (j.state === 'running') pump();
    });
    runs.set(id, { pump, stop: () => { off(); for (const taskId of running.keys()) worker.cancel(taskId); }, worker });
    log(`job ${id}: runner started (${inputs.length} rows, ${finished.size} with a result)`);
    pump();
  }

  const recover = () => { for (const j of control.list({ all: true })) if (j.kind === 'workflow' && ['running', 'paused'].includes(j.state)) start(j.id); };
  const close = () => { closed = true; for (const r of runs.values()) r.stop(); runs.clear(); };
  const resultsOf = (id, { limit = 100 } = {}) => { control.get(id); return readJsonl(path.join(dataDir, id, 'results.jsonl')).slice(-limit); };
  return { submit, start, recover, close, resultsOf, dataDir };
}
