# Slot-placement experiment on the local Qwen (2026-12-07)

This page records what prompt-cache-aware slot placement (`slotCache`, `lib/slot-cache.mjs`) did through the live proxy.

The setup:

- The server: llama.cpp, Qwen `qwen4-35b-a3b`, 16 slots, context 262144 (16384 per slot), host prompt cache `--cache-ram 32768`.
- The live proxy at f9724cc. Placement was switched at runtime (`POST /v1/control/slot-cache`), priority `normal`, answer cache off.
- Other work shared the server: the soplang-nlu training loop (`sop:semantic-*` purposes).
- The script is `test/live/slot-cache-experiment.mjs`. It ran 4 phases: off, on, off, on.
  - Each phase used 6 fresh prompt families that the server had never seen. A family is a system message with instructions and 50
    labeled training rows (`webmeet-dataset/syntax/train`, never `eval/`), about 1,500 prompt tokens.
  - Each phase sent 60 requests, interleaved over the families, at most 12 at a time.

## Results (the experiment's own requests, from the server's timings)

| Phase | Placement | Cache-hit share | Mean prompt time | Requests per minute |
| --- | --- | --- | --- | --- |
| 1 | off | 86.8% | 1693 ms | 41.4 |
| 2 | on | 85.3% | 1432 ms | 58.7 |
| 3 | off | 85.2% | 1344 ms | 63.7 |
| 4 | on | 82.0% | 1329 ms | 40.8 |
| **all off** | | **86.0%** | **1519 ms** | **50.2** |
| **all on** | | **83.7%** | **1381 ms** | **48.2** |

Requests per minute moved between 41 and 64 from phase to phase with the load of the other work, more than between the two modes.

The proxy's own measures over the same 30 minutes, all clients together:

| | Requests | Cache-hit share | Mean prompt time |
| --- | --- | --- | --- |
| Placed by the proxy | 151 | 82% | 1542 ms |
| The server's own choice | 288 | 74% | 2056 ms |

The two rows hold different mixes of work, so they do not compare the modes cleanly.

## What it means

- On this server, placement did not clearly win. The cache-hit share was already about 85% without it. llama.cpp chooses an idle
  slot by prompt similarity itself, and `--cache-ram` restores a prefix that a slot lost. Six families on 16 slots leave little to
  fight over.
- The placement counters show two weaknesses to fix before trying again:
  - 40 placements were "overdue": requests waited more than 15 s in the queue, so most reordering stopped.
  - 27 slots were marked "foreign". These came from the proxy's own requests sent without `id_slot` when the view had no idle slot.
    The server then put them on a slot the view believed idle. They should be recorded as the proxy's own, not as foreign.
- Placement stays off (the default). Its measures stay on for `serverStats` upstreams, so `pworker status` shows the cache-hit share
  per purpose and family. Today these are: `sop:semantic-train-ref` 11%, `sop:semantic-train-judge` near 0%,
  `sop:semantic-train-goal` 74%, `sop:semantic-goal-rules` 91%. The low ones are where shared prefixes, or the batching of phase
  tasks, would help.

Raw results: `local-data/pworker-experiments/slot-cache-run1.json` in the workspace (outside the repository).
