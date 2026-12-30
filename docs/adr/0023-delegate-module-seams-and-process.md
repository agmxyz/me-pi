# The process module owns the worker's OS process in its own process group, the attempt ledger interprets its events, and the caller owns timing

`delegate-process` runs the worker and does not interpret its output; `delegate-attempt`, the attempt ledger, turns one attempt's Pi events into a result; the caller owns the timers and the abort signal, so its limits stay the only source of timing. The ledger handles each event synchronously as it arrives, so it can stop a worker on a cost cap without waiting for the next one.

## Rules

- The worker is spawned `detached`, which makes it the leader of its own process group: one SIGKILL to the group stops the worker and its children.
- `/reload` imports the module again, so state that must outlive a reload (live process groups, background job ids, call history, the spend total) lives on `globalThis` under `Symbol.for` keys.
- Live groups are killed in a `process.on("exit")` handler. That handler can only run synchronous code, so it writes its warnings straight to fd 2.
- A process that left the group can keep the worker's pipes open after the worker exits; the caller's `exitGraceMs` bounds the wait.
- A result keeps the model and thinking level the run was started with, because the model id Pi reports may lack the provider.

## Consequences

- Reloading the extension neither orphans workers nor reuses a background job id.
