# The chief's task lifecycle limits sessions, answers, retries, failures and concurrency with fixed rules

A task moves through the states of `docs/chief/slice-1.md` by events that `ACCEPTS` allows. Several rules sit on top of the table. When a run asks a question, the chief may answer it once and only with a whole line of the brief; anything else, escalated questions and further answers are the user's. A round continues the task's Pi session when it can, and the prompt carries the previous report only when the session does not already hold it; a session that cannot be continued is replaced. A retry brings again the message or answer the failed run was given. The chief limits how much it starts on its own: a task that has failed `FAILURE_CAP` runs in a row is refused further runs until the user lifts the cap, each run has a deadline of its own (`DEADLINE_MINUTES`) after which it shows OVERDUE, at most `LIVE_CAP` (four) tasks are LAUNCHING or RUNNING at once, and a checkout takes one run at a time, with a run being stopped still counted as writing there.

**2026-11-30:** Slice 2 replaced the answer rule, a whole line of the brief, once per task, and with it the `answer --line` rules under Questions and answers and the matching consequence below, with a new rule, on trial until the acceptance run (#230), after which a new ADR records it: the chief answers from a named source (brief, issue, spec, repo or the user's earlier words in notes), each answer recorded with its source, up to a cap per task (`answerCap`, default three), and escalates the rest to the user. See [Live checks and answers](../chief/slice-2.md#live-checks-and-answers) in the slice 2 spec. The rules below are kept as decided.

**2026-11-30:** The acceptance run (#230) confirmed that rule, and the new ADR is [ADR 0047](0047-chief-answers-from-a-named-source.md), with one widening: the chief may answer a guard block itself only by not running the command, from a named source; running a blocked command stays the user's.

## Rules

### Sessions and retries

- `SESSION_LOST`: after a `launch`, `crash`, `lost` or `cancelled` failure the session is not continued. Pi may have been killed partway through a tool call, the provider refuses a session left that way, and after `launch` nothing says whether Pi ran at all.
- `start`: the session a killed run left is not continued.
- `start`: a new session is the task's from then on, and a later round reuses it.
- `start`: a retry has no message of its own; it brings the one the failed run was given.
- `Task.brought` is kept until a run reports or asks, so a retry carries the same message or answer again. A FAILED run may not have used it.
- `fold` (`ask`) sets `asking` so that a retry of the run that got the user's answer brings that answer again, like any answer.
- `contract` / `reportBefore`: a session that goes on already holds the earlier report, so the prompt does not repeat it.
- `reportBefore`: when the last run left no report, the previous report is the latest earlier run's, whole, in a fence it cannot close.
- `reportBefore`: a crashed run that wrote its report before it was killed supplies the previous report.
- `cancel` is accepted on a STOPPING task too, and it signals what is left of the run again.

### Questions and answers

- An open question is answered once, by `answer`. A `round` with a message is refused while `asking`, because a message could not be told apart from a second answer; while the question is open and the chief's one answer is given, a round message is refused because it would be a second answer.
- `round`: once the run has reported, the question is closed and a round takes a message again.
- `takeAnswer`: the chief answers once per task, only while ASKED(chief). After `escalate`, only the user's answer leaves ASKED(user). An empty answer is refused.
- `answer`: on a new question, a chief that has not yet answered on this task may answer, once.
- `answer --line` takes only a whole line of the brief as it stands. Any other answer is the user's (`--words`), after `escalate`.
- `answer`: the chief's answer must be exactly one whole line of the brief; not a line of the brief, part of a line, two lines, nothing, and the user's words from the chief are all refused.
- `answer`: the user may answer again after the chief did, and a second escalated question is theirs too.
- The user's answer names the checkout it was given for. An answer to what a recheck found brings that finding along (`brought.about`), since the coordinator asked nothing. The task's branch stays the one recorded.

### Failure cap

- `lift` / `userOnly`: lifting the cap is the user's; the chief's own call is refused and records nothing.
- `lift`: a cap that is not reached is not lifted ahead of time; a lift is recorded only on a FAILED task, and only on one that has reached the cap, so one failure leaves nothing to lift.
- `fold`: the failure count starts again from a lift, so one more failure is allowed before the next refusal.
- `fold`: failures count only in a row: a failure, a question, its answer, and a failure are not two in a row, and a report between two failures starts the count again.
- `fold`: review rounds on a task that keeps reporting are never capped.

### Deadline

- `DEADLINE_MINUTES` is 90: the 13 headless runs that built the script took 12 to 80 minutes (`docs/chief/slice-1.md`).
- `overdue` is read from the clock for `status` each time. Nothing is recorded and nothing is stopped.
- `status`: the deadline is the run's: a task whose run is over is not overdue, and a round starts the time again.

### Concurrency

- `room`: with four tasks LAUNCHING or RUNNING, a further run is refused, including the next run of a task that reported or asked earlier.
- `room`: when one of the four ends there is room again; a task being stopped is not one of the four.
- `replay`: a log that holds a fifth live run is refused at replay.
- `free`: no run of a task starts in a checkout where another task's run is live or STOPPING (its processes may still write), or where the user has another task's session open (ATTACHED). The checkout is not judged while they do.
- `free`: the rule applies both ways: the first task's next run waits for the second's.

## Consequences

- A session that cannot be continued is replaced by `<task>-<n+1>`, and the contract tells the new run how the earlier one ended and quotes the last report.
- The chief cannot paraphrase or invent an answer; anything beyond a brief line needs the user.
- A repeatedly failing task stops consuming runs until the user intervenes.
