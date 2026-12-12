# `attach` is the user's own interactive session on a task, from a terminal, held under the run lock and followed by a recheck

> **Superseded.** pi-chief no longer has `attach`, `detach` or the `ATTACHED` state ([#461](https://github.com/agmxyz/me-pi/issues/461)): none was used across the logged events. An `attach` or `detach` line in an old `events.jsonl` still replays, records nothing new, and a legacy attach still marks its checkout for cleanup's ignored-file check. For the same replay, `hand-merge-observed` is also accepted in an idle state, as a log may hold one recorded while a task was `ATTACHED`; the script records it only while a run is live or stopping. The replay path serves logs written before this change, and goes when a release states that such logs need migrating. This record is kept as the dated decision.

`attach` opens the session of a task's last run for the user, in the task's checkout, on the user's own terminal. When Pi exits, the task's checkout is rechecked, so what the user changed is found like any other change.

## Rules

- The session is opened with `pi --session`, not `--session-id`: when the session is missing Pi says so and exits, and makes no new one.
- `attach` holds no lease, so it reconciles only the tasks its own refusals depend on: its own task and the tasks recorded in the same checkout. What became of any other task's run is the chief's to record.
- `attach` holds the task's run lock while the session is open, so no wrapper starts a run there.
