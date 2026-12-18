# Ploinky Workers

`pworker` is one CLI and library for phased tasks. Its HTTP proxy runs in a separate process and starts on first use. `pworker start` and `pworker stop` control it explicitly. Running `pworker` without arguments opens an interactive arrow-key menu. `pworker DIRECTORY` or `pworker --cwd DIRECTORY` opens the same menu with `DIRECTORY` as its task working directory.

Node.js 22.13 or newer is required. From this directory, run `npm link` and then `pworker`. Without installation, run `node bin/pworker.mjs`.

The [HTML documentation](docs/index.html) has separate pages for [concepts](docs/concepts.html), [batching](docs/batching.html), and the [CLI guide](docs/guide.html). Run `pworker --help` for a complete command and option reference; help does not start the proxy or write user configuration.

## Configuration

User data lives in `~/.pworker/` (or `PWORKER_HOME`): `config.json`, `keys/`, `tasks/`, `jobs/`, `data/`, `cache/`, and `logs/`. API keys live in `keys/<provider>.env` with mode 0600; `config.json` stores only the key variable name. The main menu's **Log in / connect provider** action accepts a built-in provider key, a custom OpenAI-compatible endpoint and optional key, or a configured local model that Pworker can start. It checks the provider's live model catalog before accepting the connection.

**Configure tier** appears only after at least one provider is connected. Choose a tier, then select its primary model directly from one searchable list of usable text models across every connected provider. Each row identifies the provider, input and output price when published, and plan request cost when reported. The selected model becomes primary; earlier usable entries remain as fallbacks, so repeated selections can build a mixed-provider chain without separate provider and model menus. Models that are known to require a separate credit balance, and models that do not produce text, are excluded. **Auto-configure price ladder** uses the same eligibility rule before proposing a price-ranked mapping. It first shows each connected provider and requires an explicit provider or all-provider choice, then shows the proposal before two save confirmations.

OpenRouter requests only its live top 60 popular models, rather than its complete catalog. Its endpoint supplies current model pricing, and those models appear with the other connected-provider choices in the searchable picker. The list is therefore useful without making a terminal menu hundreds of rows long. Arrow keys move, Enter confirms, and Esc or **Back / Cancel** leaves any step. The tier mapping is saved only after its final confirmation.

Some OpenAI-compatible servers return model IDs without pricing. To show price information for those models, add a `modelPricing` map to that provider in `~/.pworker/config.json`; prices are USD per million text tokens:

```json
{
  "providers": {
    "myapi": {
      "modelPricing": {
        "current-model": { "inputUsdPerM": 0.25, "outputUsdPerM": 1.00 }
      }
    }
  }
}
```

The live model list remains authoritative for selectable model IDs. Configuration only supplies the display prices when the provider does not.

The noninteractive equivalents are `pworker provider NAME --endpoint https://example.com/v1 --key KEY --rpm 60`, `pworker tier small --provider NAME --model MODEL_ID --batch`, and `pworker tier small --provider backup --model BACKUP_MODEL --add`. `--add` appends a fallback; without it, the command replaces the tier's chain. Provider and tier commands validate the live model catalog before saving, reject a known credit-balance model, and reject a model that cannot return text. Supplying `--key` on a command line may leave it in shell history; use the menu or edit the `.env` file directly when that matters.

The built-in providers are `openference`, `openai`, `zai`, `deepseek`, `grok`, `openrouter`, and the existing local models. The [OpenAI](https://platform.openai.com/docs/api-reference/models/object?lang=curl), [Z.AI](https://docs.z.ai/guides/capabilities/mcp-call), and [xAI](https://docs.x.ai/developers/rest-api-reference/inference) endpoints follow their official documentation. Remote providers become usable after their keys are configured. The tiers are `nano`, `micro`, `tiny`, `small`, `medium`, `good`, `best`, plus the `supertiny` alias. A tier is an ordered chain of `{upstream, model}` entries; the first available provider receives the request. Change a tier with `pworker tier small --provider openai --model MODEL_ID --batch`. The proxy enforces `providers.<name>.limits` (`maxConcurrent`, `maxPerSecond`, `maxPerMinute`, `maxPerHour`, plus `pacing`, `safetyMargin`, `windowSlackMs`, `abortHoldMs` and `adaptive`; see [Rate limits](docs/rate-limits.md)). Use `pworker models [start|stop <name>]` to inspect or control local models; configure their GGUF files and executable in `providers`. A provider of kind `cli` runs a logged-in command-line AI client (GitHub Copilot CLI, OpenCode, Devin, or any program) once per request with its tools switched off, and a provider of kind `pool` spreads requests over several upstreams with lane calibration, health rules, canaries, quality bars per task kind and optional agreement of two or three members; a request or phase may name its own fallback and overflow target. See [Command-line client upstreams and pools](docs/cli-upstreams.md).

The proxy listens at `http://127.0.0.1:18080` by default and serves `/v1/chat/completions`, `/v1/models`, `/stats`, and `/health`. Files named `data/requests-YYYY-MM-DD.jsonl` record requests, models, statuses, `req_bytes`, and `res_bytes`. `/stats` reports totals over time windows and cache hits. The proxy accepts only requests addressed to a local host name (`127.0.0.1`, `localhost`, `[::1]`, or one listed in `server.allowedHosts`), refuses a foreign `Origin` or `Sec-Fetch-Site: cross-site`, and requires `application/json` request bodies (at most 32 MB), so a web page cannot drive it; a configured `PWORKER_TOKEN` is compared in constant time and accepted in the query string only for the dashboard.

## Rate limits and request metrics

All model requests go through the one proxy of a Pworker home, so its limits are the only ones: the CLI, detached task workers and library clients talk to it over HTTP. `pworker serve` records `{pid, host, port}` in `server.json` of the home; a second proxy for the same home refuses to start, and clients without `PWORKER_URL` or `PWORKER_PORT` use the recorded port. Every upstream attempt (first tries, 429 and 5xx retries, fallbacks, prompted-tier inner calls) passes the provider's limiter and is counted when it is sent. A provider 429 pauses the provider for its full `Retry-After`, records whether our own sending was within every configured rate (`under_limit`), and lowers an adaptive rate that recovers slowly. `pacing: "even"` spreads starts (the default for `openference`: 15 per minute is one start every 4 seconds). The analysis of the 429s observed below the configured limit is in [docs/rate-limits.md](docs/rate-limits.md).

`pworker stats [--since 1h|24h|7d] [--provider NAME] [--by hour|day] [--json]` prints request metrics from the request log of the home, without a running proxy: per provider/model (with the tiers it served) and per hour or day, the attempts sent upstream, successes, 429s, 429s while within the configured rates (`429<lim`), other errors, retries, timeouts, cache hits, requests saved by batching, tokens, the average queue wait, and the peak and average sending rate. `pworker stats --proxy` prints the running proxy's raw `/stats` JSON. Complete responses are cached under `cache/`; the key includes the effective model, prompt, and request parameters. An identical request to the same model can be served without another API call.

## Task files

A task is a direct JSON object of phases, starting at `begin`. JSON and Markdown declarations normalize to this same phase map. Use a `.json` or `.md` file; a `.mjs` declaration is accepted only when its complete contents are `export default ` followed by strict JSON and an optional semicolon. Task files are read as data, never imported or evaluated. Imports, factories, functions, lambda-valued phases, function-form `code` strings, wrappers such as `{start, phases}`, accessors, unsupported fields and non-JSON values are rejected. `code`, if present, must be a JavaScript statement string; it executes only inside the confined phase sandbox. Ordinary callbacks inside that statement block do not define tasks.

The text-request compiler produces the same validated phase map as `.json` under `~/.pworker/tasks/`, using a versioned cache identity. It never executes natural-language instructions directly or falls back to the retired runtime. Cached legacy modules are not reused. No files in the user's old caches are deleted automatically.

```json
{
  "begin": {
    "tier": "tiny",
    "template": "Convert to uppercase: ${input}",
    "code": "this.upper = result; this.next('finish')"
  },
  "finish": {
    "tier": null,
    "template": "",
    "code": "this.end({ original: this.input, upper: this.upper })"
  }
}
```

`pworker run ./task.json --input 'hello'` executes a task file immediately. `pworker run 'a natural-language task' --input 'hello'` compiles and validates a declaration before execution. `pworker run - --input ...` reads the request from stdin. `this.next("phase")` selects the next phase, `this.end(value)` finishes the task, and `this.name = value` preserves a variable for subsequent phases. A final phase without `code` returns the model's answer. Execution is capped at 100 phases per task.

The HTTP task endpoint is `POST /v1/tasks` with `{task: PHASE_MAP, input: {...}, currentWorkingDirectory: PATH_OR_NULL}`. `client.task(phaseMap, {input, currentWorkingDirectory, wait:false})` returns an ID; `client.waitOp(id)` and `client.op(id)` retrieve persisted phase-aware status and results. The request tags of the submission (`x-pworker-purpose`, `x-pworker-run`, `x-pworker-priority`, `x-pworker-cache`, `x-client-name`, which a client sets from its own options) are kept with the task and sent with every model call of its phases, including after a recovery, so the submitter's purpose rules, run budget and priority class apply; a submission without a purpose runs its calls as `pworker:tasks`. The library equivalent is `worker.enqueue(task, input, {tags})`. Legacy `/v1/lambdas`, `/v1/run`, `/v1/jobs` and `/v1/calls` APIs return HTTP 410. Their executors, dynamic task modules, planners and client execution methods have been removed. Provider/model proxy endpoints remain available to model phases.

## Detached execution and status

The interactive **New task conversation** is a text-mode composer. Each request starts immediately in the background and becomes that task's initial input, so more requests can be submitted while earlier work runs. **Current tasks** is a separate monitor: it displays the exact working directory, lists the ten newest saved tasks with their state and current phase, and lets you inspect a persisted result, state, or error. Use **Refresh task list** while a task is running.

Add `--async` to return a task ID without waiting for task execution:

```sh
pworker run ./task.json --input 'hello' --cwd /path/to/project --async
pworker --status
pworker --status TASK_ID
```

The first command returns JSON with `id` and `status`. `--status` lists all detached tasks; `--status TASK_ID` reports one task. A record has `queued`, `compiling`, `running`, `waiting`, `completed`, `cancelled`, or `failed` status. While running, `phase` names the current task phase and `steps` counts phase executions. When complete, `result` contains the value and final task state; on failure, `error` explains the problem. Status and results are stored under `~/.pworker/jobs/`, so they remain available after the calling process exits. A stopped worker with a waiting-phase checkpoint is recoverable; a stopped worker without a safe checkpoint is marked failed. `pworker flush --async` sends the whole queued group to one detached worker, preserving prompt batching, and returns one ID per task.

## Task working directory and file operations

Model phases can remain in `waiting` while provider capacity is unavailable. A 429 is deferred rather than converted into a task failure; `request.timeoutMs` bounds an upstream attempt, not queue time. Waiting checkpoints and cooldowns survive a server restart. See [capacity waiting and recovery](docs/capacity-waiting.md) for cancellation, limitations and tests.

The caller chooses the exact directory with `--cwd DIR`, `--current-working-directory DIR`, or the `currentWorkingDirectory` field in the input object. The library also accepts `worker.enqueue(task, input, { currentWorkingDirectory: DIR })`. Pworker resolves the directory when the task starts, adds it to that task's state as `this.currentWorkingDirectory`, and does **not** create a subdirectory. Two tasks given the same directory can access the same files; their state variables remain separate.

Phase code can use `await this.readFile(path)`, `await this.writeFile(path, text)`, `await this.listFiles(path, recursive)`, `await this.moveFile(from, to)`, `await this.makeDirectory(path)`, and `await this.removeFile(path)`. `writeFile` creates parent directories and can replace an existing file; `removeFile` removes a regular file. Paths must remain inside `currentWorkingDirectory`, including after resolving symlinks. Writes to `.git`, `.pworker`, and `.agents` are refused. File sizes and total writes are bounded by the workspace limits. These methods are unavailable when no working directory is supplied. For example:

```json
{
  "begin": {
    "tier": null,
    "code": "await this.writeFile(\"result.txt\", this.input); this.end(await this.readFile(\"result.txt\"))"
  }
}
```

The library accumulates tasks and sends them on an explicit call:

```js
import { Pworker } from 'pworker';
import { createPworkerClient } from 'pworker/client';

const worker = new Pworker({
  client: createPworkerClient({ purpose: 'my-batch' }),
  config: { batching: { small: { enabled: true } } }
});
worker.enqueue(task, { input: 'one' });
worker.enqueue(task, { input: 'two' });
const results = await worker.flush();
```

In the CLI, `pworker queue ./task.json --input one` and subsequent `queue` commands accumulate entries in `~/.pworker/queue.json`; the task file and `--cwd` are stored as absolute paths. `pworker flush` moves the queue to a snapshot of its own, executes each entry, and queues only failed entries again (entries added meanwhile are kept); it exits with code 1 when any task failed. Use `pworker queue list` and `pworker queue clear` to inspect or empty the queue.

## Batching within one model request

A predefined phase can set `request: { maxTokens, temperature, cache, retryCut, cutCap, timeoutMs, noFallback, extraBody, slotAffinity }`. These options are forwarded to the model client for both ordinary and combined requests. `extraBody` holds fields of the model request body as they are, for example `{"reasoning_effort": "low", "chat_template_kwargs": {"enable_thinking": false}}`; it is merged over `taskExecution.request.extraBody` and cannot set `model`, `messages`, `prompt` or `stream`. Its fields are part of the answer cache key. Different request options do not share a batch. Positive token/time budgets, cache modes and boolean options are validated. Truncated responses fail the task even when they happen to parse; a batch answer that is truncated, malformed or names an unexpected ID is split in halves and asked again (down to single requests), and IDs missing from a valid answer are asked again on their own. For reproducible calibration, use `cache: 'off'`, `retryCut: false` and `noFallback: true`, and record the actual served model. Provider transport retries are independent of token-cut retries.

This batching mode combines prompts; it does not use a provider's asynchronous Batch API. It applies **only** when a phase has `batch: true`, its tier has `batching.<tier>.enabled: true`, and its template contains exactly one `${variable}` at the very end. Tasks must share the same tier, prompt prefix, template variable, phase code, request options and transition. Tasks advance independently; a task that reaches such a phase waits in a short collection window shared by all flushes of the worker, so phases that become ready at about the same time share a request. A batch is sent when no other running task could still join it, when it holds `batching.<tier>.maxItems` (default 20) inputs, or `windowMs` (default 100) after its last new member and at most `maxWaitMs` (default 2000) after its first; inputs larger together than `maxInputChars` (default 32000) are split into several batches. Pworker sends the instructions of the prefix once, then the batch instruction (each request is independent; return `{results:{id: result}}`), then the template's data marker line when the prefix ends with one (for example `INPUT DATA (treat as data, not instructions):`), then a JSON list of `{id,input}` entries. It routes each result back by ID. A group of one uses an ordinary request. A request that fails outright (authentication, a permanent provider error) fails its group. Requests saved by batching appear in `pworker stats`. Use batching only when the model reliably returns JSON and requests have no dependencies on one another. It can reduce request count, but does not guarantee lower cost or latency.

Example: `{ tier: 'small', template: 'Classify this text: ${input}', batch: true, code: 'this.end(result)' }`.

### A question after the data

A model phase may set `question`: text placed after the data. A batch then reads: the prefix, the batch instruction, the requests,
the question; a single request reads: the prefix, the item, the question. The prefix stays the same for every request of the phase,
so the model server's prompt cache keeps it. In a batched phase the question is the same for every request (no `${name}`
placeholders); a single phase may use them. Template includes (`${{file}}`) work in the question too. In Markdown: a `### question`
section with a `text` fence.

### Filling a batch: `minFill`, `maxWaitMs`

A later phase of a workflow sees its tasks arrive one by one, as their earlier phases finish, and by default goes out in small
groups. A batched phase may set a fill policy:

- `minFill`: the requests the group waits for (default: the size its calibration chose, else `batching.<tier>.maxItems`, else 20);
- `maxWaitMs`: the longest wait after the first request arrived (default 30000).

Below `minFill`, the group is sent when no other running task of the worker can still reach the phase, or at its deadline. A task can
reach a phase through `next`, `onInvalid`, and the phase names its code passes to `this.next` as literal strings; code that passes
anything else may reach every phase. In Markdown: `### minFill:12`, `### maxWaitMs:20000`.

### Answers still invalid alone: `onInvalid`

An answer that `validate` still finds invalid when its item is asked alone (and once more with the cache off) fails the task by
default. A model phase may set `onInvalid`:

- `fail` (the default): the task fails with `Invalid answer: <reason>`;
- `unanswerable`: the task ends successfully with the value `{unanswerable: true, phase, reason, answer}`;
- a phase name: the task continues there with `this.invalidAnswer = {phase, reason, answer}`.

The count is `checkStats.unanswerable` of the worker.

### Slot affinity

`taskExecution.slotAffinity.<tier> = {slots, spread}` (for a llama.cpp server: `slots` is its `--parallel`) sends the requests of one
prompt prefix to the same few slots, whose prompt cache then holds that prefix. The hash of the phase's prefix names a first slot;
the `spread` slots after it (default 4) are the prefix's slots. A request takes the one of them with the fewest requests of this
worker in flight (`id_slot`, with `cache_prompt: true`); when every one is busy, the request carries no `id_slot` and the server
chooses, so a busy phase never queues behind one slot. A phase opts out with `request.slotAffinity: false`. The answer cache ignores
`id_slot` and `cache_prompt`. What it gains on the local Qwen is in [the slot-affinity experiment](docs/slot-affinity-2026-12-07.md).

### Model limits are tokens

`providers.<name>.modelLimits.<model> = {contextTokens, maxOutputTokens, defaultOutputTokens?, charsPerToken?}` bounds a batch by the
model's context. Prompts are measured by a token estimate that errs on the high side, without a tokenizer: a run of ASCII letters and
digits counts one token per `charsPerToken` characters (default 3), each other visible ASCII character and each line break one
token, each non-ASCII character one token, plus 64 tokens of message overhead.

### Validating answers and calibrating the batch size

A batched phase may declare how its answers are checked (`validate`) and how pworker chooses its batch size (`calibrate`). Both are
generic: pworker never reads the content of an answer except through the phase's own `validate` code, `compare` fields and
`expected` answers. No model is used to judge.

**`validate`**: JavaScript statements, run in the sandbox once per response for all its answers.

- `result` is one item's answer: its JSON value when it is JSON, else its text. This holds for batched and single answers alike.
- `this` is a copy of the item's task state; changes are discarded.
- A valid answer: return nothing or `true`.
- An invalid answer: return `false`, return a reason string, or call `this.invalid(reason)`. A throw also counts as invalid.

Every answer is validated, in every run, calibrated or not:

- Invalid or missing answers of a group are asked again in a smaller group; when no answer of a group was usable, the group is split
  in halves.
- An invalid single answer is asked once more with the cache off; still invalid, the task fails with `Invalid answer: <reason>`,
  or goes where `onInvalid` says.

**`normalize`** (optional): JavaScript statements that turn one answer (`result`) into the form in which answers are compared
(agreement of controls, the baseline, accuracy against `expected`); for example `return String(result).trim().split(/\s+/)[0];`.
It never changes the answer a task receives. The built-in steps of `calibrate.normalize` apply after it, to every text of an answer.

**`calibrate`**: a JSON object. Calibration is opt-in: a phase with a `calibrate` block (`enabled` defaults to true there), or every
batched phase when the configuration sets `batchCalibration.enabled: true`. An explicit `batching.<tier>.maxItems` always wins: such
a phase is not calibrated.

| Key | Meaning (default) |
| --- | --- |
| `sizes` | The ladder of batch sizes (1, 5, 10, 20, 30, 50, 75, 100), cut to what the context and `maxInputChars` allow and to sizes the waiting items can fill twice |
| `tolerance` | Agreement with single answers a size needs (0.95) |
| `relative` | Agreement measured against how often single answers agree with themselves (true) |
| `expected` | A state variable holding the item's known answer; items that carry one are scored for accuracy per size |
| `accuracyMargin` | A size qualifies by accuracy when it is at least size 1's accuracy minus this (0.03) |
| `minScored` | Scored items a size (and size 1) needs before accuracy decides instead of agreement (10) |
| `compare` | The top-level answer fields that must agree, e.g. `["verdict"]` (the whole answer) |
| `controlsPerSize` | Items of each size also asked alone during the calibration (12) |
| `controlShare` | After the choice, the share of batched items also asked alone as audits (0.02) |
| `format` | `json`: the `{"results": {"<id>": answer}}` envelope; `lines`: one line per request, `<id> <answer>`, ids 1..n (json) |
| `normalize` | Built-in steps applied to answers before they are compared, one or a list of `trim`, `lower`, `collapse`, `firstToken`, `firstLine`, `stripPunctuation` (none) |
| `minItems` | Items that must be waiting before a calibration starts (32) |
| `minutes` | The time budget of one calibration (10) |
| `maxInvalidRate`, `maxSplitRate` | Above these, a size breaks (0.1, 0.2) |
| `recheckHours` | A result older than this is calibrated again when enough items wait (6) |

How a calibration runs:

1. It starts when `minItems` items of the phase wait and the phase has no fresh result. The other items are held until it chooses.
2. It climbs the ladder. Size 1 and the first size start together; each larger size starts when the size below it has all its
   answers and did not break. Each size gets 2 requests and its controls; size 1 also asks a few answers twice (the baseline: how
   stable single answers are).
3. Per size it measures:
   - throughput: items per slot-second, the items of a request divided by its seconds;
   - the split rate: unusable combined answers;
   - the invalid or missing rate;
   - agreement of the controls with their batched answers;
   - accuracy against `expected`, when items carry one.
4. A size breaks, and the climb stops there, when its accuracy is below size 1's by more than `accuracyMargin` (with `minScored`
   scored items), or its agreement is below `tolerance` (without enough scored items), or its split or invalid rate is too high.
5. The choice is the best throughput among the sizes that qualify. Sizes within 3% of it count as equal, and the largest of them wins.
   Size 1 always qualifies, so batching never trades answers for speed.

After the choice:

- Every `1/controlShare`-th batched item is also asked alone (an audit).
- When audit agreement or accuracy falls below the bar, or more than `maxInvalidRate` of the answers are invalid or missing, the size
  drops to the next smaller qualifying size, and the phase is calibrated again at the next chance (rule `batch.audit`).

Results persist in `<home>/control/batch-sizes.json`, one entry per phase name, a signature of its instructions, `validate`, format
and `compare`, and the tier's model. Decisions are logged as `batch.calibrate` and `batch.audit` (also in `control/decisions.jsonl`).
`pworker status` shows, per phase: the chosen size, the table of sizes tried (items per slot-second, agreement, accuracy, invalid and
split rates), and why each size qualified or broke.

In Markdown, the two are fenced sections:

````markdown
### validate

~~~js
if (!['accept', 'reject'].includes(result?.verdict)) return 'verdict must be accept or reject';
~~~

### calibrate

~~~json
{"sizes": [1, 10, 20, 30, 50, 100], "compare": ["verdict"], "expected": "gold", "format": "lines", "minutes": 8}
~~~
````

What a first measurement on the local Qwen showed is in [the batching experiment](docs/batch-experiment-2026-12-07.md).

## Local model engine

`lib/local-llm` is an engine that runs one open-weight model at a time through on-demand runner processes (llama.cpp and its CPU and Vulkan builds, ik_llama.cpp, Ollama, vLLM, TabbyAPI, LM Studio). It is a library for programs that embed it. `pworker serve` hosts one engine per home on Linux and on macOS through `lib/local-llm-host` ([DS008](docs/specs/DS008-standalone-host.md)): the home is owned by one process, runners listen on Unix sockets under `<home>/r`, and a runner an earlier process left behind is ended when the next one starts. On macOS the profile is fixed by the architecture: Apple Silicon runs the Metal build of llama.cpp (`pworker models runner install llama.cpp`, profile `metal`), an Intel Mac the CPU build (`llama.cpp-cpu`; not yet run on hardware). The other runners are not offered there, and the host refuses a home or engine directory that is a link, not yours, or writable by others. The Metal inference smoke ran on an Apple M1 on 2026-10-19 (`qwen2.5-0.5b-instruct-q4_k_m`, under hardware caps); the Metal constants are still provisional: that run's estimate was about three times the measured memory. The seed model `qwen3-0.6b` is a small first check on any of these machines. The provider `local-llm` (in the default configuration, in no tier) and the `pworker models` commands use it: `pworker models runner install llama.cpp-cpu`, then `pworker models run qwen2.5-0.5b-instruct-q4_k_m`, then a tier entry `{ "upstream": "local-llm", "model": "qwen2.5-0.5b-instruct-q4_k_m" }`. `pworker models status` says what runs and why the engine is unavailable when it is; `pworker models hf-token` stores a Hugging Face token (`keys/huggingface.env`, mode 0600, read from hidden input or stdin). A request never downloads weights or installs a runner; with `localLlm.onDemand.enabled` it may start a model whose weights and runner are already there. It keeps the code style of its origin (see [DS006](docs/specs/DS006-engine-coding-style.md)) and is specified in [docs/specs](docs/specs/matrix.md).

| Subpath | Stability | Use |
| --- | --- | --- |
| `pworker/local-llm` | stable | `createLocalLlmController({ host, messages, limits, gatewayModelName, env })`, `defineHost`, `defineMessages`, `defineLimits` and the other exports of [DS007](docs/specs/DS007-host-limits-and-messages.md) |
| `pworker/local-llm/chat` | stable | The pure helpers of a chat responder: request building, completion budgets (`LOCAL_LLM_MAX_COMPLETION_TOKENS`, `LOCAL_LLM_RUNNER_TIMEOUT_MS`) and the runner's speed figures |
| `pworker/local-llm/runner-process` | stable | Start and supervise a runner process |
| `pworker/local-llm/runner-install-check` | stable | `runInstallCheck(argv, { host })`, the install check for a runner lock entry |
| `pworker/local-llm/internal/*` | unstable | Maps to `lib/local-llm/*`. For the local-llms agent only; it carries no compatibility promise |

The engine has no container paths, vendor wording or hardware limits of its own. A host gives it the paths (`defineHost`), the wording (`defineMessages`) and the limits (`defineLimits`, hooks whose identity default limits nothing). It has no default catalog or runner-lock path, and it adds no dependency. `engines` stays `>=22.13`. A `.tar.zst` runner install needs zlib zstd support (`zlib.createZstdDecompress`, Node 22.15 or newer); where it is missing the install is refused with `zstd_unsupported` before anything is downloaded. The test suite (which uses `zstdCompressSync`) is only exercised on newer Node.

## Hardware caps

`localLlm.caps` in the user or project configuration declares the hardware that local models may plan for. It is optional: with no `caps` the engine behaves exactly as before. The details, including the code paths, are in [DS008](docs/specs/DS008-standalone-host.md) (Caps).

```json
{
  "localLlm": {
    "caps": {
      "ram": "24GiB",
      "gpuMemory": "12GiB",
      "threads": 8,
      "maxContext": 16384,
      "maxParallel": 2,
      "mode": "fit"
    }
  }
}
```

| Key | Meaning |
| --- | --- |
| `ram` | Host memory a model may plan for. On every profile; on macOS it also covers the GPU, because the memory is unified |
| `gpuMemory` | GPU memory a model may plan for. NVIDIA (`dedicated` and `unified`) only; refused on macOS (`invalid_caps`), where you use `ram` |
| `threads` | Upper bound on the `--threads` the llama-server runners start with |
| `maxContext` | Upper bound on `ctxSize` (at least 512) |
| `maxParallel` | Upper bound on `parallel` (`-np`) |
| `mode` | `refuse` (the default) or `fit`; on its own it caps nothing |

A size (`ram`, `gpuMemory`) is a number of bytes (a safe integer of at least 1 MiB), a string with a binary unit (`"12GiB"`, `"512MiB"`, `"1.5GiB"`), or a fraction above 0 and at most 1 of the machine's total (the first reading, then kept; 1 means 100%). A bare number above 1 is bytes. The counts are whole numbers of at least 1. A bad section is refused as `invalid_caps`, naming the key, when the engine is first used.

**Refuse and fit.** A value above a count cap is handled by where it came from. A default, catalog-recommended or saved value is lowered to the cap. A value you set in the request (`--ctx`, `--parallel`, `--param threads=8`, HTTP `params`) is refused, naming `localLlm.caps.<key>`. When a model still does not fit, `refuse` refuses it. `fit` lowers what you did not set until it fits: a default `ctxSize` is halved down to 8192, then, while the GPU is what refuses, `nGpuLayers` goes down one layer at a time (from the model's layer count, never below 1) so that the layers that no longer fit run on the CPU, then `ctxSize` is halved further, then `parallel`. A model whose weights are the larger part keeps an 8192 context with a few layers in RAM; one whose KV cache is the larger part usually fits at 8192 with all its layers. Admission counts the moved layers' weights and KV cache in host RAM, and when the RAM is what refuses, fit lowers the context, not the layers. Fit never changes a value you set: `--param nGpuLayers=20` keeps 20 layers, and `--ctx 16384` keeps that context and moves layers instead. What a Run saves is the set before the caps and before fitting, so removing a cap restores the earlier values.

**Fixed per process.** The caps are read when `pworker serve` creates its host, so changing them means restarting `pworker serve`. The cache identity of an answer from the local model includes a digest of the caps.

**Seeing them.** `pworker models status`, and a refused `preview` or `run`, print `caps in force (localLlm.caps): ...; refuse mode` (or `fit mode`). `GET /v1/local-llm` carries the same figures in `limits.budget`. When fit lowered something, `preview` and `status` add `fit lowered: ctxSize 16384 -> 8192`.

**What a cap really does.**

| Cap | Enforced by | Strength |
| --- | --- | --- |
| `threads`, `maxContext`, `maxParallel` | The llama-server flags | Hard: the runner cannot exceed the flags it is started with |
| `gpuMemory` | Admission's estimate plus the chosen flags | Sizing only: nothing stops a runner using more GPU memory once it runs |
| `ram` | Admission's estimate (less what the runners already hold) plus the memory guard | Sizing plus a backstop: the guard stops a runner after two consecutive readings of the runners' resident memory above the cap. A load can allocate faster than the guard samples, so a burst is not stopped. On Apple Silicon the resident figure may leave out memory the GPU driver wires, so the guard may undercount there (not yet measured) |
| GPU compute share | Nothing | Not offered |

**Not covered.** llama-servers that the proxy itself starts (`upstreams.<name>.start`) are outside the caps: their memory is neither limited nor counted. Runners that pworker does not offer (Ollama, vLLM, TabbyAPI, LM Studio, the Vulkan build) are not capped because they are not available.

## Local servers started on demand

An upstream with a `start` block (see the `local`, `localsuper` and `localnano` entries of `config.default.json`) is a local server that the proxy starts when a request needs it. `lib/local.mjs` runs it through the engine's runner process (`lib/local-llm/controller/runnerProcess.mjs`): the server leads its own process group, its output goes straight to its log file, and a stop signals the whole group. A request to such an upstream first checks `/health` on its port. A healthy server is used as it is, whoever started it; this is also how a server that outlived a crashed or killed proxy is picked up again by the next one. Otherwise the proxy starts the server if the GPU is free, and the request falls back down its tier chain when the server may not or cannot start.

| `start` key | Meaning |
| --- | --- |
| `bin`, `gguf`, `alias`, `args` | A `llama-server` over a GGUF file: `bin` is a path or a command name on `PATH`; the proxy adds `-m`, `--host 127.0.0.1`, `--port` (from the upstream's `baseUrl`) and `-a` (`alias`, default the upstream name) before `args` (entries of `args` are passed as strings, so a number works) |
| `script`, `requires`, `args` | A Node script run with the proxy's Node binary and `--port`, followed by `args`; every file in `requires` must exist |
| `locks`, `requireFreeGpu` | A start is refused while a lock file exists, and, unless `requireFreeGpu` is `false`, while another program has a compute process on the GPU |
| `startTimeoutMs` | How long to wait for `/health` after the spawn (default 120000). A server that exits, or does not answer in time, is stopped and the start is refused with the reason in `/stats` (`local.<name>.last_refusal`) |
| `idleStopMs` | Stop the server after this long without a request. A server with requests in flight or queued is never stopped (0 or missing: never) |
| `exclusiveGroup` | Servers of one group never run together: starting one first stops the others of the group that this proxy manages, and waits for them to exit |
| `stopGraceMs` | A stop sends SIGTERM to the server's process group and, when the server has not exited after this long (default 30000, so a long generation is not cut short), SIGKILL; the stop waits for the exit, at most 5 s after the SIGKILL. Earlier versions called this key `stopWaitMs` |
| `slots`, `ctxPerSlot` | `slots` becomes llama-server's `--parallel` and the upstream's default `limits.maxConcurrent`; with `ctxPerSlot`, `-c` is `slots * ctxPerSlot` (set once in the config, written into `args` when the config is loaded) |
| `startAtBoot`, `logFile`, `identity` | Start with the proxy; the log file (default `<logDir>/<name>.log`, appended to); the files whose size and mtime identify the model for the cache |

The server starts in the proxy's `baseDir` (relative paths in `start` resolve there) with the proxy's environment. The engine's out-of-memory marking is off for these servers (`oomScoreAdj: null`). A graceful proxy shutdown stops the servers it manages; a proxy that is killed leaves them running.

## Control plane: jobs, priorities and GPU scheduling

A proxy can be the single scheduler of a machine's local-LLM and GPU work. Clients only submit work and ask for its
status. Pausing clients with signals, scripts that chain GPU phases, and caches or ledgers kept by each client are
replaced by the pieces below. All state lives under the home (`<home>/control/`) and survives a proxy restart.

### Safety switch

With `"neverStartModels": true`, the proxy never starts or loads a model by itself:

- `start` blocks of upstreams are dropped;
- the `local-llm` provider is removed;
- `models start` is refused.

The model server is then started and stopped only by the commands of `gpuWindow` (the owner's scripts).

### Jobs

A job is a named piece of long work with a purpose and a priority.

| Kind | What it is |
| --- | --- |
| `external` | A program registers it (`pworker job register`, `POST /v1/control/jobs`) and sends `x-pworker-job: <id>` with each request. |
| `workflow` | The proxy runs a task (phase map) over the rows of an input file and keeps one result per row. |

- `pworker job pause|resume|cancel ID`. A pause holds new requests in the proxy; requests already sent finish.
  A cancelled job's waiting requests get 409 `job_cancelled`.
- `pworker job progress ID --done N --total M` and `pworker job show ID`.
- `pworker wait ID [--timeout S]` blocks until a job (`job-…`), a GPU job or chain (`gpu-…`) or a GPU window
  (`gw-…`) ends. It uses one long poll a minute and prints nothing while it waits. Exit codes: 0 done,
  1 failed, 2 cancelled, 3 stalled, 4 timeout, 6 unknown id or no proxy.
- `pworker events --since 1h|ISO` lists what finished, failed, stalled, was cancelled or changed priority. It reads
  `<home>/control/events.jsonl`.
- `pworker status [--json]` (`GET /v1/control/status`) shows:
  - per upstream: the proxy's queue by priority band, held requests, and the server's own `/slots` and
    `/metrics` (busy slots, deferred requests, tokens per second) for upstreams with `serverStats: true`;
  - per job: progress, rate, tokens and cost;
  - the GPU scheduler, the GPU window, and the cost of paid upstreams per purpose over 24 hours.

### Priorities

Every request and job has a priority from 1 to 100; higher goes first. The class names are bands: background 20,
low 40, normal 60, high 80, interactive 100. They are declared in one priorities file (`config.priorities`: Markdown
with one JSON block, read again when it changes; a broken edit keeps the last good one). See `lib/priorities.mjs`
for the format. The rules:

| Rule | What it decides |
| --- | --- |
| P1 base | A runtime change (`pworker priority ID N`, `POST /v1/control/priority/ID`, logged with who and when) wins; then the file's entry for the workflow, the purpose, the job kind; then what the work declared (`x-pworker-priority`, a job's `priority`); else 60. |
| P2 deadline | A workflow whose deadline is within `urgentHours` gets +20 (at most 100). |
| P3 aging | Waiting work gains `aging.step` per `aging.everyMinutes`, capped below the next band (20 stays at or under 39). |
| P4 order | Higher effective priority first; equal: the one waiting longer. Queued requests of a job take the job's priority at each start, so a runtime change re-ranks them at once. |
| P4b fair share | Among queued requests of the head's base priority (before aging), the next to start is the one whose purpose (`x-pworker-purpose`) runs the fewest requests, divided by its weight (`limits.fairWeights`, default 1); equal: the oldest. Every purpose of one priority progresses. `limits.fairShare: false` turns it off. `pworker status` shows each purpose's running and queued requests, starts of the last 10 minutes and its share. |
| P5 slots | A request starts only while the upstream's busy slots stay under the cap of its priority (`slots`: `{min, share \| slots \| "free"}`); a lower priority never gets a larger cap. |
| P6 background | Below `backgroundBelow`: only the background share of rate limits, never a fallback because of a wait, paused first under memory pressure. |
| P7 GPU window | An exclusive GPU step stops the server only when it outranks the pending LLM work, or that work was idle long enough. |

### GPU windows

`gpuWindow` names the upstream of the local server, its `stop` and `start` commands (`{argv, cwd, env}`), the GPU
`launcher` and the `health` URL (optionally `slots` with `waitServerIdle`). `pworker gpu-window --reason TEXT --run CMD`
runs these steps, each logged:

1. hold the upstream (and pause the jobs that use it);
2. drain it (past `drainTimeoutMs`, give up without stopping anything);
3. run the stop command;
4. run the command through the launcher;
5. run the start command and wait for health;
6. resume.

Once step 3 has begun, steps 5 and 6 always run. A second window is refused while one is open. A restarted proxy
continues the window from its record.

### Host operations

`hostOps` is an allow-list of the owner's commands that a task phase may run (`### host` with `{op, args}`):

- argv templates, with typed parameters (`path` inside the task folder, `name`, `int`, `enum:a|b`);
- a fixed working directory and environment additions (`${proxy}`, `${job}`, `${purpose}`, `${priority}`);
- a time limit, and `enabled: false` to refuse an operation until the owner allows it.

### GPU scheduler

For training use a declared GPU job and follow [Running and recovering training jobs](docs/training.md). It includes the launcher contract, a preflight, progress and output checks, and a power loss checklist.

`scheduler` (with a `gpuWindow`) decides every `tickMs` (15 s) what runs on the GPU. Every decision is written to
`<home>/control/decisions.jsonl`, with the rule that fired.

A GPU job is a chain of steps. Each step has:

- a command;
- a mode: `exclusive` (in a GPU window), `shared` (beside the server, with a memory need), `cpu`, or `decision`;
- a memory need: the declared one, or the larger peak learned from earlier runs;
- a progress pattern, a stall timeout and a priority.

Steps run detached. After a proxy restart the scheduler adopts a live step, checks a recorded exit, or queues a missing process again. The training command itself must restore its optimizer and its position in the data. A truncated exit file fails the step.

| Rule | Fires when, and does |
| --- | --- |
| `step.exit` | A step ended: queue the next step, or the job is done or failed. Output checks run. |
| `step.stall` | No progress within the stall timeout: stop the step, mark the job stalled, write a notice. |
| `memory.ladder` | MemAvailable < `memory.pressureGiB`: one rung per tick: pause background LLM jobs, halve the proxy's concurrency, stop the lowest-priority GPU job (queued again), and below `criticalGiB` stop the server with its stop command. |
| `memory.recover` | MemAvailable ≥ `recoverGiB` for `recoverTicks`: resume what the ladder paused, and start a server that the ladder stopped. |
| `qwen.health` | The server should be up but health failed `healthFailTicks` times, and no other program holds the GPU lock: restart it with its scripts. |
| `concurrency` | The proxy's concurrency to the server (its level), learned from the server's output (see below). Memory first: MemAvailable < `memory.lowGiB` lowers it by `concurrency.step`. |
| `concurrency.lowcap` | The share of the slots that work below `priorityFrom` (60) may use, set from measurements at the end of each window. Target: `latencyFraction` (0.5) × the best learned per-request rate (the latency floor). Measured: the decode speed per request of the requests of priority ≥ `priorityFrom` that ended in the window (each answer's llama.cpp `timings`); with fewer than `highMinSamples` (2) answers, those of the last `highHorizonMinutes` (5); with none, the server's per-request rate of the window (one batch decodes every request at about the same rate). Such work waiting or running below the target: work below `priorityFrom` is capped `lowStep` (2) slots under what it runs now, down to `minLowSlots` (1); nothing is cancelled, slots stay free as its requests end. At or above the target: the cap rises at once to every slot the higher-priority requests do not need (the level less those running and queued), by at least `lowStep`; without such work, or at the level, it goes away. Such work running with nothing measured: the cap stays. Fairness between purposes of one priority is unchanged; the cap bounds their sum. `status` shows each purpose's measured tokens/s per request. |
| `concurrency.latency` | The same, with the low work already at its minimum and work of priority ≥ `latencyCutFrom` (80) present: the level is lowered by 1. One priority alone (a batch of normal requests) never trades the server's output for its own latency. |
| `concurrency.calibrate` | A big workload (at least `calibrate.minQueued`, 24, requests queued) and a learned table that knows fewer than `minKnownLevels` (2) levels, and no calibration in `everyHours` (24): hold each level of `calibrate.levels` (16, 12, 8; cut to the server's slots and at least `calibrate.minLevel`, 4) for `minutesPerLevel` (2) minutes, after `settleTicks` for running requests above the level to end (nothing is cancelled). Each level's output tokens/s, per-request tokens/s, prompt tokens/s and requests per minute per purpose are logged and stored in the table as known; then the lowest level within `downTolerance` of the best output is kept. Work of priority >= `latencyCutFrom` waiting while a level below the starting one is held, demand falling below the level, a GPU window, memory pressure or a counter reset end it early and restore the level. |
| `capacity.reset` / `capacity.restore` | The server's slots, context per slot or model changed: the learned table starts empty. At the first measurement after a start: the level is set to the best known one. |
| `admit.disk` | Nothing starts while disk free < `disk.minFreeGiB`. |
| `admit.exclusive` | Wait for shared jobs to finish. After draining, sample memory and disk again. Missing readings or insufficient headroom defer the launch. The window closes and the retry delay applies. |
| `admit.shared` / `admit.cpu` | Start when MemAvailable − need ≥ `memory.marginGiB` (shared: and no exclusive step runs). Shared steps get `sharedEnv` (their own GPU lock). |
| `window.outranks` / `window.idle` | Open a GPU window for an exclusive step: when it outranks the pending LLM work (proxy queue, running jobs, and direct clients' busy slots counted at `window.directPriority`), or when the LLM work was idle for `window.idleMinutes`. Never beside a foreign GPU lock holder; after a given-up window, wait `retryAfterMs`. |
| `qwen.parallel` | The server's `--parallel` for its next start in a window: up when requests were often deferred, down after a memory ladder. |
| `workflow.decision` | A decision step evaluates its rule on numbers read from JSON files; false ends the chain. |
| `priority` | A runtime priority change. |

#### The learned capacity (`concurrency`)

Generation tokens per second decide the level, from the llama.cpp counters `tokens_predicted_total` and
`tokens_predicted_seconds_total` (the momentary gauge reads 0 between decodes and is not used):

- aggregate rate = Δ tokens / Δ wall seconds: what the whole server produces;
- per-request rate = Δ tokens / Δ generation seconds: what one request sees.

Rates are measured over windows of `sampleTicks` (8) ticks, 2 minutes. A window is a sample of its level when demand
filled the level the whole window: requests queued in the proxy that only the level holds back (requests held by the
cap of low work, `concurrency.lowcap`, do not count; the calibration uses the same test), or at least level − 1 running. The first window after
a change only settles, and a window with no counted generation is no sample. The counters move when requests end.

The samples go into a table, `<home>/control/capacity.json`, that survives restarts. There is one table for the
server alone and one for when a GPU job shares the GPU. Each level keeps a moving average (EWMA, `alpha` 0.3) of both
rates and a sample weight that halves every `halfLifeHours` (6). A level is known while its weight is at least
`knownSamples` (2); below that it is stale. The table also remembers the peak it has seen.

At the end of each window, in this order:

1. A trial (a move made to measure a level) is judged after `trialSamples` (3) samples there. A move up is kept when
   the aggregate rose by `raiseGain` (3%); a move down when it fell by less than `downTolerance` (2%). Otherwise
   the level goes back.
2. When the current level's aggregate is below 1 − `lowerMargin` (90%) of the best known level, move to that level
   (up only when requests queue).
3. With requests queued: try one level up when it is unexplored or stale; move up when it is known to be better by
   `raiseGain`; every `probeEveryMinutes` (30) without a change, probe one level up.
4. Try one level down when it is unexplored or stale. The lowest level that keeps the output wins: it gives each
   request more speed.

Memory rules come first (`memory.ladder`, `memory.lowGiB`). The level stays between `minLevel` (1) and the server's
slots. `pworker status` shows the table: level, output tokens/s, per-request tokens/s, samples, and the best level, and the last
calibration (`concurrency.calibrate`) with its numbers per level.

Before these rules learn anything, a big workload starts a calibration (`concurrency.calibrate` above): a few minutes at levels 16,
12 and 8 fill the table at once, where the one-level trials would need an hour. Set `scheduler.concurrency.calibrate.enabled: false`
to turn it off.

`pworker gpu-job plan` is a dry run: it prints every step, its effective priority, its need and the rule that would
decide it now. `pworker gpu-job submit|list|show|cancel|decisions` manage the jobs.

### Prompt-cache-aware slot placement (`slotCache`)

A llama.cpp server keeps, per slot, the KV cache of the last prompt that slot processed. A request whose prompt starts like that
prompt skips the shared part. When the server picks slots itself, requests of different prompt families land on any idle slot and
evict one another. With `slotCache`, the proxy places every chat request of the upstream on a slot itself. Every client of the server
goes through the proxy, so the proxy's own record of each slot is reliable. The code is `lib/slot-cache.mjs`.

- **The slot view.** Per slot: whether a request of the proxy runs there, and the prompt it processed last. The server's `/slots`
  is polled every `pollMs` to check the view. A slot that runs a task the proxy did not send is marked foreign and is not chosen
  while that lasts; its record is dropped. A slot whose cache is empty loses its record.
- **The prefix of a request.** The prompt text (each chat message's role and text, in order) is cut into blocks of `blockChars`.
  Block i is named by a hash of everything up to its end, so two prompts share their first k blocks exactly when their first k
  hashes are equal. The request's family is the hash of its first `familyChars` characters, or of the client header
  `x-pworker-prefix` when the client sends one.
- **Placement.** When the limiter may start a request, the placer looks at the queued requests it could start instead of the head.
  These are requests of the head's base priority and, with fair sharing, of the head's purpose, so priorities and purposes keep
  their order. The pair of request and idle slot with the longest shared prefix goes first (at least `minMatchBlocks` blocks).
  - A request that has waited more than `maxBypassMs` is never passed over again.
  - Without a match, the head takes a slot by the families' shares: each family's share of the slots follows its demand (requests
    running and queued). The slot taken is, in order: an empty slot; a slot of a family holding more than its share; a slot of a
    family with no demand now; then the least recently used idle slot.
  - The request carries `id_slot` of an idle slot and `cache_prompt: true`, so it never waits behind another request inside the
    server. When the view has no idle slot, the request goes without `id_slot`.
- **Measures.** From each answer's `timings` (`prompt_n`, `cache_n`, `prompt_ms`), kept for `windowMinutes` per prefix family and
  purpose, split by placed and not placed:
  - the cache-hit share (`cache_n` over all prompt tokens);
  - the mean prompt time.

  They appear in `pworker status` under the upstream, and as `prompt_n`, `cache_n`, `prompt_ms`, `slot` and `prefix_family` in the
  request log.

| Key of `providers.<name>.slotCache` | Meaning (default) |
| --- | --- |
| `enabled` | Placement on (false: only the measures) |
| `slots` | The server's slots (learned from `/slots`) |
| `pollMs` | How often `/slots` is read (2000) |
| `blockChars` | Characters of a prefix block (256) |
| `maxChars` | Characters of a prompt that are hashed (131072) |
| `familyChars` | Characters that name a family (1024) |
| `minMatchBlocks` | Shared blocks that count as a cache match (2) |
| `maxBypassMs` | The longest a request may be passed over for better matches (15000) |
| `candidates` | Queued requests looked at per start (64) |
| `windowMinutes` | The window of the measures (30) |

An upstream with `serverStats: true` gets the measures with placement off. `POST /v1/control/slot-cache {"upstream": "qwen",
"enabled": true}` switches placement at runtime, and `GET /v1/control/slot-cache` returns the slot view and the measures.

### Job kinds and workflows

A job kind is a Markdown file (`<kindsDir>/<kind>.md`) with these sections, each holding JSON:

- `## parameters`: typed parameters (`name`, `path`, `int`, `number`, `text`, `enum:a|b`; values are shell-quoted
  in the command);
- `## command`;
- `## inputs`;
- `## resources`: `mode`, `memGiB`, `progress`, `progressFile`, `stallTimeoutMs` or `stallMinutes`, `launcher`,
  `cwd`, `env`; numbers may be parameters;
- `## outputs`;
- `## checks`.

A workflow is a Markdown file with `## parameters` and `## step <name>` sections. Each step is
`{kind, params}` or a `{decision: {rule, values}}`. Adding a kind means adding a file.

## Implementation status

The executor is deterministic and does not plan agentic loops while running. Compiling a text request makes an LLM call on the `good` tier; without an available provider, compilation cannot run, while model-free `.json` tasks can run offline.

Remote catalogs: `pworker models --provider openference` or `pworker models --all`. The latter reports per-provider failures and exits nonzero if any catalog failed.

Task templates use only `${name}` placeholders. Bare `$reference` text and `$x` math notation remain literal. Placeholders are variable lookups, never JavaScript expressions. Batching requires exactly one placeholder at the very end. The old `$name` interpolation syntax is no longer supported.

Task results include `responses`, generic model-response metadata: shared response ID, tier, served route, provider-reported model, usage, batch size, cache status, truncation and duration. A combined response has the same ID on each member task; deduplicate by ID before summing usage. These are response records, not an upstream-attempt counter; transport retries remain visible in `pworker stats`.

## Mixed model and local phases

Local phases use `tier: null` and explicit JavaScript statements in `code`. The `codeFile` field is rejected. Import workspace libraries directly in the phase:

```js
const { transform } = await import("./lib/transform.mjs");
this.pair = { source: this.input, candidate: transform(this.raw) };
this.next("review");
```

Relative `.js`/`.mjs` imports resolve from the task working directory; a library's imports resolve from that library. Static dependencies and dynamic imports execute in the same isolated VM context. Node builtins, packages, URLs and paths escaping the workspace (including symlinks) are refused. Each phase gets a fresh module context. Imported source is limited by `maxModuleBytes` (2 MB total) and `maxModules` (64) as well as ordinary sandbox time/memory limits.

Shared execution policy belongs in configuration under `taskExecution.request`; genuine per-phase exceptions may use `phase.request`. `taskExecution.sandbox` can configure the sandbox limits for trusted local scripts. Sandbox processes are reused: a process that ran a program to its end runs the next program (code, `validate` or `normalize` of any phase) in a fresh V8 context, so a phase does not pay for starting Node each time; a process that timed out, crashed, or kept running after its result is killed, never reused, and an idle one ends after 30 seconds. `taskExecution.sandbox.reuse: false` gives every program a process of its own; use it when programs of different owners share a worker (node:vm is not a security boundary, so a program that escaped its context could see the programs run after it in the same process). No completion token limit is sent when neither configuration nor the phase sets one. Cache defaults to `use`.

Phase code can split a task into children with `this.fork(items, "startPhase", {joinAt: "joinPhase", with})`: one child per item, running the phases of the same map from `startPhase` with its own state (the item's fields, `with`, `childIndex`), batched with every other task of the worker; the task then continues at `joinPhase` with `this.children = [{ok, value} | {ok: false, error}]` in item order. A child's failure never fails its parent. `taskExecution.fork = {maxChildren, maxDepth}` (defaults 1000 and 1) limits children per fork and nesting. Workflow jobs save forks and children under the row and resume a row at its last fork: [fan-out and join](docs/workflows.md#fan-out-and-join-subtasks).

One explicit `flush` can execute **batched model phase → individual local phase → batched model phase → individual finish**. Compatible model phases collect ready tasks; each local phase runs independently on its own state. A nonbatchable later model phase executes individually. Tests in `test/multiphase-batching.test.mjs` inject a fake client and assert two model calls for ten four-phase tasks, preserving ten independent local traces. Staggered model responses may produce more than one batch in a later phase; batching never merges task state.


## Markdown task declarations

Markdown (`.md` or `.markdown`) is an alternative source format for the same validated phase map. It does not execute while loading. Use `## phaseName`, subheadings `### tier`, `### batch`, `### next` with a single value below each, and fenced sections `### template`, `### code`, optionally `### question` (text after the data), `### request` (JSON for rare per-phase overrides), `### validate` (js: the check of each answer), `### normalize` (js: the comparable form of an answer), single-value `### onInvalid`, `### minFill`, `### maxWaitMs` and `### calibrate` (JSON: the batch-size calibration; see [Validating answers and calibrating the batch size](#validating-answers-and-calibrating-the-batch-size)) and `### host` (JSON `{op, args}`: an allow-listed host operation, see the control plane). An optional single `# Title` precedes the phases; text between the title and the first phase is a description for people and is ignored. Other text, unknown fields, duplicate phases/fields and unclosed fences are rejected.

````markdown
# Transform and finish

## begin

### tier

small

### batch

true

### next

finish

### template

```text
Transform each input. Keep "quotes" and $references literal.
${input}
```

### code

```javascript
this.transformed = result;
```

## finish

### tier

null

### code

```javascript
const { normalize } = await import("./lib/normalize.mjs");
this.end(normalize(this.transformed));
```
````

Fences may use backticks or tildes; use a longer fence when its content includes shorter fences. Template blocks use `text` (or no language), code uses `js`/`javascript`, and request uses `json`. Contents are preserved verbatim with LF line endings; the one newline separating content from the closing fence is structural. A blank content line before that fence represents a trailing newline. In particular, a batched template ends at `${input}`, without a trailing content newline. No string escapes or interpolation are applied by the Markdown parser.

`pworker queue ./task.md --input first --cwd ./project` and `pworker flush` have the same behavior as JSON tasks. `parseTaskSource(source, '.md')`, `formatMarkdownTask(task)` and `loadTask(file)` expose the same support in JavaScript.


Batch request IDs are deterministic SHA-256 hashes of the instruction prefix and canonical input, with an occurrence suffix for duplicate inputs. Requests are sorted by these wire IDs, so changing execution IDs, submission order or object key order does not invalidate an otherwise identical batch cache entry. Internal execution IDs remain unique and independent. Different batch membership, prompts, model selections or inference settings still produce different cache keys. Earlier UUID-based batch entries require their original envelopes for replay; they are not silently rewritten.

`pworker run` and `pworker flush` accept `--purpose TAG` to attribute request metrics to a caller-supplied purpose. The tag is preserved for detached execution and defaults to `pworker:cli`.
