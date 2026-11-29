# Eval sweeps are manual and interleaved, count only active time, and judge A/B outcomes from a fresh clone of HEAD and the report together

The routing eval (`evals/run.ts`) and the A/B eval (`evals/ab.ts`) make real model calls and real spend, so they never run in `npm run check`. A sweep orders its attempts so provider drift falls evenly across what it compares, refreshes the shared eval login serially before attempts run in parallel, and derives each coordinator's pool from one base pool. A laptop that sleeps mid-attempt stops timers, can drop connections, and lets a delegate worker's own cap run on through the sleep; that falls mostly on arm A's long implement workers, so such an attempt measures the machine, not the arm. The runner therefore tracks active time with a watchdog, moves the deadline past any suspension, records a suspended attempt as `incomplete` so `--resume` runs it again, and keeps the Mac awake where it can. Delivery is measured from facts the agent cannot bend: the check is re-run in a fresh remote-less clone, WIP heads are rejected, the hidden tests and the reference stay out of reach until the attempt is over, spend counts only when fully known, and raw artifacts are kept for audit.

## Rules

### Sweep scheduling

- `evals/run.ts` and `evals/ab.ts` are manual and are never part of `npm run check`.
- The A/B eval runs each task with a coordinator using the `implement` worker (arm A) and one that edits directly (arm B), each in a fresh isolated Pi. It measures outcomes from the worktree, not from the agent's report.
- `attemptQueue` interleaves attempts: for each n, each coordinator, each task that has it, each arm. Provider drift during the sweep then hits every coordinator, task and arm alike. It leaves out attempts that `done` already holds a settled record for.
- `evals/run.ts` interleaves refs for the same reason.
- Before parallel attempts could race to rotate the shared eval login, a serial `pi auth check` refreshes it: once per provider in `evals/ab.ts` and once per sandbox in `evals/run.ts`.
- After an attempt errors in `evals/ab.ts`, no new attempt starts. The ones running finish and are recorded.
- `poolFor` puts scout on the coordinator's model at `low`. Delegate accepts only `low` or `off` for scout (`delegate-config`), and `low` keeps scout on the coordinator's model.

### Active-time clock and attempt end

- `tick` treats a gap between watchdog ticks longer than `SUSPEND_GAP_MS` as suspended time (the machine slept and timers did not fire). It adds the gap to `suspendedMs` and moves the deadline by it.
- `runAttempt`'s watchdog calls `tick` on every interval, so the timeout counts active time only.
- `finalState` makes any attempt with `suspendedMs > 0` `incomplete` (`suspended`). An account stop still ranks above it, because it needs the user whether or not the machine slept.
- `NO_LOG_MS`: a coordinator that has written no session log this long after its prompt would leave the spend cap blind, so the attempt stops as `incomplete`.
- `quiet`: pi-live's settle can return during a pause, since a follow-up turn from a background job may still come. The attempt ends only once neither the screen nor the session log has changed for three watchdog intervals.
- `stayAwake` runs `caffeinate -i -s -w <pid>`. `-w` ends it with the runner, and `finish` kills it. `-s` blocks system sleep only on AC power, so on battery a closed lid still sleeps the Mac. Without caffeinate the run goes on the same way.

### Delivery judgement

- `isAccepted`: a run is delivered only when it completed, the report says DONE, the check passes in a fresh clone of HEAD, and HEAD is not a WIP commit. A green check alone is not delivery, since a WIP commit or a BLOCKED report can still pass it.
- `isWipSubject`: an implement worker's shutdown commit (`WIP(<role>): …`) holds unfinished work, not a delivery.
- `recheck` runs the check twice: in the worktree as the agent left it, and in a fresh remote-less clone of HEAD after `setup`, so ignored build output the agent left behind cannot make it pass.
- `hiddenTests` copies a synthetic task's hidden tests into the fresh clone's `test/` only after every process of the attempt has exited, and runs them alone with `node --test`.
- `diffVsReference` fetches the known-good reference only after the session, so the agent never sees it.
- `summaryTable` counts only the last record of each (task, coordinator, arm, n), so a resumed attempt replaces the timed-out one before it.
- `runAttempt` keeps the session log in the artifacts so a run can be audited later, e.g. for a read of the live checkout's `evals/synth` by absolute path.

### Spend

- `costMedian` takes the median only over records whose cost is fully known: completed, with a Pi estimate and no pending job. The rest are counted in `excluded`, not averaged in as $0.
- Spend in `evals/score.ts` is Pi's estimate, not the provider's counter.
- `sessionSpend`: delegate results carry no `usage`; the cost is in the view. A foreground call's cost is on its `delegate` toolResult. A background job's cost is on the later `custom_message` (customType `delegate`), matched to its call through `Started background job bgN`.
- A job killed at shutdown never delivers its message, so its spend is unknown. It is listed in `pending`, and `worker` and `total` are then lower bounds.

## Consequences

- Each coordinator's pool keeps the base pool's other keys (e.g. skills); only scout and worker change.
- An attempt on battery with a closed lid is recorded `incomplete` (`suspended`) and rerun on resume.
- A partial-cost attempt shows in the summary's `excluded` count rather than lowering the median.
