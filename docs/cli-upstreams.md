# Command-line client upstreams and pools

Ploinky Workers can use an AI command-line client that is installed and logged in on the machine as an upstream, without
agency: the chat messages become one prompt, the client runs once with every tool it allows switched off, and its text
answer comes back as an OpenAI chat completion. A pool spreads requests over several upstreams as parallel lanes (or asks two at once
and lets a third decide a split), keeps each engine honest with health rules and known-answer canaries, and a route
sends a purpose to a pool whatever upstream its client named. Both are ordinary upstreams: `/u/<name>` serves
the OpenAI chat endpoint, a tier entry may name them, and every request goes through the same queue, limits, retries,
request log, cache and usage accounting as an HTTP provider.

Code: `lib/cli-upstream.mjs`, `lib/pool.mjs`. Tests (fake clients, no real client is run): `test/cli-pool.test.mjs`.

## A cli upstream

| Field | Meaning |
| --- | --- |
| `kind` | `"cli"` |
| `adapter` | `copilot`, `opencode`, `devin`, `vibe`, `agy`, or `command` (any program; see below) |
| `command` | The program; default `copilot`, `opencode2`, `devin`, `vibe`, `agy` |
| `model` | The model the client runs. A request that names another model (a client written for another server) gets this one |
| `models` | `{alias: model}`: one upstream per model, named `<provider>-<alias>`, each with its own queue and limits |
| `perModel` | `{alias: {limits, timeoutMs, ...}}`: fields of one expanded upstream |
| `workdir` | The folder the client runs in; default `<pworker home>/cli-work`. Devin refuses folders it does not trust |
| `timeoutMs` | The duration cap of one call (default 300000); a cut call is a 504 and kills the client's process group |
| `limits` | As for any provider; default `maxConcurrent: 2` |
| `retry` | Default `{max: 2, max5xx: 1, baseMs: 2000, maxWaitMs: 120000}` |
| `promptSuffix` | A line added to every prompt; default: answer from the text only, use no tools. `""` adds nothing |
| `extraArgs` | More arguments for the client, e.g. `["--auto-tier", "balance"]` for copilot |
| `price` | `{inputPerM, cachedPerM, outputPerM}` USD, for clients that report tokens but no cost (devin; vibe for models it has no price for) |
| `thinking`, `maxPricePerCall` | Adapter `vibe`: the reasoning level (default `low`) and the price cap of one call (default 0.5 USD) |
| `creditUsd` | USD per reported credit (copilot's AI credits); without it only the credits are recorded |
| `retryAfterMs` | The wait given with a rate-limit refusal that names none (default 60000) |
| `quotaRetryAfterMs` | The wait after a used-up daily quota ("daily usage quota has been exhausted", answered as 429 `quota_exhausted`; default 3600000) |
| `args`, `env` | Adapter `command`: the arguments, with `{prompt}`, `{promptFile}` and `{model}` replaced; extra environment |

Answers and errors:

| The client | pworker answers |
| --- | --- |
| prints an answer | 200, `finish_reason: "stop"`; `usage` with the tokens and `cost` when the client reports them; `x_cli` with seconds, credits, tool calls |
| reports a rate limit or quota | 429 with `retry-after`: the upstream pauses, the request is retried or falls back |
| is not logged in | 401 `cli_not_logged_in` |
| fails, or prints nothing | 502 `cli_failed` with the end of its error text |
| is cut by `timeoutMs` | 504 |

A streamed request gets the whole answer as one event, then `[DONE]`. `max_tokens`, `temperature` and other sampling
fields are not passed to the clients; the clients do not offer them.

### The adapters

| Adapter | Command line | No tools | Usage |
| --- | --- | --- | --- |
| `copilot` (GitHub Copilot CLI) | `copilot -p <prompt> --model <m> --silent --stream off --usage-output-file <f>` | `--available-tools=` (an empty tool list), `--no-custom-instructions`, `--disable-builtin-mcps`, `--no-ask-user`; never `--allow-all*` or `--yolo` | tokens and AI credits from the usage file; `x-credit-cost` |
| `opencode` (OpenCode 2.0 preview) | `opencode2 run --standalone -m <provider/model> --format json <prompt>` | the configuration (`OPENCODE_CONFIG_CONTENT`) denies every tool that reads, writes, runs or fetches; never `--auto` | tokens and cost from the `step_finish` events |
| `devin` | `devin --model <m> --permission-mode normal --export <f> -p --prompt-file <f>` | normal mode approves only read-only tools; the prompt asks for none; tool calls are counted | tokens from the export, priced with `price`; the session is removed after the call |
| `vibe` (Mistral Vibe CLI; DeepSeek models) | `vibe -p --prompt-file <f> --model <m> --thinking low --max-turns 1 --max-price <cap> --output text --output-dir <d> --trust` | `--enabled-tools none`, one turn | tokens and cost from `export.json`; `price` when it reports 0 |
| `agy` (Google's agent CLI; Gemini models) | `agy -p <prompt> --model <m> --mode plan --sandbox --output-format json --print-timeout <s>` | plan mode, sandboxed terminal, no `--dangerously-skip-permissions`: a tool request is refused; extra turns are counted as tool calls | tokens from the JSON result; the saved conversation is removed after the call |
| `command` | `command` with `args` | up to the program | none |

Notes from the setup of 2026-12-08:

- copilot accepts only `--model auto` on the owner's account (named models answer "not available"); `--auto-tier balance`
  and `intelligence` both routed the tests to `mai-code-2-flash`. Each call costs about 0.033 AI credits for a short
  prompt (its own instructions are about 3,300 tokens) and counts one premium request.
- opencode2 run with no tool at all stalls until it is killed (`Transport` error). The adapter therefore leaves `execute`,
  its confined JavaScript runtime (no imports, no filesystem, no network; it can only call the other tools, which are
  all denied). `--standalone` runs a private server for the call, because the background service would not see the
  call's configuration. Free models answer at no cost; their providers may log prompts.
- devin lists its models with `devin models` (58 families on 2026-12-08, each with its price): `swe-2-flash-medium`
  ($0.10 / $0.01 cached / $0.50 per million tokens in, cached, out), `swe-2-medium` (the full SWE-2: $0.50 / $0.05 /
  $2.50), `swe-2-1-medium` ($2 / $0.20 / $10), `gpt-6-luna-none` ($0.10 / $0.01 / $0.50), and Claude, GPT, Gemini,
  DeepSeek, Kimi and GLM models. One upstream per model with `models`, each with its own `price` in `perModel`.
- vibe reports cost 0 for `deepseek-v4-1-flash-1017` (no price in its catalog), so the adapter prices the tokens with `price`.
  Its own instructions are about 7,000 tokens per call (half of them cached).
- A single argument is limited to 120,000 characters (Linux allows 128 KiB); a longer prompt is refused with 413 for
  copilot and opencode. Devin reads the prompt from a file.

Example (`~/.pworker/config.json`):

```json
{
  "providers": {
    "opencode": { "kind": "cli", "adapter": "opencode", "models": { "deepseek-flash": "opencode/deepseek-v4.1-flash-free" }, "limits": { "maxConcurrent": 4 } },
    "copilot": { "kind": "cli", "adapter": "copilot", "model": "auto", "extraArgs": ["--auto-tier", "balance"], "limits": { "maxConcurrent": 4 } },
    "devin": { "kind": "cli", "adapter": "devin", "model": "swe-2-flash-medium", "workdir": "/path/to/a/trusted/folder", "price": { "inputPerM": 0.10, "cachedPerM": 0.01, "outputPerM": 0.50 } }
  }
}
```

`curl http://127.0.0.1:18080/u/opencode-deepseek-flash/v1/chat/completions -d '{"model":"x","messages":[...]}'`
then runs `opencode2` once with that model.

## Lanes

A lane is one request an engine may run at a time. The lane registry (`config.lanes`, one per server) keeps the state of
every upstream that a pool or a route uses, shared by all of them: if `copilot` is a member of two pools, both see the
same lanes, health and canaries.

| Field of `lanes` | Meaning |
| --- | --- |
| `start`, `max`, `upAfter` | Calibration: lanes start at `start` (default 1), double after `upAfter` (4) answers per lane in a row while the engine was full, up to the engine's own `lanes` or `max` (8) |
| `members` | `{upstream: {lanes?, start?, quality?: {kind: score}, enabled?}}`: per engine; `enabled: false` keeps it off until the configuration changes |
| `health` | `{maxErrors: 3, maxFormatFailures: 3, cooldownMs: 600000, rateLimitCooldownMs: 300000, authCooldownMs: 21600000, probeEveryMs: 60000, maxCooldownMs: 21600000}` |
| `canaries` | `{file, files?: {kind: file}, every: 20, window: 10, minSamples: 5, minAccuracy: 0.6, probe: 3}` |
| `answerFormats` | `{kind: regex}`: an answer that does not match breaks the format of its kind (a `(?m)` or `(?i)` prefix sets flags) |
| `agreeKeys` | `{kind: regex}`: what two answers must share to agree (default: the whole answer, spaces and case ignored) |
| `timers` | `false` turns the background re-enable timer off (tests) |

What happens to each engine:

1. **Lanes.** An engine runs at most `lanes` requests at once (its queue's `maxConcurrent`). A rate limit or a timeout
   halves them, and the halved value becomes its ceiling: it stops growing there.
2. **Attempt.** A pool sends a request to an engine through the normal forwarder (its queue, log and cost accounting),
   without the engine's own retries, so a failure moves to another engine at once.
3. **Health.** A rate limit disables the engine for its Retry-After, at least `rateLimitCooldownMs`; `maxErrors` failures
   in a row (5xx, timeouts) or `maxFormatFailures` answers in a row that break the kind's `answerFormats` disable it for
   its cool-down; a client that is not logged in is disabled for `authCooldownMs`.
4. **Canaries.** After every `every` answers an engine gave, it gets one canary in the background: a line of the canary
   file (`{kind, messages, expect: {match?, noMatch?}}`, regexes) of the same task kind, whose right answer is known.
   Canaries are never delivered to a client. When the share of passed canaries over the last `window` canaries of a
   kind falls under `minAccuracy` (with at least `minSamples`), the engine is disabled for drift.
5. **Re-enable.** Every `probeEveryMs`, a disabled engine past its cool-down gets `probe` canaries (one short health prompt
   when there is no canary file). It comes back at one lane when it passes at least `minAccuracy` of them; otherwise its
   cool-down doubles, up to `maxCooldownMs`.

The state (lanes, ceilings, disabled engines, canary windows) is kept in `<dataDir>/lanes.json`, so a restart keeps what
was learned. `GET /health` (`lanes`) and `pworker status` show every engine: on or the reason it is off and until when,
lanes, busy, served, failed, rate limits, timeouts, canary accuracy per kind.

## A pool

A pool is one name for several engines. Each engine is still addressable alone (`/u/<engine>`).

| Field | Meaning |
| --- | --- |
| `kind` | `"pool"` |
| `members` | `[{upstream, model?, quality?}]` or upstream names |
| `mode` | `spread` (default), `first`, `overflow`, `confirm` or `consensus` |
| `arbiter` | consensus: the engine that decides a split (default: another member) |
| `unit` | consensus: `answer` (default), `line`, or `item`; or `{kind: unit}` |
| `fallback` | `[upstream, ...]` tried in order when no member answered; the request goes there unchanged |
| `bars` | `{kind: minimum quality}`: an engine serves a task kind only when its quality for the kind reaches the bar |
| `taskKind` | The task kind when the request names none (header `x-pworker-task-kind`) |
| `answerFormats`, `agreeKeys` | As in `lanes`, for this pool only |
| `maxTries` | Engines tried for one request (default 3) |
| `onSplit` | consensus without an arbiter answer: `error` (409 `agreement_split`, default) or `first` |
| `spill` | `first` and `confirm`: a member whose lanes are all busy yields to the next one with a free lane (default `true`; `false` keeps the order strictly) |
| `spillMembers` | Only the first n members take spilled or overflow work; later ones (capped late fallbacks) serve only when those failed or are off |
| `rounds`, `retryPauseMs` | A round in which every member failed is tried again after the pause, up to `rounds` rounds (default 1, 15 s) |
| `waitWhenDownMs` | While every member is off (disabled, paused by a rate limit, out of quota) the request waits up to this long for one to come back, instead of going to the fallback at once (default 0) |

The modes:

| Mode | What it does |
| --- | --- |
| `spread` | The engine with the largest free share of its lanes answers; a failed attempt moves to another |
| `first` | The engines in their order: the first enabled one (an ordered chain, e.g. a writer with a cheaper second) |
| `confirm` | A judge: the first available engine judges; the items it accepts go to the next available engine to confirm; an item is accepted only when both accept (`acceptVerdict`, default `ok`; unit item). A rejected or unanswered item is not accepted (header `x-pworker-split-items`); a failed engine moves to the next one in the list |
| `overflow` | The engines in their order, the first with a free lane: a main engine, the next ones take only what it cannot; all busy: the least loaded |
| `consensus` | Two engines answer the same request at once. When their answers agree (`agreeKeys`), that answer is delivered; otherwise the `arbiter` answers too and decides. With `unit: "line"` the arbiter decides only the lines that differ. With `unit: "item"` the agreement key has two groups, (item id)(verdict), e.g. `(?m)^\W*(\d+)\W+GOAL\W+(ok|wrong)`: the arbiter decides only the items whose verdicts differ, and the delivered answer has, per item, the lines (those starting with the item id) of an engine whose verdict won |

Every consensus request is recorded in `<dataDir>/consensus-YYYY-MM-DD.jsonl`: time, pool, purpose, job, task kind,
a hash of the prompt, each engine's answer (cut at 4,000 characters) and time, the arbiter's, and the outcome
(`agree`, `arbiter`, `arbiter-lines`, `arbiter-items` with the engine chosen per item, `split`, `single`, `unavailable`).
Answers carry `x-pworker-pool`, `x-pworker-pool-member` and `x-pworker-upstream` (the engines whose answer was used) and
`x-pworker-consensus`. Every answer of pworker, pool or not, carries `x-pworker-upstream`: the upstream that answered, so a
client can record which engine wrote or judged (after a fallback it names the fallback).
The header `x-pworker-agree: 2|3` asks a pool of any mode for that many agreeing engines.

## Virtual models

A request whose `model` names a pool is served by that pool, whatever upstream its URL named (`/u/qwen`, or the generic
`/v1/chat/completions`); that upstream is the last resort. So a client chooses its engine chain by model name, e.g.
`sg-judge`, `sg-writer`, with the same OpenAI call. `pworker status` shows each virtual model's calls per engine, mean time,
failures and cost over 24 hours. Every answer carries `x-pworker-upstream`: the engine(s) whose answer was used.

For a judge with no arbiter, `"unit": "item", "onSplit": "mark", "splitVerdict": "wrong"`: items both engines agree on keep
that verdict; a split item gets the lines of the engine that answered "wrong" (it is never accepted), and the header
`x-pworker-split-items` lists the split items.

The adapter `copilot-completion` (`lib/cli-completion.mjs`) reaches GitHub Copilot's code completion through its official
language server (`server`: the path of `dist/language-server.js`, signed in by the owner; no premium requests): the
messages become one document and the answer is the last line as completed. The client frames its task as a document.
`dailyMax` caps a client's calls per UTC day (then 429 `quota_exhausted`), for a paid client kept for rare use.

## Routes: a purpose served by its engines

`routes` in the priorities file (else `routes` in the configuration) maps purpose patterns to a pool: the name of a
pool upstream, or an inline pool.

```json
"routes": {
  "sop:semantic-judge*": {"mode": "consensus", "members": ["copilot", "devin-flash"], "arbiter": "deepseek-vibe", "unit": "item", "taskKind": "goal-judge"},
  "sop:datagen*": "writers"
}
```

A route may split by task kind (header `x-pworker-task-kind`), for a purpose whose calls are of several kinds:
`{"byKind": {"goal-judge": "judge", "goal-write": "writer", "precheck": null, "*": "writer"}}`. A kind with no entry and no
`"*"`, or with `null`, is not routed: it goes to the upstream the client named.

A request whose purpose matches is served by that pool whatever upstream or tier the client named, so the clients keep
the same OpenAI call. When the pool cannot answer (every engine off or failing), the request goes to the pool's
`fallback`, and finally to the upstream the client named: for a routed purpose the local Qwen becomes the fallback, not
the default. A key starting with `_` is ignored (a route kept but switched off). The file is read again when it changes.

Accounting: the request log has one record per engine call, with the purpose, so `pworker status` shows the cost per
purpose of the last 24 hours (USD and Copilot credits) split per engine, and the lanes.

## Example: judge lanes

```json
{
  "providers": {
    "copilot": {"kind": "cli", "adapter": "copilot", "model": "auto", "extraArgs": ["--auto-tier", "balance"], "retry": {"max": 0, "max5xx": 0}, "timeoutMs": 420000},
    "devin": {"kind": "cli", "adapter": "devin", "workdir": "/home/salboaie/work/sopworlds", "retry": {"max": 0, "max5xx": 0}, "timeoutMs": 420000,
      "models": {"flash": "swe-2-flash-medium", "swe2": "swe-2-medium"},
      "perModel": {"flash": {"price": {"inputPerM": 0.1, "cachedPerM": 0.01, "outputPerM": 0.5}},
                   "swe2": {"price": {"inputPerM": 0.5, "cachedPerM": 0.05, "outputPerM": 2.5}}}},
    "deepseek-vibe": {"kind": "cli", "adapter": "vibe", "model": "deepseek-v4-1-flash-1017", "thinking": "low", "maxPricePerCall": 0.5,
      "price": {"inputPerM": 0.3, "cachedPerM": 0.01, "outputPerM": 1.2}},
    "judge": {"kind": "pool", "mode": "consensus", "members": ["copilot", "devin-flash"], "arbiter": "deepseek-vibe", "unit": "item", "taskKind": "goal-judge", "fallback": ["qwen"]},
    "judge-swe2": {"kind": "pool", "mode": "consensus", "members": ["copilot", "devin-flash"], "arbiter": "devin-swe2", "unit": "item", "taskKind": "goal-judge"},
    "fast": {"kind": "pool", "members": ["copilot", "devin-flash"]}
  },
  "lanes": {
    "start": 4, "max": 8,
    "members": {"copilot": {"lanes": 8}, "devin-flash": {"lanes": 8}, "devin-swe2": {"lanes": 4}, "deepseek-vibe": {"lanes": 6}},
    "canaries": {"file": "<data>/canaries-goal-judge.jsonl", "every": 20},
    "answerFormats": {"goal-judge": "(?m)^\\W*\\d+\\W+GOAL\\W+(ok|wrong)"},
    "agreeKeys": {"goal-judge": "(?m)^\\W*(\\d+)\\W+GOAL\\W+(ok|wrong)"}
  }
}
```

`devin-swe2` (Devin's full SWE-2 model, about five times the price of the Flash model) has its own lanes and cost lines;
`judge-swe2` uses it as the arbiter instead of DeepSeek. Free models (`opencode`, OpenRouter) can be one more pool or
member with `"enabled": false` in `lanes.members` until wanted; the health rules switch them off when they time out.

## Fallback and overflow per request or phase

A request may name its own last resort: `x-pworker-fallback-to: <upstream or pool>`. It is used when the request's own
chain has nothing left and its upstream fails (unreachable, 5xx after its retries, a 429 the caller does not wait for),
and at once when the upstream is held by the control plane (a GPU window): the request does not wait for the hold to
end. `x-pworker-overflow-ms: <ms>` also sends it there when the expected wait in the upstream's queue is longer: the
rate-limit wait, or, when every slot is busy, (queued + 1) / slots x the mean latency of its recent answers. Without
these headers nothing changes.

In a phase, the same options are request options:

```markdown
### request

{"temperature": 0, "fallback": "free-pool", "overflowMs": 60000, "taskKind": "goal-judge", "agree": 2}
```

`fallback` and `overflowMs` set the two headers; `taskKind` and `agree` set `x-pworker-task-kind` and `x-pworker-agree`
(they matter when the phase's tier, or its fallback, is a pool). A tier may also name a pool directly:
`"judge-free": [{"upstream": "free-pool", "model": "free-pool"}]`.

## Jobs that finish by themselves

`pworker job run --purpose P [--name N] [--priority C] [--cwd DIR] [--out FILE[,FILE]] -- COMMAND [ARGS...]` registers a job
and starts the command (no shell) detached, under a small runner process. The command gets `SOP_LLM_JOB` and `PWORKER_JOB`
(the job id), so its model requests count on the job and wait while it is paused; its output goes to
`<home>/control/data/<id>/command.log`. The runner finishes the job with the exit code (0 completed, else failed) and stops the
command when the job is cancelled.

`pworker job wait ID [ID ...] | --all [--timeout SECONDS]` blocks, without printing, until the jobs ended (`--all`: every job
running when it was called), then prints per job its state, rows, requests, the engines that served it with their errors,
cost and credits, its outputs and log. Exit code 0 all completed, 1 a job failed or was cancelled, 4 timeout, 6 unknown id.
Run it as a background command to be woken exactly when the work ends.
