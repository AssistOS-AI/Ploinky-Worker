// The priorities file: one declaration of the order of the work classes, which purposes (LLM requests and jobs) and job kinds belong
// to each class, and per-workflow weights and deadlines. The proxy and the GPU scheduler decide from it alone; nobody steers them
// step by step. The file is Markdown with one ```json block (the rest is description) and is read again when it changes.
//
//   {
//     "classes": ["interactive", "judging", "training", "generation"],      // first = most urgent
//     "background": "generation",                                             // this class and those after it are background
//     "purposes": {"sop:check*": "interactive", "sop:syntax-judge*": "judging", "sop:label*": "generation"},
//     "kinds": {"brainvss-train": "training", "syntax-hybrid-judge": "judging"},
//     "workflows": {"evaluate-c25": {"weight": 2, "deadline": "2026-12-08T08:00:00Z"}},
//     "urgentHours": 6
//   }
//
// The algorithm (the rank of a piece of work; lower goes first), in this order:
//   1. class: the class of its purpose (LLM requests and jobs) or of its kind (GPU job steps), else of its declared priority
//      (interactive -> the first class, normal -> the class of judging or the second, background -> the background class);
//   2. deadline: a workflow whose deadline is within `urgentHours` (or past) moves up one class;
//   3. weight: within a class, a higher workflow weight goes first (default 1);
//   4. age: within the same class and weight, the older goes first.
// The proxy queues each LLM request by its class (the limiter's priority = the class index; classes from `background` on are
// background: they never take reserved slots and use only their share of rate limits). The GPU scheduler orders its queue by the
// rank, starts the first step that fits its resource rule (admit.*), and opens a GPU window for an exclusive step when its class is
// before the best class of the pending LLM work (window.outranks), or the LLM work was idle long enough (window.idle).
import fs from 'node:fs';

export const DEFAULT_PRIORITIES = Object.freeze({ classes: ['interactive', 'normal', 'background'], background: 'background', purposes: {}, kinds: {}, workflows: {}, urgentHours: 6 });

export function parsePriorities(source, where = 'priorities') {
  const blocks = [...source.matchAll(/^```json\s*\n([\s\S]*?)\n```/gm)];
  if (blocks.length !== 1) throw new Error(`${where}: exactly one json block is required`);
  const p = { ...DEFAULT_PRIORITIES, ...JSON.parse(blocks[0][1]) };
  if (!Array.isArray(p.classes) || !p.classes.length || !p.classes.every((c) => typeof c === 'string')) throw new Error(`${where}: classes must be a list of names`);
  if (!p.classes.includes(p.background)) throw new Error(`${where}: background must be one of the classes`);
  for (const [k, v] of [...Object.entries(p.purposes), ...Object.entries(p.kinds)]) if (!p.classes.includes(v)) throw new Error(`${where}: ${k} names an unknown class ${v}`);
  return p;
}

/** A reader of the file that re-reads it when its modification time changes; a broken file keeps the last good one (and says so). */
export function createPriorities({ file = null, log = () => {} } = {}) {
  let current = DEFAULT_PRIORITIES, mtime = 0, error = null;
  const get = () => {
    if (!file) return current;
    try {
      const m = fs.statSync(file).mtimeMs;
      if (m !== mtime) { mtime = m; current = parsePriorities(fs.readFileSync(file, 'utf8'), file); error = null; log(`priorities read from ${file}`); }
    } catch (e) { if (String(e.message) !== error) { error = String(e.message); log(`priorities file not used: ${error}`); } }
    return current;
  };
  const match = (map, key) => {
    if (!key) return null;
    for (const [pattern, cls] of Object.entries(map)) if (pattern.endsWith('*') ? key.startsWith(pattern.slice(0, -1)) : key === pattern) return cls;
    return null;
  };
  /** The class index of a declared priority name (interactive / normal / background) or a class name. */
  const fromDeclared = (p, name) => {
    if (p.classes.includes(name)) return p.classes.indexOf(name);
    if (name === 'interactive') return 0;
    if (name === 'background') return p.classes.indexOf(p.background);
    return Math.min(1, p.classes.length - 1);
  };
  return {
    get, error: () => error, file,
    /** The class index of a purpose, a kind or, failing both, a declared priority. */
    classOf({ purpose = null, kind = null, declared = null } = {}) {
      const p = get();
      const c = match(p.purposes, purpose) ?? match(p.kinds, kind);
      return c ? p.classes.indexOf(c) : declared != null ? fromDeclared(p, declared) : null;
    },
    isBackground: (index) => index >= get().classes.indexOf(get().background),
    /**
     * The limiter priority of a class index: 0 for the first class, 2 and more for background classes (no reserved slots, their share
     * of rate limits), 1 and more for the others; the fraction keeps the order of the classes.
     */
    limiterPriority(index) { const bg = get().classes.indexOf(get().background); return index === 0 ? 0 : index >= bg ? 2 + (index - bg) / 100 : 1 + (index - 1) / 100; },
    /** Rank key of a GPU job: [class after the deadline rule, -weight, createdAt]. */
    rank({ purpose = null, kind = null, declared = 'normal', workflow = null, createdAt = '' }, now = Date.now()) {
      const p = get();
      let cls = (() => { const c = match(p.purposes, purpose) ?? match(p.kinds, kind); return c ? p.classes.indexOf(c) : fromDeclared(p, declared); })();
      const w = workflow ? p.workflows[workflow] ?? {} : {};
      const urgent = w.deadline && Date.parse(w.deadline) - now <= (p.urgentHours ?? 6) * 3600_000;
      if (urgent && cls > 0) cls -= 1;
      return { cls, className: p.classes[cls], weight: Number(w.weight ?? 1), urgent: !!urgent, createdAt };
    },
    compare: (a, b) => a.cls - b.cls || b.weight - a.weight || String(a.createdAt).localeCompare(String(b.createdAt)),
  };
}
