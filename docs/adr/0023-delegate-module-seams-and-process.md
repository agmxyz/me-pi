# The process module owns the worker's OS process in its own process group, the attempt ledger interprets its events, and the caller owns timing

Delegate splits one worker attempt into two modules. `delegate-process` owns the OS process lifecycle: spawning it in its own process group, writing the prompt to stdin, framing stdout as JSON lines, capturing stderr, killing the group, and handling exit. It does not interpret records. `delegate-attempt` is the attempt ledger: it turns one attempt's Pi event records (tool capture, effect and stop provenance, provider-retry correlation, usage and cost) into a `RunResult`. The caller (`runWorkerAttempt` in `delegate.ts`) owns the process, timers and abort signal, feeds records to the ledger, and asks it to settle the result. Each worker leads its own process group so one SIGKILL stops it and its children. State that must outlive a module reload (live groups, job ids, call history) lives on `globalThis` under `Symbol.for` keys.

## Rules

- `createAttemptLedger` handles records synchronously in arrival order; a hard cost cap reached while handling one calls the attached kill before `record` returns.
- `WorkerProcessOptions.onRecord` is called synchronously in the stdout data handler for each JSON-object line and may call `stop()`.
- `WorkerProcessOptions.exitGraceMs` is passed in by the caller so the caller's `LIMITS` stay the single source of timing.
- `RunResult.requested` keeps the model and thinking the run was started with, because the model id Pi reports may lack the provider.
- `startWorkerProcess` spawns `detached`, so the worker leads its own process group and one SIGKILL stops its children too.
- `liveGroups` is shared by reloaded module instances and kills every live group when the main process exits.
- The exit handler runs inside `process.on("exit")`, so it is synchronous only and writes warnings straight to fd 2.
- On worker exit, leftover children in the group are killed; a process outside the group may still hold the pipes, which `exitGraceMs` bounds.
- `JOB_COUNT_KEY`: background job ids (`bg<n>`) count across `/reload`, so ids never repeat within one Pi process.
- `HISTORY_KEY`: call history is shared by reloaded instances, like the worker groups, so `/reload` keeps it.
- A session shutdown aborts with `SESSION_ENDED`; `/delegate cancel` and the turn's abort count as a cancel.

## Consequences

- The ledger can stop a worker mid-stream on a cost cap without waiting for another event.
- Reloading the extension neither orphans workers nor reuses a background job id.
