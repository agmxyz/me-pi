# `attach` is the user's own interactive session on a task, from a terminal, held under the run lock and followed by a recheck

`attach` opens the session of a task's last run for the user, in the task's checkout, on the user's own terminal. When Pi exits, the task's checkout is rechecked, so what the user changed is found like any other change.

## Rules

- The session is opened with `pi --session`, not `--session-id`: when the session is missing Pi says so and exits, and makes no new one.
- `attach` holds no lease, so it reconciles only the tasks its own refusals depend on: its own task and the tasks recorded in the same checkout. What became of any other task's run is the chief's to record.
- `attach` holds the task's run lock while the session is open, so no wrapper starts a run there.
