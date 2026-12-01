# The chief writes nothing in the repo, with no exception for small fixes or its own notes

A session holding the chief lease is blocked from `edit` and `write` under the repo's main checkout and its worktrees directory, except in its notes area. A one-line fix, a glossary term or an ADR is a task for a coordinator like any other change. The chief exists to keep one conversation and one picture of the repo; an allowance for trivial fixes is where delegation erodes, and a chief that edits becomes a second writer beside its coordinators.

## Considered options

- **Skill text only.** Rejected: the delegate guidelines tell every session to make small changes itself, so the rule would lose to them.
- **Allow trivial fixes.** Rejected: "trivial" is judged by the session that wants to make the change.
- **Allow the chief to write its own records in the repo.** Rejected: a coordinator may write in the main checkout only when its tree is clean, so every note the chief took would block the next small fix.

## Consequences

- Every small change costs a coordinator run.
- `bash` stays open under guard and can still write files; the block stops the habit, not a determined session.
