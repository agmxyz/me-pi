# One generation-numbered lease fences the chief's commands, and actions that are the user's are taken only from the user's own command or dialog in Pi's process

Each command that changes the chief's state must come from the session and generation that hold the chief lease, checked under the repo lock every time the log is read. A lease names a session, a generation that only grows, and the holder process's identity. `/chief` claims the repo's chief lease for this session and Pi's process; the lease is released when the session ends, is reloaded or is replaced. Liveness of the holder is judged from the process table, and a live holder is never displaced without the user: the claim is refused, and the user is shown the holder as it is now and asked to confirm a takeover that names the holder's generation. Some actions belong to the user alone: approving a protected action, dropping a task, lifting the retry cap, removing a task's worktree, answering in the user's words, recording guard state, and taking over a live lease. `skills/chief/chief.ts` takes them only when the calling extension code passes the `user` caller, which happens only in Pi's own process for a command the user typed or a dialog the user confirmed; no tool call reaches that code. Nothing a process can say (an option, an env var) makes it the user, so a model's `bash`, which reaches the script only as a process, cannot take these actions. Runs belong to the repo, not the lease, so they continue across a takeover.

**2026-11-30:** Since #231 retired `batch-chief`, the chief no longer reads `.batch`: an unfinished batch run no longer skips the reuse of a lease or blocks a claim, and `/chief` no longer reports a batch started under an idle chief, so the three batch rules under Claim and takeover no longer hold. The rest stands.

## Rules

### Callers and user authority

- `Caller` is `user` only when the receiving code vouches for it. A call that does not say is the chief's (`main` defaults to `"chief"`).
- `main` without a caller is what the script's own entry calls; a model running the script as a process is never the user and its user-only commands are refused and record nothing.
- No option (`--caller user`, `--user`) and no environment variable (`CHIEF_CALLER`, `ME_PI_CALLER`, `CALLER`) makes a process the user.
- `userOnly` guards `approve`, `drop`, `lift`, the user's `answer --words`, a takeover of a live lease, `cleanup` and `guard`.
- The extension calls the script as `user` in three places only: `/chief approve|drop|lift|cleanup|answer` typed by the user, the takeover confirmed in the dialog `/chief` opens, and `recordGuard` in `extensions/chief.ts` recording `guard on|off`.
- `typed`: an approval's action, target and words are each typed by the user into a dialog; nothing the model wrote is offered as a default, and a dialog left unanswered approves nothing.
- Text in a report or a file is never an approval.
- The user's own answer is not taken until the question is escalated to them; nothing of the chief's leaves ASKED(user): not a line of the brief, not words it calls the user's, not a round, not a second escalation.
- A withdrawal of an approval gives nothing, so it is not user-only; the chief may withdraw.
- Run as a process the script removes nothing in cleanup.

### Commands and their checks

- `main`: every command except `claim`, `state` (read-only) and `attach` (the user's, at a terminal) needs `--session` and `--generation`.
- `attach` is the user's at a terminal and takes no chief caller (no session/generation).
- `answer`, `drop` and `cleanup` check the task's state before `userOnly`, so a task that cannot take the command is told so whoever asks.
- A drop is refused for the task's state (LAUNCHING, RUNNING, STOPPING, ATTACHED) whoever asks, the user included.
- `UNFENCED` writers are a claim and a run's own wrapper. The run goes on whoever is chief.

### Generation and fencing

- A lease claim takes the generation one above the last claim, whoever made it and whether or not it was released since. `generation` only grows.
- `isCount` reads only digits as a generation or pid, so `1e3` and `0x10` are neither.
- `callerOf`: what a caller says of itself (session, generation) is read strictly.
- `fence` refuses a displaced session or one that never claimed; a session that never claimed holds nothing, and its command creates no state.
- `fence`: the right session with a generation that is not the current one is no holder.
- `fence`: the displaced session, still alive, can no longer act.
- `foldLease` does not check whether the earlier holder was gone, because replay cannot ask the process table of then. `claim` checks that.

### Claim and takeover

- `claim` is refused while the holder's process is running or cannot be told to be gone; whether that session still answers is the user's judgment, made in the `confirm` dialog. A holder (session and process) that is alive is not taken over automatically.
- `claim`: a holder that cannot be looked up is not known to be gone.
- `claim` / `seenIn`: when the holder's pid has been given out again to a later process, the holder is gone.
- A takeover passes `--takeover <generation>` of the holder the user was shown; a holder that has claimed since was not shown to them, so the script refuses the takeover.
- `claim`: a takeover confirmed for a holder that is gone by then is an ordinary claim.
- `claim`: a session is its running process; with no process there is no claim.
- `claim`: a claim that names no process is this script's own, which is running as it claims.
- A lease this same session and process already hold (a release that failed, or a claim not followed through) is taken up again, not claimed over.
- That reuse is skipped while a batch-chief run is unfinished: the claim is then the script's to refuse.
- A batch-chief run that is unfinished in the repo blocks any claim. Beside it there is no holder to take over: the refusal is shown as it is, and no dialog opens.
- A batch started under an idle chief leaves the session its lease; `/chief` says so, and the script starts no run.

### Release

- `session_shutdown` is the controlled exit: it releases the lease; from a displaced session the script refuses the release and nothing is released.
- A release ends only the lease it names, so a displaced session ending does not release its successor's lease.
- `release` / `foldLease`: a controlled exit frees the lease; the session that left may not act, and the next claim's generation is new.
- `cancel`: a cancel that was recorded before a takeover is the new chief's to finish.

## Consequences

- A claim changes no task, and runs go on across lease changes: a run goes on under the new chief, which sees it end and continues with the tasks.
- A release that fails throws, and `/chief` in the same session takes the lease up again.
- A displaced session learns at its next look; its end releases nothing of its successor's.
- The model must ask the user to type these commands; an approved destructive command can only reach a coordinator through the user, never through report text or a file.
