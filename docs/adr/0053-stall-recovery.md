# The chief may cancel a stalled run on its own, bounded by one automatic fix round

Extends [ADR 0009](0009-chief-lease-and-user-authority.md). The chief's own `cancel` authority widens from a run doing the wrong task to a live run marked `STALLED`, bounded by one automatic fix round under the existing retry cap.

When a live run makes no progress for its stall time (default 15 minutes, or `--stall <minutes>`), detection alone still stops nothing. On the stall wake, the chief may run `cancel <task>` without asking the user. Before sending `SIGTERM` then `SIGKILL` to the run's process group, `cancel` writes `snapshot.md` into the run's directory with the live process tree, the hung command and its output tail, and the last 50 stream events, and records the stop cause as `stalled`, distinct from `overdue` and `crash`. The task's worktree and commits stay untouched, so no work is lost.

After `cancel`, the task is `FAILED(stalled)` with one failure recorded. The chief starts one automatic fix round whose message quotes the snapshot and requires a timeout on the hung command. If the task stalls a second time in a row, the stop brings it to the existing `FAILURE_CAP` of two consecutive failures: `round` is refused by the script, `status` puts the task under `needs the user`, and the chief asks the user, who types `/chief lift <task>`.

Industry precedent: CircleCI `no_output_timeout`, Jenkins `timeout(activity: true)`, Temporal heartbeat timeout with retry policy, GitLab `retry:when: no_updates_running` (cause-specific retry), and Kubernetes `backoffLimit` then manual intervention; `pytest-timeout` and systemd `WatchdogSec` capture diagnostics before the kill.

## Considered options

- **Always ask the user before cancelling a `STALLED` run.** Rejected: a hung test or server blocks unattended work for hours even though the worktree and commits survive `cancel` and the failure is diagnosed by the pre-kill snapshot.
- **Auto-cancel inside the poll loop without the chief.** Rejected: stopping a run belongs to the chief's judgment on wake, not a background timer, so the chief can verify `status <task>` and compose a targeted fix round from the snapshot.
- **Give stalls their own unlimited or separate retry budget.** Rejected: a task that hangs twice in a row needs human attention, and reusing the existing `FAILURE_CAP` of two keeps one retry boundary for all run failures.

## Consequences

- `OVERDUE` runs without a stall still wait on the user: the chief recommends waiting or `cancel` and does not cancel them on its own.
- Every `cancel` captures `snapshot.md` in the run's directory before signalling, and records `stalled`, `overdue`, or `cancelled` as the stop cause.
- A log with a `stalled` or `overdue` stop cause cannot be replayed by an earlier pi-chief.
