# Batching experiment on the local Qwen (2026-12-07)

This page records what packing several judge-like items into one request did on the real local model server.

The setup:

- The server: llama.cpp with Qwen `qwen4-35b-a3b`, 16 slots and 16384 tokens of context per slot.
- The requests went through the live pworker proxy (`/u/qwen`) at priority `normal`, with the cache off.
- The server was shared with a running training loop, so its load was not constant.

The script is `test/live/batch-experiment.mjs`. It is opt-in and not part of `npm test`.

## The task

- The items are 48 or 64 English messages, drawn at random from the training side of `webmeet-dataset/syntax/train` (never `eval/`).
- The instructions ask for one JSON answer per message: `{"form": ..., "verb": ...}`. `form` is the sentence form of the main
  clause, and `verb` is its main verb.
- The dataset's circuit of each message gives a reference label (its first `syntax.clause` line), so accuracy can be measured.
- Every message was asked alone (size 1), and packed by 4, 8 and 16 with pworker's batch prompt (`lib/item-batch.mjs`). Run 3 packed
  by 16, 32 and 64 with the compact `lines` format.
- Groups of all sizes ran interleaved, at most 4 to 6 requests at a time, so every size saw the same load of the server.
- A subset of the singles was asked twice: the baseline of how stable single answers are.

## Measures

| Measure | Meaning |
| --- | --- |
| items/slot-s | items answered divided by the summed seconds of the requests: what one slot of the server delivers at this size |
| agreement | the share of items whose batched answer has the same `form` and `verb` as the single answer |
| accuracy | the share of items whose answer matches the dataset's label |
| split rate | the share of combined requests whose answer was unusable and was split in halves |

## Results

Run 1: 48 items, at most 4 requests at a time, JSON format. Single answers asked twice agree with themselves 87.5% (16 repeats).

| Size | Requests | items/slot-s | Seconds per request | Prompt tokens per item | Output tokens per item | Split rate | Agreement | Accuracy |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 48 | 0.365 | 2.7 | 209 | 14 | 0 | 1 | 0.542 |
| 4 | 16 | 0.380 | 7.9 | 112 | 19 | 0.125 | 0.688 | 0.542 |
| 8 | 6 | 0.563 | 14.2 | 57 | 14 | 0 | 0.625 | 0.521 |
| 16 | 3 | 0.536 | 29.8 | 40 | 15 | 0 | 0.646 | 0.563 |

Run 2: 64 items, at most 6 requests at a time, JSON format. Single answers agree with themselves 96.9% (32 repeats).

| Size | Requests | items/slot-s | Seconds per request | Prompt tokens per item | Output tokens per item | Split rate | Agreement | Accuracy |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 64 | 0.218 | 4.6 | 207 | 14 | 0 | 1 | 0.719 |
| 4 | 16 | 0.291 | 13.7 | 88 | 19 | 0 | 0.734 | 0.750 |
| 8 | 8 | 0.389 | 20.5 | 55 | 14 | 0 | 0.734 | 0.766 |
| 16 | 4 | 0.433 | 36.9 | 38 | 13 | 0 | 0.781 | 0.797 |

Run 3: 64 items, at most 6 requests at a time, compact `lines` format (one line per id; the answer on each line is still the JSON
object). Single answers agree with themselves 93.8% (16 repeats).

| Size | Requests | items/slot-s | Seconds per request | Prompt tokens per item | Output tokens per item | Split rate | Agreement | Accuracy |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 64 | 0.200 | 5.0 | 206 | 14 | 0 | 1 | 0.578 |
| 16 | 4 | 0.326 | 49.1 | 37 | 14 | 0 | 0.875 | 0.609 |
| 32 | 2 | 0.308 | 103.9 | 28 | 14 | 0 | 0.844 | 0.625 |
| 64 | 1 | 0.290 | 220.9 | 24 | 16 | 0 | 0.719 | 0.563 |

## What it means

- **Throughput.** Batching about doubles what one slot delivers: 0.22 to 0.43 items per slot-second at size 16 in run 2. Each item
  costs fewer prompt tokens, because the instructions are sent once (207 down to 38 prompt tokens per item). Output tokens per item
  barely change, so the gain is mostly prompt processing and per-request overhead.
- **Large batches.** In run 3, throughput per slot peaked at 16 and fell slowly at 32 and 64. A 64-item request takes almost
  4 minutes, during which one slot is busy. Agreement fell at 64 (72%), and accuracy fell below the single answers' (0.56 against
  0.58). No answer was malformed or truncated at any size.
- **Compact lines.** Here each answer is a small JSON object, so the lines format saved no output tokens: 14 per item either way. It
  saves tokens when the answers are shorter than their JSON envelope (a bare verdict, yes or no). Agreement with single answers
  was higher with lines (84 to 88% at 16 and 32), but the runs used different samples and loads.
- **Agreement.** Batched answers often differ from single answers (63 to 78% agreement). Yet single answers asked twice at
  temperature 0 also differ from each other (87.5% and 97% agreement): parallel slots make llama.cpp's answers vary from run to run.
- **Accuracy.** Against the dataset's labels, accuracy did not fall with batching up to 32; in run 2 it rose (0.72 alone, 0.80 at
  size 16).
  The differences are other plausible readings, not worse ones. The samples are small, so this is a direction, not a proof.
- **Consequences for the calibration** (`calibrate` of a batched phase, PWORKER.md):
  - Raw agreement with a 95% tolerance would keep this model at size 1. Agreement is therefore judged relative to the model's own
    stability by default (`relative: true`).
  - When items carry a known answer (`calibrate.expected`), accuracy decides instead of agreement.
  - With `validate` and `compare` naming the verdict field, a judge workflow can let pworker choose sizes of 16 and more where
    accuracy holds.
