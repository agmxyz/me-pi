# A run's outcome derives from owner-emitted attempt evidence, and an infra failure is retried on the same model only when that evidence proves the replay safe

Delegate retries an attempt that failed on provider or network trouble, on the same model, only when the attempt's recorded evidence proves that running it again cannot repeat a side effect. Nothing is assumed safe: the alternative, retrying whatever looks transient, could run a write or a shell command twice.

## Rules

- Only the explicitly read-only tools (`READ_ONLY_TOOLS`) are safe to replay. After any other tool call, any stop other than Pi's own retry verdict, or any gap in the event stream, the failure is reported without a retry.
- Pi's `auto_retry_start` event is the only verdict Pi gives that a provider error is transient, so it is the only one delegate trusts.
- For a blocked tool call Pi emits `tool_execution_end` but skips `tool_result`, so the worker marks the end event itself for the coordinator to match the denial to the call.
- Only the latest assistant reply decides the stop reason and the provider error: Pi may retry after a transient error and then answer.
- A final answer wins over trouble that comes after it, such as a stop or a stray process holding the pipes open.
- Delegate's own stops (limits, cancellation) are never classed `infra`, whatever the provider said before them. The failure class says nothing about side effects.
- Every attempt of a fork starts from one copy of the source session, taken before the call first yields: a retry waits up to a minute, and a `resume` may write to the source meanwhile. Refusing that `resume` was rejected, because users would notice it.
- The copy sits beside the session files but has no `.jsonl` suffix: Pi finds a session by the id in the header of each `.jsonl` file, so a copy with the suffix could be resumed in place of its source. Pi's `--fork` takes it by path.

## Considered options

- **Move a failed run to another pool model**, in round 1 or in the rebuttal round. Rejected: choosing another model after a failure is the coordinator's call, with the user's consent, and a pool is not that consent. Round 2 also asks each worker to keep, revise or retract its own answer, so it must reuse the model that gave it; a rate limit there is reported as the failing run's round-2 failure.

## Consequences

- A rebuttal failure keeps the round-1 answer.
- A worker killed after answering still returns its answer as a success.
