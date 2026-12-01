# Workers are read-only, non-nesting, network-off by default, bounded by a wrap-up budget below their hard limits, and configured through a dependency-free environment protocol

Delegated workers run with role-scoped read tools, no `delegate` tool, and a fixed contract prompt. Web tools are opt-in per call because a worker with both local reads and web tools could be steered by untrusted content into sending files out. Each worker has hard time and cost limits enforced by the coordinator, and a lower wrap-up budget enforced inside the worker: past it, tool calls are blocked so the model gives a final answer before a hard limit kills it without one. `delegate-env` names the variables the coordinator sets on a worker and the worker's hooks (`delegate-worker.ts`, `guard.ts`) read, plus `ME_PI_UNATTENDED` and `ME_PI_GUARD`, which a supervisor sets when launching any session; coordinator-only supervisor variables are stripped from worker environments.

## Rules

### Budgets

- `LIMITS` are per-worker and exported so tests can shorten them; the cost cap is checked after each reply.
- `parseBudget`: a malformed `ME_PI_BUDGET` throws, because the worker must not run unbounded.
- `registerWorker`: an output worker's final write into its own directory still goes through past the budget, within the same allowance of ignored blocks.
- Ledger cost check: a final `stop` reply is kept even over the cap. For continuing replies, every spent dimension is retained as a stop fact before hard cost is enforced, because stopping the child may prevent its later `auto_retry_start` event.

### Tools and prompt

- Workers never get the `delegate` tool, so delegation cannot nest; the worker side registers only the wrap-up budget, the secret-path block and search-result filter, and the output-directory write block (`registerWorker`, default export of `delegate.ts`).
- `WEB_TOOLS`: only a call that sets `web: true` gets the network.
- `LOCAL_TOOLS`: `Skill` comes from `extensions/skill.ts` and web tools from pi-web-access; Pi ignores tool names that are not installed.
- `/delegate status` reports missing `Skill` and web tools, since without them workers lose skills or the web.
- `RECOVERY_POINTER` is an absolute path because the global policy that points here is loaded in other repos.
- `SUBAGENT_LINE` exists only for repos whose instructions demand subagents; `scopeWorkerPrompt` drops it when the worker has no context files or skills.
- `scopeWorkerPrompt` mutates `options` in place so the `Skill` tool, which holds the same skills array, serves only the skills the prompt lists.
- The prompt goes on stdin: no argv size limit, and a leading `-` or `@` is not parsed as an option.

### Environment protocol

- `delegate-env.ts` is dependency-free so `guard.ts` can import it without a cycle.
- `isWorkerProcess`: the coordinator always sets `ME_PI_RUN` to `"1"`.
- `isUnattended`: `ME_PI_UNATTENDED=1` means no one watches the session's dialogs, so guard must refuse rather than ask.
- `guardStartsOff`: only `ME_PI_GUARD=off` starts guard off; a delegate worker always starts with guard on, because it inherits its coordinator's environment and that decision was made for the coordinator.
- `COORDINATOR_ONLY_ENV` (`ME_PI_STATUS_LOG`, `ME_PI_SPEND_BUDGET_USD`) is removed in `workerLaunch`: a worker, and the commands it runs, must not log to the supervisor status or count against its budget.
- `coordinatorStatus` is opt-in for an external supervisor that cannot see the coordinator's pane: `ME_PI_STATUS_LOG` gets one line when a coordinator turn ends on a provider error (after Pi's own retries), and `ME_PI_SPEND_BUDGET_USD` warns in the log and UI when estimated session spend (coordinator turns plus workers) passes 80% and then 100%.
- Pi-reported cost is an estimate, not the provider's counter.

## Consequences

- A worker that ignores repeated budget blocks is terminated on the next blocked call.
- A worker cannot reach the network or spawn further workers unless the coordinator's call allows it.
- A supervisor's guard and status settings never leak into worker behaviour.
