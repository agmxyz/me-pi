# One generation-numbered lease fences the chief's commands, and actions that are the user's are taken only from the user's own command or dialog in Pi's process

Each of the chief's commands must come from the session and generation that hold the chief lease. Some actions belong to the user alone, and `skills/chief/chief.ts` takes them only when the calling extension code, in Pi's own process, passes the `user` caller for a command the user typed or a dialog the user confirmed. Authority comes from that in-process caller because anything a process can say (an option, an environment variable) a model's `bash` can say too, and `bash` reaches the script only as a process.

A live holder is displaced only by the user, who is shown the holder and confirms the takeover: whether a running session still answers is the user's judgment. Replay cannot ask the process table of a past moment, so whether an earlier holder was gone is checked when the claim is made, not when the log is replayed.

## Consequences

- Runs belong to the repo, not the lease: a run goes on across a takeover, and the new chief sees it end.
- pi-chief writes no config: the user commits `.pi/chief.json`, and trusts a version that sets `setup` or `"autoMerge": true` with the typed `/chief trust` ([ADR 0054](0054-chief-repo-config-trust-and-automerge.md)); the `chief` tool and the script refuse `setup` and `trust`.
