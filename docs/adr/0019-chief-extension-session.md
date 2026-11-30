# The chief extension wakes the chief session to read `status` or with the user's recorded answer to an approval, shows run activity and its label for display alone, and blocks its `edit` and `write` under the repo outside the notes area

While a session holds the chief lease, the chief extension looks on a timer for runs that ended or went past their deadline, and wakes the chief session between turns with one message that carries nothing of the task, its run or how it ended: only the command to read the script's `status`. A wake is sent only while the session is idle, after the lease is read just before, so no queued wake reaches a session displaced in the meantime; messages that only inform the session start no turn, except the user's recorded answer to an approval (see the amendment below). While a run is live, the session shows a widget with one row per live task and the last tool its coordinator called, read from the run's stream at each look the way `watch` reads a watch's stream; that text is the widget's alone and goes into no message, notification or entry, and a failure to read a stream is the row's to show, never the look's. The session labels the editor's top border with the chief, repo and generation, laid over the border's last run of `─` so what Pi drew there (its embedded working spinner, or `↑ N more`) stays; an editor another extension set is wrapped rather than replaced, and on release the editor is restored only if nobody replaced it since. The extension blocks the session's `edit` and `write` tool calls whose path resolves under the repo's main checkout or its worktrees directory, except inside the chief's notes area, with paths resolved as Pi would resolve them, links followed, so that no path means something different to the block than to Pi.

**2026-11-30:** When the script records the user's answer to an approval (exit 0 from `resolve` after a keypress in the box, approve, deny or approve with a note, or from `approve` after a typed `/chief approve <task>` with no request pending), the extension sends the chief one message quoting the script's output for that answer, with `triggerTurn: true` and `deliverAs: "followUp"`: an idle chief starts a turn at once, and a busy one gets it after its running turn, which it does not interrupt. Before this, the box only notified the user, and the chief stayed idle until the user typed something. The status wake for ended and overdue runs is unchanged and still sent only while idle. Accepted gap: a follow-up queued during a busy turn is Pi's, not the extension's, so it can be delivered after a takeover to a session that no longer holds the lease; it carries only the task id and the script's output, grants nothing, and the script refuses that session's commands by generation.

**2026-11-30:** Since #288 the activity widget is a pipeline widget, drawn from the script's `state` view alone whenever a task is unfinished, not only while a run is live, and removed when nothing is unfinished. It has one row per unfinished task and per task finished in the current generation, under a heading per base: a live task's row is the activity row below, unchanged; any other row shows the task's stage and one detail from the view (what a queued task waits for, a pull request number, an approval waiting). A last line names what waits on the user: approvals waiting, questions, tasks at the retry cap, or `nothing now`. At most `MAX_ROWS` rows that do not wait on the user are drawn, then `+N more`; a row that waits on the user or has a request pending is never cut. The extension takes `finished`, `waitsOnUser`, the pending request and the task's `after`, `pr` and `finishedThisGeneration` from the view and keeps no list of state names that decides them; it maps a state to the text shown. The last tool stays the only text taken from a coordinator's stream, and no report text reaches the widget. The rules under Activity widget hold for the live row.

**2026-11-30:** After the script updates a `pr` task's branch that was behind (`merge` or `status` records the moved head and returns the task to `REPORTED`), the chief is also woken when CI finishes on the new head. The `state` view gives such a task `waitsForCi`, the head the update made, from the log alone, until it leaves `REPORTED` (a gate, a round, a drop); it still makes no forge call. While at least one task waits for CI, every sixth look (30 seconds) runs the script's read-only `chief.ts ci` in a process of its own, with a 20-second timeout, one at a time: it reads, through the forge adapter, each waiting task's pull request and its base's required checks, and records nothing; a pull request or rules it cannot read is `unavailable`, not finished. When the checks on the pull request's current head, other than the head the update started from, have passed or failed, the next idle look sends the status wake, once per task and head; a new head may wake again, and a result kept for an update the task has since left wakes nobody. A read that fails or times out wakes nobody and shows nothing, and is tried at the next slower look; an answer the extension cannot parse is the look's error. A task on a forge without an adapter is never updated by the script, so it never waits for CI. Before this, nothing woke the chief once CI finished after an update, and the chief polled the forge itself.

## Rules

### Wake

- `wake` sends `Read the chief's status: ...` with `triggerTurn: true` and nothing of the task; activity text never goes into it.
- `readCi` calls `chief.ts ci` only while a task in the `state` view `waitsForCi`, at most once per six looks and one at a time; a CI wake is keyed by task and head, so another look at the same head sends none, and a finished read counts only while the task still waits for the update it was read for.
- `Held.isIdle`: a status wake is sent only between turns; a session busy in a turn is woken at the first look after it, so no status wake waits in a queue past a takeover. The answer message is not held back this way: it is sent at once, and starts a turn if the session is idle or is queued as a follow-up if it is busy.
- `look` reads the lease just before waking; a session that no longer holds it is not woken, stops looking, and is the chief no more.
- `wake` marks runs as woken-for only once the message was sent; a wake that could not be sent is tried again at the next look.
- `look` sends the wake before `showActivity`, so nothing of the widget's can keep a wake from being sent.
- At claim, runs already over or overdue are recorded as seen: they are not news, and the new chief is told to read `status` now.
- The timer callback catches a look's error and notifies it (once per distinct message): thrown from a timer it would end Pi; the next look tries again.
- `tell`, the `GUARD_STATE_EVENT` handler and the `/chief <command>` handler send messages that start no turn, except a `/chief approve <task>` the script recorded, whose message is sent with `triggerTurn: true` and `deliverAs: "followUp"`.
- After `resolve` exits 0, the box sends `The user answered the approval box of task <task>: <the script's output>` with `triggerTurn: true` and `deliverAs: "followUp"`; Escape, an empty note, and a refused or failed `resolve` send nothing.
- `/chief` with no arguments in the chief session calls `tell` again: what the session was told may have been compacted away.
- `tell`'s message is drawn by the TUI as one line from its `details` until expanded; the model is given the full content.

### Activity widget

- `Activity` is display text only; `read` is where the next read starts, `tool` is kept when a read finds none, `stale` marks a capped read that may have passed a newer call, and `unknown` marks a capped read that found none while none is known.
- `follow` catches its own errors into `seen.error`: the wake does not wait for the widget.
- A run that has not created its stream yet is quiet from its run directory's last change.
- `activityRow` shows a still `⏵` instead of a spinner for a row that is quiet (no growth for `QUIET_MS`), unreadable, or unknown, so a stuck run does not look busy.
- The redraw timer only redraws for spinners and ages; it reads nothing.

### Editor badge

- `ChiefEditor` sets `embedWorkingStatus: true`, so Pi embeds its working spinner in the top border, and the label goes after it.
- `labelBorder` keeps one `─` after what Pi drew so the label does not touch it, and leaves the line as it is when the label does not fit.
- `showBadge` wraps an editor another extension set: only its top border is drawn over, in a copy of its lines, so none it keeps is changed.
- An editor that wraps the chief's editor after it is restored keeps drawing it, but it then draws no label (`badge !== drawn`).
- `hideBadge` restores the previous editor only when the current one is still the chief's factory; an extension that replaced it since keeps it.
- Pi's text components pad each line to the width (tests trim them).

### Write block

- `blocked` allows a path outside the repo and worktrees directory, or inside the notes area; everything else under them, including the rest of the chief's state (log, briefs, run reports), is refused.
- The notes area is the directory of that name, not what a link there leads to: a notes directory that is itself a link into the repo opens nothing, and a link out of the notes area into the repo is the repo.
- `~` and `file:` are not expanded by `writeTarget`, so that no path is read differently here than by Pi; such paths are refused with a request for an absolute path.
- A path that cannot be resolved (a dangling link) cannot be told to be outside the repo, and is refused.
- The `tool_call` handler ignores a call with no string path: Pi refuses the call itself.

## Consequences

- The chief must call `status` to learn anything beyond the script's one-line answer to an approval; the wake leaks no stream or task content into the conversation, and stream content cannot reach the model through the chief extension.
- A session in a long turn is woken late by the status wake rather than with a stale queued message; an approval answered during that turn reaches it as a follow-up after the turn, possibly after a takeover.
- The badge disappears with the footer counts on release, loss of the lease, or session end.
- The chief keeps its working notes under the notes area; any change to the repo is a task's.
- `bash` is not covered by this block.
