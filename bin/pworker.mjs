#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createPworkerClient } from '../lib/client.mjs';
import { ensureUserHome, loadLayers } from '../lib/config.mjs';
import { pworkerHome, serverHome } from '../lib/settings.mjs';
import { Pworker } from '../lib/pworker/task.mjs';
import { jobStore } from '../lib/pworker/jobs.mjs';
import { selectMenu, promptChat, promptField } from '../lib/pworker/menu.mjs';
import { connectedProviders, fetchModelCatalog, formatModelLabel, isModelEligibleForTier, modelExclusionReason, normalizeModelCatalog, providerSpec, assertCustomProviderAllowed, sortModelCatalog } from '../lib/pworker/providers.mjs';
import { resolveUpstream } from '../lib/settings.mjs';
import { HELP } from '../lib/pworker/help.mjs';
import { liveServer, readServerRecord } from '../lib/server.mjs';
import { fileURLToPath } from 'node:url';
import { readUserConfig as adminReadUserConfig, saveUserConfig as adminSaveUserConfig, saveModelLimits as adminSaveModelLimits, proxyPid, startProxy as adminStartProxy, stopProxyResult as adminStopProxyResult, restartProxy as adminRestartProxy, drainProxyResult, reloadProxy } from '../lib/pworker/admin.mjs';
import { readRecords, summarize, formatSummary, parseSince } from '../lib/metrics.mjs';
import { isEngineCommand, runEngineVerb } from '../lib/pworker/models-cli.mjs';

const args = process.argv.slice(2);
const command = args[0];
const home = pworkerHome();
const configFile = path.join(home, 'config.json');
const queueFile = path.join(home, 'queue.json');
// options are read before a lone `--` only (after it comes a command line: `pworker job run ... -- node x.mjs --n 5`)
const optArgs = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
const option = (name, fallback = null) => { const i = optArgs.indexOf(`--${name}`); return i < 0 ? fallback : optArgs[i + 1]; };
const json = (v) => console.log(JSON.stringify(v, null, 2));
const client = () => createPworkerClient({ purpose: option('purpose', 'pworker:cli'), client: 'pworker' });
const sleep = (n) => new Promise((resolve) => setTimeout(resolve, n));

// The persistent queue: every change happens under a lock folder, and a flush first renames the queue to a snapshot of its own, so
// entries queued while a flush runs are never lost and two flushes never run the same entry.
const queueLock = path.join(home, 'queue.lock');
async function withQueueLock(fn) {
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(queueLock); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try { if (Date.now() - fs.statSync(queueLock).mtimeMs > 30_000) { fs.rmdirSync(queueLock); continue; } } catch {}
      if (i > 400) throw new Error(`The queue is locked by another pworker command (${queueLock})`);
      await sleep(25);
    }
  }
  try { return await fn(); } finally { try { fs.rmdirSync(queueLock); } catch {} }
}
const readQueue = (file = queueFile) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } };
function writeQueue(entries) { const tmp = `${queueFile}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, queueFile); }
const appendQueue = (entries) => withQueueLock(() => { const all = [...readQueue(), ...entries]; writeQueue(all); return all.length; });
/** Moves the whole queue to a snapshot file owned by this flush and returns {entries, snapshot}. */
const takeQueue = () => withQueueLock(() => {
  if (!fs.existsSync(queueFile)) return { entries: [], snapshot: null };
  const snapshot = path.join(home, `queue-flush-${process.pid}-${randomUUID()}.json`);
  fs.renameSync(queueFile, snapshot);
  return { entries: readQueue(snapshot), snapshot };
});
// Text that names a task file (an existing path, or a single word ending in .json/.md/.markdown/.mjs) is stored as an absolute path at queue time.
const isTaskFile = (request) => /\.(mjs|json|md|markdown)$/.test(request) && (fs.existsSync(request) || !/\s/.test(request.trim()));
const KNOWN_COMMANDS = new Set(['help', 'status', 'serve', 'start', 'stop', 'reload', 'stats', 'models', 'provider', 'tier', 'queue', 'run', 'flush', 'job', 'gpu-window', 'gpu-job', 'wait', 'events', 'priority', '_execute-batch', '_run-job', '_run-batch']);

// `pworker stats`: request metrics read from the request log of this home (no running proxy needed).
function printStats({ since = option('since', '24h'), provider = option('provider'), asJson = args.includes('--json'), by = option('by') } = {}) {
  const config = loadLayers().config;
  const span = parseSince(since), now = Date.now();
  const limits = Object.fromEntries(Object.entries(config.providers ?? config.upstreams ?? {}).filter(([n]) => !n.startsWith('_')).map(([n, p]) => [n, p?.limits ?? {}]));
  const dataDir = config.dataDir ?? path.join(home, 'data');
  const bucket = by === 'day' || by === 'hour' ? by : span > 2 * 86400_000 ? 'day' : 'hour';
  const summary = summarize(readRecords(dataDir, now - span), { since: now - span, now, provider, limits, bucket });
  if (asJson) json(summary); else process.stdout.write(formatSummary(summary, { limits }));
}

const readUserConfig = () => adminReadUserConfig();
const saveUserConfig = (c) => adminSaveUserConfig(c);
// The proxy of this home: its recorded process exists and answers /health on the recorded port (lib/server.mjs). No process-name
// matching, so it works with npm link, other launchers and on every platform. The process control lives in lib/pworker/admin.mjs.
const runningPid = () => proxyPid();
const startProxy = () => adminStartProxy();
/** What `pworker stop` says: the proxy stopped, was not running, or is still draining (it exits only after its local model is stopped). */
const stopMessage = async () => {
  const result = await adminStopProxyResult();
  return result.state === 'stopped' ? 'Proxy stopped.' : result.state === 'still-running' ? `The proxy (pid ${result.pid}) was told to stop but is still running after 45 s; it exits once its local model is stopped. Run pworker stop again later.` : 'The proxy is not running.';
};
const restartProxy = () => adminRestartProxy();

function publicJob(job) {
  if (!job) return null;
  const { id, status, phase, steps, currentWorkingDirectory, createdAt, updatedAt, result, error,waitingReason,retryAt } = job;
  return { id, status, phase, steps, currentWorkingDirectory, createdAt, updatedAt, result, error,waitingReason,retryAt };
}

function startDetachedTasks(items) {
  const store = jobStore(home);
  const prepared = items.map(({ request, input, currentWorkingDirectory }) => {
    const supplied = currentWorkingDirectory ?? (input && typeof input === 'object' && !Array.isArray(input) ? input.currentWorkingDirectory : null);
    const cwd = supplied ? fs.realpathSync(path.resolve(supplied)) : null;
    if (cwd && !fs.statSync(cwd).isDirectory()) throw new Error(`Working directory is not a directory: ${cwd}`);
    return { request, input, currentWorkingDirectory: cwd };
  });
  const jobs = prepared.map((item) => store.create(item));
  const batchId = randomUUID();
  const manifest = path.join(store.dir, `batch-${batchId}.json`);
  fs.writeFileSync(manifest, JSON.stringify(jobs.map((job) => job.id)), { mode: 0o600 });
  const log = fs.openSync(path.join(home, 'logs', `batch-${batchId}.log`), 'a', 0o600);
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '_execute-batch', batchId, '--purpose', option('purpose', 'pworker:cli')], { cwd: process.cwd(), detached: true, stdio: ['ignore', log, log] });
    if (!child.pid) throw new Error('Could not start the task process');
    for (const job of jobs) store.update(job.id, { pid: child.pid });
    child.unref();
  } catch (error) {
    for (const job of jobs) store.update(job.id, { status: 'failed', error: error.message });
    throw error;
  } finally { fs.closeSync(log); }
  return jobs.map((job) => publicJob(store.read(job.id)));
}

async function executeDetachedBatch(batchId) {
  const store = jobStore(home);
  if (!/^[a-f0-9-]{36}$/.test(batchId)) throw new Error('Invalid batch ID');
  const manifest = path.join(store.dir, `batch-${batchId}.json`);
  const ids = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  try {
    const worker = new Pworker({ client: client(), config: loadLayers().config, onProgress: (event) => store.update(event.id, event) });
    for (const id of ids) {
      const job = store.read(id);
      if (!job) continue;
      store.update(id, { pid: process.pid, status: 'compiling' });
      try { await worker.enqueueRequest(job.request, job.input, { id, currentWorkingDirectory: job.currentWorkingDirectory }); }
      catch (error) { store.update(id, { status: 'failed', phase: null, error: error.message }); }
    }
    if (worker.pending.length) await worker.flush();
  } catch (error) {
    for (const id of ids) if (!['completed', 'failed'].includes(store.read(id)?.status)) store.update(id, { status: 'failed', phase: null, error: error.message });
  } finally { try { fs.unlinkSync(manifest); } catch {} }
}

function saveProvider(name, spec, key) {
  const c = readUserConfig();
  c.providers ??= {};
  c.providers[name] = spec;
  saveUserConfig(c);
  if (key) fs.writeFileSync(path.join(home, 'keys', spec.envFile ?? `${name}.env`), `${spec.keyVar}=${JSON.stringify(key)}\n`, { mode: 0o600 });
}
const saveModelLimits = (model) => adminSaveModelLimits(model);

function setTier(tier, entries, batch) {
  const c = readUserConfig();
  c.tiers ??= {};
  c.tiers[tier] = entries.map(({ provider, model }) => ({ upstream: provider, model }));
  c.batching ??= {};
  if (batch !== undefined) c.batching[tier] = { enabled: batch };
  saveUserConfig(c);
}
const ui = (rl) => ({ input: stdin, output: stdout, rl });
const note = (message) => stdout.write(`\n${message}\n`);

async function localStates() {
  try { return await client().models(); }
  catch { return {}; }
}

async function modelsFromProxy(provider) {
  const response = await client().providerModels(provider);
  const spec = loadLayers().config.providers?.[provider] ?? {};
  const models = normalizeModelCatalog(provider, spec, response.data ?? []);
  if (!models.length) throw new Error(`${provider} returned no selectable models`);
  return models;
}

const tierEntries = (config, tier) => Array.isArray(config.tiers?.[tier]) ? config.tiers[tier].map((entry) => ({ provider: entry.upstream, model: entry.model })) : [];
const chainSummary = (entries) => entries.map((entry, index) => `${index + 1}. ${entry.provider}/${entry.model}`).join('\n');

async function tierModelChoices(available, preferred = null) {
  const providers = preferred && available.includes(preferred) ? [preferred, ...available.filter((name) => name !== preferred)] : available;
  const catalogues = await Promise.all(providers.map(async (provider) => {
    try { return { provider, models: await modelsFromProxy(provider) }; }
    catch (error) { return { provider, models: [], error }; }
  }));
  const choices = catalogues.flatMap(({ models }) => sortModelCatalog(models, 'recommended').filter(isModelEligibleForTier));
  return { choices, catalogues, unavailable: catalogues.filter(({ error }) => error).map(({ provider, error }) => `${provider}: ${error.message}`) };
}

async function connectProvider(screen) {
  for (;;) {
    const config = loadLayers().config;
    const local = await localStates();
    const choices = Object.entries(config.providers ?? {}).filter(([name]) => !name.startsWith('_')).map(([name, provider]) => {
      if (provider.start) return { label: `${name} · local ${provider.start.alias ?? ''} · ${local[name]?.running ? 'running' : 'stopped'}`, value: `local:${name}` };
      if (provider.kind === 'local-llm') return { label: `${name} · local engine ${local[name]?.modelId ?? ''} · ${local[name]?.running ? 'running' : 'stopped'}`, value: `local:${name}` };
      const key = resolveUpstream(name, provider).key;
      return { label: `${name} · ${key || provider.noKey ? 'connected' : 'API key needed'}`, value: `api:${name}` };
    });
    choices.push({ label: 'Add OpenAI-compatible endpoint', value: 'custom' });
    const selected = await selectMenu(screen, 'Log in / connect provider', choices);
    if (!selected) return null;
    try {
      if (selected.startsWith('local:')) {
        const name = selected.slice(6);
        if (!local[name]?.running && config.providers[name]?.kind === 'local-llm') throw new Error(`${name} is the local-llm engine; start a model with: pworker models run <id>`);
        if (!local[name]?.running) {
          note(`Starting ${name}...`);
          const result = await client().model(name, 'start');
          if (!result.ok) throw new Error(result.status?.last_refusal?.reason ?? `Could not start ${name}`);
        }
        const models = await modelsFromProxy(name);
        note(`Connected to ${name} (${models.length} models).`);
        return { name, models };
      }
      if (selected === 'custom') {
        const name = await promptField(screen, 'Provider name');
        if (name == null) continue;
        assertCustomProviderAllowed(name, config.providers?.[name]);
        const endpoint = await promptField(screen, 'Base endpoint URL');
        if (endpoint == null) continue;
        const key = await promptField(screen, 'API key (leave empty for a keyless local endpoint)', { secret: true, allowEmpty: true });
        if (key == null) continue;
        const rpm = await promptField(screen, 'Maximum requests per minute', { initial: '60' });
        if (rpm == null) continue;
        const spec = providerSpec(name, endpoint, key, rpm, config.providers?.[name] ?? {});
        note('Checking the provider model list...');
        const models = await fetchModelCatalog(spec, { key });
        saveProvider(name, spec, key);
        await restartProxy();
        note(`Connected to ${name} (${models.length} models).`);
        return { name, models };
      }
      const name = selected.slice(4), provider = config.providers[name];
      const resolved = resolveUpstream(name, provider);
      let key = resolved.key;
      if (key || provider.noKey) {
        const action = await selectMenu(screen, `${name} credentials`, [
          { label: key ? 'Use configured API key' : 'Use keyless endpoint', value: 'use' },
          ...(!process.env[provider.keyVar] ? [{ label: 'Replace API key', value: 'replace' }] : []),
        ]);
        if (!action) continue;
        if (action === 'replace') key = await promptField(screen, `${name} API key`, { secret: true });
      } else key = await promptField(screen, `${name} API key`, { secret: true });
      if (key == null) continue;
      note('Checking the provider model list...');
      const models = await fetchModelCatalog(provider, { key });
      if (key !== resolved.key) {
        fs.writeFileSync(path.join(home, 'keys', provider.envFile ?? `${name}.env`), `${provider.keyVar}=${JSON.stringify(key)}\n`, { mode: 0o600 });
        await restartProxy();
      }
      note(`Connected to ${name} (${models.length} models).`);
      return { name, models };
    } catch (error) { note(`Connection failed: ${error.message}`); }
  }
}

async function configureTier(screen, preferred = null) {
  const config = loadLayers().config;
  const local = await localStates();
  const available = connectedProviders(config, local);
  if (!available.length) { note('Connect an API provider or start a local model before configuring a tier.'); return; }
  const names = Object.entries(config.tiers ?? {}).filter(([name, value]) => !name.startsWith('_') && name !== 'maxWaitMs' && Array.isArray(value)).map(([name]) => name);
  const tier = await selectMenu(screen, 'Choose a tier', names.map((name) => {
    const entries = tierEntries(config, name);
    return { label: `${name}${entries.length ? ` · ${entries.length} model${entries.length === 1 ? '' : 's'} · ${entries[0].provider}/${entries[0].model}` : ' · not configured'}`, value: name };
  }));
  if (!tier) return;
  note('Loading the usable text models from connected providers...');
  const { choices, catalogues, unavailable } = await tierModelChoices(available, preferred);
  if (unavailable.length) note(`Catalog unavailable: ${unavailable.join('; ')}`);
  if (!choices.length) { note('No connected provider returned a usable text model.'); return; }
  const current = tierEntries(config, tier);
  const selected = await selectMenu(screen, `Choose the primary model for ${tier} · ${choices.length} available\nSelected model becomes primary; existing usable models remain fallbacks.`, choices.map((model) => ({ label: formatModelLabel(model), value: model })), { searchable: true });
  if (!selected) return;
  const known = new Map(catalogues.flatMap(({ models }) => models).map((model) => [`${model.provider}\u0000${model.id}`, model]));
  const dropped = current.filter((entry) => {
    const model = known.get(`${entry.provider}\u0000${entry.model}`);
    return model && !isModelEligibleForTier(model);
  });
  const entries = [{ provider: selected.provider, model: selected.id }, ...current.filter((entry) => entry.provider !== selected.provider || entry.model !== selected.id).filter((entry) => !dropped.includes(entry))];
  if (dropped.length) note(`Removed unavailable fallback${dropped.length === 1 ? '' : 's'}: ${dropped.map((entry) => `${entry.provider}/${entry.model}`).join(', ')}`);
  note(`${tier} priority order:\n${chainSummary(entries)}`);
  const confirmation = await selectMenu(screen, `Save ${tier}?`, [{ label: 'Save this tier mapping', value: 'save' }]);
  if (confirmation !== 'save') return;
  saveModelLimits(selected);
  setTier(tier, entries);
  await restartProxy();
  note(`Saved ${tier} with ${entries.length} model${entries.length === 1 ? '' : 's'} in priority order.`);
}

async function configurePriceLadder(screen) {
  const config = loadLayers().config;
  const available = connectedProviders(config, await localStates());
  if (!available.length) { note('Connect an API provider or start a local model before creating a price ladder.'); return; }
  note('Loading live catalogs and their published prices...');
  const catalogues = new Map(await Promise.all(available.map(async (provider) => {
    try { return [provider, await modelsFromProxy(provider)]; } catch { return [provider, []]; }
  })));
  const sources = [...catalogues].map(([provider, models]) => {
    const eligible = models.filter(isModelEligibleForTier);
    const priced = eligible.filter((model) => model.prices.input != null || model.prices.output != null).length;
    const excluded = models.length - eligible.length;
    return { provider, models: eligible, priced, excluded };
  }).filter(({ models }) => models.length);
  if (!sources.length) { note('No connected provider returned a selectable model catalog.'); return; }
  const source = await selectMenu(screen, 'Choose the provider used for the suggested price ladder', [
    { label: 'Keep current tiers · do not change anything', value: 'scope:cancel' },
    ...sources.map(({ provider, models, priced, excluded }) => ({ label: `${provider} · ${models.length} usable text models · ${priced} with published prices${excluded ? ` · ${excluded} excluded` : ''}`, value: `provider:${provider}` })),
    ...(sources.length > 1 ? [{ label: `Mix all ${sources.length} providers by published price`, value: 'scope:all' }] : []),
  ]);
  if (!source || source === 'scope:cancel') return;
  const provider = source.startsWith('provider:') ? source.slice('provider:'.length) : null;
  const candidates = source === 'scope:all' ? sources.flatMap(({ models }) => models) : catalogues.get(provider) ?? [];
  const priced = candidates.filter((model) => model.prices.input != null || model.prices.output != null);
  if (!priced.length) { note(`${provider} did not publish token prices. Select models manually or add modelPricing in the user configuration.`); return; }
  const ranked = sortModelCatalog(priced, 'lowest-price');
  const tiers = Object.entries(config.tiers ?? {}).filter(([name, value]) => !name.startsWith('_') && name !== 'maxWaitMs' && Array.isArray(value)).map(([name]) => name);
  const proposal = tiers.map((tier, index) => {
    const model = ranked[Math.round(index * (ranked.length - 1) / Math.max(1, tiers.length - 1))];
    return { tier, provider: model.provider, model: model.id, label: formatModelLabel(model) };
  });
  const sourceLabel = source === 'scope:all' ? 'all selected providers' : provider;
  note(`Suggested price ladder from ${sourceLabel}, based on usable text models with live published prices. Models known to require a credit balance are excluded.\n${proposal.map((entry) => `${entry.tier} → ${entry.label}`).join('\n')}`);
  const review = await selectMenu(screen, 'Review complete. Continue to the final save confirmation?', [
    { label: 'Keep current tiers · do not apply this proposal', value: 'cancel' },
    { label: 'Continue to final confirmation', value: 'continue' },
  ]);
  if (review !== 'continue') return;
  const confirm = await selectMenu(screen, `Apply this ${sourceLabel} price ladder to all tiers?`, [
    { label: 'Keep current tiers · cancel', value: 'cancel' },
    { label: 'Apply the proposed tier mappings', value: 'save' },
  ]);
  if (confirm !== 'save') return;
  const user = readUserConfig();
  user.tiers ??= {};
  for (const entry of proposal) user.tiers[entry.tier] = [{ upstream: entry.provider, model: entry.model }];
  saveUserConfig(user);
  await restartProxy();
  note('Saved the suggested price ladder. You can add provider/model fallbacks to every tier afterwards.');
}

async function manageLocalModels(screen) {
  const local = await localStates();
  const name = await selectMenu(screen, 'Local models', Object.entries(local).map(([id, model]) => ({ label: `${id} · ${model.model ?? 'model'} · ${model.running ? 'running' : 'stopped'}`, value: id })));
  if (!name) return;
  const action = await selectMenu(screen, `${name}`, [
    { label: 'Start model', value: 'start' },
    { label: 'Stop model', value: 'stop' },
  ]);
  if (!action) return;
  const response = await client().model(name, action);
  if (!response.ok) throw new Error(response.status?.last_refusal?.reason ?? `${action} failed`);
  note(`${name}: ${action} completed.`);
}

function taskLabel(job) {
  const phase = job.phase ? ` · phase ${job.phase}` : '';
  const steps = job.steps ? ` · ${job.steps} step${job.steps === 1 ? '' : 's'}` : '';
  const outcome = job.status === 'completed' ? ' · result ready' : job.status === 'failed' ? ' · failed' : '';
  return `${job.status.toUpperCase()} · ${job.id.slice(0, 8)}${phase}${steps}${outcome}`;
}

function taskRecord(job) {
  const rendered = JSON.stringify(publicJob(job), null, 2);
  return rendered.length > 12_000 ? `${rendered.slice(0, 12_000)}\n… task record truncated in this view` : rendered;
}

async function inspectTask(screen, id) {
  const store = jobStore(home);
  for (;;) {
    const job = store.view(id);
    if (!job) { note(`Task ${id} no longer exists.`); return; }
    const action = await selectMenu(screen, `Task ${id.slice(0, 8)} · ${job.status}${job.phase ? ` · phase ${job.phase}` : ''}`, [
      { label: 'Show result, status, and task state', value: 'show' },
      { label: 'Refresh status', value: 'refresh' },
    ]);
    if (!action) return;
    if (action === 'refresh') continue;
    await selectMenu(screen, `Task record\n\n${taskRecord(job)}`, [{ label: 'Back to task', value: 'back' }]);
  }
}

async function composeTasks(screen, currentWorkingDirectory) {
  const transcript = [{ role: 'pworker', text: `New tasks run in the background in ${currentWorkingDirectory}. Write a request and press Enter. The request is also the task's initial input.` }];
  for (;;) {
    const task = await promptChat(screen, 'New task conversation', transcript);
    if (task == null) return;
    const request = /\.(mjs|json|md|markdown)$/.test(task) && !path.isAbsolute(task) ? path.resolve(currentWorkingDirectory, task) : task;
    try {
      const input = /\.(mjs|json|md|markdown)$/.test(request) ? '' : task;
      const job = startDetachedTasks([{ request, input, currentWorkingDirectory }])[0];
      transcript.push({ role: 'user', text: task });
      transcript.push({ role: 'pworker', text: `Task ${job.id.slice(0, 8)} started (${job.status}). Add another request or press Esc to return. Open Current tasks to monitor phases and results.` });
    } catch (error) {
      transcript.push({ role: 'user', text: task });
      transcript.push({ role: 'pworker', text: `Could not start the task: ${error.message}` });
    }
  }
}

async function currentTasks(screen, currentWorkingDirectory) {
  const store = jobStore(home);
  for (;;) {
    const jobs = store.list();
    const visible = jobs.slice(0, 10);
    const active = jobs.filter((job) => ['queued', 'compiling', 'running','waiting'].includes(job.status)).length;
    const selected = await selectMenu(screen, `Current tasks · ${active} active · newest ${visible.length}/${jobs.length}\nWorking directory: ${currentWorkingDirectory}`, [
      { label: 'Refresh task list', value: 'refresh' },
      ...visible.map((job) => ({ label: taskLabel(job), value: `task:${job.id}` })),
    ], { searchable: visible.length > 6 });
    if (!selected) return;
    if (selected === 'refresh') continue;
    await inspectTask(screen, selected.slice('task:'.length));
  }
}

async function interactive(currentWorkingDirectory) {
  await startProxy();
  const rl = !stdin.isTTY || !stdout.isTTY ? readline.createInterface({ input: stdin, output: stdout }) : null;
  const screen = ui(rl);
  try {
    for (;;) {
      const available = connectedProviders(loadLayers().config, await localStates());
      const choice = await selectMenu(screen, `Ploinky Workers · ${available.length} connected provider${available.length === 1 ? '' : 's'}\nWork folder: ${currentWorkingDirectory}`, [
        { label: 'Log in / connect provider', value: 'connect' },
        ...(available.length ? [{ label: 'Configure tier', value: 'tier' }] : []),
        ...(available.length ? [{ label: 'Auto-configure price ladder', value: 'ladder' }] : []),
        { label: 'New task conversation', value: 'compose' },
        { label: 'Current tasks', value: 'tasks' },
        { label: 'Manage local models', value: 'local' },
        { label: 'Statistics', value: 'stats' },
        { label: 'Stop proxy', value: 'stop' },
        { label: 'Exit', value: 'exit' },
      ]);
      if (!choice || choice === 'exit') return;
      try {
        if (choice === 'stop') { note(await stopMessage()); return; }
        if (choice === 'stats') { printStats({ since: '24h' }); continue; }
        if (choice === 'connect') {
          const connected = await connectProvider(screen);
          if (connected && await selectMenu(screen, `${connected.name} is ready`, [{ label: 'Configure a tier now', value: 'tier' }]) === 'tier') await configureTier(screen, connected.name);
          continue;
        }
        if (choice === 'tier') { await configureTier(screen); continue; }
        if (choice === 'ladder') { await configurePriceLadder(screen); continue; }
        if (choice === 'local') { await manageLocalModels(screen); continue; }
        if (choice === 'compose') { await composeTasks(screen, currentWorkingDirectory); continue; }
        if (choice === 'tasks') { await currentTasks(screen, currentWorkingDirectory); continue; }
      } catch (error) { note(`Operation failed: ${error.message}`); }
    }
  } finally { rl?.close(); }
}

// ---- the control plane (lib/control.mjs): `pworker status`, `pworker job ...`, `pworker gpu-window ...`
const fmtNum = (n) => (n == null ? '-' : Number(n).toLocaleString('en-US'));
function formatControlStatus(st) {
  const lines = [`Ploinky Workers control status at ${st.at}`, ''];
  if (st.priorities?.file) lines.push(`Priorities: ${st.priorities.file}${st.priorities.error ? ` (NOT USED, the last good version stays: ${st.priorities.error})` : ''}`, '');
  lines.push('Upstreams');
  const ups = Object.entries(st.upstreams);
  if (!ups.length) lines.push('  (no upstream with work or server statistics)');
  for (const [name, u] of ups) {
    const srv = u.server ?? {};
    lines.push(`  ${name}: ${u.slotsBusy}/${u.maxConcurrent} slots busy in this proxy (background reserve ${u.backgroundReserve}); queued ${u.queued.byBand ? `${Object.entries(u.queued.byBand).map(([b, n]) => `${b} ${n}`).join(', ') || 'none'}${u.queued.best != null ? ` (highest ${u.queued.best})` : ''}` : `interactive ${u.queued.interactive}, normal ${u.queued.normal}, background ${u.queued.background}`}; held ${u.held}${u.holds.length ? ` (${u.holds.join(', ')})` : ''}${u.pausedUntil ? `; paused until ${u.pausedUntil} after a 429` : ''}${u.lowCap != null ? `; work below ${u.lowBelow} capped at ${u.lowCap} slots` : ''}`);
    if (u.headWait) lines.push(`    next in queue (priority ${u.headWait.level}) waits: ${u.headWait.reason}`);
    const shares = Object.entries(u.byPurpose ?? {});
    if (shares.length) {
      lines.push(`    per purpose (${u.fairShare ? 'fair share within a priority' : 'fair share off'}; last 10 min):`);
      for (const [p, x] of shares.sort((a, b) => b[1].running - a[1].running || b[1].queued - a[1].queued)) lines.push(`      ${p}: ${x.running} running (${Math.round(x.runningShare * 100)}%), ${x.queued} queued, ${x.started10m} started (${Math.round(x.startShare * 100)}% of starts), ${x.ended10m} ended${x.tokensPerSec10m != null ? `, ${x.tokensPerSec10m} tokens/s per request` : ''}${x.priority != null ? `, priority ${x.priority}` : ''}`);
    }
    if (srv.slots || srv.metrics) lines.push(`    server: ${srv.slots ? `${srv.slots.busy}/${srv.slots.total} slots busy (all clients)` : 'slots unknown'}${srv.metrics ? `; ${srv.metrics.requestsProcessing ?? '-'} processing, ${srv.metrics.requestsDeferred ?? '-'} deferred; generation ${srv.metrics.predictedTokensPerSecond ?? '-'} tokens/s per request, prompt ${srv.metrics.promptTokensPerSecond ?? '-'} tokens/s` : ''}`);
    if (srv.slotsError || srv.metricsError) lines.push(`    server unreachable: ${srv.slotsError ?? srv.metricsError}`);
    const sc = u.slotCache;
    if (sc) {
      const pct = (x) => (x == null ? '-' : `${Math.round(x * 100)}%`);
      const line = (x) => `${x.requests} requests, cache hit ${pct(x.cacheHitShare)} of ${fmtNum(x.promptTokens)} prompt tokens, mean prompt ${x.meanPromptMs ?? '-'} ms`;
      lines.push(`    prompt cache (last ${sc.windowMinutes} min; slot placement ${sc.enabled ? 'ON' : 'off'}): placed ${line(sc.placedOn)}; server's choice ${line(sc.placedOff)}`);
      lines.push(`      placements ${sc.counts.placed} (${sc.counts.matched} on a slot holding the prefix), ${sc.counts.unplaced} without an idle slot, ${sc.counts.bypass} overdue; foreign tasks seen ${sc.counts.foreign}`);
      if (sc.enabled) lines.push(`      slots: ${sc.slots.map((x) => `${x.id}${x.busy ? '*' : x.foreign ? '!' : ''}=${x.family ?? '-'}`).join(' ')}   (* busy, ! foreign)`);
      for (const [f, x] of Object.entries(sc.byFamily).slice(0, 8)) lines.push(`      family ${f}: ${line(x)}`);
      for (const [p, x] of Object.entries(sc.byPurpose).slice(0, 8)) lines.push(`      purpose ${p}: ${line(x)}`);
    }
  }
  lines.push('', 'Jobs');
  if (!st.jobs.length) lines.push('  (none)');
  for (const j of st.jobs) {
    const p = j.progress, r = j.rates, s = j.stats;
    const queue = Object.entries(j.queue ?? {}).map(([u, q]) => `${u}: ${q.active} running, ${q.queued} queued${q.position ? ` (first at position ${q.position})` : ''}`).join('; ');
    lines.push(`  ${j.id} ${j.state.toUpperCase()} priority ${j.level ?? j.priority} ${j.name} [${j.kind}]${j.pausedBy?.length ? ` paused by ${j.pausedBy.join(', ')}` : ''}`);
    lines.push(`    progress ${fmtNum(p.done)}${p.total != null ? `/${fmtNum(p.total)}` : ''} done, ${fmtNum(p.failed)} failed${p.subtasks ? `; subtasks ${fmtNum(p.subtasks.done)}/${fmtNum(p.subtasks.total)} done, ${fmtNum(p.subtasks.failed)} failed` : ''}; rate ${r.rowsPerMin ?? '-'} rows/min, ${r.outTokensPerSec ?? '-'} output tokens/s`);
    lines.push(`    requests ${fmtNum(s.requests)} (${fmtNum(s.cacheHits)} cache hits, ${fmtNum(s.errors)} errors), tokens in ${fmtNum(s.inTokens)} out ${fmtNum(s.outTokens)}${s.usd ? `, $${s.usd.toFixed(4)}` : ''}${j.held ? `; ${j.held} requests held: ${j.heldReason}` : ''}${queue ? `; ${queue}` : ''}`);
    if (s.lastError) lines.push(`    last error ${s.lastErrorAt}: ${s.lastError.slice(0, 160)}`);
    if (j.error) lines.push(`    ${j.error}`);
  }
  const sch = st.scheduler;
  lines.push('', 'GPU scheduler');
  if (!sch || sch.configured === false) lines.push('  not configured');
  else {
    const h = sch.history.at(-1);
    if (h) lines.push(`  last tick ${new Date(h.t).toISOString()}: MemAvailable ${h.mem ?? '-'} GiB, disk free ${h.disk ?? '-'} GiB, GPU ${h.gpu ?? '-'}%, server ${h.healthy == null ? '-' : h.healthy ? 'healthy' : 'NOT healthy'}, slots busy ${h.slotsBusy ?? '-'}, deferred ${h.deferred ?? '-'}, proxy concurrency ${h.concurrency ?? '-'}`);
    const hist = sch.history.filter((x) => x.mem != null);
    if (hist.length > 1) lines.push(`  history (${hist.length} ticks): MemAvailable min ${Math.min(...hist.map((x) => x.mem))} GiB; GPU use ${hist.map((x) => x.gpu ?? '-').slice(-20).join(' ')}`);
    const aggs = sch.history.slice(-20).map((x) => (x.agg == null ? '-' : Math.round(x.agg)));
    if (aggs.some((x) => x !== '-')) lines.push(`  output (last ${aggs.length} ticks, tokens/s of the whole server): ${aggs.join(' ')}`);
    const cap = sch.capacity;
    if (cap) {
      const fp = cap.fingerprint;
      lines.push(`  capacity (learned since ${cap.since ?? '-'}${fp ? `; server ${fp.slots ?? '?'} slots, context ${fp.ctx ?? '?'}, ${fp.model ?? '?'}` : ''}): level ${cap.level ?? '-'} (${cap.mode})${cap.trial ? `, trying ${cap.trial.to} (from ${cap.trial.from}, ${cap.trial.kind}, ${cap.trial.samples} samples)` : ''}${cap.lowCap != null ? `, low work capped at ${cap.lowCap}` : ''}${cap.floor != null ? `, latency floor ${cap.floor} tokens/s per request` : ''}`);
      for (const [mode, t] of Object.entries(cap.modes ?? {})) {
        lines.push(`    ${mode}: best ${t.best ? `level ${t.best.level} at ${t.best.agg} tokens/s` : 'not known yet'}${t.peak ? `; peak seen ${t.peak.agg} at ${t.peak.level}` : ''}`);
        lines.push(`      level  output tok/s  per request  samples`);
        for (const e of t.levels) lines.push(`      ${String(e.level).padStart(5)}${e.level === t.best?.level ? '*' : ' '} ${String(e.agg).padStart(12)}  ${String(e.per ?? '-').padStart(11)}  ${String(e.samples).padStart(7)}${e.known ? '' : ' (stale)'}`);
      }
      if (cap.calibration) lines.push(`    calibrating: level ${cap.calibration.level} (${cap.calibration.phase}) of ${cap.calibration.levels.join(', ')}, from ${cap.calibration.from}; measured ${cap.calibration.results.map((r) => `${r.level}: ${r.agg} tokens/s`).join(', ') || 'nothing yet'}`);
      for (const [mode, t] of Object.entries(cap.modes ?? {})) for (const k of (t.calibrations ?? []).slice(-1)) {
        lines.push(`    last calibration (${mode}) ${k.at}: chose ${k.chosen}${k.abandoned ? ' (ended early)' : ''}`);
        for (const r of k.results) lines.push(`      level ${String(r.level).padStart(3)}: ${r.agg ?? '-'} output tokens/s, ${r.per ?? '-'} per request, prompt ${r.promptPerSec ?? '-'} tokens/s; requests/min ${Object.entries(r.requestsPerMinute ?? {}).map(([p, n]) => `${p} ${n}`).join(', ') || '-'}`);
      }
      if (cap.last) lines.push(`    last window: level ${cap.last.level}, ${cap.last.agg ?? '-'} tokens/s, ${cap.last.per ?? '-'} per request, ${cap.last.sample ? 'a sample' : cap.last.settled ? 'not saturated or nothing counted' : 'settling after a change'}`);
    }
    for (const r of sch.running) lines.push(`  RUNNING ${r.id} ${r.name}/${r.step} (${r.mode}, ${r.priority}): ${r.progress ?? 'no progress line yet'}${r.fraction != null ? ` (${(r.fraction * 100).toFixed(1)}%)` : ''}; last progress ${r.lastProgressAt}; why: ${r.why}`);
    for (const q of sch.queue) lines.push(`  queued ${q.id} ${q.name}/${q.step} (${q.mode}, priority ${q.priority}${q.priorityWhy ? ` from ${q.priorityWhy}` : ''}, needs ${q.needGiB} GiB): ${q.why}`);
    for (const r of sch.recent.slice(0, 5)) lines.push(`  ${r.state} ${r.id} ${r.name}: ${r.why}`);
    lines.push('  decisions:');
    for (const d of sch.decisions.slice(-12)) lines.push(`    ${d.at} [${d.rule}] ${d.action}: ${d.reason}`);
  }
  const bt = st.batching;
  lines.push('', 'Batch sizes of batched phases');
  const bkeys = Object.entries(bt?.keys ?? {});
  if (!bkeys.length) lines.push('  (no calibrated phase yet)');
  for (const [key, r] of bkeys) {
    lines.push(`  ${key}: ${r.chosen != null ? `size ${r.chosen}` : 'no size yet'}${r.calibrating ? ' (calibrating now)' : ''}${r.at ? `, chosen ${r.at}` : ''}${r.recheck ? `; recheck: ${r.recheck}` : ''}${r.baseline != null ? `; single answers agree with themselves ${r.baseline} (${r.baselineN})` : ''}`);
    if (r.sizes) {
      lines.push('     size  items/slot-s  agreement  accuracy (n)  invalid  split  verdict');
      for (const [s, v] of Object.entries(r.sizes)) lines.push(`    ${String(s).padStart(5)}${Number(s) === r.chosen ? '*' : ' '} ${String(v.itemsPerSlotSecond ?? '-').padStart(12)}  ${String(v.agreement ?? '-').padStart(9)}  ${String(v.accuracy != null ? `${v.accuracy} (${v.scored})` : '-').padStart(12)}  ${String(v.invalidRate ?? '-').padStart(7)}  ${String(v.splitRate ?? '-').padStart(5)}  ${v.why}`);
    }
    if (r.audit) lines.push(`    audits: ${r.audit.agreement} agreement over the last ${r.audit.n}`);
    if (r.auditAccuracy) lines.push(`    audits: ${r.auditAccuracy.accuracy} accuracy over the last ${r.auditAccuracy.n}`);
    if (r.running) lines.push(`    running: sizes ${r.running.sizes.join(', ')} since ${r.running.startedAt}; ${Object.entries(r.running.stats).map(([s, x]) => `${s}: ${x.requests}/${x.planned} requests, ${x.controls}/${x.plannedControls} controls`).join('; ')}`);
  }
  for (const d of (bt?.decisions ?? []).slice(-8)) lines.push(`    ${d.at} [${d.rule}] ${d.key}: ${d.action}: ${d.reason}`);
  const gw = st.gpuWindow;
  lines.push('', 'GPU window');
  if (gw.configured === false) lines.push('  not configured');
  else if (!gw.current) lines.push('  none so far');
  else lines.push(`  ${gw.current.id} ${gw.current.state}${gw.open ? ' (open)' : ''}: ${gw.current.reason}${gw.current.error ? `; ${gw.current.error}` : ''}`);
  const cost = Object.entries(st.costByPurpose24h ?? {});
  const ln = st.lanes;
  if (ln?.members?.length) {
    lines.push('', `Lanes (engines behind pools and routes): ${ln.lanes_enabled} enabled lanes, ${ln.canaries} canaries`);
    for (const m of ln.members) {
      const can = Object.entries(m.canary ?? {}).map(([k, c]) => `${k} ${c.accuracy ?? '-'} on ${c.n}`).join(', ');
      const hhmm = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '-');
      const thr = m.throttled ? `, THROTTLED since ${hhmm(m.throttled.since)} (${m.throttled.events} events), retry at ${hhmm(m.throttled.retry_at)}` : '';
      lines.push(`  ${m.upstream}: ${m.enabled ? `on, ${m.lanes}/${m.max_lanes} lanes, ${m.active} busy${m.limited ? `, NOT USED: ${m.limited}` : ''}${m.today ? `, today ${m.today.calls} calls${m.today.usd ? ` $${m.today.usd.toFixed(2)}` : ''}${m.today.credits ? ` ${m.today.credits.toFixed(1)} credits` : ''}` : ''}${m.until ? `, until ${m.until.slice(0, 10)}` : ''}${m.rate ? `, paced ${m.rate.per_minute ?? 'unlearned'}/min (account ${m.rate.account}, ${m.rate.sent_last_minute} in the last minute)` : ''}${m.items_per_request ? `, ${m.items_per_request} items a request` : ''}${thr}${!thr && m.paused_until ? `, queue paused by a rate limit until ${m.paused_until}` : ''}` : `OFF until ${m.disabled_until}: ${m.reason}`}; served ${fmtNum(m.served)}, failed ${fmtNum(m.failed)}, rate limited ${fmtNum(m.rate_limited)}, timeouts ${fmtNum(m.timeouts)}${can ? `; canaries ${can}` : ''}`);
      // the last throttle events, to learn the real limit of the engine
      for (const e of (m.throttle_events ?? []).slice(-3)) lines.push(`      throttle ${e.at} (${e.lanes} lanes): ${e.status}${e.type ? ' ' + e.type : ''} ${String(e.text).slice(0, 140)}`);
    }
    // the disk the command-line agents keep (their saved sessions grow with every call; pworker deletes the sessions it creates)
    const sizeOf = (f) => { try { const st = fs.statSync(f); if (!st.isDirectory()) return st.size; return fs.readdirSync(f).reduce((n, x) => n + sizeOf(path.join(f, x)), 0); } catch { return 0; } };
    const hm = process.env.HOME || '';
    const mb = (fs_) => `${Math.round(fs_.reduce((n, f) => n + sizeOf(path.join(hm, f)), 0) / 1048576)} MB`;
    const cliDisk = [['devin', ['.local/share/devin/cli/sessions.db', '.local/share/devin/cli/sessions.db-wal', '.local/share/devin/cli/session_locks'], ['.local/share/devin/cli/logs']],
      ['copilot', ['.copilot/session-state', '.copilot/session-store.db'], ['.copilot/logs']]].filter(([, a]) => a.some((f) => fs.existsSync(path.join(hm, f))));
    if (cliDisk.length) lines.push(`  CLI agents on disk: ${cliDisk.map(([n, a, l]) => `${n} sessions ${mb(a)}, logs ${mb(l)}`).join('; ')}`);
    for (const p of [...(ln.pools ?? []), ...(ln.routes ?? [])]) lines.push(`  pool ${p.name} (${p.mode}): ${p.members.join(', ')}${p.arbiter ? `; arbiter ${p.arbiter}` : ''}${p.fallback?.length ? `; fallback ${p.fallback.join(', ')}` : ''}; ${p.lanes_enabled} lanes on`);
  }
  const vms = Object.entries(st.virtualModels24h ?? {});
  if (vms.length) {
    lines.push('', 'Virtual models, last 24 h (engine calls)');
    for (const [vm, v] of vms) lines.push(`  ${vm}: ${fmtNum(v.calls)} calls${v.errors ? ` (${v.errors} failed)` : ''}, $${v.usd.toFixed(4)}${v.credits ? `, ${v.credits} credits` : ''}; ${Object.entries(v.byUpstream).map(([u, b]) => `${u} ${fmtNum(b.calls)} (${(b.meanMs / 1000).toFixed(1)} s)`).join(', ')}`);
  }
  lines.push('', 'Cost of paid upstreams and command-line clients per purpose, last 24 h');
  if (!cost.length) lines.push('  (none)');
  for (const [purpose, c] of cost) {
    lines.push(`  ${purpose}: $${c.usd.toFixed(4)}${c.credits ? `, ${c.credits} credits` : ''}, ${fmtNum(c.requests)} requests, tokens in ${fmtNum(c.inTokens)} out ${fmtNum(c.outTokens)}`);
    const by = Object.entries(c.byUpstream ?? {});
    if (by.length > 1) for (const [u, b] of by) lines.push(`    ${u}: ${fmtNum(b.requests)} requests${b.errors ? ` (${b.errors} failed)` : ''}, $${b.usd.toFixed(4)}${b.credits ? `, ${b.credits} credits` : ''}`);
  }
  return lines.join('\n') + '\n';
}
async function controlStatus() {
  if (!(await runningPid()) && !process.env.PWORKER_URL) { console.log(`No Ploinky Workers proxy runs for ${home}. Start it with: pworker start`); process.exitCode = 1; return; }
  const st = await client().control.status();
  if (args.includes('--json')) json(st); else process.stdout.write(formatControlStatus(st));
}
const JOB_USAGE = 'Usage: pworker job submit TASK.md|TASK.json --purpose P [--priority 1-100|background|low|normal|high|interactive] [--rows ROWS.jsonl | --input JSON] [--cwd DIR] [--parallel N] [--name NAME] [--upstream NAME[,NAME]] [--paused]\n' +
  '       pworker job register --purpose P [--priority C] [--name NAME] [--upstream NAME[,NAME]] [--total N]\n' +
  '       pworker job list [--all] | show ID | results ID [--limit N] | pause ID | resume ID | cancel ID\n' +
  '       pworker job progress ID [--done N] [--failed N] [--total N] [--note TEXT] | finish ID [--failed TEXT]\n' +
  '       pworker job run --purpose P [--name NAME] [--priority C] [--cwd DIR] [--out PATH[,PATH]] -- COMMAND [ARGS...]\n' +
  '       pworker job batch --model VIRTUAL --in REQUESTS.jsonl --out ANSWERS.jsonl --purpose P [--kind TASK-KIND] [--parallel N] [--name NAME]\n' +
  '       pworker job wait ID [ID...] | --all [--timeout SECONDS]';
async function jobCommand() {
  const sub = args[1], id = args[2];
  const c = client().control;
  const intOpt = (name) => { const v = option(name); if (v == null) return undefined; const n = Number(v); if (!Number.isSafeInteger(n)) throw new Error(`--${name} must be a whole number`); return n; };
  const upstreams = option('upstream') ? option('upstream').split(',').filter(Boolean) : [];
  if (!sub || sub === 'help') { console.log(JOB_USAGE); return; }
  await startProxy();
  if (sub === 'submit' || sub === 'register') {
    const purpose = option('purpose');
    if (!purpose) throw new Error('--purpose is required\n' + JOB_USAGE);
    const base = { purpose, priority: option('priority', 'normal'), name: option('name', purpose), upstreams, ...(args.includes('--paused') ? { paused: true } : {}) };
    if (sub === 'register') { const j = await c.submit({ ...base, kind: 'external', total: intOpt('total') ?? null }); json({ id: j.id, state: j.state, priority: j.priority, purpose: j.purpose, use: `send the header x-pworker-job: ${j.id} with every model request (soplang-nlu clients: SOP_LLM_JOB=${j.id})` }); return; }
    const file = args[2];
    if (!file || file.startsWith('--') || !fs.existsSync(file)) throw new Error('A task file is required\n' + JOB_USAGE);
    let input; const raw = option('input'); if (raw != null) { try { input = JSON.parse(raw); } catch { input = raw; } }
    const rows = option('rows');
    const cwd = option('cwd');
    const j = await c.submit({ ...base, kind: 'workflow', taskFile: path.resolve(file), ...(rows ? { rowsFile: path.resolve(rows) } : {}), ...(input !== undefined ? { input } : {}),
      ...(cwd ? { cwd: fs.realpathSync(path.resolve(cwd)) } : {}), parallel: intOpt('parallel') ?? 4 });
    json({ id: j.id, state: j.state, priority: j.priority, rows: j.progress.total }); return;
  }
  if (sub === 'run') return jobRun(c);
  if (sub === 'batch') return jobBatch(c);
  if (sub === 'wait') return jobWait(c);
  if (sub === 'list') { const r = await c.jobs(args.includes('--all')); json(r.data.map((j) => ({ id: j.id, state: j.state, priority: j.priority, name: j.name, kind: j.kind, progress: j.progress, rates: j.rates, held: j.held }))); return; }
  if (!id) throw new Error(JOB_USAGE);
  if (sub === 'show') { json(await c.job(id)); return; }
  if (sub === 'results') { json((await c.results(id, intOpt('limit') ?? 100)).data); return; }
  if (['pause', 'resume', 'cancel'].includes(sub)) { const j = await c.action(id, sub); json({ id: j.id, state: j.state, pausedBy: j.pausedBy }); return; }
  if (sub === 'progress') { const j = await c.action(id, 'progress', { done: intOpt('done') ?? null, failed: intOpt('failed') ?? null, total: intOpt('total') ?? null, note: option('note') }); json({ id: j.id, progress: j.progress }); return; }
  if (sub === 'finish') { const j = await c.action(id, 'finish', option('failed') ? { state: 'failed', error: option('failed') } : { state: 'completed' }); json({ id: j.id, state: j.state }); return; }
  throw new Error(JOB_USAGE);
}
// `pworker job run ... -- COMMAND`: a command job. The command (no shell) runs detached from this terminal, under a small runner
// process of its own, with SOP_LLM_JOB and PWORKER_JOB set to the job id, so its model requests count on the job and wait while
// it is paused. Its output goes to <home>/control/data/<id>/command.log. The runner finishes the job with the exit code (0:
// completed, else failed) and stops the command when the job is cancelled. Then `pworker job wait ID` returns.
async function jobRun(c) {
  const cut = args.indexOf('--');
  const argv = cut < 0 ? [] : args.slice(cut + 1);
  if (!argv.length) throw new Error('a command after -- is required\n' + JOB_USAGE);
  const purpose = option('purpose');
  if (!purpose) throw new Error('--purpose is required\n' + JOB_USAGE);
  const cwd = fs.realpathSync(path.resolve(option('cwd', process.cwd())));
  const outputs = option('out') ? option('out').split(',').filter(Boolean).map((o) => path.resolve(cwd, o)) : [];
  const j0 = await c.submit({ kind: 'external', purpose, priority: option('priority', 'normal'), name: option('name', purpose), outputs, command: { argv, cwd } });
  const dir = path.join(home, 'control', 'data', j0.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = path.join(dir, 'command.log');
  fs.writeFileSync(path.join(dir, 'command.json'), JSON.stringify({ argv, cwd, log }), { mode: 0o600 });
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '_run-job', j0.id], { cwd, detached: true, stdio: 'ignore', env: { ...process.env, PWORKER_HOME: home } });
  child.unref();
  json({ id: j0.id, state: j0.state, purpose, log, outputs, wait: `pworker job wait ${j0.id}` });
}
async function runJobProcess() {
  const id = args[1];
  const dir = path.join(home, 'control', 'data', id);
  const spec = JSON.parse(fs.readFileSync(path.join(dir, 'command.json'), 'utf8'));
  const c = client().control;
  const out = fs.openSync(spec.log, 'a');
  const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, stdio: ['ignore', out, out], detached: true,
    env: { ...process.env, SOP_LLM_JOB: id, PWORKER_JOB: id } });
  fs.writeFileSync(path.join(dir, 'command.pid'), String(child.pid));
  let cancelled = false;
  const watch = setInterval(async () => {
    try { const j = await c.job(id); if ((j.state === 'cancelled' || j.state === 'failed') && !cancelled) { cancelled = true; try { process.kill(-child.pid, 'SIGTERM'); } catch {} setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 10_000).unref(); } } catch { /* proxy restarting */ }
  }, 10_000);
  const code = await new Promise((res) => { child.on('exit', (c2, sig) => res(c2 ?? (sig ? 128 : 1))); child.on('error', (e) => { fs.appendFileSync(spec.log, `pworker: cannot start the command: ${e.message}\n`); res(127); }); });
  clearInterval(watch);
  fs.writeFileSync(path.join(dir, 'command.exit'), String(code));
  if (cancelled) return;
  for (let i = 0; i < 120; i++) { // the proxy may be restarting: try for up to an hour
    try { await c.action(id, 'finish', code === 0 ? { state: 'completed' } : { state: 'failed', error: `the command exited with code ${code} (log ${spec.log})` }); return; }
    catch { await sleep(30_000); }
  }
}
// `pworker job batch`: pworker runs a JSONL of chat requests through a virtual model and writes a JSONL of answers, as a job.
// Each input line is a request body ({messages, max_tokens, temperature, ...}; `model` is set to --model) with an optional `id`
// (default: the line number). Each output line: {id, ok, status, upstream, content, split_items, error}. A failed item (5xx,
// a dropped connection) is asked again up to 3 times; an item still failing counts as failed. When every engine of the model is
// down the proxy fails the job (all engines down) and the batch stops at once. The rows done, failed and total are the job's
// progress; a restarted batch (same --out) skips the ids already answered.
async function jobBatch(c) {
  const model = option('model'), inFile = option('in'), outFile = option('out'), purpose = option('purpose');
  if (!model || !inFile || !outFile || !purpose) throw new Error('--model, --in, --out and --purpose are required\n' + JOB_USAGE);
  const input = path.resolve(inFile), output = path.resolve(outFile);
  if (!fs.existsSync(input)) throw new Error(`no input file ${input}`);
  const total = fs.readFileSync(input, 'utf8').split('\n').filter((l) => l.trim()).length;
  const parallel = Number(option('parallel', '8'));
  const j0 = await c.submit({ kind: 'external', purpose, priority: option('priority', 'normal'), name: option('name', purpose), total, outputs: [output],
    command: { argv: ['pworker', '_run-batch', model, input, output], cwd: process.cwd() } });
  const dir = path.join(home, 'control', 'data', j0.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'batch.json'), JSON.stringify({ model, input, output, parallel, purpose, kind: option('kind') }), { mode: 0o600 });
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '_run-batch', j0.id], { detached: true, stdio: ['ignore', fs.openSync(path.join(dir, 'command.log'), 'a'), fs.openSync(path.join(dir, 'command.log'), 'a')], env: { ...process.env, PWORKER_HOME: home } });
  child.unref();
  json({ id: j0.id, state: j0.state, total, output, wait: `pworker job wait ${j0.id}` });
}
async function runBatchProcess() {
  const id = args[1];
  const dir = path.join(home, 'control', 'data', id);
  const b = JSON.parse(fs.readFileSync(path.join(dir, 'batch.json'), 'utf8'));
  const http = client(), c = http.control;
  const items = fs.readFileSync(b.input, 'utf8').split('\n').filter((l) => l.trim()).map((l, i) => { const r = JSON.parse(l); return { id: r.id ?? i + 1, body: r }; });
  const seen = new Set();
  if (fs.existsSync(b.output)) for (const l of fs.readFileSync(b.output, 'utf8').split('\n')) { try { const r = JSON.parse(l); if (r.ok) seen.add(String(r.id)); } catch { /* a cut line */ } }
  let done = seen.size, failed = 0, stop = null, next = 0;
  const todo = items.filter((x) => !seen.has(String(x.id)));
  const report = () => c.action(id, 'progress', { done, failed }).catch(() => {});
  await report();
  const one = async (it) => {
    let last = null;
    for (let t = 0; t < 4 && !stop; t++) {
      if (t) await sleep(5000 * t);
      try {
        const { id: _drop, ...body } = it.body;
        const r = await http.request(`/u/${encodeURIComponent(b.model)}/v1/chat/completions`, { body: { ...body, model: b.model, stream: false }, timeoutMs: 1_800_000,
          headers: { 'content-type': 'application/json', 'x-pworker-job': id, 'x-pworker-purpose': b.purpose, ...(b.kind ? { 'x-pworker-task-kind': b.kind } : {}) } });
        const j = await r.json().catch(() => null);
        if (r.status === 200 && j?.choices?.[0]) return { id: it.id, ok: true, status: 200, upstream: r.headers.get('x-pworker-upstream'), content: j.choices[0].message?.content ?? '',
          split_items: r.headers.get('x-pworker-split-items') || null };
        last = { id: it.id, ok: false, status: r.status, upstream: r.headers.get('x-pworker-upstream'), error: j?.error?.message ?? `status ${r.status}` };
        if (j?.error?.type === 'all_engines_down' || /job .* (failed|is cancelled)/.test(last.error)) { stop = last.error; return last; }
        if (![429, 500, 502, 503, 504].includes(r.status)) return last;
      } catch (e) { last = { id: it.id, ok: false, status: 0, error: e.message }; }
    }
    return last;
  };
  const worker = async () => {
    while (!stop && next < todo.length) {
      const it = todo[next++];
      const r = await one(it);
      if (!r) continue;
      fs.appendFileSync(b.output, JSON.stringify(r) + '\n');
      if (r.ok) done++; else failed++;
      if ((done + failed) % 5 === 0) await report();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(256, b.parallel || 8)) }, worker));
  await report();
  const j = await c.job(id).catch(() => null);
  if (j && ['running', 'paused'].includes(j.state)) await c.action(id, 'finish', stop || failed ? { state: 'failed', error: stop ?? `${failed} of ${items.length} items failed` } : { state: 'completed' }).catch(() => {});
}
// `pworker job wait ID... | --all`: blocks until the jobs ended (one long poll per minute, no output meanwhile), then prints a
// short summary per job: state, progress, requests, engines used, cost, outputs and log. Exit 0 all completed, 1 one failed or
// was cancelled, 4 timeout, 6 unknown id.
async function jobWait(c) {
  const deadline = option('timeout') ? Date.now() + Number(option('timeout')) * 1000 : Infinity;
  let ids = optArgs.slice(2).filter((a, i, a2) => /^job-/.test(a) && a2[i - 1] !== '--timeout');
  if (args.includes('--all')) ids = (await c.jobs(false)).data.filter((j) => ['running', 'paused'].includes(j.state)).map((j) => j.id);
  if (!ids.length) { console.log(args.includes('--all') ? 'no job is running' : 'Usage: pworker job wait ID [ID...] | --all [--timeout SECONDS]'); process.exitCode = args.includes('--all') ? 0 : 6; return; }
  const http = client();
  const pending = new Set(ids);
  while (pending.size) {
    for (const id of [...pending]) {
      const seconds = Math.max(1, Math.min(55, Math.floor((deadline - Date.now()) / 1000) || 55));
      let o;
      try { const r = await http.request(`/v1/control/wait/${encodeURIComponent(id)}?seconds=${pending.size > 1 ? Math.min(5, seconds) : seconds}`, { method: 'GET', timeoutMs: (seconds + 30) * 1000 }); o = await r.json(); if (r.status === 404) { console.error(`${id}: unknown`); process.exitCode = 6; pending.delete(id); continue; } }
      catch { await sleep(10_000); continue; } // a proxy restart: try again
      if (o.ended) pending.delete(id);
    }
    if (pending.size && Date.now() >= deadline) break;
  }
  let code = 0;
  for (const id of ids) {
    let j; try { j = await c.job(id); } catch { continue; }
    const s = j.stats ?? {}, p = j.progress ?? {};
    const mins = ((Date.parse(j.endedAt ?? new Date().toISOString()) - Date.parse(j.createdAt)) / 60000).toFixed(1);
    const engines = Object.entries(s.byUpstream ?? {}).map(([u, b]) => `${u} ${b.ok}/${b.requests}${b.errors ? ` (${b.errors} failed)` : ''}${b.credits ? `, ${b.credits} credits` : ''}`).join('; ') || 'none';
    const dir = path.join(home, 'control', 'data', id);
    console.log(`${id} ${j.name}: ${j.state}${pending.has(id) ? ' (timeout: still running)' : ''} after ${mins} min` +
      `\n  rows: ${p.done ?? 0} done, ${p.failed ?? 0} failed${p.total != null ? ` of ${p.total}` : ''}${p.subtasks ? `; subtasks: ${p.subtasks.done} done, ${p.subtasks.failed} failed of ${p.subtasks.total}` : ''}; requests: ${s.ok ?? 0} answered, ${s.errors ?? 0} failed, ${s.cacheHits ?? 0} from the cache; cost $${(s.usd ?? 0).toFixed(4)}` +
      `\n  engines: ${engines}` +
      (j.error ? `\n  error: ${j.error}` : '') +
      (j.outputs?.length ? `\n  outputs: ${j.outputs.join(', ')}` : '') +
      (j.command ? `\n  log: ${path.join(dir, 'command.log')}` : j.workflow ? `\n  results: ${path.join(dir, 'results.jsonl')}` : ''));
    if (pending.has(id)) code = Math.max(code, 4); else if (j.state !== 'completed') code = Math.max(code, 1);
  }
  process.exitCode = code;
}
async function gpuWindowCommand() {
  await startProxy();
  const c = client().control;
  if (args[1] === 'status') { json(await c.gpuWindow()); return; }
  const reason = option('reason'), run = option('run');
  if (!reason || !run) throw new Error('Usage: pworker gpu-window --reason TEXT --run "COMMAND" [--cwd DIR] [--detach] | pworker gpu-window status');
  const opened = await c.openGpuWindow({ reason, run, cwd: fs.realpathSync(path.resolve(option('cwd', process.cwd()))) });
  console.log(`GPU window ${opened.id} opened: ${reason}`);
  if (args.includes('--detach')) { console.log(`Follow it with: pworker gpu-window status (log: ${opened.logFile})`); return; }
  let seen = 0;
  for (;;) {
    await sleep(5000);
    const st = await c.gpuWindow();
    const w = st.current;
    if (!w || w.id !== opened.id) { console.log('The window record is gone; see pworker gpu-window status'); process.exitCode = 1; return; }
    for (const step of w.steps.slice(seen)) console.log(`${step.at} ${step.text}`);
    seen = w.steps.length;
    if (!st.open) { if (w.state !== 'done' || w.commandExit !== 0) process.exitCode = 1; return; }
  }
}

const GPU_JOB_USAGE = 'Usage: pworker gpu-job plan|submit (--workflow FILE.md | --kind KIND) [--param NAME=VALUE ...] [--priority C] [--name NAME] [--kinds DIR]\n' +
  '       pworker gpu-job list | show ID | cancel ID | decisions';
async function gpuJobCommand() {
  const sub = args[1];
  if (!sub || sub === 'help') { console.log(GPU_JOB_USAGE); return; }
  await startProxy();
  const c = client();
  if (sub === 'plan' || sub === 'submit') {
    const params = {};
    args.forEach((a, i) => { if (a === '--param') { const [k, ...v] = String(args[i + 1] ?? '').split('='); params[k] = v.join('='); } });
    const body = { ...(option('workflow') ? { workflow: path.resolve(option('workflow')) } : {}), ...(option('kind') ? { kind: option('kind') } : {}), params,
      ...(option('priority') ? { priority: option('priority') } : {}), ...(option('name') ? { name: option('name') } : {}), ...(option('kinds') ? { kindsDir: path.resolve(option('kinds')) } : {}) };
    if (!body.workflow && !body.kind) throw new Error(GPU_JOB_USAGE);
    const r = await c.request(`/v1/control/gpu-jobs${sub === 'plan' ? '/plan' : ''}`, { body });
    const j = await r.json();
    if (!r.ok) throw new Error(j?.error?.message ?? `status ${r.status}`);
    if (sub === 'submit' || args.includes('--json')) { json(j); return; }
    console.log(`Plan of ${j.name} (priority ${j.priority}${j.prioritySource ? ` from ${j.prioritySource}` : ''}); measurements: ${typeof j.measured === 'string' ? j.measured : JSON.stringify(j.measured)}`);
    j.steps.forEach((s, k) => {
      console.log(`\n${k + 1}. ${s.name}${s.kind ? ` [${s.kind}]` : ''} - ${s.mode}${s.priority != null ? `, priority ${s.priority}` : ''}${s.mode !== 'decision' ? `, needs ${s.needGiB} GiB${s.learnedPeaksGiB.length ? ` (learned peaks ${s.learnedPeaksGiB.join(', ')})` : ''}, stall after ${s.stallTimeoutMs / 1000} s, progress ${s.progress ?? 'any output'}${s.progressFile ? ` in ${s.progressFile}` : ''}` : ''}`);
      if (s.command) console.log(`   cwd ${s.cwd}; launcher: ${s.launcher}\n   $ ${s.command}`);
      for (const [k2, v] of Object.entries(s.inputs)) console.log(`   input ${k2}: ${v}`);
      if (s.missingInputs.length) console.log(`   MISSING inputs: ${s.missingInputs.join('; ')}`);
      for (const o of s.outputs) console.log(`   output: ${o}`);
      for (const ch of s.checks) console.log(`   check: ${ch.type} ${ch.path}`);
      console.log(`   rule now: ${s.rule}`);
    });
    return;
  }
  const getJ = async (p) => { const r = await c.request(p, { method: 'GET' }); const j = await r.json(); if (!r.ok) throw new Error(j?.error?.message ?? `status ${r.status}`); return j; };
  if (sub === 'list') { json((await getJ('/v1/control/gpu-jobs')).data.map((j) => ({ id: j.id, name: j.name, state: j.state, step: j.steps[j.step]?.name ?? null, priority: j.priority, why: j.why }))); return; }
  if (sub === 'decisions') { for (const d of (await getJ('/v1/control/scheduler')).decisions) console.log(`${d.at} [${d.rule}] ${d.action}: ${d.reason}`); return; }
  if (sub === 'show' && args[2]) { json(await getJ(`/v1/control/gpu-jobs/${encodeURIComponent(args[2])}`)); return; }
  if (sub === 'cancel' && args[2]) { const r = await c.request(`/v1/control/gpu-jobs/${encodeURIComponent(args[2])}/cancel`, { body: {} }); json(await r.json()); return; }
  throw new Error(GPU_JOB_USAGE);
}

// `pworker wait ID [--timeout SECONDS]`: blocks (one long poll a minute, no output until the end) until a job (job-...), a GPU job or
// workflow chain (gpu-...) or a GPU window (gw-...) ends. Exit code: 0 completed/done, 1 failed, 2 cancelled, 3 stalled, 4 timeout,
// 6 unknown id or no proxy.
async function waitCommand() {
  const id = args[1];
  if (!id) { console.error('Usage: pworker wait ID [--timeout SECONDS]'); process.exitCode = 6; return; }
  const deadline = option('timeout') ? Date.now() + Number(option('timeout')) * 1000 : Infinity;
  if (!(await runningPid()) && !process.env.PWORKER_URL) { console.error(`No Ploinky Workers proxy runs for ${home}`); process.exitCode = 6; return; }
  const c = client();
  for (;;) {
    const seconds = Math.max(1, Math.min(55, Math.floor((deadline - Date.now()) / 1000)));
    let r;
    try { r = await c.request(`/v1/control/wait/${encodeURIComponent(id)}?seconds=${seconds}`, { method: 'GET', timeoutMs: (seconds + 30) * 1000 }); }
    catch (e) { await sleep(10_000); if (Date.now() > deadline) { process.exitCode = 4; return; } continue; } // a proxy restart: try again
    const o = await r.json();
    if (r.status === 404) { console.error(o.error?.message ?? 'unknown id'); process.exitCode = 6; return; }
    if (o.ended) { console.log(JSON.stringify({ id: o.id, type: o.type, state: o.state, why: o.why ?? null })); process.exitCode = o.code; return; }
    if (Date.now() >= deadline) { console.log(JSON.stringify({ id: o.id, type: o.type, state: o.state, timeout: true })); process.exitCode = 4; return; }
  }
}
// `pworker priority ID 1-100|class [--by NAME]`: a runtime change of a job's or a GPU job's priority; the next start decision uses it.
async function priorityCommand() {
  const [, id, value] = args;
  if (!id || !value) { console.error('Usage: pworker priority JOB-or-GPU-ID 1-100|background|low|normal|high|interactive [--by NAME]'); process.exitCode = 1; return; }
  const r = await client().request(`/v1/control/priority/${encodeURIComponent(id)}`, { body: { priority: value, by: option('by', process.env.USER ? `cli:${process.env.USER}` : 'cli') } });
  const j = await r.json();
  if (!r.ok) { console.error(j.error?.message ?? `status ${r.status}`); process.exitCode = 1; return; }
  const last = j.log?.at(-1);
  console.log(`${id}: priority ${last?.from ?? '?'} -> ${last?.to ?? j.priority} (by ${last?.by ?? '?'} at ${last?.at ?? '?'})`);
}
async function eventsCommand() {
  const since = option('since', '1h');
  const rel = /^(\d+)([mhd])$/.exec(since);
  const at = rel ? new Date(Date.now() - Number(rel[1]) * { m: 60_000, h: 3600_000, d: 86400_000 }[rel[2]]).toISOString() : since;
  const r = await client().request(`/v1/control/events?since=${encodeURIComponent(at)}`, { method: 'GET' });
  const j = await r.json();
  if (args.includes('--json')) { json(j.data); return; }
  for (const e of j.data) console.log(`${e.at} ${e.type} ${e.id} ${e.state}${e.name ? ` ${e.name}` : ''}${e.why ? `: ${e.why}` : ''}`);
}

async function main() {
  if (command === 'help' || args.includes('--help') || args.includes('-h')) { process.stdout.write(HELP); return; }
  ensureUserHome();
  if (!command) return interactive(fs.realpathSync(process.cwd()));
  if (command === '--cwd' && args.length === 2) {
    const folder = path.resolve(args[1]);
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error(`Working directory does not exist: ${folder}`);
    return interactive(fs.realpathSync(folder));
  }
  // A directory opens the menu there, unless its name is a subcommand (a folder named "stats" must not hijack `pworker stats`).
  if (args.length === 1 && (!KNOWN_COMMANDS.has(command) || command.includes('/')) && fs.existsSync(command) && fs.statSync(command).isDirectory()) return interactive(fs.realpathSync(command));
  if (command === '_execute-batch') return executeDetachedBatch(args[1]);
  if (command === 'status' && !args[1]) return controlStatus();
  if (command === 'job') return jobCommand();
  if (command === '_run-job') return runJobProcess();
  if (command === '_run-batch') return runBatchProcess();
  if (command === 'gpu-window') return gpuWindowCommand();
  if (command === 'gpu-job') return gpuJobCommand();
  if (command === 'wait') return waitCommand();
  if (command === 'events') return eventsCommand();
  if (command === 'priority') return priorityCommand();
  if (command === '--status' || command === 'status') {
    const store = jobStore(home);
    const found = args[1] ? publicJob(store.view(args[1])) : store.list().map(publicJob);
    if (args[1] && !found) { json({ error: `Task ${args[1]} does not exist` }); process.exitCode = 2; return; }
    json(found); return;
  }
  if (command === 'serve') {
    const { serve } = await import('../lib/server.mjs');
    const proxy = await serve({ port: option('port'), host: option('host') });
    if (proxy?.already) process.exitCode = 3;
    if (proxy?.conflict) process.exitCode = 4;
    return;
  }
  if (command === 'start') { await startProxy(); console.log('Proxy started.'); return; }
  if (command === 'stop' && args.includes('--drain')) {
    // finish the requests in progress (none is cut and paid again), take no new ones, then stop
    const timeoutS = Number(option('timeout', '600'));
    if (!(timeoutS >= 0)) throw new Error('--timeout takes a number of seconds');
    const r = await drainProxyResult({ timeoutS });
    console.log(r.state === 'not-running' ? 'The proxy is not running.' : r.state === 'stopped' ? `Proxy drained (${r.inFlight} requests were in progress) and stopped.` : `The proxy (pid ${r.pid}) is still running ${timeoutS} s after the drain began; see its log. Run pworker stop to stop it now.`);
    if (r.state === 'still-running') process.exitCode = 1;
    return;
  }
  if (command === 'stop') { const message = await stopMessage(); console.log(message); if (message.includes('still running')) process.exitCode = 1; return; }
  if (command === 'reload') {
    // the running proxy re-reads config.json and applies it in place; an invalid configuration changes nothing
    const r = await reloadProxy();
    if (!r) { console.log('The proxy is not running.'); process.exitCode = 1; return; }
    console.log((r.summary ?? []).join('\n'));
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (command === 'stats' && !args.includes('--proxy')) { printStats(); return; }
  // The engine verbs of `models` (catalog, run, status, ...). `hf-token` only writes a file and never needs the proxy; the others start it
  // when none runs, unless PWORKER_AUTOSTART=0 (as for the client, lib/client.mjs): then they use the proxy that runs, or say there is none
  // and exit 1 without starting one (with PWORKER_URL set the client says so itself when that server does not answer). `models start|stop NAME` is not an engine verb: it goes on to the local servers below.
  if (isEngineCommand(args)) {
    if (args[1] !== 'hf-token') {
      if (process.env.PWORKER_AUTOSTART !== '0') await startProxy();
      // The gate asks whether a proxy runs for THIS home, from the home's server record (`proxyPid`), exactly as `startProxy` decides whether
      // to spawn one; it does not look at PWORKER_PORT, so a listener on that port is not a proxy of this home.
      else if (!process.env.PWORKER_URL && !(await runningPid())) {
        process.stderr.write(`pworker: no proxy is running for ${home}, and PWORKER_AUTOSTART=0 forbids starting one. Start it with: pworker start\n`);
        process.exitCode = 1;
        return;
      }
    }
    const abort = new AbortController();
    process.once('SIGINT', () => abort.abort());
    // The token file is read by the engine's host in the server's home (serverHome), which a configured dataDir or taskHome can move off PWORKER_HOME.
    const engineHome = args[1] === 'hf-token' ? serverHome(loadLayers().config) : home;
    process.exitCode = await runEngineVerb({ args, client: client(), io: { out: (text) => stdout.write(text), err: (text) => process.stderr.write(text), stdin, stdout, isTTY: Boolean(stdout.isTTY), signal: abort.signal, home: engineHome } });
    return;
  }
  if (['run', '--async', 'queue', 'flush', 'stats', 'models', 'tier'].includes(command)) await startProxy();
  if (command === 'stats') { json(await client().stats()); return; }
  if (command === 'models') {
    const action = args[1], provider = option('provider');
    if (provider) json(await modelsFromProxy(provider));
    else if (args.includes('--all')) {
      const available = connectedProviders(loadLayers().config, await localStates());
      const catalogs = await tierModelChoices(available);
      json({ models: catalogs.catalogues.flatMap((entry) => entry.models), errors: catalogs.unavailable });
      if (catalogs.unavailable.length) process.exitCode = 1;
    } else json(action === 'start' || action === 'stop' ? await client().model(args[2], action) : await client().models());
    return;
  }
  if (command === 'provider') {
    const name = args[1], key = option('key', '');
    const prior = loadLayers().config.providers?.[name] ?? {};
    assertCustomProviderAllowed(name, prior);
    const spec = providerSpec(name, option('endpoint'), key, option('rpm', 60), prior);
    const models = await fetchModelCatalog(spec, { key });
    saveProvider(name, spec, key); await restartProxy();
    json({ provider: name, models: models.length }); return;
  }
  if (command === 'tier') {
    const name = option('provider'), model = option('model'), tierName = args[1];
    if (!tierName || tierName.startsWith('-') || !/^[A-Za-z][\w-]{0,39}$/.test(tierName) || tierName === 'maxWaitMs') throw new Error('Usage: pworker tier TIER --provider NAME --model MODEL_ID [--add] [--batch] (TIER: letters, digits, - and _)');
    if (!model) throw new Error('Missing --model MODEL_ID');
    const available = connectedProviders(loadLayers().config, await localStates());
    if (!available.includes(name)) throw new Error('Connect the provider before configuring a tier');
    const selected = (await modelsFromProxy(name)).find((entry) => entry.id === model);
    if (!selected) throw new Error(`Model ${model} is not in the live catalog of ${name}; nothing was saved`);
    if (!isModelEligibleForTier(selected)) throw new Error(`Model ${model} cannot serve a text tier: ${modelExclusionReason(selected)}`);
    const config = loadLayers().config;
    const existing = args.includes('--add') ? tierEntries(config, args[1]) : [];
    if (existing.some((entry) => entry.provider === name && entry.model === model)) throw new Error('That provider and model are already in the tier');
    const entries = [...existing, { provider: name, model }];
    saveModelLimits(selected);
    setTier(args[1], entries, args.includes('--batch') ? true : undefined); await restartProxy();
    json({ tier: args[1], entries }); return;
  }
  if (command === 'queue' && ['list', 'clear'].includes(args[1])) {
    if (args[1] === 'clear') { await withQueueLock(() => writeQueue([])); console.log('The queue is empty.'); }
    else json(readQueue());
    return;
  }
  if (command === 'run' || command === '--async' || command === 'queue') {
    const request = args[1] === '-' ? fs.readFileSync(0, 'utf8') : args[1];
    if (!request) throw new Error('Usage: pworker run <file.json|file.md|request|-> [--input text|JSON]');
    let input = option('input', ''); try { input = JSON.parse(input); } catch {}
    const currentWorkingDirectory = option('cwd', option('current-working-directory', null));
    if (command === 'queue') {
      // Paths are made absolute now: a later flush may run from another folder.
      if (isTaskFile(request) && !fs.existsSync(request)) throw new Error(`Task file does not exist: ${path.resolve(request)}`);
      const cwd = currentWorkingDirectory ? fs.realpathSync(path.resolve(currentWorkingDirectory)) : null;
      if (cwd && !fs.statSync(cwd).isDirectory()) throw new Error(`Working directory is not a directory: ${cwd}`);
      const count = await appendQueue([{ request: isTaskFile(request) ? path.resolve(request) : request, input, currentWorkingDirectory: cwd }]);
      console.log(`${count} tasks in the queue.`); return;
    }
    if (command === '--async' || args.includes('--async')) { json(startDetachedTasks([{ request, input, currentWorkingDirectory }])[0]); return; }
    const worker = new Pworker({ client: client(), config: loadLayers().config });
    const entry = await worker.enqueueRequest(request, input, { currentWorkingDirectory });
    const results = await worker.flush();
    json({ ...entry, results });
    if (results.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }
  if (command === 'flush') {
    const { entries: pending, snapshot } = await takeQueue();
    const finish = async (failed) => { if (failed.length) await appendQueue(failed); if (snapshot) fs.rmSync(snapshot, { force: true }); };
    if (args.includes('--async')) {
      let jobs = [];
      try { jobs = pending.length ? startDetachedTasks(pending) : []; }
      catch (error) { await finish(pending); throw error; }
      await finish([]);
      json(jobs); return;
    }
    const worker = new Pworker({ client: client(), config: loadLayers().config });
    const entries = [], failed = [], byId = new Map();
    // One bad entry (a missing file, an invalid task) fails alone and stays queued; the others run.
    for (const item of pending) {
      try { const entry = await worker.enqueueRequest(item.request, item.input, { currentWorkingDirectory: item.currentWorkingDirectory }); entries.push(entry); byId.set(entry.id, item); }
      catch (error) { entries.push({ request: item.request, error: error.message }); failed.push(item); }
    }
    let results = [];
    try { results = await worker.flush(); }
    finally { await finish([...failed, ...results.filter((r) => !r.ok).map((r) => byId.get(r.id)).filter(Boolean), ...(results.length ? [] : [...byId.values()])]); }
    json({ entries, results });
    if (failed.length || results.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }
  console.log('pworker [run <task.json|task.md|request|-> --input text|JSON [--cwd DIR] [--async]] | --status [TASK_ID] | queue <task> --input ... [--cwd DIR] | queue list|clear | flush [--async] | start | stop [--drain [--timeout S]] | reload | serve | stats [--since 1h|24h|7d] [--provider P] [--by hour|day] [--json] [--proxy] | models [start|stop <local>|catalog|runners|run|stop|status|...] | provider <name> --endpoint URL --key KEY --rpm N | tier <name> --provider P --model ID [--batch]');
}
main().catch((e) => { console.error(e.message); process.exitCode = 1; });
