# A run's outcome derives from owner-emitted attempt evidence, and an infra failure is retried on the same model only when that evidence proves the replay safe

Delegate retries an attempt that failed on provider or network trouble, on the same model, only when the attempt's recorded evidence proves that running it again cannot repeat a side effect. Nothing is assumed safe: the alternative, retrying whatever looks transient, could run a write or a shell command twice.

## Rules

- Only the explicitly read-only tools are safe to replay. Any other tool call, any stop other than Pi's own retry verdict, or any gap in the event stream keeps the failure.
- Pi's `auto_retry_start` event is the only verdict Pi gives that a provider error is transient, so it is the only one delegate trusts.
- For a blocked tool call Pi emits `tool_execution_end` but skips `tool_result`, so the worker marks the end event itself for the coordinator to match the denial to the call.
- Only the latest assistant reply decides the stop reason and the provider error: Pi may retry after a transient error and then answer.
- A final answer wins over trouble that comes after it, such as a stop or a stray process holding the pipes open.
- Delegate's own stops (limits, cancellation) are never classed `infra`, whatever the provider said before them. The failure class says nothing about side effects.
- Rejected: moving a round-2 (rebuttal) run to another pool model when its model is rate-limited. Round 2 asks each worker to keep, revise or retract its own answer, so it reuses that run's model and the failure is reported as that run's.

## Consequences

- A rebuttal failure keeps the round-1 answer.
- A worker killed after answering still returns its answer as a success.
