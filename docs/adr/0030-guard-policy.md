# Guard is opt-in (off by default except in delegate workers), asks before irreversible bash, refuses when no user can answer, trusts recoverable rewrites in the main session, and fixes its on/off state at session start so an unattended session can only tighten it

Guard is an opt-in safety net for irreversible bash commands. Its choices follow from two questions: can a user answer, and can the command be undone.

## Rules

- Interactive and unattended sessions start with guard off unless `ME_PI_GUARD=on` is set in the environment at session start. Read-only `delegate` workers (`ME_PI_RUN=1`) always start with guard on when `guard` is loaded, regardless of `ME_PI_GUARD`.
- In an unattended session (`ME_PI_UNATTENDED=1`), once guard is on (started with `ME_PI_GUARD=on` or turned on with `/guard on`), guard blocks instead of asking and refuses `/guard off`, because whoever types there (a supervisor, or whatever is typed next) is not the user.
- `ME_PI_GUARD` is read once, when the session starts, so the launcher, not the model, decides how a session starts. An unattended session that started off stays off until `/guard on`, and cannot be turned off again after that.
- An abort closes the confirm dialog, and guard denies even if an answer raced the abort.
- The main session is not asked about `commit --amend`, `rebase`, `filter-branch` or `branch -D`, since the reflog, `refs/original/` or `git fsck` can recover them. A worker is not trusted with them, and a rewrite that runs a command (`rebase --exec`, an editor override, a `filter-branch` command filter) asks in every session, since the reflog cannot undo what the command did.
- `filter-repo` always asks: by default it expires every reflog and prunes, so the old history cannot be recovered.

## Consequences

- Interactive and unattended sessions stay unguarded until the user opts in via `ME_PI_GUARD=on` or `/guard on`.
- Workers cannot amend, rebase or delete branches without a user's approval.
