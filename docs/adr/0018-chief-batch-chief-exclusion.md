# The chief and `batch-chief` never supervise one repo together

A repo has at most one supervisor at a time (#193). While a `batch-chief` run is unfinished in a repo, or whether one is unfinished cannot be read, no session becomes the repo's chief and no chief run is reserved or started; `preflight` likewise refuses to start a batch while the chief (`skills/chief/chief.ts`) has a task with a live run. Whether a batch run is unfinished is for batch-chief's helper (`unfinishedRun`) to say. An unreadable answer, such as a log the helper does not replay or a pointer to a run that is gone, is never taken to mean there is no run, and unreadable chief state is never taken to mean no live run. Only commands that start runs are refused; commands that read and record still work. Each side checks again after publishing its own claim, so two claims made at the same moment cannot both succeed.

**2026-11-30:** Removed with the skill by #231: `batch-chief` was retired, the chief no longer reads `.batch` or refuses `claim`, `launch`, `round` or `answer` beside a batch run, and `state` no longer reports `batch`. Old batch run directories stay on disk, unread. The rules below are history.

## Rules

### Chief side

- `besideBatch`: the chief and `batch-chief` never supervise one repo together.
- `claim` and `start` refuse with `withBatch`/`besideBatch` while a batch run is unfinished.
- `besideBatch`: what reads and records is not refused; the chief still sees its tasks.
- `besideBatch`: a batch run that cannot be read is not taken as finished, and `state` still shows the chief's own.
- `besideBatch`: with every row terminal the batch is finished, whether or not its cleanup cleared the pointer.
- `besideBatch`: a batch started after this session became the chief, by a helper older than the refusal in its own preflight, still blocks the chief's runs.
- `start` checks again under the reservation lock, because a batch run may have started since this session became the chief.
- `start` checks once more after the reservation is in the log. A batch published at the moment of the reservation, after the look under the lock, leaves the reservation in the log, and what it reserved is recorded as FAILED(launch), never started, with nothing made: no contract and no wrapper.
- `start`: once the batch is finished, the task is retried like any failed launch.

### Batch side

- `unfinishedRun` says why the current run is unfinished. The reason is a row that is not terminal, a live check still owed, or a log of another helper version, which is never replayed here and so cannot be shown to be finished.
- `chiefBusy`: a chief task with a live run blocks a batch, an unexplained one included, whether or not any session holds the chief lease.
- The chief's state is read only through the chief script's `state` command, which needs no lease and changes nothing.
- `chiefBusy` treats chief state that cannot be read as a reason to refuse, never as "no live run".
- Where the chief keeps its log is asked of nobody. A copy of this skill without the chief's script beside it (`CHIEF_SCRIPT`) must still start a batch in a repo the chief never worked in.
- `preflight` asks `chiefBusy` again after publishing the run. A `batch-chief` preflight publishes its run and then reads the chief's log, and the chief looks for a published run again once its reservation is in its log, so of a preflight and a reservation made at the same moment, at least one sees the other.
- When the second check refuses, `preflight` takes back only its own run's pointer and restores the previous one.

## Consequences

- `state` reports `batch` with the reason, so other sessions can show why nothing is supervised.
- An unreadable or other-version batch run blocks the chief's launches until it is resolved.
- A refused preflight leaves a run directory that holds only its preflight event.
