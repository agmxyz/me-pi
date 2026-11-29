# `attach` is the user's own interactive session on a task, from a terminal, held under the run lock and followed by a recheck

`attach` opens the session of a task's last run with `pi --session <id>` interactively for the user, in the task's checkout, on the caller's terminal, and waits until they leave it. It belongs to the user at a terminal of their own. It takes no caller because it is not the chief's and outlasts whoever is chief, and it is refused without a terminal, which nothing a model runs has. While it is open the task is ATTACHED and holds the task's run lock, so neither its own wrapper nor another task's run can start or judge that checkout, and no round starts. When Pi exits, `detach` returns the task to its prior state and rechecks its checkout, so what the user changed is found by the same recheck as any other change.

## Rules

### Opening

- `attach`: what a model runs has no terminal, so attach is refused before anything is looked at or recorded.
- `attach`: the system's own open is `pi --session <id>` in the checkout, on this process's terminal, returning Pi's exit status.
- `openSession` uses `pi --session`, not `--session-id`: when the session is not there Pi says so and exits, and makes no new one.
- `attach` is accepted only on a task one of whose runs started Pi (`Task.opened`, `noSession`): if no run of the task started Pi, there is no session to open.
- `attach` is refused when the checkout cannot be read, is gone or is no longer a checkout (a removed worktree included), so Pi is never left to offer the session somewhere else.
- `attach`: where there is no chief state, nothing is created.
- A session is opened only in a checkout where no run is writing and no other session is open (`free` in `applyEvent`).
- `attach` holds no lease, so it reconciles only the tasks its own refusals depend on: this task and the tasks recorded in the same checkout. What became of any other task's run is the chief's to record.
- `attach` / `free`: a run beside it in the same checkout must be explained before the checkout is free; other tasks' runs are left; the attaching task's own lost run is recorded too, and then attach is allowed.

### While attached

- `attach` takes the task's run lock, which a wrapper takes, and holds it over the session.
- `attach` / `wrap`: while attached the lock is held; a wrapper, which takes it without waiting, starts nothing.
- `attach`: while the session is open the task is ATTACHED, and nothing starts or changes on it.
- `free`: while the user has a session open in a checkout, no other task's run starts or is judged there.
- `attacherOf`: while the attach is alive nothing changes, whoever looks; when the attach is gone but Pi, in its process group, is not, the session may still be open.
- `attacherOf`: a pid given out again is not the attach.

### Detaching

- The detach is recorded whoever is chief by now, and only for the session this process opened (matching holder pid and start time).
- `attach`: a detach somebody else recorded while the session was open is not claimed by this command.
- `attacherOf` / `detached`: when nothing of it is left, the task is detached, to the prior state.
- `detached`: afterwards the task is as it was, with what was found recorded under it, and takes what its state takes again.
- `detached` / `changed`: a checkout changed during the session is the user's to answer for, like any checkout a recheck found changed; nothing is accepted or started. Attached again and left as the user was shown it, it is found no second time.
- `detached`: a branch switched, a tree changed, and a checkout removed under the session are found the same way.
- `reconcile`: every command on the task reconciles first, and the recheck is made then too.

## Consequences

- An attach that was killed is detached by reconcile once no process of its group is left. Until then the task stays ATTACHED.
- A user's hand edits during an attach are surfaced for an answer rather than accepted silently.
