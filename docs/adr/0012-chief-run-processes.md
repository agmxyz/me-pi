# A run's processes are identified by pid plus start time and by process-group and parent closure, a cancel is recorded before it is signalled under the repo lock, and nothing is done to a run whose ownership cannot be told

The chief must tell whether a run is still alive without trusting a bare pid, which the system reuses. Reconcile and `cancel` work out who owns a run that has not ended by looking up the processes the log names in the process table. A recorded pid counts as the run's process only while the process holding it has the recorded start time. Pi starts each coordinator command in a process group of its own, so the run's processes are a closure: the wrapper, Pi, the processes `cancel` recorded, every member of their groups, and every child, including processes the log never recorded. When the process table cannot be read, or a start time was never recorded, the chief does not guess: the run is `unexplained`, neither alive nor over, and blocked. Cancelling a run must stop every process it started, including those that escape the process group or outlive their parent, and must never signal on behalf of a chief that has been displaced: the cancel is in the log before any signal is sent, signals are sent only while the repo lock is held, and each process seen belonging to the run is recorded so a later look can still find it after its parent and group are gone. All external effects go through the `Runner` interface so tests can stand in for them.

**2026-11-30:** Since #231 retired `batch-chief`, the chief no longer runs the batch helper, so "the batch helper" in the first rule under External effects no longer holds. The rest stands.

## Rules

### External effects

- Every external effect (`git`, `ps`, the batch helper, wrapper start, group check, signals, `attach`'s session, clock) goes through `Runner`. A missing tool is code 127.
- `startWrapper` starts the wrapper detached, as leader of its own process group, in the checkout.
- `groupExists` asks the system about a whole group in one call, and counts ended-but-uncollected members. On macOS `EPERM` on `kill(-pgid, 0)` means the group exists (zombies whose parents have not collected them).
- The table is read over time, not at one moment, so the group check asks the system for the whole group at once.
- `kill` with a negative pid signals the group, and a process already gone is no error.
- `ps` runs with `TZ=UTC` and `LC_ALL=C` because start times are compared as text (`PS_ENV`).
- `processes` leaves out zombies (`stat` starting with `Z`): they run nothing.

### Process identity

- `seenIn`: a pid with a different start time is gone; `identity` / `seenIn`: a recorded pid now held by a later process is not the run's, and a launch whose pid was reused is not a live launch.
- `seenIn`: a pid in use whose start time was not recorded is `unclear`: the process holding it may or may not be the run's.
- `seenIn`: once no process holds the pid, it is known gone.
- `processes` / `ownerOf` / `leftOf`: a process table that cannot be read explains nothing and says nothing of what is left.

### Ownership

- `Owner` is `live` (the process that records the next event runs), `gone` (no process of the run is left) or `unexplained` (neither can be said; nothing may be done on the task until it can).
- In `ownerOf`, a gone wrapper does not mean a gone run: Pi and the rest may still be writing.
- `ownerOf`: pi runs in the wrapper's process group, which names it as the run's even when the wrapper was killed after starting pi and before recording it.
- `round` / `ownerOf`: a round's own run, once its wrapper is gone with pi alive, is unexplained like any other, and no round starts on it.
- `attacherOf`: an attach whose holder is gone but whose group still has members is `unexplained`, because Pi may still be open.
- `runProcesses` is the one place that says which processes belong to a run. `known` carries processes seen before, because a process whose parent has ended belongs to the run only by having been seen or recorded.
- `runProcesses`: a command pi started in a process group of its own is the run's too.
- `runProcesses` / `leftOf`: when pi is gone but a command it started still runs in the run's process group, the run is not over.
- A pid is not reused while a group of that number has members. If another process holds the wrapper's pid, the wrapper's group is gone and that number names a new group.
- `runProcesses`: a wrapper's pid in use by a later process names that process's group, not the run's; when only the wrapper's pid was reused, pi is still the run's and the newcomer's group is not.
- `leftOf`: a wrapper that ended and was not yet collected by its parent is still listed and owns nothing, but the system counts it in its process group until then, so the run is not yet called over.
- `leftOf`: when the table shows neither the wrapper, nor pi, nor the command pi started, the system asked about the group may still know of a member; that member keeps the run alive.
- `settle` checks for exit evidence again after finding the owner gone, because the wrapper publishes its exit file before it takes the lock.

### Cancel and signalling

- `cancel` / `stop`: signals are sent under the repo lock, with the cancel already in the log.
- `stop`: holding the repo lock means no claim can land between the look that found the caller to be the chief and the signal; another process finds the lock taken.
- Signals are sent under the lock that found the caller still the chief: to the wrapper's group by its number, and to the rest one by one.
- `cancel` checks again under the lock that records it. A run that has ended is not cancelled, and nothing is signalled for a run whose owner is not known to be its wrapper.
- `stop`: the process group is killed at once; a shell that ignores SIGTERM, and its child, are left to the last.
- `stop`: a chief displaced while waiting for SIGTERM to take effect sends no SIGKILL.
- `stop`: a look that finds an unrecorded process outside the group records it (a further `cancel`) and signals nothing, so a signal that ends its parent finds it in the log already; a process first seen by the look that would signal is recorded by that look and signalled by the next (`stop` / `leftOf`).
- `leftOf`: a command pi starts after the cancel was recorded is put in the log by whoever sees it, so a later look counts it after pi is gone.
- `status` / `leftOf`: a later command may know a remaining process only from the log, once its parent and the run's group are gone; the task stays STOPPING while it runs.
- `cancel` looks again after a look that recorded a new process, up to `SIGNAL_LOOKS` times per signal. A run that shows a new process at every look stays STOPPING and is reported.

## Consequences

- A STOPPING task becomes FAILED(cancelled) only when no process of the run and no member of its wrapper's group is left; until every recorded process is gone it stays STOPPING, naming the process still running. Otherwise `cancel` reports an error and may be given again.
- An unexplained run blocks round, attach, cleanup and signalling until reconcile can explain it.
- An unreadable process table or an unrecorded start time blocks progress on the task rather than letting it be declared over.
