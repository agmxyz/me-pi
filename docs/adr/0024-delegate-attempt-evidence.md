# A run's outcome derives from owner-emitted attempt evidence, and an infra failure is retried on the same model only when that evidence proves the replay safe

Attempt provenance records, per tool call, what is known about its side effects, and records stop facts emitted by the component that owns each stop. Nothing is assumed safe: only explicitly read-only tools are replay-safe, and evidence that is partial, aliased, or uncorrelated leaves the effect `unknown` and the provenance incomplete. `settle` in `delegate-attempt` derives a run's failure and failure class from the exit, the last assistant reply, and delegate's own stops; a provider error classifies the failure only, never its effects, and a final answer wins over later trouble. Delegate retries an attempt that failed on provider or network trouble on the same model, but only when its provenance proves the replay cannot repeat a side effect; retries share the job's limits rather than getting fresh ones. Other outcome rules are fixed because other parts of the system and the coordinator rely on them: which model round 2 uses, when background jobs are refused, and which surface documents defaults.

## Rules

### Same-model infra retry

- `infraRetryable`: retry only when the failure class is `infra`, the last attempt's provenance is complete, every tool effect is `completed` and replay-safe, and the only stop fact is Pi's own `provider-retry-classified`. Any write, Bash call, or other stop keeps the failure.
- `LIMITS.infraRetryDelaysMs`: one same-model retry per delay; retries share the job's limits.
- `AttemptBudget.limitSecs` is the configured limit named in the timeout message; retries keep `hardDeadline`, so time left shrinks.
- `AttemptBudget.limitCostUsd` is the configured cap named in the cost-cap message; retries lower `hardCostCapUsd` by what was spent. Null cost fields mean the cost cap is off: no cost fact or stop.
- On `auto_retry_start`, a budget already spent (hard or wrap-up time, cost, scout tool calls) is retained as a parent stop fact, so the attempt is not replayed.

### Tool effect and stop provenance

- `StopFact` is a small owner-emitted fact; its `cause` is deliberately independent from the exhausted `resource`.
- A correlated parent-owned Bash `tool-failure/completed` fact records a reported ordinary command exit; it never implies replay safety.
- `ToolEffectFact.effect = completed` records the reported tool termination; only explicitly safe reads are replay-safe.
- `tool_execution_update` proves only that a tool reported partial output (`partialResultObserved`), not whether its side effects completed or partially occurred; the effect stays unknown unless its final owner boundary says otherwise.
- `ProviderRetryFact`: Pi's structured `auto_retry_start` is the only available generic transient-provider verdict.
- `TOOL_PROVENANCE_DETAIL_KEY` is stored in `tool_execution_end` result details by the owning worker extension.
- `bashStatuses`: only the canonical `structuredContent.exit_code` authorizes completion; known aliases can veto it, never replace it.
- `bashStatuses` diagnostics keep only short numeric strings as status evidence and never serialize arbitrary metadata.
- `READ_ONLY_TOOLS` (`read`, `grep`, `find`, `ls`, `Skill`): a call, even a failed one, has no side effects.
- `registerWorker`: blocked tool calls are finalized as immediate errors; Pi emits `tool_execution_end` but skips `afterToolCall`/`tool_result`, so the worker annotates that end event so the parent can correlate the denial.

### Failure derivation

- Only the latest assistant reply decides the stop reason and provider error: Pi may retry after a transient error and then answer.
- `settle` reads the child's own last stderr line before appending delegate diagnostics, so appended text never becomes the reported child failure when a worker crashes without a final answer.
- A final answer (`stop` reply with output and no failure) counts as success even if a stop or a stray process holding the output pipes open came after it; what happened afterwards, including the stray pipe holder, is appended to the run's `stderr` for the details only.
- Delegate's own stops (limits, cancellation) and process problems are never classed `infra`, whatever the provider said before them.
- `FailureClass`: `infra` is provider HTTP/transport trouble, `account` is a quota, key or billing limit where retrying cannot help, otherwise `model/task`; it says nothing about effects.

### Run outcomes

- Round 2 (rebuttal) reuses each run's dispatched model; a rate limit there is reported as that run's round-2 failure, not moved to another pool model.
- `background: true` is refused in print and JSON modes whatever `ME_PI_UNATTENDED` says: the refusal follows the mode, not the unattended flag.
- The tool's parameter schema, not the description, owns the general-role default and the output-directory rule.

## Consequences

- A retried job never exceeds the time or cost the original job was given.
- Any gap in the event stream makes the attempt ineligible for same-model replay.
- A worker killed after answering, or whose pipes a stray process held open, still returns its answer as a success.
- A refused background call launches no worker and records no job or call.
- A rebuttal failure keeps the round-1 answer.
