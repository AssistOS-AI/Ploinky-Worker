# Command-line clients as engines, and their lanes

Ploinky Workers can use an AI command-line client that is installed and logged in on the machine as an upstream (an
"engine"), without agency: the chat messages become one prompt, the client runs once with every tool it allows switched
off, and its text answer comes back as an OpenAI chat completion. Each engine runs in lanes (requests at once) with
health rules, known-answer canaries, quota handling and automatic switch-off and return. Engines are ordinary upstreams:
`/u/<name>` serves the OpenAI chat endpoint, and every request goes through the same queue, limits, request log, cache
and usage accounting as an HTTP provider.

Related pages: [virtual models (pools) and routes](virtual-models.md), [jobs](jobs.md).

Code: `lib/cli-upstream.mjs`, `lib/cli-completion.mjs`, `lib/pool.mjs` (lanes). Tests with fake clients (no real client
is run): `test/cli-pool.test.mjs`.

pworker never copies or reads a client's credentials: each client runs as it is logged in.

## A cli upstream

| Field | Meaning |
| --- | --- |
| `kind` | `"cli"` |
| `adapter` | `copilot`, `copilot-completion`, `opencode`, `devin`, `vibe`, `agy`, `acp` (warm Agent Client Protocol processes), or `command` (any program) |
| `command` | The program; default `copilot`, `opencode2`, `devin`, `vibe`, `agy` |
| `model` | The model the client runs. A request that names another model gets this one |
| `models` | `{alias: model}`: one upstream per model, named `<provider>-<alias>`, each with its own queue, lanes and cost lines |
| `perModel` | `{alias: {limits, timeoutMs, price, ...}}`: fields of one expanded upstream |
| `workdir` | The folder the client runs in; default `<pworker home>/cli-work`. Some clients refuse folders they do not trust |
| `timeoutMs` | The cap of one call (default 300000); a cut call is a 504 and its process group is killed |
| `limits` | As for any provider (`maxConcurrent`, rates); default `maxConcurrent: 2`. `fillSlots` (default on for cli): see below |
| `retry` | Default `{max: 2, max5xx: 1, baseMs: 2000, maxWaitMs: 120000}`; use `{max: 0, max5xx: 0}` behind a pool, which moves on itself |
| `promptSuffix` | A line added to every prompt; default: answer from the text only, use no tools. `""` adds nothing |
| `extraArgs` | More arguments for the client |
| `price` | `{inputPerM, cachedPerM, outputPerM}` USD, for clients that report tokens but no cost |
| `creditUsd` | USD per reported credit (Copilot AI credits); without it only the credits are recorded |
| `neverModels` (top level of the configuration, not per upstream) | Regexes (case ignored) of models that may never be called: a listed model that matches is not created, a provider of only such a model is not created, and every cli upstream refuses a request for one (403 `model_forbidden`). For models too expensive to allow by mistake |
| `dailyMax` | At most this many calls per UTC day, then 429 `quota_exhausted` (a paid client kept for rare use) |
| `retryAfterMs` | The wait given with a rate-limit refusal that names none (default 60000) |
| `quotaRetryAfterMs` | The wait after a used-up daily quota (429 `quota_exhausted`; default 3600000) |
| `thinking`, `maxPricePerCall` | Adapter `vibe`: reasoning level (default `low`) and price cap of one call (default 0.5 USD) |
| `server` | Adapter `copilot-completion`: the path of the Copilot language server's `dist/language-server.js` |
| `args`, `env` | Adapter `command`: arguments with `{prompt}`, `{promptFile}`, `{model}` replaced; extra environment |

What the client does, and what pworker answers:

| The client | pworker answers |
| --- | --- |
| prints an answer | 200, `finish_reason: "stop"`; `usage` and cost when reported; `x_cli` with seconds, credits, tool calls |
| reports a rate limit | 429 with `retry-after`; the engine pauses |
| reports a used-up daily quota | 429 `quota_exhausted` with a long `retry-after` (`quotaRetryAfterMs`); the engine is switched off until then |
| says the account's plan lacks the model | 403 `cli_plan`; the engine is switched off for the auth cool-down |
| is not logged in | 401 `cli_not_logged_in` |
| fails, or prints nothing | 502 `cli_failed` with the end of its error text |
| is cut by `timeoutMs` | 504 |

A streamed request gets the whole answer as one event, then `[DONE]`. Sampling fields (`temperature`, `max_tokens`) are
not passed to the clients; they do not offer them.

## The adapters

| Adapter | Command line | No tools | Usage |
| --- | --- | --- | --- |
| `copilot` (GitHub Copilot CLI) | `copilot -p <prompt> --model <m> --silent --stream off --usage-output-file <f>` | `--available-tools=` (empty), `--no-custom-instructions`, `--disable-builtin-mcps`, `--no-ask-user`; never `--allow-all*` | tokens and AI credits from the usage file; premium requests |
| `copilot-completion` (Copilot code completion) | the official language server over stdio, kept running between calls | no chat, no tools: the messages become one document; the answer is the completed last line | none (completion does not count premium requests) |
| `opencode` (OpenCode 2.0) | `opencode2 run --standalone -m <provider/model> --format json <prompt>` | the configuration denies every tool that reads, writes, runs or fetches | tokens and cost from `step_finish` events |
| `devin` | `devin --model <m> --permission-mode normal --export <f> -p --prompt-file <f>` | normal mode approves only read-only tools; the prompt asks for none; tool calls counted | tokens from the export, priced with `price`; the session is removed |
| `vibe` (Mistral Vibe CLI) | `vibe -p --prompt-file <f> --model <m> --max-turns 1 --max-price <cap> --enabled-tools none ...` | no tools, one turn | tokens and cost from `export.json` |
| `agy` (Google's agent CLI) | `agy -p <prompt> --model <m> --mode plan --sandbox --output-format json --print-timeout <s>` | plan mode, sandboxed, no permission auto-approval: a tool request is refused; extra turns counted | tokens from the JSON result; the conversation is removed |
| `acp` (any agent CLI with an Agent Client Protocol server: presets `devin`, `copilot`) | warm processes: `devin acp --model M --process-model in-process` or `copilot --acp --model M --available-tools= --disable-builtin-mcps --no-custom-instructions` | no file system or terminal offered; every permission request refused; Devin sessions in "ask" mode with permission mode normal | tokens from the prompt result; the session is deleted after the answer |
| `command` | `command` with `args` | up to the program | none |

A single argument is limited to 120,000 characters (Linux allows 128 KiB); a longer prompt is refused with 413 by the
adapters that pass the prompt as an argument. `devin`, `vibe` and `command` (`{promptFile}`) read it from a file.

Example:

```json
{
  "providers": {
    "copilot": { "kind": "cli", "adapter": "copilot", "model": "some-cheap-model", "dailyMax": 100, "limits": { "maxConcurrent": 4 }, "retry": { "max": 0, "max5xx": 0 } },
    "completion": { "kind": "cli", "adapter": "copilot-completion", "server": "/opt/copilot-language-server/dist/language-server.js", "timeoutMs": 60000 },
    "devin": { "kind": "cli", "adapter": "devin", "workdir": "/path/to/a/trusted/folder", "timeoutMs": 420000, "retry": { "max": 0, "max5xx": 0 },
      "models": { "fast": "a-fast-model", "strong": "a-strong-model" }, "limits": { "maxConcurrent": 4 } },
    "gemini": { "kind": "cli", "adapter": "agy", "model": "a-gemini-model", "timeoutMs": 420000, "limits": { "maxConcurrent": 4 } },
    "local-tool": { "kind": "cli", "adapter": "command", "command": "/usr/local/bin/my-llm", "args": ["--file", "{promptFile}", "--model", "{model}"], "model": "m1" }
  }
}
```

`curl http://127.0.0.1:18080/u/devin-fast/v1/chat/completions -d '{"model":"x","messages":[...]}'` runs the client once.

### Warm agents: the `acp` adapter

Starting an agent CLI per call costs its start, login check and setup each time. With `adapter: "acp"` pworker keeps the
agent running as an Agent Client Protocol server (JSON-RPC over stdio) and sends each request to a free process:

- **One request per process at a time, a new session per request.** The session is created for the request
  (`session/new`), so answers never share context, and deleted (or closed) after the answer.
- **Processes:** at most `limits.maxConcurrent`; `warm: n` starts n at once (otherwise on demand; with `models`, n for each model, none for the family entry); a process is replaced
  after a crash, after a request that passed `timeoutMs` (it is killed), and after `maxRequests` (200) requests. They end
  with the proxy.
- **Safety:** the client offers no file system and no terminal and refuses every permission request; stdin is pworker's,
  so nothing reaches a terminal; the agent's own login and configuration are used as they are, never read or changed. The
  session must report the model asked for (when the agent reports it), else the request fails.
- **Presets:** `devin` (`DEVIN_PERMISSION_MODE=normal`, sessions switched to the `ask` mode) and `copilot` (no tools, no
  built-in MCP servers, no custom instructions; its "Info: Disabled tools" message is dropped from the answer). Any other
  agent: `command`, `args` (with `{model}`), `env`, `sessionMode`, `ignoreChunk` (a regex of message chunks to drop).
- **Usage:** tokens as the agent reports them in the prompt result; Copilot's premium requests are not reported over ACP
  (use the `copilot` adapter's usage file to measure them).

```json
{
  "providers": {
    "devin-warm": { "kind": "cli", "adapter": "acp", "preset": "devin", "workdir": "/path/to/a/trusted/folder", "warm": 4, "limits": { "maxConcurrent": 4 },
      "timeoutMs": 420000, "retry": { "max": 0, "max5xx": 0 }, "models": { "strong": "a-strong-model", "fast": "a-fast-model" } },
    "copilot-warm": { "kind": "cli", "adapter": "acp", "preset": "copilot", "model": "some-model", "warm": 2, "limits": { "maxConcurrent": 2 } }
  }
}
```

#### Sessions left on disk

Agents save every session on disk. pworker deletes each session it creates: `devin -p` sessions with `devin rm --force
<id>`, `agy` conversations with `agy conversations clean`, ACP sessions with `session/delete` when the agent offers it
(Devin does). ACP session ids are recorded in `<home>/data/acp-sessions/<engine>.json` until the agent confirms the
deletion, so the sessions of a killed or crashed process are deleted by the next one. Only sessions pworker created are
touched. Copilot offers no session deletion (`session/close` only, and no CLI command), so its saved sessions grow;
`pworker status` shows the size of each agent's sessions and logs on disk.

#### Reused sessions

By default each request gets a new session. With `sessions: {reuse: true}` a request whose fixed part (its system or
developer messages, at least `minPrefixChars`, 1000) is the same as an earlier one's goes to a process that keeps a
session primed with it: the first request sends the fixed part once, with a note that every list is independent and must
be answered only from the instructions and its own content; later requests send only their items ("Next list ..."). One
session per process (so per lane); a process whose kept session has another fixed part ends it first.

| `sessions` field | Meaning |
| --- | --- |
| `reuse` | `true` to reuse (default `false`) |
| `maxTurns` | Answers per session (default 20), then a fresh session is primed |
| `maxContextTokens` | A turn whose input reached this (default 70000) ends the session after its answer |
| `primeNote`, `nextNote` | The texts that open a session's first list and every later one |

The session is not compacted: a summary of earlier lists would carry them into later answers; it is ended and primed
again instead. A failed turn ends its session. Clients mark the fixed part by sending it as a system message.

### Adding an adapter

An adapter is an entry of `ADAPTERS` in `lib/cli-upstream.mjs` with three parts:

- `command`: the default program.
- `build({up, model, prompt, dir})` returns `{args, env?, cwd?}`. `dir` is a scratch folder of the call (removed after it);
  write the prompt there when the client reads a file. Switch every tool off with the client's own flags, never pass an
  auto-approve flag, and refuse a prompt longer than `MAX_ARG` when it goes as one argument.
- `parse({stdout, stderr, code, dir, up})` returns `{text, usage?: {in, cached, out}, usd?, credits?, toolCalls?, cleanup?}`, or
  `{error: {kind, message}}`. `classify(text)` turns an error text into `rate_limit`, `plan`, `auth` or `failed`; a used-up
  daily quota is recognised from it. `cleanup: [command, args]` runs after the call (e.g. removing a saved session).

Add the name to the `adapter` comment and table, and a test in `test/cli-pool.test.mjs` with the client's real output
format (build: no auto-approve, no tools; parse: answer, tokens, error kind).

## Lanes

A lane is one request an engine may run at a time. The lane registry (`lanes` in the configuration, one per server)
keeps the state of every engine that a pool or route uses, shared by all of them.

| Field of `lanes` | Meaning |
| --- | --- |
| `start`, `max`, `upAfter` | Lanes start at `start` (default 1), double after `upAfter` (4) answers per lane in a row while the engine was full, up to the engine's `lanes` or `max` (8) |
| `members` | `{upstream: {lanes?, start?, quality?: {kind: score}, enabled?, throttle?, until?, dailyCap?}}`; `enabled: false` keeps an engine off until the configuration changes; `throttle`, `until`, `dailyCap`: see below |
| `health` | `{maxErrors: 3, maxFormatFailures: 3, cooldownMs: 600000, rateLimitCooldownMs: 300000, authCooldownMs: 21600000, probeEveryMs: 60000, maxCooldownMs: 21600000}` |
| `canaries` | `{file, files?: {kind: file}, every: 20, window: 10, minSamples: 5, minAccuracy: 0.6, probe: 3}` |
| `answerFormats` | `{kind: regex}`: an answer that does not match breaks the format of its task kind (`(?m)`, `(?i)` prefixes set flags) |
| `agreeKeys` | `{kind: regex}`: what two answers must share to agree (default: the whole answer, spaces and case ignored) |

What happens to each engine:

1. **Parallelism.** An engine runs at most `lanes` requests at once. A rate limit or a timeout halves them and sets a
   ceiling there. Give 3-4 lanes to a chat client; check its terms for parallel use.
2. **fillSlots.** The priorities file can keep slots of an upstream free for higher priorities (rule P5). On command-line
   engines (few lanes, long calls) this would leave a lane idle while work waits, so `limits.fillSlots` is on by default
   for kind `cli`: every lane serves the queue, which still starts the highest priority first. Set it on an HTTP upstream
   to get the same.
3. **Attempt.** A pool sends a request to an engine without the engine's own retries, so a failure moves on at once.
4. **Health.** A rate limit pauses the engine for its `retry-after` (at least `rateLimitCooldownMs`); a used-up quota
   switches it off for `quotaRetryAfterMs`; a plan or login refusal for `authCooldownMs`; `maxErrors` failures in a row or
   `maxFormatFailures` answers in a row that break the kind's `answerFormats` for `cooldownMs`. A paused or off engine is
   skipped by every pool.
5. **Throttling** (engines with `throttle` in `lanes.members`). Some services refuse with "rate limit" or "quota used up"
   for a short while and recover quickly. For such an engine a refusal is throttling, not a reason to switch it off: the
   same request is asked again on the same engine after growing pauses with jitter (`backoffMs`, default 30 s, 1, 2, 5,
   10 min, `jitter` 25%; a refusal that names its reset time, such as "your limit will reset in 4 seconds", is believed
   instead), the engine loses one lane per event and gets one back after every `restoreAfter` (5) answers in a
   row, up to its configured lanes. Only when it is still refused after `budgetMs` (15 min) is it switched off for
   `cooldownMs` (10 min) and the request moves to the next engine. A throttled engine is never "down" for fail-fast.
   Each event is kept with its time, status, text and the lanes it had (`throttle_events`, the last `keepEvents`), and
   `pworker status` shows "THROTTLED since HH:MM, retry at HH:MM" and the last events, to learn the real limit.
   `on` lists the refusals treated so: `rate_limit`, `quota`, and `plan` (a plan refusal that is known to be spurious).
   Give such an engine short `retryAfterMs` and `quotaRetryAfterMs` (e.g. 30000) so its queue is not paused for an hour.
6. **Rate pacing** (engines with `rate` in `lanes.members`). When a provider limits the request rate (Devin: "Reached
   request rate limit ... reset in N seconds"), fewer lanes do not help; fewer requests a minute do. The requests of all
   engines with the same `rate.account` are spaced evenly at the account's rate, whatever lane they come from; the lanes
   stay fixed. The rate is learned: a refusal sets it to `below` (0.85) times the requests a minute sent before it (over the last minute, or the last 10
   minutes when the refusal's reset is two minutes or more away: a longer window; only once the server has sent for a
   whole window, and at most halving the rate per refusal; a configured `perMinute` is the start after every restart)
   (at least `min`, 2) and holds the account until the reset the refusal names; after `raiseAfterMs` (10 min) without a
   refusal it rises by `raise` (10%), up to `max` (120). `perMinute` gives a starting rate; without it the account runs
   unpaced until its first refusal. An engine with `rate` loses no lanes on throttle events (the lane lowering above is
   only for engines without pacing), and its provider queue has no adaptive 429 factor (`limits.adaptive` is off for it,
   so neither a 429 nor a factor restored from the logs after a restart lowers its concurrency). The learned rates are kept in the lane state and shown in `pworker status`
   ("paced 40/min (account devin-free, 37 in the last minute)"), with each engine's items per request (from the
   `x-pworker-batch-size` header that batched requests carry): the rate counts requests, so each should carry a list.

   ```json
   "devin-swe2": { "lanes": 8, "rate": { "account": "devin-free" }, "throttle": { "on": ["rate_limit"] } },
   "devin-flash": { "lanes": 8, "rate": { "account": "devin-free" }, "throttle": { "on": ["rate_limit"] } }
   ```
7. **Spending limits.** `until` (an ISO time, or a date: the end of that UTC day) is when a paid period ends: after it
   no pool uses the engine, with no configuration change. `dailyCap: {calls?, usd?, credits?}` limits what pools spend on
   it per UTC day: answers, provider-reported dollars, plan credits (Copilot's AI credits). At the cap the engine is
   skipped like a paused one until the next UTC day; the day's spending is kept in the lane state across restarts.
   `pworker status` shows "NOT USED: daily cap of N calls reached" or "its period ended", and the day's spending. Both
   bind pool traffic only, not a direct `/u/<engine>` call (an upstream's own `dailyMax` caps every call to it).

   ```json
   "lanes": { "members": {
     "copilot-strong": { "lanes": 2, "until": "2026-12-31", "dailyCap": { "calls": 150 } },
     "devin-strong": { "lanes": 2, "dailyCap": { "calls": 200, "usd": 10 } } } }
   ```
8. **Canaries.** After every `every` answers, an engine gets one canary in the background: a line of the canary file
   (`{kind, messages, expect: {match?, noMatch?}}`) whose right answer is known. Canaries are never delivered to a
   client. When the share passed over the last `window` canaries falls under `minAccuracy`, the engine is switched off.
9. **Return.** Every `probeEveryMs`, an engine past its cool-down gets `probe` canaries (or one short health prompt). It
   comes back at one lane when it passes; otherwise its cool-down doubles, up to `maxCooldownMs`. An engine the
   configuration no longer disables starts enabled after a restart.

The state is kept in `<dataDir>/lanes.json`, so a restart keeps what was learned. `pworker status` shows every engine:
on, or why it is off and until when; lanes, busy, served, failed, rate limits, timeouts, canary accuracy per kind.

Example:

```json
{
  "lanes": {
    "start": 4, "max": 4,
    "members": { "devin-fast": { "lanes": 4, "throttle": { "on": ["rate_limit", "quota", "plan"], "backoffMs": [30000, 60000, 120000, 300000, 600000], "budgetMs": 900000 } },
                 "devin-strong": { "lanes": 4, "throttle": true }, "copilot": { "lanes": 2 }, "gemini": { "lanes": 4 } },
    "canaries": { "file": "/path/to/canaries-verdict.jsonl", "every": 20 },
    "answerFormats": { "verdict": "(?m)^\\W*\\d+\\W+VERDICT\\W+(ok|wrong)" },
    "agreeKeys": { "verdict": "(?m)^\\W*(\\d+)\\W+VERDICT\\W+(ok|wrong)" }
  }
}
```
