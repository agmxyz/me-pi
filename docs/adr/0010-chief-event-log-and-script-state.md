# The chief script owns all chief state as the strict replay of an append-only private log under an OS file lock, and the extension only calls it

A repo's chief state is an append-only log in the repo's worktrees directory, rebuilt by replay in `skills/chief/chief.ts`; every write is made under a repo lock. Replay is strict: an event the lifecycle or a command's own checks would have refused makes the log unreplayable, so a hand-edited or racing writer cannot pass a state change. The extension calls the script and keeps no chief state of its own.

## Rules

- Node exposes the operating system's file lock only through SQLite, so the lock file is an empty database whose write lock the process holds. The system drops the lock when the holder dies, so the lock is never stale and names no pid.
- Closing any descriptor of a file drops every lock the process holds on it, so an existing lock file is opened by SQLite alone.
- The extension runs `reconcile` as a child process, because it waits for the repo lock and Pi's event loop must never wait on it.
- After the claim, the script is called in the repo's main checkout, because the session's own directory may be a worktree that is removed under it.
- The state is created private, because run streams hold every command a coordinator ran.
- A tighter rule goes in the command that appends the event, not in the fold, because a fold rule that refuses an event already in a log makes that log unreplayable.
- The script exits 1 for its own refusal and 2 for an unexpected failure. The two are distinct because after a failure it is not known whether anything was recorded.
