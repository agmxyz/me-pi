# A task is judged against the checkout its own run left, read only by git commands that change nothing, and a `branch` task's worktree is made at launch and removed only by the user's unforced `cleanup`

The chief records the checkout each run left as a branch, a commit and a tree fingerprint, read as Pi exits by git commands that change nothing. Before every run after the first, before `accept`, and after every `attach`, it rechecks the checkout against that record and against what the user was last shown. A difference the run itself left is the run's; a checkout that cannot be read, is on another branch, or whose commit or tree is not what the task's last run left moves the task to ASKED(user) with what was found, and nothing is reset or restored. This includes a change made by another task's run there, because the chief reviewed what this task's run left. A task with landing `branch` runs in a worktree of its own, `<repo>.worktrees/<task>`, on a new branch named for the task, made by one git command from the commit the launching chief checkout is at; the chief's own checkout is only read and is otherwise nothing to the task. The worktree is made after the reservation and before the contract, and is recorded (`worktree-created`). Only the user's `cleanup` removes it, with `git worktree remove` and never `--force`, only when no run can be using it, and refused whenever the removal could lose something. No branch is ever deleted, so a failure partway leaves state the next recheck finds rather than state the script guessed at.

## Rules

### Reading the checkout

- `look` / `STATUS`: the only git commands the script may run each read, and none changes a checkout.
- `look` runs `git status` with `--no-optional-locks` so it takes no lock and refreshes nothing on disk.
- `look`: a directory whose git top is elsewhere is not the recorded checkout; a directory that lost its own repository while inside another is not read, because git would answer for the one above.
- `topOf` keeps all of `--show-toplevel` but the newline, because a path may end in a space.
- `DETACHED` (`(detached)`) and `UNBORN` (`(initial)`) are what `git status --porcelain=v2 --branch` prints for no branch and no commit.
- `BEFORE_PATH` gives the number of fields before the path in each porcelain-v2 entry kind. A rename entry (`2`) is followed by its old path as its own entry.
- The fingerprint covers what `git status` lists (ignored files are not) and what each listed file holds, so a file changed again is another tree. Files over `HASHED_BYTES` (8 MiB) are fingerprinted by mode, size and mtime instead.
- `holds`: a listed (changed) file that cannot be read makes the tree impossible to tell apart, a tree nobody can vouch for, so it goes to the user; the run's end is still recorded.

### What the run left

- `wrap` / `leftBy`: the wrapper reads the checkout as Pi exits and publishes it with the exit status, because read later it could hold changes made since; what it is by the time someone looks is not what the run left.
- `wrap` / `leftBy`: a checkout the wrapper cannot read as pi exits is recorded as not known, not as whatever it is by the time someone looks.
- `leftBy`: when the run's end was recorded while the checkout could not be read, nothing says what the chief reviewed.
- `withCheckout`: a run-ending event that does not name what the run left is given the checkout as it is now, when it can be read. Its processes ended at a time nobody saw, so that is what it left only as far as anyone can say.

### Rechecks and findings

- `checkout-changed` is accepted wherever a run after the first may be reserved or the task accepted, and again while the user is asked.
- A run that ended with the checkout on another branch than the task's is the user's to look at, however it ended (`switched`).
- `mismatch`: changes the run itself left are explained by the run and are no reason to ask the user.
- `mismatch`: a commit that does not have the launch commit behind it is not a new commit on the branch as recorded.
- `mismatch` / `withCheckout`: a further commit on the recorded branch is not what the user was shown; it is found and recorded before any answer starts a run.
- `mismatch`: a checkout back on main, where the run did not leave it, is as recorded but not what the user was shown.
- `changed`: a checkout exactly as the user was last shown it is theirs to answer for and is not found again. Any other is shown first, including one that is back to what was recorded.
- `changed`: one stray file shown to the user does not cover a second one.
- `changed`: when the user removes a change, the tree is no longer as the run left it, so the task is theirs to answer for.
- `answer`: the user answers for the checkout as they were last shown it, and the run is told what was found; the task's branch stays the one recorded, and a run that ends on another branch is the user's to look at again.
- `answer` / `withCheckout`: while the checkout cannot be read no answer starts a run, and the finding is not recorded a second time; readable again and as the run left it, that is still not what the user was shown, so it is shown and then answered.
- `start` checks `free` before the recheck, because another task's run there would be read as this task's unexplained change.
- `free`: while another task's run is live in the checkout, the checkout is not judged at all.

### Accept

- `accept` asks `git merge-base --is-ancestor` whether the new commit has the launch commit behind it, because the log cannot say so. The rest of what `accept` needs is checked by the lifecycle.
- `accept`: a task is accepted against what its own run left; a commit another task's later run made there is not that.
- `accept`: uncommitted changes the run left are the run's; the task stays REPORTED, and a round can have them committed.

### Making a `branch` worktree

- `makeWorktree`: the worktree is made from the commit the chief's checkout is at, whatever that checkout's tree holds, by one git command; the chief's own checkout is only read.
- `makeWorktree`: a detached checkout has a commit, and that is all a base is.
- `launch` computes the worktree path with `realpathSync`, because `look` accepts a checkout only by the path git gives as its top.
- `start` / `makeWorktree`: a `branch` task whose launch failed before its worktree was recorded has no checkout to recheck yet, and the retry makes the worktree from the base the launch recorded.
- `start`: each step is in the log before the next: the reservation, the worktree, the wrapper; a launch killed between making the worktree and recording it leaves a worktree the next round finds exactly as it makes it.
- `makeWorktree` picks up what a killed earlier start made: a worktree exactly on the branch at the base and clean counts as made, and an existing branch at the base with nothing at the path is given its worktree. Anything else is left alone and the launch fails.
- A reservation happens only in a checkout that was read, so a `removed` worktree has been put back and is recorded as `made` again.
- `mismatch`: what is there on another branch is the user's to look at, like any checkout a run ended on another branch in.
- `mismatch`: a commit that does not have the base behind it is not ahead of it.
- `mismatch`: what the chief's own checkout is at or holds is nothing to a `branch` task.
- `answer` / `round`: while the worktree is gone, the user's answer starts no run, since there is nothing to run in.

### Cleanup

- `cleanup` / `accept`: no command that forces a removal or deletes a branch is ever run by the script.
- `cleanup` is never accepted under a run or an attached session. A QUEUED task has no worktree yet.
- A cleanup on a task that is not ACCEPTED or DROPPED leaves it without a checkout, so the task becomes ASKED(user).
- `accept` / `cleanup`: an accepted task's worktree is removed, and the task stays ACCEPTED at its commit.
- `cleanup` is refused while any process of the task's last run is left, because a command of the coordinator's may have outlived Pi and still write there.
- `cleanup`: when the run is unexplained (the wrapper is gone and pi runs), the user's cleanup is refused, and says why.
- `cleanup`: a process that holds the task's run lock, as a wrapper does, is trusted over anything the log says; under a live run the worktree is not removed, and after it, it is.
- `cleanup` creates the task directory before taking `run.lock`, because a log not written by `add` may lack it.
- `cleanup` is refused for a worktree that cannot be read, is not on the task's branch (its commits may be on no branch), or has changes, untracked files or ignored files.
- `IGNORED` passes `--untracked-files=normal` explicitly, because with `status.showUntrackedFiles=no` in the user's config git lists no ignored file.
- If `git worktree remove` fails and the worktree is still as it was, that is a refusal. Otherwise how much git removed is not known, and it is an error with nothing recorded, and the next recheck finds it.

**2026-11-29:** Cleanup of a script-created worktree refuses ignored files only when the user ever attached to a task in that checkout; tracked changes and unignored untracked files still refuse. The user's command accepts several tasks and keeps their branches.

## Consequences

- An unexplained change, including a user's own fix during `attach`, needs an answer, a drop or another attach before the task can go on.
- No answer or round starts a run on a checkout the user has not seen in its current state.
- The branch is kept for a later local merge, and the contract tells the coordinator not to merge it or remove the worktree.
- Leftover worktrees or branches after a partial failure are left for a recheck or the user, never removed by force.
