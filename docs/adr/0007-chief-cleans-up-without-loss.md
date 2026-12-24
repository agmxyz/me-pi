# The chief removes worktrees and local branches when nothing can be lost

> **Amended** ([#559](https://github.com/agmxyz/me-pi/issues/559)). `attach` is gone, so nothing records that a user put a file in a task worktree. Automatic cleanup now also keeps a worktree with an ignored `.env*` file that is missing from the main checkout or differs there; a link is safe to remove. Manual cleanup still deletes ignored files, and its confirmation lists them. Other ignored files, such as a local database, and any `.env*` inside an ignored directory are still deleted by automatic cleanup: blocking on every ignored file would keep every worktree with `node_modules`. The attached rule below applies only to old logs.

The chief's script removes a task's worktree and local branch without asking when nothing can be lost by it: a merged task whose merge the forge confirms and whose local tip still matches, or a dropped task with no commits beyond its base and a clean tree. The script itself calls git, so its own checks are the protection.

Ignored files block a removal only when the user ever attached to a task in that checkout. The script makes a task's worktree from tracked files only, so every ignored file found there was produced by the task's setup or its coordinator, unless the user had a session there and may have put one in. This rule replaced a list of rebuildable paths, which had to name each ecosystem's directories.

## Considered options

- **Cleanup only by the user.** Rejected: removing a confirmed, unchanged result or an empty dropped task should not require manual work.

## Consequences

- After a squash merge the branch's commits are not contained in the base, so git cannot tell that the branch is merged: the local branch delete is forced, and rests on the recorded tip and the forge's confirmation instead.
