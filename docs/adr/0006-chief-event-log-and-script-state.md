# The chief script owns all chief state as the strict replay of an append-only private log under an OS file lock, and the extension only calls it

A repo's chief state lives in `<repo>.worktrees/.chief/events.jsonl` and is rebuilt by replay in `skills/chief/chief.ts`. The repo is the main checkout, whichever of its worktrees the command runs in. Every write goes through `commit`, which takes the repo lock, cuts an unfinished last line, replays the log, fences the caller, lets the command choose one event, guards it by applying it, and appends it. Node offers the operating system's file lock only through SQLite, so the lock file is an empty database whose write lock this process holds. The system drops the lock when the holder dies, so no lock is ever stale and none names a pid. Replay is idempotent for evidence a task already reflects, and strict for everything else: an event the lifecycle or a command's own checks would have refused makes the log unreplayable, even if it was written to the log directly. Everything the chief's state says or becomes belongs to the script; the extension calls it with its session and generation and keeps no state of its own beyond what it last saw. From the claim on, the script is called in the repo's main checkout, because the session's own directory may be a worktree that can be removed under it. The extension calls the script in Pi's process for calls that take no lock or are the user's, and runs `reconcile` as a separate process because it waits for the repo lock, which Pi's own process must not. Answers are coded: 0 success, 1 the script's refusal, 2 an unexpected failure. The extension treats a failure as distinct from a refusal because whether the script recorded anything first is not known. The extension is off outside the TUI.

## Rules

### Log, lock and places

- `places`: the state directory comes from `git rev-parse --git-common-dir`, so every worktree of a repo shares one chief state.
- Everything is created private (`0o700`/`0o600`), because run streams hold every command a coordinator ran.
- `acquire` creates the lock file only when it is missing. Closing any descriptor of a file drops every lock this process holds on it, so an existing lock file is opened by SQLite alone.
- An event is recorded once its line's end is written. `mend` cuts a partial last line under the lock, and a lockless reader (`replay` in `state`) ignores it.
- With no state directory, a fenced caller is refused before anything is created.
- `state` needs no caller and takes no lock. The log only grows, by whole lines, so it reads the log as it was at some moment. It reconciles, writes and creates nothing.

### Replay

- Every guard is checked at replay too, so a log written under different rules (for example a higher retry cap, or a run reserved without room) is refused unless it recorded what allows it.
- Events that a command would refuse are refused at replay too: an accept recorded without what it needs, a withdrawal for an approval the task lacks, a `worktree-created` for a task given no worktree, an attach with no run that started Pi, a round on an attached task, a cleanup refused for its state, a fifth concurrent run.
- `fold` is idempotent per run: evidence of a run the task already reflects (`run-started`, `wrapper-started`, `run-ended`, `launch-failed` with a run number already reached) changes nothing.
- `recorded` in the test `LIFECYCLE` lists the events the wrapper and reconcile record that a state takes: those the lifecycle allows, plus evidence of a run the task already reflects, which replays as no change.
- A wrapper names itself (`wrapper-started`) wherever it may confirm its start, and that leaves the state unchanged.
- Reconcile reads exit evidence again while the exit file exists and appends nothing; the same run's events recorded a second time replay as no change.
- A recorded finding replays to ASKED(user), and the user's answer for that checkout replays to a run on its branch.
- A guard-off launch replays under the lease that recorded guard off.
- The `LifecycleEvent` fields are an invariant. `launch`/`round`/`answer` name the run's session and launcher before setup. `wrapper-started` is recorded by both the launch and the wrapper. `cancel` names out-of-group processes because nothing else ties them to the run once their parents are gone. Run-ending events name the checkout `found`.
- `add` checks the deadline before copying the brief (the rule is `isDeadline`, which replay also applies) and reads only digits as minutes. A task id must match `[a-z0-9][a-z0-9-]*` because it names a directory and a Pi session. The brief is written before the task is visible, and an existing task's brief is left alone.

### How the extension calls the script

- `createChief` calls the script with `--session` and `--generation` (`asChief`) for every chief command.
- After the claim, calls use `held.places.repo` as the working directory, never `ctx.cwd`.
- `/chief` refuses a repo whose `state` from its main checkout names a different repo (separate git dir, submodule): the main checkout must be where the script finds this repo.
- `SKILL` (`skills/chief/SKILL.md`) holds the judgment the script does not make; no install links it, so the chief is told to read it by path.
- `Held.model` gives the session's model as `provider/id`, the form `launch --model` takes; with none, the chief is told to ask the user rather than guess.
- `/chief` and `session_start` do nothing outside TUI mode.
- `Answer.code`: 1 is a refusal, 2 an unexpected failure.
- `call` runs in-process for `claim`, `release`, `state` (which takes no lock), and, as `user`, what the user typed or confirmed and their session's guard state.
- `reconcileInChild` runs `reconcile` via `execFile`; exit 1 counts as a refusal only when stdout starts with `refused: `; any other failure, or a kill, is code 2.
- `RECONCILE_MS` bounds a look's wait for `reconcile`; an append left unfinished by a killed child is cut by the next writer.
- A `reconcile` refused (code 1) because the session was displaced is not an error; the next reading of the lease shows it.
- `/chief <command>` reports a code-2 failure as "may or may not have recorded it; read `status` before typing it again".

## Consequences

- Hand-edited or racing writers cannot smuggle a state transition past the lifecycle: the next command fails with the offending line.
- Readers other than the chief (the extension, other sessions) use `state`, not `status`.
- A session whose worktree is removed still releases its lease in the repo.
- Pi's event loop never blocks on the repo lock.
