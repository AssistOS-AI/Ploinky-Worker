// Hot configuration reload (`pworker reload`, SIGHUP): the checks a new configuration must pass before anything is changed, the
// short summary of what changed, and the settings a running proxy cannot take over (they need a restart). The core applies the
// rest in place (core.mjs reload): see docs/virtual-models.md, "Changing the configuration of a running proxy".
import { existsSync, readFileSync } from 'node:fs';

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const POOL_MODES = ['spread', 'first', 'confirm', 'overflow', 'consensus'];
const LIMIT_NUMBERS = ['maxConcurrent', 'maxPerSecond', 'maxPerMinute', 'maxPerHour', 'safetyMargin', 'windowSlackMs', 'abortHoldMs', 'backgroundReserve'];
/**
 * Settings read once when the proxy starts: a change to them is reported as needing a restart and is not applied (the running
 * proxy keeps the value it started with).
 */
export const RESTART_KEYS = Object.freeze(['server.port', 'server.host', 'dataDir', 'cacheDir', 'auditDir', 'logDir', 'taskHome', 'baseDir', 'audit', 'localLlm', 'neverStartModels', 'gpuWindow', 'scheduler', 'hostOps', 'priorities']);

const regexError = (spec) => {
  if (spec == null || spec instanceof RegExp) return null;
  if (typeof spec !== 'string') return 'is not a string';
  const m = /^\(\?([a-z]+)\)/.exec(spec);
  try { new RegExp(m ? spec.slice(m[0].length) : spec, m ? m[1] : ''); return null; } catch (e) { return e.message; }
};

/**
 * Checks a normalized configuration (core.mjs normalizeConfig) for what would break a running proxy: unknown pool members and
 * fallbacks, bad modes, limits, rate and throttle settings, regexes that do not compile, canary files that cannot be read, a
 * default upstream that does not exist. -> {errors: [text], warnings: [text]}; any error refuses the whole reload.
 */
export function validateConfig(config) {
  const errors = [], warnings = [];
  const ups = isObj(config?.upstreams) ? config.upstreams : null;
  if (!ups) return { errors: ['providers: not an object'], warnings };
  const names = Object.keys(ups);
  if (config.defaultUpstream != null && !ups[config.defaultUpstream]) errors.push(`defaultUpstream: ${config.defaultUpstream} is not a configured provider`);
  const local = names.filter((n) => ups[n]?.kind === 'local-llm');
  if (local.length > 1) errors.push(`at most one provider of kind "local-llm" is allowed (found ${local.join(', ')})`);
  for (const [name, up] of Object.entries(ups)) {
    const at = `providers.${name}`;
    if (!isObj(up)) { errors.push(`${at}: not an object`); continue; }
    if (up.kind === 'local-llm' && up.start) errors.push(`${at}: kind "local-llm" cannot have a start block`);
    if (up.limits != null && !isObj(up.limits)) errors.push(`${at}.limits: not an object`);
    for (const k of LIMIT_NUMBERS) {
      const v = up.limits?.[k];
      if (v != null && !(typeof v === 'number' && Number.isFinite(v) && v >= 0)) errors.push(`${at}.limits.${k}: ${JSON.stringify(v)} is not a number >= 0`);
    }
    if (up.limits?.maxConcurrent != null && !(Number.isInteger(up.limits.maxConcurrent) && up.limits.maxConcurrent >= 1)) errors.push(`${at}.limits.maxConcurrent: must be a whole number >= 1`);
    if (up.kind !== 'pool' && up.kind !== 'cli' && up.kind !== 'local-llm' && !up.baseUrl && !up.baseUrlVar) warnings.push(`${at}: no baseUrl`);
    // a paid HTTP API (api-upstream.mjs): its kind of API, its key variable, its spending limits
    if (up.api != null) {
      if (!['anthropic', 'openai'].includes(up.api)) errors.push(`${at}.api: ${JSON.stringify(up.api)} is not one of anthropic, openai`);
      if (up.kind != null) errors.push(`${at}.api: only for an HTTP provider (not of kind ${up.kind})`);
      if (!up.keyVar) warnings.push(`${at}: an api provider without keyVar is never used`);
      for (const k of ['maxPricePerCall', 'dailyMaxUsd', 'dailyMax', 'defaultMaxTokens']) if (up[k] != null && !(typeof up[k] === 'number' && Number.isFinite(up[k]) && up[k] > 0)) errors.push(`${at}.${k}: ${JSON.stringify(up[k])} is not a number > 0`);
      if (up.price != null && !isObj(up.price)) errors.push(`${at}.price: not an object`);
      if (up.dropParams != null && !Array.isArray(up.dropParams)) errors.push(`${at}.dropParams: not a list`);
    }
    if (up.kind !== 'pool') continue;
    // a pool: its members, tiers, mode, fallbacks, arbiter, answer formats and agreement keys
    const tiers = up.tiers;
    if (tiers != null && !Array.isArray(tiers)) errors.push(`${at}.tiers: not a list`);
    const list = Array.isArray(tiers) ? tiers.flatMap((t) => (isObj(t) && Array.isArray(t.members) ? t.members : [])) : up.members;
    if (!Array.isArray(list) || !list.length) errors.push(`${at}: no members`);
    for (const m of Array.isArray(list) ? list : []) {
      const u = typeof m === 'string' ? m : m?.upstream;
      if (typeof u !== 'string') { errors.push(`${at}: a member without an upstream name`); continue; }
      if (!ups[u]) errors.push(`${at}: member ${u} is not a configured provider`);
      else if (ups[u].kind === 'pool') errors.push(`${at}: member ${u} is a pool (pools cannot nest)`);
    }
    if (up.mode != null && !POOL_MODES.includes(up.mode)) errors.push(`${at}.mode: ${JSON.stringify(up.mode)} is not one of ${POOL_MODES.join(', ')}`);
    for (const [i, t] of (Array.isArray(tiers) ? tiers : []).entries()) {
      if (!isObj(t)) { errors.push(`${at}.tiers[${i}]: not an object`); continue; }
      if (t.mode != null && !POOL_MODES.includes(t.mode)) errors.push(`${at}.tiers[${i}].mode: ${JSON.stringify(t.mode)} is not one of ${POOL_MODES.join(', ')}`);
    }
    if (up.spill != null && typeof up.spill !== 'boolean') errors.push(`${at}.spill: must be true or false`);
    if (up.spillMembers != null && !(Number.isInteger(up.spillMembers) && up.spillMembers >= 1)) errors.push(`${at}.spillMembers: must be a whole number >= 1`);
    if (up.maxTries != null && !(Number.isInteger(up.maxTries) && up.maxTries >= 1)) errors.push(`${at}.maxTries: must be a whole number >= 1`);
    if (up.fallback != null && !Array.isArray(up.fallback)) errors.push(`${at}.fallback: not a list`);
    for (const f of Array.isArray(up.fallback) ? up.fallback : []) if (!ups[f]) errors.push(`${at}.fallback: ${f} is not a configured provider`);
    if (up.arbiter != null && !ups[up.arbiter]) errors.push(`${at}.arbiter: ${up.arbiter} is not a configured provider`);
    for (const key of ['answerFormats', 'agreeKeys']) for (const [kind, spec] of Object.entries(isObj(up[key]) ? up[key] : {})) { const e = regexError(spec); if (e) errors.push(`${at}.${key}.${kind}: ${e}`); }
  }
  // lanes: members, rate and throttle settings, answer formats, agreement keys, canaries
  const lanes = config.lanes;
  if (lanes != null && !isObj(lanes)) errors.push('lanes: not an object');
  else if (lanes) {
    for (const key of ['answerFormats', 'agreeKeys']) for (const [kind, spec] of Object.entries(isObj(lanes[key]) ? lanes[key] : {})) { const e = regexError(spec); if (e) errors.push(`lanes.${key}.${kind}: ${e}`); }
    for (const [name, own] of Object.entries(isObj(lanes.members) ? lanes.members : {})) {
      const at = `lanes.members.${name}`;
      if (!isObj(own)) { errors.push(`${at}: not an object`); continue; }
      if (!ups[name]) warnings.push(`${at}: ${name} is not a configured provider`);
      for (const k of ['lanes', 'start']) if (own[k] != null && !(Number.isInteger(own[k]) && own[k] >= 1)) errors.push(`${at}.${k}: must be a whole number >= 1`);
      if (own.rate != null && own.rate !== true && !isObj(own.rate)) errors.push(`${at}.rate: must be true or an object`);
      if (isObj(own.rate)) for (const k of ['perMinute', 'min', 'max', 'below', 'raiseAfterMs', 'raise']) {
        const v = own.rate[k];
        if (v != null && !(typeof v === 'number' && Number.isFinite(v) && v > 0)) errors.push(`${at}.rate.${k}: ${JSON.stringify(v)} is not a number > 0`);
      }
      if (own.throttle != null && own.throttle !== true && own.throttle !== false && !isObj(own.throttle)) errors.push(`${at}.throttle: must be true or an object`);
      if (isObj(own.throttle) && own.throttle.backoffMs != null && !(Array.isArray(own.throttle.backoffMs) && own.throttle.backoffMs.length && own.throttle.backoffMs.every((x) => Number.isFinite(x) && x >= 0))) errors.push(`${at}.throttle.backoffMs: must be a list of numbers`);
      if (own.until != null && !Number.isFinite(Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(own.until) ? `${own.until}T23:59:59.999Z` : own.until))) errors.push(`${at}.until: ${JSON.stringify(own.until)} is not a date or time`);
      if (own.dailyCap != null && !isObj(own.dailyCap)) errors.push(`${at}.dailyCap: not an object`);
    }
    const files = isObj(lanes.canaries) ? [lanes.canaries.file, ...Object.values(isObj(lanes.canaries.files) ? lanes.canaries.files : {})].filter(Boolean) : [];
    for (const f of files) {
      if (typeof f !== 'string' || !existsSync(f)) { errors.push(`lanes.canaries: file ${f} does not exist`); continue; }
      try { readFileSync(f, 'utf8').split('\n').filter(Boolean).forEach((l, i) => { try { JSON.parse(l); } catch { throw new Error(`line ${i + 1} is not JSON`); } }); }
      catch (e) { errors.push(`lanes.canaries: file ${f}: ${e.message}`); }
    }
  }
  // tiers: a chain of {upstream, model} or the name of another tier
  for (const [tier, def] of Object.entries(isObj(config.tiers) ? config.tiers : {})) {
    if (tier.startsWith('_') || tier === 'maxWaitMs') continue;
    if (typeof def === 'string') { if (!config.tiers[def]) errors.push(`tiers.${tier}: names the tier ${def}, which is not configured`); continue; }
    if (!Array.isArray(def)) { errors.push(`tiers.${tier}: not a list or a tier name`); continue; }
    for (const e of def) {
      if (!isObj(e) || typeof e.upstream !== 'string') { errors.push(`tiers.${tier}: an entry without an upstream`); continue; }
      if (!ups[e.upstream]) warnings.push(`tiers.${tier}: ${e.upstream} is not a configured provider (the entry is skipped)`);
    }
  }
  for (const [pattern, spec] of Object.entries(isObj(config.routes) ? config.routes : {})) {
    if (pattern.startsWith('_')) continue;
    if (typeof spec === 'string' && ups[spec]?.kind !== 'pool') errors.push(`routes.${pattern}: ${spec} is not a pool`);
  }
  const bs = config.taskExecution?.batchScheduling;
  if (bs != null && !['ready', 'wave'].includes(bs)) errors.push('taskExecution.batchScheduling: must be ready or wave');
  if (config.fallback?.upstream && !ups[config.fallback.upstream]) errors.push(`fallback.upstream: ${config.fallback.upstream} is not a configured provider`);
  return { errors, warnings };
}

const at = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const short = (v) => { const s = v === undefined ? '(none)' : JSON.stringify(v); return s.length > 70 ? s.slice(0, 67) + '...' : s; };

/** The leaf values of an object by dotted path; lists are leaves. */
function flatten(v, prefix = '', out = {}) {
  if (isObj(v) && Object.keys(v).length) { for (const [k, x] of Object.entries(v)) flatten(x, prefix ? `${prefix}.${k}` : k, out); }
  else if (prefix) out[prefix] = v;
  return out;
}

/** The leaf differences of two values: ['path: old -> new', ...]. */
function leafDiff(a, b, prefix) {
  const fa = flatten(a, prefix), fb = flatten(b, prefix), out = [];
  for (const k of new Set([...Object.keys(fa), ...Object.keys(fb)])) if (!same(fa[k], fb[k])) out.push(`${k}: ${short(fa[k])} -> ${short(fb[k])}`);
  return out;
}

/**
 * Settings of the new configuration that the running proxy cannot apply: `{keys: [path], providers: {name: why}}`. A provider whose
 * local model server (`start`) or local-llm engine would have to be started, stopped or restarted is kept as it was.
 */
export function restartNeeded(old, next) {
  const keys = RESTART_KEYS.filter((k) => !same(at(old, k), at(next, k)));
  const providers = {};
  for (const name of new Set([...Object.keys(old.upstreams ?? {}), ...Object.keys(next.upstreams ?? {})])) {
    const a = old.upstreams?.[name], b = next.upstreams?.[name];
    const engine = (u) => u?.kind === 'local-llm' || !!u?.start;
    if (!engine(a) && !engine(b)) continue;
    if (a && !b) providers[name] = 'a local model provider was removed';
    else if (!a && b?.kind === 'local-llm') providers[name] = 'a local-llm provider was added';
    else if (a && b && (!same(a.start, b.start) || (a.kind === 'local-llm') !== (b.kind === 'local-llm'))) providers[name] = 'its local model server settings changed';
  }
  return { keys, providers };
}

/** A short summary of what changed between two normalized configurations (one line per change, at most `max`). */
export function describeChanges(old, next, { max = 60 } = {}) {
  const lines = [];
  const ou = old.upstreams ?? {}, nu = next.upstreams ?? {};
  for (const name of Object.keys(nu)) if (!ou[name]) lines.push(`provider ${name} added${nu[name]?.kind ? ` (${nu[name].kind})` : ''}`);
  for (const name of Object.keys(ou)) if (!nu[name]) lines.push(`provider ${name} removed`);
  for (const name of Object.keys(nu)) {
    if (!ou[name] || same(ou[name], nu[name])) continue;
    const a = ou[name], b = nu[name];
    if (b.kind === 'pool') {
      const list = (p) => (Array.isArray(p.tiers) ? p.tiers.map((t) => `[${(t.members || []).map((m) => (typeof m === 'string' ? m : m.upstream)).join(', ')}]`) : (p.members || []).map((m) => (typeof m === 'string' ? m : m.upstream))).join(', ');
      if (list(a) !== list(b)) lines.push(`pool ${name}: members ${list(a)} -> ${list(b)}`);
      const { members: _a, tiers: _ta, ...ra } = a, { members: _b, tiers: _tb, ...rb } = b;
      for (const l of leafDiff(ra, rb, `pool ${name}`)) lines.push(l);
      if (!same(a.tiers, b.tiers) && list(a) === list(b)) lines.push(`pool ${name}: tier modes changed`);
    } else for (const l of leafDiff(a, b, `provider ${name}`)) lines.push(l.replace(/\.key:.*$/, '.key changed'));
  }
  const { upstreams: _o, providers: _p, ...restOld } = old, { upstreams: _n, providers: _q, ...restNew } = next;
  for (const l of leafDiff(restOld, restNew, '')) lines.push(l);
  return lines.length > max ? [...lines.slice(0, max), `... and ${lines.length - max} more`] : lines;
}
