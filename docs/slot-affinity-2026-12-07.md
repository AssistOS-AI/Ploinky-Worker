# Slot-affinity experiment on the local Qwen (2026-12-07)

This page records what slot affinity did on the real local model server. Slot affinity means sending the requests of one prompt prefix
to the same few slots (llama.cpp `id_slot`, with `cache_prompt: true`), so the prompt cache of those slots already holds the prefix.

The setup:

- The server: llama.cpp with Qwen `qwen4-35b-a3b`, 16 slots, 16384 tokens of context per slot.
- The requests went through the live pworker proxy (`/u/qwen`) at priority `normal`, with the answer cache off.
- The server was shared with other running work: about 8 of its 16 slots were busy before the run.

The script is `test/live/slot-affinity-experiment.mjs`. It is opt-in and not part of `npm test`.

## The task

- Each prompt is a few-shot prompt: short instructions and 60 labeled messages from the training side of
  `webmeet-dataset/syntax/train` (never `eval/`), then one new message. The stable prefix is about 1,800 tokens; a request is about
  1,900 tokens of prompt and at most 40 tokens of answer.
- 4 rounds. In each round, two fresh prefixes that the server had never seen are built from unused rows, so neither mode starts warm.
  One prefix is sent 16 times without `id_slot` (the server chooses the slot); the other 16 times with pworker's slot picker
  (`createSlotPicker`, 16 slots, spread 4). At most 8 requests run at a time. The order of the two modes alternates between rounds.
- The numbers come from the server's own `timings` of each answer: `cache_n` (prompt tokens reused from the slot's cache),
  `prompt_n` (prompt tokens computed) and `prompt_ms`.

## Results

| Measure | Server chooses | Slot affinity |
| --- | --- | --- |
| Prompt tokens reused from the cache | 38% | 51% |
| Prompt tokens per second (all prompt tokens / prompt time) | 677 | 861 (+27%) |
| Median prompt time of a request | 2.31 s | 1.49 s (−36%) |
| Mean seconds of a request (wall, queueing included) | 7.7 | 9.4 (+21%) |

Per round, the reused share was 37–42% without affinity and 49–53% with it. Requests that got a slot from the picker reused 52–70% of
their prompt. With 8 requests at a time and a spread of 4, about 40% of the requests got a slot; the others let the server choose.

## What it means

- The prompt cache gain is real: affinity reuses a third more of the prompt and prompt processing gets about 27% faster.
- The wall time of a request got worse. The picker only knows this worker's own requests. On a shared server, the slot it names can
  be busy with another client's request, and llama.cpp then queues the request for that slot instead of using a free one. Here that
  cost more than the cache saved, because the answers are short and the prompts are mid-sized.
- So slot affinity stays opt-in (`taskExecution.slotAffinity.<tier>`). It should pay off when pworker is the main user of the server
  and prompts share a long prefix. A further step would be to pick only slots that the server's `/slots` reports idle. This is one
  run on a shared server, so the numbers are noisy.

Raw results: `local-data/pworker-experiments/slot-affinity-run1.json` in the workspace (outside the repository).
