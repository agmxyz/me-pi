# A run is reserved in the log first and each launch step is recorded before the next under locks that re-fence the chief, and its outcome is read only from evidence its own wrapper wrote, so a killed start is explainable and anything short of a clean end is a failure

Launching a run is a sequence of steps, and the launching command or the run's wrapper can be killed between any two. Each step is therefore recorded in the log before the next begins, so that whoever is killed, the log afterwards says that nothing was started, that the launch failed, or which process owns the run. The run's outcome is read from the evidence its wrapper wrote (the Pi event stream, the exit status and the report), and a run counts as completed only when that evidence positively says so: missing, partial, ambiguous or borrowed evidence counts as a crash, never as success.

## Rules

- The stream must state completion, not merely fail to deny it. The exit status cannot stand in for it: in JSON mode Pi (1.6.0) exits 0 on a failed or aborted reply (only text mode exits 1), which is why the result is read from the stream.
- The exit status is published by rename, so a wrapper killed while writing leaves only a temporary file, which is not evidence.
- `git worktree add` runs outside the repo lock, because a large checkout or a `post-checkout` hook can outlast the time others wait for that lock, and a wrapper that cannot record its start kills its Pi. The reservation keeps other launches off the task. The state and run are checked under the lock before creation and again after it, before `setup` or Pi starts.
- `git worktree add` gets no time limit, because killing it can leave a partial directory.
- A marker written before creation says that creation began, and becomes the one that lets a retry accept a dirty tree as `setup`'s work only once creation is over. After an interrupted creation, a retry goes on only with a clean worktree on the task's branch at its base; anything else is refused by name and never deleted, because what is in it cannot be told.
- Killing only the launching process leaves `git worktree add` and its hook running, so creation runs in a process group of its own whose leader is recorded in `creation-<run>.json`. While that leader, its group or a child of either lives, or that cannot be told, a retry is refused before it is reserved, so it costs no run. The rules of ADR 0012 decide what is alive, and the survivor is neither killed nor waited for. In its own group, creation also outlives a Ctrl-C in the terminal of the launching command.
- The leader's identity is recorded first, then the launching process is checked to be alive (by `ps` too, because on Linux a killed process can show as a zombie while it is still its children's parent), and only then does `git` start. A retry looks only once the launching process is gone or has recorded the launch as failed, so a missing record proves that this creation never started `git`; it is also what a launch from before this record left, which is retried as it was then.
- A hook's process that leaves the group is found only while its parent lives.
- If the wrapper cannot record that Pi started, it SIGKILLs Pi (which cannot be ignored), because a Pi the log does not know must not keep running.

## Consequences

- Evidence already in the run's directory before Pi starts cannot be told apart from the run's own, so the wrapper refuses to start Pi and the launch fails.
