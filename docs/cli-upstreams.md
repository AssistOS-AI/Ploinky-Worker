# Command-line client upstreams and pools

Ploinky Workers can use an AI command-line client that is installed and logged in on the machine as an upstream, without
agency: the chat messages become one prompt, the client runs once with every tool it allows switched off, and its text
answer comes back as an OpenAI chat completion. A pool spreads requests over several upstreams as parallel lanes and
keeps each member honest with health rules and known-answer canaries. Both are ordinary upstreams: `/u/<name>` serves
the OpenAI chat endpoint, a tier entry may name them, and every request goes through the same queue, limits, retries,
request log, cache and usage accounting as an HTTP provider.

Code: `lib/cli-upstream.mjs`, `lib/pool.mjs`. Tests (fake clients, no real client is run): `test/cli-pool.test.mjs`.

## A cli upstream

| Field | Meaning |
| --- | --- |
| `kind` | `"cli"` |
| `adapter` | `copilot`, `opencode`, `devin`, or `command` (any program; see below) |
| `command` | The program; default `copilot`, `opencode2`, `devin` |
| `model` | The model the client runs. A request that names another model (a client written for another server) gets this one |
| `models` | `{alias: model}`: one upstream per model, named `<provider>-<alias>`, each with its own queue and limits |
| `perModel` | `{alias: {limits, timeoutMs, ...}}`: fields of one expanded upstream |
| `workdir` | The folder the client runs in; default `<pworker home>/cli-work`. Devin refuses folders it does not trust |
| `timeoutMs` | The duration cap of one call (default 300000); a cut call is a 504 and kills the client's process group |
| `limits` | As for any provider; default `maxConcurrent: 2` |
| `retry` | Default `{max: 2, max5xx: 1, baseMs: 2000, maxWaitMs: 120000}` |
| `promptSuffix` | A line added to every prompt; default: answer from the text only, use no tools. `""` adds nothing |
| `extraArgs` | More arguments for the client, e.g. `["--auto-tier", "balance"]` for copilot |
| `price` | `{inputPerM, cachedPerM, outputPerM}` USD, for clients that report tokens but no cost (devin) |
| `creditUsd` | USD per reported credit (copilot's AI credits); without it only the credits are recorded |
| `retryAfterMs` | The wait given with a rate-limit refusal that names none (default 60000) |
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
| `command` | `command` with `args` | up to the program | none |

Notes from the setup of 2026-12-08:

- copilot accepts only `--model auto` on the owner's account (named models answer "not available"); `--auto-tier balance`
  and `intelligence` both routed the tests to `mai-code-2-flash`. Each call costs about 0.033 AI credits for a short
  prompt (its own instructions are about 3,300 tokens) and counts one premium request.
- opencode2 run with no tool at all stalls until it is killed (`Transport` error). The adapter therefore leaves `execute`,
  its confined JavaScript runtime (no imports, no filesystem, no network; it can only call the other tools, which are
  all denied). `--standalone` runs a private server for the call, because the background service would not see the
  call's configuration. Free models answer at no cost; their providers may log prompts.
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

## A pool

A pool is one name for several upstreams. Each member is still addressable alone.

| Field | Meaning |
| --- | --- |
| `kind` | `"pool"` |
| `members` | `[{upstream, lanes?, model?, quality?: {kind: score}, enabled?}]` or upstream names |
| `lanes` | Calibration: `{start: 1, max: 8, upAfter: 4}` |
| `bars` | `{kind: minimum quality}`: a member serves a task kind only when its `quality[kind]` (else `quality.default`, else 0) reaches the bar |
| `answerFormats` | `{kind: regex}`: an answer that does not match breaks the format of its kind (a `(?m)` or `(?i)` prefix sets flags) |
| `agreeKeys` | `{kind: regex}`: what two answers must share to agree (the matches joined; default the whole answer, spaces and case ignored) |
| `health` | `{maxErrors: 3, maxFormatFailures: 3, cooldownMs: 600000, rateLimitCooldownMs: 300000, authCooldownMs: 21600000, probeEveryMs: 60000, maxCooldownMs: 21600000}` |
| `canaries` | `{file, every: 20, window: 10, minSamples: 5, minAccuracy: 0.6, probe: 3}` |
| `maxTries` | Members tried for one request (default 3) |
| `onSplit` | `error` (default: 409 `agreement_split`) or `first` |

What the pool does with each request:

1. **Task kind.** The header `x-pworker-task-kind` names it (`default` without one). Only enabled members at or above
   the kind's bar are candidates.
2. **Lanes.** Among the candidates, the member with the largest free share of its lanes goes first. A member runs at
   most `lanes` requests at once (its queue's `maxConcurrent`). Lanes start at `lanes.start` and double after
   `upAfter` answers per lane in a row while the member was full, up to the member's `lanes` or `lanes.max`. A rate
   limit or a timeout halves them, and the halved value becomes the member's ceiling: it stops growing there.
3. **Attempt.** The request goes to the member through the normal forwarder (its queue, log and accounting), without
   the member's own retries, so a failure moves to another member at once (up to `maxTries`).
4. **Health.** A rate limit disables the member for its Retry-After, at least `rateLimitCooldownMs`; `maxErrors`
   failures in a row (5xx, timeouts) or `maxFormatFailures` answers in a row that break the kind's `answerFormats`
   disable it for its cool-down; a client that is not logged in is disabled for `authCooldownMs`.
5. **Canaries.** After every `every` answers a member gave, it gets one canary in the background: a line of the canary
   file (`{kind, messages, expect: {match?, noMatch?}}`, regexes) of the same task kind, whose right answer is known.
   Canaries are never delivered to a client. When the share of passed canaries over the last `window` canaries of a
   kind falls under `minAccuracy` (with at least `minSamples`), the member is disabled for drift.
6. **Re-enable.** Every `probeEveryMs`, a disabled member past its cool-down gets `probe` canaries (one short health
   prompt when there is no canary file). It comes back at one lane when it passes at least `minAccuracy` of them;
   otherwise its cool-down doubles, up to `maxCooldownMs`.
7. **Agreement.** The header `x-pworker-agree: 2` sends the request to two members at once; the answer is delivered
   only when both share the kind's `agreeKeys`. On a split a third member decides by majority. `x-pworker-agree: 3`
   asks three at once and takes the majority. No majority: 409 `agreement_split` (or the first answer with `onSplit: first`).

Answers carry `x-pworker-pool` and `x-pworker-pool-member` (and `x-pworker-agreement`, e.g. `2/3`). `GET /health` shows
each pool's members: enabled or the reason it is not, lanes, ceiling, running, served, failed, rate limits, quality,
and canary accuracy per kind. The state (lanes, ceilings, disabled members, canary windows) is kept in
`<dataDir>/pool-<name>.json`, so a restart keeps what was learned.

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
