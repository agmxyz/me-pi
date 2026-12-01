# A run's processes are identified by pid plus start time and by process-group and parent closure, a cancel is recorded before it is signalled under the repo lock, and nothing is done to a run whose ownership cannot be told

The chief must tell whether a run is still alive, and stop all of it on a cancel, from what the log names and the process table shows.

## Rules

- The system reuses a bare pid, so a recorded pid counts as the run's process only while the process holding it has the recorded start time.
- Pi starts each coordinator command in a process group of its own, so a run's processes are found by closure over groups and parents, not as one group.
- On macOS, `EPERM` on `kill(-pgid, 0)` means the group exists: its members are zombies whose parents have not collected them.
- `ps` runs with `TZ=UTC` and `LC_ALL=C`, because start times are compared as text.
- A cancel is in the log before any signal is sent, and signals are sent only while the repo lock is held, so a chief displaced in the meantime signals nothing and a later look can still find the processes.
- When the process table cannot be read, or a start time was never recorded, ownership is not guessed: the run is `unexplained`, neither alive nor over, and nothing is done to its task until it can be explained.
