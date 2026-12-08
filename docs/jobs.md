# Jobs: batches that finish by themselves

A job is a batch of many requests of the same kind that must finish together: a script judging a dataset, a rewrite
queue, a JSONL of prompts. An agent or a person submits the job and waits for the job, with one blocking command; it
never waits on single requests and never polls. Jobs of a few requests need none of this.

Code: `bin/pworker.mjs` (`job` commands), `lib/control.mjs`, `lib/control-routes.mjs`. The proxy must run (`pworker start`).

## Commands

| Command | What it does |
| --- | --- |
| `pworker job submit TASK.md --purpose P --rows ROWS.jsonl [--cwd DIR] [--parallel N]` | Runs a phase map once per row: a workflow job, the usual way for a multi-step process ([workflows](workflows.md)) |
| `pworker job run --purpose P [--name N] [--priority C] [--cwd DIR] [--out FILE[,FILE]] -- COMMAND [ARGS...]` | Starts a script that makes the model calls, as a job (below) |
| `pworker job batch --model M --in REQUESTS.jsonl --out ANSWERS.jsonl --purpose P [--kind K] [--parallel N] [--name N]` | pworker itself sends every request of a JSONL file to virtual model M and writes the answers |
| `pworker job wait ID [ID ...]` or `--all` `[--timeout SECONDS]` | Blocks until the jobs end, then prints a summary |
| `pworker job list`, `show ID`, `pause ID`, `resume ID`, `cancel ID` | Watch and steer |
| `pworker job register --purpose P [--total N]`, `progress ID --done N --failed N`, `finish ID [--failed TEXT]` | For a script that manages its own job |

### job run

The command runs without a shell, detached from the terminal, under a small runner process:

- It gets `PWORKER_JOB` (and `SOP_LLM_JOB`, an older name) set to the job id. Sending that id as the header
  `x-pworker-job` with each model request counts the request on the job: its requests, engines, cost, and its pause.
- Its output goes to `<home>/control/data/<id>/command.log`.
- The runner finishes the job with the exit code: 0 completed, anything else failed.
- When the job is cancelled, or fails because every engine is down, the runner stops the command.

A script can report rows with `pworker job progress ID --done N --failed N --total N` (or `POST /v1/control/jobs/<id>/progress`).

### job batch

Each input line is a chat request body (`messages`, and optionally `max_tokens`, `temperature`, ...); `model` is set to
`--model`. An optional `id` names the item (default: the line number). Each output line is
`{id, ok, status, upstream, content, split_items, error}`.

- At most `--parallel` items at once (default 8); the virtual model spreads them over its engines.
- An item that gets a 5xx, a 429 or a dropped connection is asked again up to 3 times; then it counts as failed.
- Progress (done, failed, total) is the job's progress, shown by `pworker status` and `pworker job list`.
- Run again with the same `--out`, a batch skips the items already answered.
- The job completes when every item was answered, and fails when an item failed or every engine went down.

```sh
pworker job batch --model judge --kind verdict --in items.jsonl --out verdicts.jsonl --purpose reviews:batch1 --parallel 8
```

### job wait

`pworker job wait` prints nothing while it waits (one long poll per minute against the proxy, which survives a proxy
restart). When the jobs end it prints, per job, its state and time, rows done and failed of the total, requests answered
and failed, the engines that served it with their errors, cost and credits, its outputs and log. Exit code: 0 every job
completed, 1 one failed or was cancelled, 4 timeout, 6 unknown id. `--all` waits for every job running when it is called.

Run it as a background command to be woken exactly when the work ends:

```sh
id=$(pworker job run --purpose reviews:batch1 --out results.jsonl -- node judge-all.mjs --in items.jsonl | jq -r .id)
pworker job wait "$id"
```

## Failing fast when every engine is down

With a pool option `onAllDown: "fail"` ([virtual models](virtual-models.md)), a request whose engines are all off
(disabled, paused by a rate limit, out of quota) or all failing after the pool's retry rounds ends at once with 503
`all_engines_down`, naming each engine and why. The job named by its `x-pworker-job` header fails at the same moment with
the reason "all engines down: ...", later requests of that job are refused, a `job run` command is stopped, a
`job batch` stops, and `pworker job wait` returns with exit code 1. Transient errors are covered by the pool's short
retry rounds (`rounds`, `retryPauseMs`) and a short wait for an engine to return (`waitWhenDownMs`, minutes at most).

## In status

`pworker status` lists each job: state, priority, progress (done, failed, total, rows a minute), requests, tokens, cost,
the engines it used, where its requests wait in the queues, and the last error. A paused job's requests wait in the
proxy; a cancelled or failed job's requests are refused.
