# A task is judged against the checkout its own run left, read as Pi exits by git commands that take no lock, and a worktree is never removed by force

The chief records the checkout each run left and rechecks it before it acts on the task again; a checkout it cannot explain goes to the user, and nothing is reset or restored.

## Rules

- The wrapper reads the checkout as Pi exits and publishes it with the exit status, because a later read could hold changes made since.
- `git status` runs with `--no-optional-locks`, so reading a checkout takes no lock in it.
- Ignored files are listed with `--untracked-files=normal` given explicitly, because with `status.showUntrackedFiles=no` in the user's config git lists no ignored file.
- A worktree removal is never forced. If `git worktree remove` fails partway, how much it removed is not known: nothing is recorded, and the next recheck finds what is there.
- Ignored files block a removal only after the user attached to a task in that checkout: the script made the worktree from tracked files, so until then every ignored file in it is the task's own product ([ADR 0007](0007-chief-cleans-up-without-loss.md), whose amendment adds `.env*` files). They are listed with `--ignored=matching`, because `traditional` reports a directory that holds only ignored files as the directory and hides a `.env` in it.
