# Virtual models (pools) and routes

A pool is one name for an ordered list of engines (upstreams; see [engines and lanes](cli-upstreams.md)). A client
picks a pool by the `model` field of an ordinary OpenAI request, so the pool acts as a **virtual model**: the same call,
`"model": "judge"` or `"model": "writer"`, is served by that engine chain, whatever upstream the URL names. Each engine
stays addressable alone (`/u/<engine>`).

Code: `lib/pool.mjs`, `lib/core.mjs` (dispatch), `lib/reload.mjs` (hot reload). Tests: `test/cli-pool.test.mjs`,
`test/pool-queue-move.test.mjs`, `test/hot-reload.test.mjs`.

## A pool

| Field | Meaning |
| --- | --- |
| `kind` | `"pool"` |
| `members` | Upstream names in order, or `[{upstream, model?, quality?}]` |
| `tiers` | Instead of `members`: `[{mode, members}, ...]`. The first tier shares the work by its own mode (e.g. `spread`: the next request goes to the member with the most free lanes, so all work in parallel); a later tier serves only when every member of the tiers before it failed or is off |
| `mode` | `spread` (default), `first`, `overflow`, `confirm` or `consensus` |
| `spill` | `first`, `confirm`: a member whose lanes are all busy yields to the next with a free lane (default `true`); `false` keeps the order strictly |
| `spillMembers` | Only the first n members take work because others are busy; later members (late, capped fallbacks) serve only when the first n failed or are off |
| `maxTries` | Engines tried for one request (default 3) |
| `rounds`, `retryPauseMs` | A round in which every member failed is tried again after the pause, up to `rounds` rounds (default 1, 15 s) |
| `waitWhenDownMs` | While every member is off (disabled, paused, out of quota) the request waits up to this long for one to return (default 0) |
| `onAllDown` | `"fail"`: when every member is off or failed after the rounds, the request ends at once with 503 `all_engines_down` (which engines and why) and its job fails (see [jobs](jobs.md)); otherwise the `fallback` chain |
| `fallback` | `[upstream, ...]` tried in order when no member answered; then the upstream the URL named |
| `arbiter` | `consensus`: the engine that decides a split (default: another member) |
| `unit` | `consensus`, `confirm`: `answer` (default), `line` or `item`; or `{kind: unit}` |
| `acceptVerdict` | `confirm`: the verdict that needs confirming (default `ok`) |
| `onSplit`, `splitVerdict` | `consensus` without an arbiter answer: `error` (409, default), `first`, or `mark` (a split item gets the lines of the engine that gave `splitVerdict`) |
| `bars` | `{kind: minimum quality}`: an engine serves a task kind only at or above the bar |
| `taskKind` | The task kind when the request names none (header `x-pworker-task-kind`) |
| `answerFormats`, `agreeKeys` | As in `lanes`, for this pool only |

## Modes

| Mode | What it does |
| --- | --- |
| `spread` | The engine with the largest free share of its lanes answers; a failed attempt moves to another |
| `first` | The engines in their order: the first available one. With `spill`, a busy one yields to the next with a free lane |
| `overflow` | The first engine with a free lane; when all are busy, the one whose queue clears first (requests per lane times its mean answer time) |
| `confirm` | A judge: the first available engine judges; the items it accepts go to the next available engine to confirm; an item is accepted only when both accept. A rejection is final; an item the second does not confirm is named in `x-pworker-split-items` |
| `consensus` | Two engines answer at once; agreeing answers (`agreeKeys`) are delivered, a split goes to the `arbiter`. With `unit: "line"` or `"item"` only the differing lines or items are decided |

When every lane of the spill members is busy, a request goes to the member whose queue clears first, so a fast engine
takes more of the work than a slow one. The mean answer time per engine is shared by all pools.

A request already waiting in a member's queue (not yet sent) moves to another member of its pool:

| When | Where |
| --- | --- |
| Its member is off, over its limits, or held, paused or throttled longer than 2 minutes (e.g. a used-up quota) | The best other usable member, as for a new request |
| Its member is only busy, and its lanes shrank since the request was queued, or it waited `lanes.move.afterMs` (default 10 s) | Only a member with a free lane that the pool would also use for being busy: the same tier, within `spillMembers`, never with `spill: false` |

The member's queue is offered head first (its priority order). A moved request is taken out of the queue before it starts,
so it never also runs at the member it left. `lanes.move.checkMs` (default 1 s) is how often the queues are checked.

For `unit: "item"`, the agreement key has two groups, (item id)(verdict), e.g. `(?m)^\W*(\d+)\W+VERDICT\W+(ok|wrong)`;
an answer's lines starting with an item id belong to that item.

## Answers and accounting

- Every answer of pworker carries `x-pworker-upstream`: the engine(s) whose answer was used (`a,b` for a confirmed or
  agreed answer). Pool answers also carry `x-pworker-pool`, `x-pworker-pool-member`, `x-pworker-consensus` and, when
  relevant, `x-pworker-split-items`. Clients record the engine with their result so its outputs can be checked later.
- Every confirm or consensus request is logged in `<dataDir>/consensus-YYYY-MM-DD.jsonl`: each engine's answer, time and
  the outcome.
- `pworker status` shows each virtual model's calls per engine over 24 hours (count, mean time, cost), the lanes, and
  the cost per purpose split per engine.

## Example: three virtual models with ordered engines

Strong engine judges and a fast one confirms; writers share two engines; capped paid clients and a last-resort engine
serve only on failure; if everything is down, the request and its job fail at once.

```json
{
  "providers": {
    "judge": { "kind": "pool", "mode": "confirm", "spill": false, "unit": "item", "taskKind": "verdict", "maxTries": 5,
      "members": ["devin-strong", "devin-fast", "copilot", "paid-api", "gemini"],
      "rounds": 3, "retryPauseMs": 30000, "waitWhenDownMs": 120000, "onAllDown": "fail" },
    "writer": { "kind": "pool", "mode": "first", "spillMembers": 2, "maxTries": 5,
      "members": ["devin-fast", "devin-strong", "copilot", "paid-api"],
      "rounds": 3, "retryPauseMs": 30000, "waitWhenDownMs": 120000, "onAllDown": "fail" },
    "fast": { "kind": "pool", "mode": "overflow", "spillMembers": 2,
      "members": ["devin-fast", "devin-strong", "copilot"], "onAllDown": "fail" },
    "copilot": { "kind": "cli", "adapter": "copilot", "model": "some-cheap-model", "dailyMax": 100 },
    "paid-api": { "kind": "cli", "adapter": "vibe", "model": "some-model", "dailyMax": 50 }
  }
}
```

A client then sends `{"model": "judge", "messages": [...]}` to `http://127.0.0.1:18080/v1/chat/completions` (or to any
`/u/<upstream>/...` URL) with the header `x-pworker-task-kind: verdict`.

Tiers: two engines share the judging, ordered fallbacks behind them:

```json
"judge": { "kind": "pool", "maxTries": 6, "onAllDown": "fail",
  "tiers": [ { "mode": "spread", "members": ["devin-strong", "other-strong"] },
             { "mode": "first", "members": ["devin-fast", "copilot", "paid-api", "gemini"] } ] }
```

## A strong judge for hard cases

The regular judge answers every item with a cheap engine. A second virtual model, e.g. `judge-strong`, puts the strongest
engines the accounts allow (paid models, a subscription that is about to end) behind daily caps and an end date, so
expensive judgment is spent only where it changes an outcome. Use it for:

- **items the regular judge still rejects after the repair rounds**, before they are dropped or left as open cases: a
  stronger reader decides whether the item is wrong or the judge was;
- **disputed items**: the rule checks and the judge disagree, or two engines gave different verdicts;
- **spot-checks of the regular judge**: a small random sample of its verdicts (e.g. 2-5%) re-judged, to measure how
  often it errs over time.

It is not for bulk judging: its caps would stop the work. Models too expensive for any use go in the top-level
`neverModels` (e.g. `["fable", "astra", "opus"]`): they are never created as engines, so no pool, route or direct call
can reach them, whatever a provider lists. When its engines are capped, ended or down, the request falls
to the regular engines behind it (or fails with `onAllDown: "fail"`).

```json
"judge-strong": { "kind": "pool", "maxTries": 6, "onAllDown": "fail", "taskKind": "verdict",
  "tiers": [ { "mode": "spread", "members": ["subscription-strong", "plan-strong"] },
             { "mode": "first", "members": ["devin-strong", "devin-fast"] } ] },
"lanes": { "members": {
  "subscription-strong": { "lanes": 2, "until": "2026-12-31", "dailyCap": { "calls": 40 } },
  "plan-strong": { "lanes": 2, "dailyCap": { "usd": 2 } } } }
```

## Routes: a purpose served by a pool

`routes` in the priorities file (else in the configuration) maps purpose patterns (header `x-pworker-purpose`) to a pool,
by name or inline. A request whose purpose matches is served by that pool whatever upstream or model the client named.

```json
"routes": {
  "reviews:*": "judge",
  "drafts:*": { "byKind": { "verdict": "judge", "write": "writer", "precheck": null, "*": "writer" } },
  "_paused:*": "judge"
}
```

`byKind` splits a purpose by task kind; a kind mapped to `null`, or missing with no `"*"`, is not routed (it goes to the
upstream the client named). A key starting with `_` is ignored. The file is read again when it changes.

## Per-request options

- `x-pworker-fallback-to: <upstream or pool>`: the request's own last resort.
- `x-pworker-overflow-ms: <ms>`: go to the fallback when the expected wait in the queue is longer.
- `x-pworker-agree: 2|3`: ask a pool of any mode for that many agreeing engines.
- `x-pworker-task-kind`: the task kind (formats, canaries, bars, routes).
- `x-pworker-job`: the job the request belongs to ([jobs](jobs.md)).

In a task phase the same options are request options: `{"fallback": "...", "overflowMs": 60000, "taskKind": "verdict", "agree": 2}`.

## Changing the configuration of a running proxy

`pworker reload` (or `kill -HUP <pid>` of the proxy) makes the running proxy read its configuration layers again and apply
them in place. Use it for pool members and their order, modes, `spill`, `spillMembers`, tiers, caps, lane targets, rate
pacing, throttling, answer formats, canaries, new or removed providers and pools. A restart (`pworker stop` + `serve`) would
cut the calls in progress (paid again when retried) and lose the state kept in memory.

The new configuration is checked whole first. On any error (a JSON error, a pool member or fallback that is not a provider,
a nested pool, an unknown mode, a regex that does not compile, a canary file that cannot be read, a bad limit, rate or
throttle value), nothing changes: the proxy keeps its configuration and the command prints the errors and exits 1.

| Kept across a reload | |
| --- | --- |
| Requests | Running requests finish where they run; queued ones stay in their queue |
| Queues | The same queue per provider: its start history (rate windows), 429 pause and adaptive factor |
| Lanes | Lanes in use, ceilings, health (disabled engines and cool-downs), canary windows, probe state, counters |
| Accounts | Rate pacing history: sends, holds, the probe after a refusal, the learned rate |
| Jobs | Jobs, tasks, holds and throttles |

| Change | Effect |
| --- | --- |
| Pool order, mode, spill | New requests use the new settings; a request still choosing a member sees them at its next choice |
| Member left a pool | Its requests of that pool still queued move to the pool's other members |
| Provider removed | It takes no new request; pool requests queued at it move to other members; its running requests (and queued direct ones) finish there; then its queue is dropped |
| Provider added | Ready at once; its queue starts from the request log of the last hour, as after a restart |
| Lanes `lanes`, `start` | Lanes in use are clamped to the new maximum and raised to the new floor |
| `rate.perMinute` | A newly configured rate is in force at once; other rate settings change, the history stays |
| `enabled: false` | The engine is switched off; removing it switches back on an engine the configuration had switched off |

Settings read only at start are not applied and are listed as needing a restart: `server.port`, `server.host`,
`dataDir`, `cacheDir`, `auditDir`, `logDir`, `taskHome`, `baseDir`, `audit`, `localLlm`, `neverStartModels`,
`gpuWindow`, `scheduler`, `hostOps`, `priorities` (the file path; the file itself is read again when it changes), and a
provider whose local model server (`start`) or local-llm engine would have to start, stop or restart. The output is a
short summary, also written to the proxy's log:

```
configuration reloaded: 2 changes
  pool judge: members devin-swe2, agy -> agy, devin-swe2
  lanes.members.agy.lanes: 2 -> 4
```

Both `pworker reload` and `pworker stop --drain` call `POST /v1/control/reload` and `POST /v1/control/drain`, which need
the proxy token when one is set and are refused (403) from another machine.

## Stopping without cutting requests

`pworker stop --drain [--timeout S]`: the proxy takes no new request (a client gets 503 `draining` with `retry-after`,
which clients that wait for capacity retry, reaching the next proxy), lets the requests in progress finish for at most S
seconds (default 600), then stops as `pworker stop` does (tasks handed to the next proxy, local models stopped). Model
calls of tasks running inside the proxy are held, not refused, so a task is resumed by the next proxy instead of failing.
Requests still running at the timeout are cut.

