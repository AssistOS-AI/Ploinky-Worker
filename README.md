# Ploinky Workers

Ploinky Workers is a single CLI and JavaScript library for deterministic, phased model tasks. The command is `pworker`. It manages an independent local proxy for remote and local model providers.

**Running a multi-step LLM process (write, check, judge, repair, store)?** Read [Using pworker as a workflow engine](docs/workflows.md): one workflow job per process, batched model phases, a complete example.

Start with the [HTML documentation](docs/index.html): [concepts](docs/concepts.html), [batching](docs/batching.html), and the [CLI guide](docs/guide.html). See [PWORKER.md](PWORKER.md) for the repository's technical reference.

Install from the open source repository with `git clone https://github.com/AssistOS-AI/Ploinky-Worker.git`, then run `cd Ploinky-Worker && npm link && pworker`. Node.js 22.13 or newer is required.

Run the test suite with `npm test`.

The proxy can also be the scheduler of a machine's local-LLM and GPU work: durable jobs with pause, resume and cancel, numeric priorities declared in one file, `pworker wait` and `pworker events`, GPU windows, allow-listed host operations and a rule-based GPU scheduler. See "Control plane" in [PWORKER.md](PWORKER.md).


## Engines, virtual models and jobs

pworker can drive AI command-line clients that are installed and logged in on the machine (GitHub Copilot CLI and its
code completion, Devin, Google's agent CLI `agy`, Mistral Vibe, OpenCode, or any command) as engines, without agency: one
prompt, no tools, the text answer as an OpenAI chat completion. Each engine runs in lanes (requests at once) with health
rules, known-answer canaries, rate-limit and quota handling, automatic switch-off and return.

A pool gives an ordered list of engines one name, used as the `model` of an ordinary OpenAI request: a **virtual model**
(e.g. `judge`: a strong engine judges, a second confirms what it accepted; `writer`: two engines share the load; capped
paid clients only when the others fail). Routes send a purpose, or a task kind within it, to a pool.

A **job** is a batch of requests that finishes by itself: `pworker job run -- COMMAND` for a script, `pworker job batch`
for a JSONL of requests, and one blocking `pworker job wait` that returns when the job ends. When every engine of a
virtual model is down, the request and its job fail at once.

| Page | Covers |
| --- | --- |
| [docs/cli-upstreams.md](docs/cli-upstreams.md) | Adapters and how to add one; lanes: parallelism, fillSlots, caps, health, canaries, quotas |
| [docs/virtual-models.md](docs/virtual-models.md) | Pools and their modes, spill, late capped fallbacks, fail-fast, routes by purpose and task kind |
| [docs/workflows.md](docs/workflows.md) | Workflow jobs: phase maps per row, model, code and host phases, batching, a complete example, priorities, GPU jobs |
| [docs/jobs.md](docs/jobs.md) | `job run`, `job batch`, `job wait`, progress, fail-fast |

## Hardware caps

`localLlm.caps` (optional, in the user or project configuration) declares the hardware that local models may plan for: `ram`, `gpuMemory`, `threads`, `maxContext`, `maxParallel` and `mode` (`refuse` or `fit`).

```json
{ "localLlm": { "caps": { "ram": "24GiB", "gpuMemory": "12GiB", "threads": 8, "maxContext": 16384, "maxParallel": 2, "mode": "fit" } } }
```

Sizes are bytes (at least 1 MiB), binary-unit strings such as `"12GiB"`, or fractions of the machine's total (1 means 100%). `gpuMemory` applies to NVIDIA only and is refused on macOS, where `ram` covers the shared memory. A value you set in a request is refused when it exceeds a cap; `fit` lowers what you did not set: a default `ctxSize` to 8192, then `nGpuLayers` one layer at a time while the GPU is what refuses (never below 1), then the rest of `ctxSize`, then `parallel`. Caps are fixed per `pworker serve` process, so changing them means a restart, and `pworker models status` shows them.

The caps are honest limits, not containers: `threads`, `maxContext` and `maxParallel` are hard flags; `gpuMemory` only sizes admission; `ram` sizes admission and adds a guard that stops a runner after two readings above the cap, which a fast load can outrun. Nothing caps GPU compute. Proxy-started llama-servers (`upstreams.<name>.start`) and runners pworker does not offer are not capped. See [PWORKER.md](PWORKER.md) and [DS008](docs/specs/DS008-standalone-host.md).

### Constant template files and compact Markdown fields

Markdown scalar fields accept `### tier:small`, `### batch:true`, and `###next:repair`. Templates and code remain fenced blocks. A template may include `${{lib/prompts/conventions.txt}}`: the file is read relative to the task working directory and expanded before batch grouping and deterministic request IDs are computed. Expansion freezes the contents at enqueue. Nested includes resolve relative to their containing file. Included files must be constant (no `${variable}`), stay inside the workspace, and have no cycles. Missing files are errors. Task input and model output are never expanded as includes. Keep the dynamic task argument last to retain compatible prefix batching.

For manually queued experiments, set `taskExecution.batchScheduling` to `"wave"`. Each flush waits for its active model and local phases to settle before dispatching the next collected model cohort. The collection timeout does not bypass this barrier; batch size/input limits still split requests. Other flushes remain independent. The default `"ready"` mode retains bounded collection windows for latency-sensitive work. Branches execute per task before collection. Compatible model phases can share a request even when their local code or next phase differs; each result executes its own task's continuation.

### Model-aware batch budgets

Configure `providers.<provider>.modelLimits.<model>` with `contextTokens`, `maxOutputTokens`, optionally `defaultOutputTokens`, and source/verification date. Model selection saves advertised catalog limits when both context and output limits are available; the model list displays them. DeepSeek Flash's documented capabilities are provided in the default configuration (verified 2026-10-06). Missing capabilities remain unknown rather than being invented.

For known models, batching has no implicit item or character cap. It accounts for the complete shared prompt, envelope, IDs and inputs, and reserves the configured output ceiling. Without a model tokenizer, UTF-8 byte length plus message overhead is used as a conservative token bound, explicitly not an exact token count. Response metadata records the model budget. Explicit `batching.<tier>.maxItems/maxInputChars` remain optional user policy overrides. Unknown models retain the legacy conservative fallback and should have their capabilities configured before large runs. An input that cannot fit is rejected intact; files are never split into cases. A larger output ceiling permits longer replies but does not force their generation.
