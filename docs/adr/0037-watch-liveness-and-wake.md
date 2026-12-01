# Watch decides a job's end from the process table and an exit file, and wakes the model exactly once

`watch` tracks background work by the pid of the wrapper shell that launched it, checked with `ps` on a timer that costs no tokens. It only reads: it never signals a process and never runs a command the model chose. The model is woken once when the work ends.

## Rules

- A job is identified by its pid and its start time, because the OS reuses pids: a pid with another start time is another process, and the job has ended.
- "Died" needs two misses in a row. The wrapper writes its exit file after the job exits, so one check can fall between the two and see a gone pid with no exit file.
- `ps` runs with `LC_ALL=C`, because its date output follows the locale (`de_DE` prints `Mi. 25 Nov. …`), and with `TZ=UTC`, so a Pi restored under another time zone reads the same start time instead of taking the job for a reused pid.
- The start time comes from `ps -o lstart=`: `etimes` does not exist on macOS.
- The session entry that marks a watch as notified is appended before the wake is sent, so a restore never wakes the model twice.
- An end found by the `session_start` check (the work ended while no Pi watched) is added to the session without starting a turn: resuming an old session must not set the model running on its own.

## Considered options

- **The launcher sends a `herdr agent prompt` per item.** Rejected: each prompt costs a turn, an hour-long attempt sends nothing, and a dead launcher sends nothing either, so silence reads as progress.
- **The launcher writes a herdr pane title.** Rejected: it shows in herdr, not in the session, and freezes at its last value when the launcher dies.
- **A status file the extension reads.** Rejected: a file that stopped changing cannot tell a long attempt from a dead one, and something would still have to tie it to this session.
- **A `/watch` command.** Rejected: the user would type a pid and paths the model already knows.
- **A shell command set by the model and run on a timer.** Rejected: guard sees only the `bash` tool, so this would run unattended outside it.
- **A custom widget, as `steps` has.** Rejected: a custom component can overflow the terminal width and crash the TUI; a footer status is truncated by Pi.
- **`deliverAs: "nextTurn"` for an end found on resume.** Rejected: Pi holds such a message in memory only, so a `/reload` before the next prompt would lose it.

## Consequences

- A job that vanished without an exit file is reported dead on the second check at the earliest.
- A wake queued as a `followUp` while a turn streams is lost when the user aborts that turn: Pi's abort clears the queue, and the watch is already marked notified. The footer still shows the end until the next prompt. Accepted.
- Two sessions watching one pid each wake their own model once. There is no lock.
