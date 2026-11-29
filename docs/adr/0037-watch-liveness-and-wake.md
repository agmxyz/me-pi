# Watch decides a job's end from the process table and an exit file, and wakes the model exactly once

`watch.ts` tracks background work by the wrapper shell's pid and its start time, checked with `ps` on a timer that costs no tokens. It is read-only towards the job: it never signals a process and reads only sizes, mtimes, newline counts, one integer and a stream's tail. Watches are stored in session entries so they survive `/reload` and resume, and the wake is recorded before it is sent so a restore never wakes the model twice.

## Rules

- A pid that is gone, or whose start time changed (reused), has ended.
- `assess` is the only place that decides running, finished or died.
- The wrapper writes its exit file before it exits, so a gone pid with an exit file is finished, even on the second check.
- One miss can be the moment between the job's exit and the wrapper's `echo $? > exit`, so death needs two consecutive misses.
- `runPs` runs `ps -o lstart= -p <pid>` with fixed argv, no shell, `LC_ALL=C`, `TZ=UTC` (so a Pi restored under another TZ reads the same start time) and a 2 s timeout; exit 1 with no output is a gone pid.
- The extension is off outside the TUI, including delegate workers: no tool, no timer.
- `readProgress` keeps only the progress file's newline count and mtime, never its content.
- A stored `Watch` holds its end once ended; `notified` is set and the entry appended before the wake message is sent.
- `generation` is bumped on shutdown, so a check still awaiting `ps` from the old session does nothing when it returns.
- A result for a watch dropped or replaced while `ps` ran is discarded.
- An unreadable progress file is shown but never keeps the check from seeing the end.
- An end found by a live timer check wakes the model; one found by the `session_start` check (ended while no Pi watched) is only added to the session; a death confirmed by the timer whose first miss was on `session_start` also counts as unwatched.
- Registration refuses an existing exit file: one left by an earlier run would read as this run's clean finish.
- Registration re-checks label and slot room after `ps`, since a parallel `watch` call may have taken them.

## Consequences

- A job is reported dead at the earliest on the second check after it vanished without an exit file.
