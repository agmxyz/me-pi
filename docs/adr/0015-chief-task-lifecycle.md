# The chief's task lifecycle limits sessions, retries, failures and concurrency

The chief limits what it starts on its own: a task that keeps failing is refused further runs until the user lifts the cap, each run has a deadline after which it is shown as overdue, only so many tasks run at once, and a checkout takes one run at a time. The limits and the transitions are in `skills/chief/chief.ts`; this records the reasons the code cannot state. The rule for answering a coordinator's question is [ADR 0047](0047-chief-answers-from-a-named-source.md).

## Rules

- `SESSION_LOST`: after a `launch`, `crash`, `lost` or `cancelled` failure the session is not continued. Pi may have been killed partway through a tool call, the provider refuses a session left that way, and after `launch` nothing says whether Pi ran at all.
- The default deadline, `DEADLINE_MINUTES`, is 90: the 13 headless runs that built the script took 12 to 80 minutes.
- The CI fix cap, `CI_FIX_CAP`, stays 3 (no longer a `config.json` key): the acceptance run of 2026-11-30 had 15 CI attempts on 14 head commits, 14 of them green on the first attempt, and the user decided that day to keep the cap.
- A run being stopped (`STOPPING`) still counts as writing in its checkout, because its processes may still write; no other task's run starts there.

## Consequences

- A repeatedly failing task stops consuming runs until the user intervenes.
