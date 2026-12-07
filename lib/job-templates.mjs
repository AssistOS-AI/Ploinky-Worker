// Job kinds and job workflows, declared in Markdown; adding a kind is adding a file, never a change of pworker.
//
// A kind (<kindsDir>/<kind>.md): a `# <kind>` title, free text, and these sections, each `## <name>` with one fenced block:
//   ## parameters  json   {name: {type, default?, doc?}}; type: name | path | int | number | text | enum:a|b
//   ## command     bash   the owner's script, with ${name} placeholders (each value is shell-quoted when it is put in)
//   ## inputs      json   {what: "path or text with ${name}"}: what the job reads (shown in the plan, checked to exist when a path)
//   ## resources   json   {mode: exclusive|shared|cpu, memGiB, progress (a regular expression), progressFile (a file the script
//                         writes its progress to, when not its standard output), stallTimeoutMs, priority, cwd, launcher (false
//                         when the script runs tools/gpu-run.sh itself), env}
//   ## outputs     json   ["path with ${name}", ...]: what it writes
//   ## checks      json   [{type: exists|nonempty|json, path}]: checked when the step ends with exit 0; a failed check fails it
// A workflow (<file>.md): a `# <name>` title, free text, an optional `## parameters` section and `## step <name>` sections in order,
// each with one json block: {kind, params} for a job of a kind (params may use the workflow's ${name}), or {decision: {values:
// {name: "file.json#path"}, rule: "expression"}} for a decision: the rule of the workflow, evaluated when the chain reaches it; the
// chain goes on when it is true and stops (done) when it is false.
import fs from 'node:fs';
import path from 'node:path';

const PLACE = /\$\{([A-Za-z_]\w*)\}/g;
export const shellQuote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

/** The sections of a declaration: {title, sections: {name: {lang, text}}}; anything but a fenced block under a section is description. */
export function parseSections(source, where = 'declaration') {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const out = { title: null, sections: {}, order: [] };
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const t = /^# (.+)$/.exec(l); if (t && !out.title) { out.title = t[1].trim(); continue; }
    const h = /^## (.+?)\s*$/.exec(l); if (h) { current = h[1]; if (out.sections[current]) throw new Error(`${where}: duplicate section ${current}`); out.order.push(current); continue; }
    const f = /^(`{3,}|~{3,})([a-z]*)\s*$/.exec(l);
    if (f && current) {
      const close = new RegExp('^' + f[1][0] + '{' + f[1].length + ',}\\s*$');
      const body = [];
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i]);
      if (i >= lines.length) throw new Error(`${where}: unclosed block in ${current}`);
      if (out.sections[current]) throw new Error(`${where}: section ${current} has more than one block`);
      out.sections[current] = { lang: f[2], text: body.join('\n') };
    }
  }
  return out;
}
const json = (sec, name, where, fallback) => { const s = sec[name]; if (!s) return fallback; try { return JSON.parse(s.text); } catch (e) { throw new Error(`${where}: section ${name} is not JSON (${e.message})`); } };

export function parseKind(source, where = 'kind') {
  const d = parseSections(source, where);
  if (!d.title) throw new Error(`${where}: a "# <kind>" title is required`);
  if (!d.sections.command) throw new Error(`${where}: a command section is required`);
  const kind = { kind: d.title, parameters: json(d.sections, 'parameters', where, {}), command: d.sections.command.text.trim(), inputs: json(d.sections, 'inputs', where, {}),
    resources: json(d.sections, 'resources', where, {}), outputs: json(d.sections, 'outputs', where, []), checks: json(d.sections, 'checks', where, []) };
  for (const [p, spec] of Object.entries(kind.parameters)) if (!/^(name|path|int|number|text|enum:.+)$/.test(spec?.type ?? '')) throw new Error(`${where}: parameter ${p} has no valid type`);
  for (const m of kind.command.matchAll(PLACE)) if (!Object.hasOwn(kind.parameters, m[1])) throw new Error(`${where}: the command names \${${m[1]}}, which is not a parameter`);
  if (!['exclusive', 'shared', 'cpu'].includes(kind.resources.mode ?? 'exclusive')) throw new Error(`${where}: resources.mode must be exclusive, shared or cpu`);
  if (kind.resources.progress) new RegExp(kind.resources.progress);
  return kind;
}
export const loadKind = (kindsDir, name) => {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`invalid kind name ${name}`);
  const file = path.join(kindsDir, `${name}.md`);
  if (!fs.existsSync(file)) throw new Error(`no job kind ${name} in ${kindsDir}`);
  return parseKind(fs.readFileSync(file, 'utf8'), file);
};

function checkValue(p, spec, v) {
  const t = spec.type;
  if (t === 'int' && !Number.isSafeInteger(Number(v))) throw new Error(`parameter ${p} must be a whole number`);
  if (t === 'number' && !Number.isFinite(Number(v))) throw new Error(`parameter ${p} must be a number`);
  if (t === 'name' && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(String(v))) throw new Error(`parameter ${p} must be a name (letters, digits, . _ : -)`);
  if (t === 'path' && (/\0/.test(String(v)) || !String(v))) throw new Error(`parameter ${p} must be a path`);
  if (t.startsWith('enum:') && !t.slice(5).split('|').includes(String(v))) throw new Error(`parameter ${p} must be one of ${t.slice(5).split('|').join(', ')}`);
  return String(v);
}
/** A step of the scheduler from a kind and its parameters (defaults filled in, values checked; the command gets quoted values). */
export function instantiate(kind, params = {}, { name = null } = {}) {
  for (const k of Object.keys(params)) if (!Object.hasOwn(kind.parameters, k)) throw new Error(`${kind.kind}: unknown parameter ${k}`);
  const values = {};
  for (const [p, spec] of Object.entries(kind.parameters)) {
    const v = params[p] ?? spec.default;
    if (v === undefined || v === null) throw new Error(`${kind.kind}: parameter ${p} is required`);
    values[p] = checkValue(p, spec, v);
  }
  const raw = (s) => String(s).replace(PLACE, (_, k) => { if (!Object.hasOwn(values, k)) throw new Error(`${kind.kind}: unknown \${${k}}`); return values[k]; });
  const r = kind.resources;
  // A number of the resources may be a parameter ("memGiB": "${memGiB}"), so a generic kind takes it from the workflow.
  const num = (v, d) => { if (v == null) return d; const n = Number(typeof v === 'string' ? raw(v) : v); if (!Number.isFinite(n)) throw new Error(`${kind.kind}: ${v} is not a number`); return n; };
  const deep = (v) => (typeof v === 'string' ? raw(v) : Array.isArray(v) ? v.map(deep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v);
  return { name: name ?? kind.kind, kind: kind.kind, command: kind.command.replace(PLACE, (_, k) => shellQuote(values[k])), cwd: r.cwd ? raw(r.cwd) : undefined, mode: r.mode ?? 'exclusive',
    memGiB: num(r.memGiB, 0), progress: r.progress ?? null, progressFile: r.progressFile ? raw(r.progressFile) : null,
    stallTimeoutMs: r.stallMinutes != null ? num(r.stallMinutes, 60) * 60_000 : num(r.stallTimeoutMs, 3600_000),
    launcher: r.launcher !== false, env: deep(r.env ?? {}), priority: r.priority ?? null, inputs: deep(kind.inputs), outputs: deep(kind.outputs), checks: deep(kind.checks), params: values };
}

/** A workflow: {name, steps} ready for the scheduler (`submit`), from its file, its parameters and the kinds folder. */
export function loadWorkflow(file, params = {}, { kindsDir }) {
  const d = parseSections(fs.readFileSync(file, 'utf8'), file);
  if (!d.title) throw new Error(`${file}: a "# <name>" title is required`);
  const wp = json(d.sections, 'parameters', file, {});
  for (const k of Object.keys(params)) if (!Object.hasOwn(wp, k)) throw new Error(`${file}: unknown parameter ${k}`);
  const values = {};
  for (const [p, spec] of Object.entries(wp)) { const v = params[p] ?? spec.default; if (v === undefined || v === null) throw new Error(`${file}: parameter ${p} is required`); values[p] = checkValue(p, spec, v); }
  const fill = (v) => (typeof v === 'string' ? v.replace(PLACE, (m, k) => (Object.hasOwn(values, k) ? values[k] : m)) : Array.isArray(v) ? v.map(fill) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v);
  const steps = [];
  for (const sec of d.order) {
    const m = /^step (\S+)$/.exec(sec);
    if (!m) { if (sec !== 'parameters') throw new Error(`${file}: unknown section ${sec} (parameters, step <name>)`); continue; }
    const spec = fill(json(d.sections, sec, file, null));
    if (!spec) throw new Error(`${file}: step ${m[1]} has no json block`);
    if (spec.decision) { steps.push({ name: m[1], mode: 'decision', decision: spec.decision, cwd: spec.cwd ?? null }); continue; }
    const kind = loadKind(kindsDir, spec.kind);
    steps.push(instantiate(kind, spec.params ?? {}, { name: m[1] }));
  }
  if (!steps.length) throw new Error(`${file}: no steps`);
  return { name: d.title, steps, params: values };
}
