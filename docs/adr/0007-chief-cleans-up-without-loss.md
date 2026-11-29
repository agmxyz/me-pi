# The chief removes worktrees and local branches when nothing can be lost

On 2026-11-28 we decided that the chief's script removes a task's worktree and local branch without asking when the task is `MERGED`, the forge confirms the PR merged and the local tip still matches, or when a dropped task has no commits beyond its base and a clean tree. Symlinks and rebuildable files do not block removal; other ignored files, changes, unmerged commits and moved tips do. The script itself calls git, so its checks are the protection. This supersedes the earlier decisions that the user alone runs cleanup and that no branch is deleted without the user.

## Considered options

- **Cleanup only by the user.** Rejected: removing a confirmed, unchanged result or an empty dropped task should not require manual work.

## Consequences

- Squash merges require a forced local branch deletion, guarded by the recorded and forge-confirmed facts.
- Every refusal needs a test; possible loss goes to the user.
