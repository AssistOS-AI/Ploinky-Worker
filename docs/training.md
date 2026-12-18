# Running and recovering training jobs with Ploinky Workers

Use `pworker gpu-job` for a training command. The client passes the job to the proxy on the GPU machine. A training command needs no language provider or API request. The trainer implements optimization and model checkpoints.

## Before launch

1. Use the machine's existing trusted `PWORKER_HOME`, proxy and scheduler. Confirm that the configured launcher takes the host GPU lock. Verify the data revision, code, environment, free disk space and retained checkpoints. Keep working files on persistent storage outside the repositories. A directory under `/dev/shm` disappears on reboot.
2. Declare a [job kind](../PWORKER.md#job-kinds-and-workflows) in the training repository. Use `exclusive` when a training run needs the GPU to itself. Give a worst-case working memory estimate, an absolute working directory, a progress expression that matches real work, a stall timeout longer than a validation or save, and checks for the selected output and scores. Specify interpreter paths explicitly. The worker inherits the proxy environment.
3. Inspect the plan. Check the launcher, commands, inputs, priority and resource readings. Commands and logs are visible in status and on disk. Keep secrets out of arguments. Use one launcher per step. Nesting a second copy of the host GPU lock can deadlock.

Example for a repository with an existing training kind. Use the same parameters when submitting.

```sh
pworker status
pworker gpu-job plan --kinds workflows/jobs --kind train --param root="$PWD"
pworker gpu-job submit --kinds workflows/jobs --kind train --param root="$PWD"
pworker gpu-job show "$id"
pworker gpu-job decisions
pworker wait "$id"
```

Use the ID returned by submit. `pworker gpu-job list` finds it after a disconnect. A timeout of the waiting client leaves the job running. Check the recorded PID, log, latest progress time and application checkpoint before resubmitting. `pworker gpu-job cancel "$id"` cancels that job.

## What protects the host

- The scheduler uses the larger of the declared memory and recent peaks. CPU and shared steps admitted on a tick reserve their declared or learned needs against that tick's memory sample. An exclusive step waits for shared GPU jobs. A GPU window holds requests, drains them and uses the configured stop command. Immediately before an exclusive launch, a fresh sample must show available memory at least equal to need plus the configured margin, and disk space at least equal to the configured minimum. Missing readings or insufficient space defer the launch. See `admit.exclusive` in the decision log. The plan is a preview and cannot guarantee later admission.
- The [memory ladder](../PWORKER.md#gpu-scheduler) and progress timeout monitor running jobs. Where the launcher provides a memory cap, a lock, an OOM score adjustment or a watchdog, verify them on the actual machine. A periodic sample cannot prevent every short spike, hardware hang or power loss. The disk threshold is a launch check.
- With `neverStartModels`, the GPU window remembers whether the upstream was healthy before stopping it. It leaves an initially offline upstream offline. An initially healthy upstream is restored through the configured start command. A cancellation during the drain prevents the training process from starting.
- GPU job output and exit records are under the worker home. A step must finish with exit code zero and pass its declared output checks. A JSON check only validates parsing. The training command must check hashes, expected counts and model selection. A stale output file is insufficient evidence.

## Power loss and recovery

After a reboot check the machine, then start the proxy with the same home and inspect its existing jobs. Recovery can requeue a missing process automatically. A live PID with matching process start time is adopted. An exit file is checked when present. Empty or malformed exits cannot establish success. A stalled or failed job needs investigation. The scheduler cannot restore a lost RAM disk or infer a model's next batch.

Make the training step safe to run again. Persist weights, optimizer, schedule, random states, deterministic data position, input hashes and code revision. Write a temporary file in the same directory, flush it, replace the previous complete snapshot atomically and sync the directory. Keep recovery saves distinct from scored validation checkpoints. Verify inputs and restore the last complete state before any update. If the trainer lacks mid-pass resume, document exactly which work must be repeated. Recover lost derived inputs by replaying the pinned sources and checking the original digests. Never create a second GPU job to resolve a monitoring timeout.

The scheduler tests use simulated sensor readings and isolated child processes. Run them with `node --test test/gpu-scheduler.test.mjs test/host-ops-gpu-window.test.mjs`, then run the training repository's non-updating preflight through the actual proxy.
