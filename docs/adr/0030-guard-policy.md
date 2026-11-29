# Guard asks before irreversible bash, refuses when no user can answer, trusts recoverable rewrites in the main session, and fixes its on/off state at session start so an unattended session can only tighten it

Guard is a safety net for irreversible bash commands. It asks with a UI, blocks without one or in an unattended session, and treats history rewrites the reflog can recover as safe in the main session but not in workers. Other extensions read guard's state through events. Guard reads `ME_PI_GUARD` once when the session starts, and in an unattended session (`ME_PI_UNATTENDED=1`) `/guard off` is refused because no one can approve commands there.

## Rules

### State and events

- `GUARD_STATE_EVENT` is emitted after every `/guard on` or `/guard off`, whether or not it changed anything.
- `GUARD_QUERY_EVENT`: guard calls the query callback before `emit` returns; a session whose settings do not load guard never calls it.
- `ME_PI_GUARD` is read once at session start; changing the variable afterwards changes nothing.

### Unattended sessions

- `/guard off` is refused in an unattended session: whoever types there (a supervisor) is not the user. A session the launcher started off stays off.
- In an unattended session started with `ME_PI_GUARD=off`, `/guard off` is refused with a note saying guard is off because of its launcher, and guard stays as the launcher set it.
- Once `/guard on` is run in an unattended session, guard cannot be turned off again.
- In an unattended session guard blocks instead of confirming, because a confirm is answered by whatever is typed there next.
- An abort closes the confirm dialog, and guard denies even if an answer raced it.

### History rewrites

- `classify` with `historyRewrites: false` (main session) skips `commit --amend`, `rebase`, `filter-branch` and `branch -D`, since the reflog, `refs/original/` or `git fsck` can recover them; workers pass true.
- Rewrites that run a command (`rebase -x`, a `filter-branch` command filter or `--setup`, an editor override on `rebase`/`commit --amend`) and git options or env that run a command ask in both modes.
- `filter-repo` always asks: by default it expires every reflog and prunes, so the old history cannot be recovered.
- `rewriteRunsCommand`: a resumed rebase still opens the editor, so an editor override asks before the resume check.

### Command context

- `classify` checks whether TMPDIR may change on the unstripped command, because a dropped message or heredoc body could hide a rebinding.
- The session's branch is read before the command runs, so it says nothing about the target after `cd`, `git checkout`/`switch`, or `git -C`/`--git-dir`/`--work-tree`.

## Consequences

- Workers cannot amend, rebase or delete branches without a user's approval.
- An unattended launcher, not the model, decides whether its session runs without guard.
