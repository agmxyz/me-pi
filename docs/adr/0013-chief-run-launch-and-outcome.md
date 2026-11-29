# A run is reserved in the log first and each launch step is recorded before the next under locks that re-fence the chief, and its outcome is read only from evidence its own wrapper wrote, so a killed start is explainable and anything short of a clean end is a failure

Launching a run is a sequence of steps (reservation, worktree, contract, wrapper, pi), and the launching command or the wrapper can be killed between any two. `start` records the reservation (LAUNCHING), with the run's session and the identity of the reserving process, before it sets anything up. Each step is appended to the log before the next begins, and each later step (making the worktree, writing the contract, starting the wrapper) runs under a lock that checks the session is still the chief and the run is still this one. A step that fails after the reservation leaves the task FAILED(launch). Whoever is killed, the log afterwards says either that nothing was started, that the launch failed, or which process owns the run, and reconcile explains a killed start from the identities the log names. A detached wrapper owns each run: it records itself, checks the log before it starts Pi with the contract, and when Pi exits writes the exit status and the checkout it found into the run's directory. `runResult` turns that evidence (the pi event stream, the exit status, and the report) into the run's outcome. Evidence counts only when this run wrote it, and a run counts as completed only when the evidence positively says so: missing, partial, ambiguous, or borrowed evidence counts as a crash, never as success, so a stale file or an interrupted write cannot pass for a finished run.

## Rules

### Launch sequence

- Errors in the command itself are refused before anything is recorded (`reserve` runs before the event is returned).
- `start` / `launch`: each step is in the log before the next: the reservation, the worktree, the wrapper.
- The worktree is made under a lock that finds this session still the chief and the run still this one, like the wrapper.
- The contract is written and the wrapper started under the lock that finds this session still the chief. A session displaced since the reservation writes and starts nothing.
- Until the wrapper is in the log, a start that is gone reads as one that started nothing. The wrapper also records itself once this lock is released.
- `start`: killed after the reservation, or after the contract, nothing was started.
- `start`: killed after it started the wrapper and before it recorded it, the wrapper is alive and the log does not know it; the task is `FAILED(launch)`, and the wrapper finds that out before it starts pi.
- `wrap`: when the wrapper gets there first it is in the log before pi starts, so the dead launch is not read as having no wrapper.
- `start`: killed after it recorded the wrapper, the wrapper owns the run; a wrapper that then dies before it starts pi leaves nothing running.
- `start` / `wrap`: killed at any step once the wrapper confirmed pi's start, the run goes on without the launch.
- `wrap`: a wrapper that cannot start pi records the same failure, and a wrapper asked for a run the log does not hold starts nothing.
- What became of the reserved run (`launch-failed`) is recorded `UNFENCED`, whoever is chief by now, and only if no wrapper pid was obtained.
- The wrapper's own `wrapper-started` record comes after the launch's and replaces it.
- `start` / `wrap` / `identity`: the launch and the wrapper read the wrapper's start time the same way, so the wrapper is in the log once or twice, never with differing values.
- `commit` / `guard`: two launches of one task at once cannot both succeed: the guard and the append are one step, so exactly one wins.
- Each run has its own directory and so its own report path.

### Wrapper evidence

- Before Pi starts, the wrapper refuses if `report.md`, `exit` or `checkout.json` already exist, because evidence present beforehand could not be told apart from this run's.
- `wrap`: a run directory that already holds a report starts no pi, because that report could pass for the run's own.
- `wrap`: the same holds for exit evidence already present: a reconcile could read it as this run's end while pi still runs.
- The wrapper creates `stream.jsonl` and `stderr.log` before it starts Pi, so a missing one means evidence is gone, not an empty stream.
- `wrap` / `evidence`: a wrapper killed while writing the evidence leaves only the temporary file, which is not evidence.
- A signalled Pi is recorded as 128 plus the signal number, as a shell does.
- If `run-started` cannot be recorded, the wrapper SIGKILLs Pi (which cannot be ignored, so the wait ends), because a Pi the log does not know must not keep running.
- `ownReport` accepts only a regular file `report.md` in the run's own directory, never a link to another file; a link to an earlier run's report is not a report this run wrote.
- The wrapper chmods the report to `0o600`. The run directory already keeps others out.

### Reading the outcome

- A run completes only if the stream ends with `agent_settled` with `aborted: false` and the last reply's `stopReason` is `stop`. The stream must say so, not merely fail to deny it.
- `runResult`: a settlement that does not say the run was not aborted is not a completed run.
- `runResult`: a reply that does not say it ended of its own accord is not a completed run.
- `runResult`: an aborted reply and a settled stream with no reply at all are the same failure.
- A provider-failed reply (`stopReason` `error`/`aborted`) is read before the stream's end, because it says more than a stream that also stops short.
- `runResult`: when the failed reply is present but the stream stops short of settling, the provider's error is still the reason.
- `runResult`: when a good reply is followed by a failed one, the last reply decides.
- `runResult`: when the stream is complete and the report says DONE, the exit status alone shows that the run was killed.
- `runResult` / `status`: only a failure carries a detail, and `status` shows the one recorded.
- `cancel`: a cancelled run is `FAILED(cancelled)` with no detail of any failure before it.

## Consequences

- Reconcile turns a launch whose reserving process is gone without a wrapper into FAILED(launch).
- A launch interrupted before pi started is retried like any failed launch.
- A run directory holding a report or exit file before the run starts makes the run `FAILED(launch)` and pi is not started; such a launch failure counts toward the consecutive-failure cap like any other failure.
- The exit status is published by rename (`exit.tmp` to `exit`) and consumed into `run-ended` once.
