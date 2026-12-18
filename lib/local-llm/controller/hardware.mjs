// Point-in-time view of the resources a model competes for: GPU memory (and
// the other processes holding it), system RAM and free disk under the data directory.
// Re-read immediately before every launch, because the host Ollama service
// and other granted workspaces share the same GPU.
//
// The GPU's memory model decides the hardware profile (DS005): `dedicated`
// when nvidia-smi reports its memory in MiB, `unified` when the GPU shares
// system memory (it reports no memory figures and ATS or HMM addressing, or
// it is on the known-unified list). Every GPU that cannot be used says why in
// `state`: `absent` (no nvidia-smi), `unusable` (memory model unknown although
// the device answered) or `unreadable` (a query failed); a usable GPU has no
// state. The `cpu` profile is decided from these (profiles.mjs, decideProfile).

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

import { HARDWARE_QUERY_REAP_MS } from '../drainBudget.mjs';
import { DEFAULT_MESSAGES } from '../messages.mjs';
import { linuxPlatform } from '../host.mjs';
import { IDENTITY_LIMITS } from '../limits.mjs';
import { hasRenderNode, readVulkanGpu } from './vulkan.mjs';
import { computeDiagnostic, plainDiagnosticText } from './computeDiagnostics.mjs';

const MIB = 1024 * 1024;
const QUERY_TIMEOUT_MS = 10_000;

function stoppedError() {
    return Object.assign(new Error('The hardware query was stopped.'), { name: 'AbortError', code: 'ABORT_ERR' });
}

/**
 * `promise`'s outcome, or an AbortError as soon as `signal` aborts. The work
 * behind `promise` may not be cancellable (statfs): after a stop its late
 * result or failure is handled and dropped, never used and never unhandled.
 */
export function untilStopped(promise, signal) {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(stoppedError());
        if (signal.aborted) {
            promise.catch(() => {});
            onAbort();
            return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then((value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        }, (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
        });
    });
}

/**
 * The hardware queries of one engine instance and the ones a stop left running.
 * Every query of the instance (nvidia-smi, vulkaninfo, the Vulkan device list)
 * goes through the same reaper, so one drain waits for all of them.
 *
 * `unreapedQueries()` lists the pids of stopped queries that had not exited
 * when their wait ended, until they exit (a drain logs them). `stoppedQueriesSettled()`
 * settles once every query stopped so far has exited or been recorded as not
 * exiting: at most `reapMs` after its stop. A snapshot answers a stop without
 * waiting for this, so the drain waits here before it reports.
 */
export function createHardwareQueryReaper({ reapMs = HARDWARE_QUERY_REAP_MS } = {}) {
    // Stopped queries that had not exited when their wait ended, by pid, until they exit.
    const unreaped = new Set();
    // Stopped queries still inside their wait (at most reapMs each).
    const stopping = new Set();

    // One query. A stop (`signal`) kills it at once with SIGKILL (a read-only
    // query has nothing to save) and answers once it has exited, or after
    // reapMs; one still running then is recorded until it exits.
    // execFile's own `signal` answers before the child has exited, so it is not used.
    function runHardwareQuery(execFileImpl, command, args, { timeoutMs = QUERY_TIMEOUT_MS, signal, env } = {}) {
        return new Promise((resolve) => {
            if (signal?.aborted) {
                resolve({ ok: false, aborted: true, stdout: '', stderr: '', error: stoppedError() });
                return;
            }
            let settled = false;
            let reapTimer = null;
            let child = null;
            let reaped = null;
            const finish = (result) => {
                if (settled) return;
                settled = true;
                clearTimeout(reapTimer);
                signal?.removeEventListener('abort', onAbort);
                reaped?.();
                resolve(signal?.aborted ? { ok: false, aborted: true, stdout: '', stderr: '', error: stoppedError() } : result);
            };
            function onAbort() {
                const wait = new Promise((done) => { reaped = done; });
                stopping.add(wait);
                void wait.then(() => stopping.delete(wait));
                try {
                    child?.kill('SIGKILL');
                } catch {}
                reapTimer = setTimeout(() => {
                    if (child?.pid && child.exitCode === null && child.signalCode === null) {
                        unreaped.add(child.pid);
                        child.once('exit', () => unreaped.delete(child.pid));
                    }
                    finish(null);
                }, reapMs);
                // This bounded timer settles an awaited abort and drain, even
                // when the host gave us a query with no other active handle.
            }
            signal?.addEventListener('abort', onAbort, { once: true });
            // The callback runs once the child has exited and its output is closed.
            child = execFileImpl(command, args, { timeout: timeoutMs, killSignal: 'SIGKILL', encoding: 'utf8', ...(env === undefined ? {} : { env }) }, (error, stdout, stderr) => {
                finish({ ok: !error, stdout: String(stdout || ''), stderr: String(stderr || ''), error });
            }) || null;
        });
    }

    return Object.freeze({
        runHardwareQuery,
        unreapedQueries: () => [...unreaped],
        stoppedQueriesSettled: () => Promise.all([...stopping]).then(() => undefined),
    });
}

/**
 * One query through `reaper` (an instance's `createHardwareQueryReaper()`).
 * Without one the query is still stopped on a signal, but no drain can wait for it.
 */
export function runHardwareQuery(execFileImpl, command, args, { reaper = createHardwareQueryReaper(), ...options } = {}) {
    return reaper.runHardwareQuery(execFileImpl, command, args, options);
}

// A memory figure in MiB, or NaN when nvidia-smi gives none ("[N/A]", "Not Supported", empty).
function mib(text) {
    return /^\d+(?:\.\d+)?$/.test(text) ? Number(text) * MIB : Number.NaN;
}

// An optional telemetry figure: a number, or null when nvidia-smi gives none.
function optionalNumber(text) {
    return typeof text === 'string' && /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : null;
}

// GPUs that share system memory whatever their driver reports (PCI device id
// as nvidia-smi prints it): NVIDIA GB10 (DGX Spark).
export const KNOWN_UNIFIED_DEVICE_IDS = Object.freeze(['0x2E1210DE']);
const UNIFIED_ADDRESSING = Object.freeze(['ATS', 'HMM']);
// The second, optional query (DS005). The first query stays exactly as it was,
// so an older driver that does not know a field here loses only these values.
export const DEVICE_QUERY_FIELDS = 'pci.device_id,compute_cap,addressing_mode,utilization.gpu,power.draw,temperature.gpu';

async function readDevice(execFileImpl, nvidiaSmi, signal, reaper) {
    const query = await runHardwareQuery(execFileImpl, nvidiaSmi, [`--query-gpu=${DEVICE_QUERY_FIELDS}`, '--format=csv,noheader,nounits'], { signal, reaper });
    if (query.aborted) throw query.error;
    if (!query.ok) return null;
    const [row] = csvRows(query.stdout);
    if (!row || row.length < 6) return null;
    const [pciDeviceId, computeCap, addressingMode, utilization, powerDraw, temperature] = row;
    return {
        device: {
            pciDeviceId: /^0x[0-9A-Fa-f]{8}$/.test(pciDeviceId) ? pciDeviceId.toUpperCase().replace(/^0X/, '0x') : null,
            computeCapability: /^\d+\.\d+$/.test(computeCap) ? computeCap : null,
            addressingMode: /^[A-Za-z]+$/.test(addressingMode) ? addressingMode : null,
        },
        telemetry: {
            utilizationPercent: optionalNumber(utilization),
            powerWatts: optionalNumber(powerDraw),
            temperatureC: optionalNumber(temperature),
        },
    };
}

/**
 * The memory model of a GPU from its memory figures and device facts:
 * `dedicated`, `unified` or `unknown`. Never inferred from the CPU
 * architecture: GH200 reports ATS with numeric HBM and is dedicated.
 */
export function memoryModelOf({ memoryNumeric, device }) {
    const knownUnified = KNOWN_UNIFIED_DEVICE_IDS.includes(device?.pciDeviceId);
    if (knownUnified) return 'unified';
    if (memoryNumeric) return 'dedicated';
    return UNIFIED_ADDRESSING.includes(device?.addressingMode) ? 'unified' : 'unknown';
}

function csvRows(text) {
    return text.split('\n').map((line) => line.trim()).filter(Boolean)
        .map((line) => line.split(',').map((cell) => cell.trim()));
}

/**
 * The GPU as nvidia-smi reports it: up to three queries in turn. A stop
 * (`signal`) ends the query in progress at once and throws an AbortError,
 * never a GPU that looks unavailable. An unavailable result carries `state`
 * (`absent`, `unusable` or `unreadable`); an available one keeps its shape.
 *
 * `nvidiaSmi` is the host's path to nvidia-smi; without one the GPU is absent.
 * `gpuAccess` is the host's reader of a GPU grant that was refused
 * (`{ report(env) -> { unavailable, reason }, source }`), `messages` the
 * wording of the reasons, and `reaper` the instance's query reaper.
 */
export async function readGpu({ execFileImpl = execFile, nvidiaSmi = null, env = process.env, signal, gpuAccess = null, messages = DEFAULT_MESSAGES, reaper } = {}) {
    const query = nvidiaSmi
        ? await runHardwareQuery(execFileImpl, nvidiaSmi, [
            '--query-gpu=name,memory.total,memory.used,memory.free,driver_version',
            '--format=csv,noheader,nounits',
        ], { signal, reaper })
        : { ok: false, stdout: '', stderr: '', error: Object.assign(new Error('nvidia-smi is not configured on this host'), { code: 'ENOENT' }) };
    if (query.aborted) throw query.error;
    if (!query.ok) {
        // The host starts the engine without the GPU device when it has none to give,
        // and may say why (a grant that was refused or not applied yet).
        const access = gpuAccess?.report(env) ?? null;
        const attachReported = access?.unavailable === true;
        const attachReason = attachReported ? plainDiagnosticText(access.reason, 300) : null;
        const reason = attachReported
            ? messages.gpuAccessReported(attachReason || null)
            : query.error?.code === 'ENOENT'
                ? messages.gpuAbsent()
            : `nvidia-smi failed: ${(query.stderr || query.error?.message || '').trim().slice(0, 300)}`;
        return { available: false, state: query.error?.code === 'ENOENT' ? 'absent' : 'unreadable', reason,
            diagnostic: computeDiagnostic(attachReported ? 'gpu_access_unavailable' : 'gpu_unavailable', {
                source: attachReported ? gpuAccess.source : 'agent-query', message: reason,
            }) };
    }
    const [first] = csvRows(query.stdout);
    if (!first || first.length < 5) return { available: false, state: 'unreadable', reason: 'nvidia-smi reported no GPU' };
    const [name, total, used, free, driver] = first;
    const memory = { totalBytes: mib(total), usedBytes: mib(used), freeBytes: mib(free) };
    const memoryNumeric = Object.values(memory).every(Number.isFinite);
    const facts = await readDevice(execFileImpl, nvidiaSmi, signal, reaper);
    const memoryModel = memoryModelOf({ memoryNumeric, device: facts?.device });
    if (memoryModel === 'unknown') {
        // Admission sizes every runner from the memory figures, so a GPU that
        // gives none and is not known to share system memory cannot be used.
        // Whether it shares system memory is known only from the device query:
        // when that failed the model is not known yet (a query can fail once),
        // and only when it answered is the GPU unusable for good.
        if (!facts) {
            return {
                available: false,
                state: 'unreadable',
                name,
                driverVersion: driver,
                reason: `nvidia-smi gave no memory figures for ${name} and its device query failed, so its memory model is not known yet`,
            };
        }
        return {
            available: false,
            state: 'unusable',
            name,
            driverVersion: driver,
            ...facts,
            reason: `nvidia-smi reports no memory figures for ${name} (total ${total}, used ${used}, free ${free}), `
                + 'so this agent cannot use it and runs models on the CPU. '
                + 'GPUs that share system memory are supported only when the driver reports ATS or HMM addressing.',
        };
    }
    const apps = await runHardwareQuery(execFileImpl, nvidiaSmi, [
        '--query-compute-apps=pid,process_name,used_memory',
        '--format=csv,noheader,nounits',
    ], { signal, reaper });
    if (apps.aborted) throw apps.error;
    const processes = apps.ok
        ? csvRows(apps.stdout).map(([pid, processName, usedMemory]) => ({
            pid: Number(pid), name: processName, usedBytes: Number(usedMemory) * MIB,
        }))
        : [];
    if (memoryModel === 'unified') {
        // No GPU memory figures: the pool is system memory, read from
        // /proc/meminfo by the snapshot (never from nvidia-smi or cudaMemGetInfo).
        return {
            available: true,
            name,
            driverVersion: driver,
            memoryModel,
            totalBytes: null,
            usedBytes: null,
            freeBytes: null,
            processes,
            ...facts,
        };
    }
    return {
        available: true,
        name,
        driverVersion: driver,
        ...memory,
        processes,
        memoryModel,
        ...(facts || {}),
    };
}

export function readMemory({ fsApi = fs, procDir = '/proc' } = {}) {
    const text = fsApi.readFileSync(`${procDir}/meminfo`, 'utf8');
    const value = (key) => {
        const match = new RegExp(`^${key}:\\s+(\\d+) kB$`, 'm').exec(text);
        return match ? Number(match[1]) * 1024 : null;
    };
    return {
        totalBytes: value('MemTotal'),
        availableBytes: value('MemAvailable'),
        swapFreeBytes: value('SwapFree'),
        // For display on unified memory: the page cache the GPU can reclaim.
        freeBytes: value('MemFree'),
        cachedBytes: value('Cached'),
    };
}

/**
 * Memory pressure from /proc/pressure/memory: the `full` avg10 share, or null
 * when the kernel has no PSI. Recorded by the unified memory guard (DS005).
 */
export function readMemoryPressure({ fsApi = fs, procDir = '/proc' } = {}) {
    const text = readText(fsApi, `${procDir}/pressure/memory`);
    const match = text && /^full avg10=(\d+(?:\.\d+)?)/m.exec(text);
    return match ? Number(match[1]) : null;
}

function readText(fsApi, file) {
    try {
        return fsApi.readFileSync(file, 'utf8');
    } catch {
        return null;
    }
}

// "0-3,8,10-11" -> [0, 1, 2, 3, 8, 10, 11]
function parseCpuList(text) {
    const cpus = [];
    for (const part of String(text).trim().split(',')) {
        const match = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
        if (!match) return null;
        const first = Number(match[1]);
        const last = match[2] === undefined ? first : Number(match[2]);
        if (last < first || last - first > 4096) return null;
        for (let cpu = first; cpu <= last; cpu += 1) cpus.push(cpu);
    }
    return cpus.length ? cpus : null;
}

/**
 * Physical CPU cores this process may run on: the CPUs its affinity or
 * cpuset allows, counted once per (package, core) so SMT siblings share one
 * core, and capped by the limits (`limits.capCores`). Falls back to /proc/cpuinfo
 * when sysfs has no topology, then to the logical CPU count.
 */
export function physicalCoreCount({ fsApi = fs, procDir = '/proc', limits = IDENTITY_LIMITS,
    availableParallelism = () => os.availableParallelism?.() ?? os.cpus().length } = {}) {
    const logical = Math.max(1, availableParallelism());
    const status = readText(fsApi, `${procDir}/self/status`);
    const allowedMatch = status && /^Cpus_allowed_list:\s*(\S+)\s*$/m.exec(status);
    const allowed = allowedMatch ? parseCpuList(allowedMatch[1]) : null;
    const allowedSet = allowed ? new Set(allowed) : null;

    let cores = null;
    if (allowed) {
        const seen = new Set();
        for (const cpu of allowed) {
            const base = `/sys/devices/system/cpu/cpu${cpu}/topology`;
            const pkg = readText(fsApi, `${base}/physical_package_id`);
            const core = readText(fsApi, `${base}/core_id`);
            if (pkg === null || core === null) {
                seen.clear();
                break;
            }
            seen.add(`${pkg.trim()}:${core.trim()}`);
        }
        if (seen.size) cores = seen.size;
    }
    if (cores === null) {
        const cpuinfo = readText(fsApi, `${procDir}/cpuinfo`);
        const seen = new Set();
        for (const block of (cpuinfo || '').split(/\n\s*\n/)) {
            const field = (name) => new RegExp(`^${name}\\s*:\\s*(\\S+)`, 'm').exec(block)?.[1];
            const processor = field('processor');
            const core = field('core id');
            if (processor === undefined || core === undefined) continue;
            if (allowedSet && !allowedSet.has(Number(processor))) continue;
            seen.add(`${field('physical id') ?? 0}:${core}`);
        }
        cores = seen.size || logical;
    }
    return limits.capCores(cores, { fsApi });
}

/** The llama-server runners' default CPU threads: physical cores minus 2 (runners plan, I2). */
export function defaultThreads(cores) {
    return Math.max(1, cores - 2);
}

/**
 * The default CPU threads on the `cpu` profile (DS005): physical cores minus 1
 * on hosts with four cores or fewer, where minus 2 would leave one or two
 * threads, and minus 2 above that. A Podman machine of four CPUs gets 3.
 */
export function cpuDefaultThreads(cores) {
    return cores <= 4 ? Math.max(1, cores - 1) : cores - 2;
}

/**
 * The CPUs of the highest-capacity class this process may run on, when sysfs
 * `cpu_capacity` shows cores of different capacity (DGX Spark: 10 Cortex-X925
 * at 997-1024 and 10 Cortex-A725 at 718-731); null when every allowed CPU has
 * the same capacity or the kernel does not report it. A CPU within 10 % of the
 * highest capacity belongs to the class. Used by the unified profile only.
 */
export function performanceCoreCount({ fsApi = fs, procDir = '/proc', limits = IDENTITY_LIMITS } = {}) {
    const status = readText(fsApi, `${procDir}/self/status`);
    const allowedMatch = status && /^Cpus_allowed_list:\s*(\S+)\s*$/m.exec(status);
    const allowed = allowedMatch ? parseCpuList(allowedMatch[1]) : null;
    if (!allowed) return null;
    const capacities = [];
    for (const cpu of allowed) {
        const text = readText(fsApi, `/sys/devices/system/cpu/cpu${cpu}/cpu_capacity`);
        const value = text === null ? Number.NaN : Number(text.trim());
        if (!Number.isFinite(value) || value <= 0) return null;
        capacities.push(value);
    }
    const highest = Math.max(...capacities);
    const lowest = Math.min(...capacities);
    if (lowest >= highest * 0.9) return null;
    // The limits cap it, as for the physical cores.
    return limits.capCores(capacities.filter((value) => value >= highest * 0.9).length, { fsApi });
}

export async function readDisk(dataDir, { statfs = (target) => fs.promises.statfs(target) } = {}) {
    const stats = await statfs(dataDir);
    return { freeBytes: Number(stats.bavail) * Number(stats.bsize), totalBytes: Number(stats.blocks) * Number(stats.bsize) };
}

/**
 * The resources a model competes for. A stop (`signal`) throws an AbortError:
 * the GPU queries are killed (readGpu), and the free-disk read, which cannot
 * be cancelled, is not waited for; its late answer is dropped.
 */
export async function readSnapshot({ dataDir, execFileImpl, fsApi, statfs, signal, env = process.env, vulkan = null, apu = false,
    nvidiaSmi = null, gpuAccess = null, messages = DEFAULT_MESSAGES, reaper, platform = linuxPlatform(), devDir = platform.devDriDir,
    limits = IDENTITY_LIMITS } = {}) {
    if (signal?.aborted) throw stoppedError();
    // Read alongside the GPU queries; it never rejects.
    const pendingDisk = readDisk(dataDir, { statfs }).catch((error) => ({ freeBytes: null, totalBytes: null, error: error.message }));
    const nvidia = await readGpu({ execFileImpl, nvidiaSmi, signal, env, gpuAccess, messages, reaper });
    const gpu = nvidia.state === 'absent' && hasRenderNode({ fsApi, devDir })
        ? vulkan ? await readVulkanGpu({ execFileImpl, contract: vulkan, signal, apuEnabled: apu, messages, reaper })
            : { available: false, state: 'unusable', backend: 'vulkan', reason: messages.vulkanRuntimeMissing(),
                diagnostic: computeDiagnostic('vulkan_runtime_unavailable', { backend: 'vulkan', source: 'image-contract', message: 'This image lacks a supported declared Vulkan runtime.' }) }
        : nvidia;
    const disk = await untilStopped(pendingDisk, signal);
    // The limits observe their facts here, before memory is read, so a failing memory read still leaves the observation recorded.
    const readerFs = fsApi ?? fs;
    const observation = limits.observeSnapshot({ fsApi: readerFs, env });
    // The limits decorate the physical facts last: they may append keys and mark the GPU unusable.
    return limits.decorateSnapshot({
        snapshot: {
            at: new Date().toISOString(),
            gpu,
            memory: readMemory({ fsApi, procDir: platform.procDir }),
            disk,
            cpus: os.availableParallelism?.() ?? os.cpus().length,
            cores: physicalCoreCount({ fsApi, procDir: platform.procDir, limits }),
        },
        fsApi: readerFs,
        env,
        observation,
    });
}
