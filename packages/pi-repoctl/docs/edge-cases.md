# Repoctl: edge cases

Rare paths and details for the repoctl. `SKILL.md` holds the rules and points here for the no-adapter and merge-failure paths.

## Landing details

`pr` takes `--base <branch>` (default the remote's default branch, which must be on the remote), `--head <branch>` (default the task's name) and `--issue <n>` per issue; `base <name>` pushes a new spec branch. The worktree is cut from the remote's head branch if it exists, else its base. Read-only `none` tasks may run in the main checkout in parallel. For `none` and `branch`, `accept` refuses when the checkout is not as the run left it, and that goes to the user. Direct pushes to protected branches need the PR route: the script refuses a request to push directly to a PR-only branch.

## Answer references

`answer --ref` is the brief's line, `#<n>` for an issue, a repo path with its line, or a note's file under the notes area. The script checks that the source is named and that a file it names exists.

## A `pr` task without a forge adapter

The script makes no call to the forge, and `gate` and `merge` refuse it. Accept it only after all four, in this order:

1. a report shows the pipeline green on the exact head commit;
2. the user says, in their own words, to merge it; approving in the box without a note is not enough;
3. a round, whose contract quotes those words, merges it and reports the merge request's state and the merge commit, each with the command output;
4. then `accept`.

Until then it stays `REPORTED` and its dependents stay queued. Never merge it yourself, and leave its worktree to the user's `/repoctl cleanup`. To get the user's words, file `request <task> --action merge --target <merge request> --reason <reason>` and ask them to approve with a note that says to merge.

## When `merge` or `status` reports instead of merging

A `merge <task>` that needs the user (a protected base, a `protect` path, a hold) refuses without an approval, names why and the request route, and merges nothing; while `status` says `approve in the box`, wait. If the gate changes, get a new gate and follow `status` again. Merge when green is voided for a task that waited on the user or failed twice in a row; `status` shows each approval in force or voided, and each merge made without a box.

- **Behind.** A PR behind a base that requires it up to date is not merged: `merge <task>` updates it by merging the base in and returns the task to `REPORTED`. Review the new head, gate it once CI finishes, and call `merge <task>` again: neither review nor pinned approval carries to the new head, so a protected base refuses until the user approves a new request. Merge when green survives it and needs no new request, unless the update leaves the task `ASKED(user)`, which voids it.
- **Base reserved.** Merge and update writes take turns per base; different bases proceed independently. If a write is in progress, retry when it finishes. If a reservation names a holder, finish its gate and merge first or retry after the deadline in the refusal. An updated holder keeps its turn while it regates; an unknown outcome can hold it until resolved. The turn expires after one hour, even if the holder retries.
- **Conflict.** If the forge refuses the update, or the PR conflicts with its base, start a round whose message has the executor merge `origin/<base>` in, resolve the conflict, run the check and push, never rebasing or forcing; re-review that fix before you gate it, as a change after the last review. A conflict whose winning side the executor cannot decide goes to the user.
- **Head moved.** `status` returns a gated task whose head moved to `REPORTED`: read the new work and gate again.
- **Outcome unknown.** Read `status` before retrying; retry only when it says the PR is still open at the gated commit.
- **Merged or closed by hand.** If the user merged a PR by hand, read `status` to see where it merged; if they closed it without merging, ask whether to drop the task or reopen the PR.

After a merge the script removes the task's worktree and local branch itself when nothing can be lost, and fast-forwards the main checkout only when it is on the base, clean and idle; `status` retries that fast-forward on later calls once the checkout clears, leaves it untouched while a live run or an unfinished `none`-landing task awaiting `accept` occupies it, and says what it kept and why (wrong branch, uncommitted or untracked entries) and how far the local base is behind. `/repoctl gc` and completed `MERGED` automatic cleanup run a best-effort `git remote prune origin` and ignore offline or prune errors. Leave other worktrees to the user's `/repoctl cleanup`, which keeps the branch; never remove a worktree or branch yourself.

## Proposal boxes and `propose run`

The read-only `propose drop|cleanup|lift|answer <task>` and `propose run --command <cmd>` tool commands queue proposals in memory behind approval requests; they append zero `events.jsonl` events, cap at 8, deduplicate, and keep the activity widget showing `you: decide <verb> <task> (ctrl+alt+a)` or `you: run command (ctrl+alt+a)` even when every task is finished. Typed `/repoctl approve` opens approval requests only; `ctrl+alt+a` opens the oldest approval request first, then the oldest proposal. `Esc` keeps a proposal queued, `[d] Decline` clears it and sends the repoctl a message, and the user's choice comes back as a message. Proposal boxes refuse on drift, lease loss and while another dialog is open; on drift they tell you to type `/reload`, then open with `ctrl+alt+a` (or use the typed `/repoctl <verb>` command), never `/repoctl approve`, which stays approvals-only. Proposals survive a same-process `/reload` through a one-shot process-local handoff with no file or `events.jsonl` writes: restored task proposals are pruned against live `inspect`, restored `run` proposals are revalidated by the reloaded code and dropped with a notification if now refused, and the activity widget reappears at once; quit, `/new`, `/resume`, `/fork`, session restart or process exit lose them.

`propose run` takes only `--command <cmd>` (non-empty, no NUL, at most 2,000 characters; no `--reason`, `--label` or `--cwd`) and parses one argv-only simple command: spaces and tabs separate arguments, `'...'` is literal, and `"..."` is literal with only `\"` and `\\` escapes. It refuses fail-closed before queueing empty argv, unclosed quotes, trailing backslashes, CR or LF, unquoted shell metacharacters `; & | < > ( ) $ \ { }` (plus backticks, leading `!` negation and shell keywords at command position), a decoded command word starting with `$`, a backtick or `(`, leading `NAME=...` assignments and unquoted `#` at word start; pipes, redirections, compound commands, here-docs/here-strings, substitutions, brace and ANSI-C expansion, comments and line continuations are unsupported invalid input. It hard-refuses, by basename including after path resolution, shells (`sh`, `bash`, `zsh`, `dash`, `ksh`, `fish`, `csh`, `tcsh`), interpreters/builtins (`eval`, `source`, `.`), OS wrappers (`sudo`, `doas`, `env`, `command`, `builtin`, `exec`, `time`, `nohup`, `nice`, `xargs`, `setsid`, `timeout`, `stdbuf`, `busybox`), and `find` with any `-exec`, `-execdir`, `-ok` or `-okdir`; it also refuses state-directory/`.repoctl`/`events.jsonl` references (raw text and decoded argv words resolved/realpath, including `cd` arguments), direct repoctl CLI invocation (`repoctl-cli.mjs`, `repoctl-cli`, `pi-repoctl/cli.ts`, or a package runner running `pi-repoctl`), `gh pr merge`/`glab mr merge`, `git worktree remove`, and direct pushes to default or PR-only branches, failing closed when the forge's `defaultBranch` or `branchRules` is unavailable. The paged bottom overlay shows the main checkout or plain directory, the verbatim ASCII-escaped command, an unconditional advisory `guard` preview queried even while `/guard off` (or `unavailable` when guard is not loaded), and a note for any unfinished `none`-landing task occupying the main checkout. `[r] Run` and `[d] Decline` unlock only on the last page; stray `Enter` is ignored and resizing resets review. Confirming re-checks lease, drift and the single in-flight guard, removes the proposal, spawns the decoded argv directly without `/bin/sh` in the main checkout with a 60-second timeout (or `session.runTimeout`), process-group kill and an 8 KB combined stdout/stderr cap, and relays the exit/signal/error code and bounded output to the repoctl as a follow-up turn. `propose run` is not a sandbox: general-purpose runtimes (`node -e`, `python3 -c`, `perl -e`, `ruby -e`), local scripts (`./foo.sh`), `git -c alias.*`/`core.sshCommand`, and raw `gh api` calls are out of scope for static pre-queue blocking; the user's verbatim `[r] Run` confirmation is the final gate.

## Guard blocks

`guard` is off by default; only the user sets it with `/guard on` or `/guard off`, which apply to future executor runs. When `guard` blocked a command only running it would settle, quote the command and guard's reason to the user. An approval recorded for the task does not lift the block. `/guard off` lifts it for the next round, and `status` marks the `guarded` run. Answer a guard block yourself only when a named source decides it and the answer is to not run the command; never route around the block yourself.

## Asking the user

`SKILL.md` holds who acts without asking; these are the routes and details.

- A task in `ASKED(user)`: quote what was found, suggest an answer, and queue `propose answer <task>`.
- A needed protected command: file `request <task> --action <action> --target <target> --reason <reason> --command <the exact command>`.
- Two runs in a row failed: say what each found and queue `propose lift <task>`. After a `STALLED` cancel, start one snapshot-quoting fix round requiring a timeout on the hung command; a second stall of the same task goes to the user.
- An `OVERDUE` run: nothing stopped; recommend waiting or `cancel`. An unexplained run: `status <task>` says why; touch nothing of that task until it is explained.
- A queued task waits on one that releases nothing, a `branch` dependent needs the main checkout updated, the work grew past its brief or a new task was not asked for, or a result must be merged, pushed or published outside the `pr` flow.
- A task should be dropped or its worktree removed: queue `propose drop <task>` or `propose cleanup <task>`.
- Only the user approves a protected action (including a protected-base merge), drops a task, lifts the retry cap, removes a worktree or branch (never you), answers in their own words, or takes over a live lease.
- Drop, lift, cleanup and an answer in the user's words are the user's to decide: `propose drop|cleanup|lift|answer <task>` queues the box; never take them yourself. The user's choice comes back as a message.
- Ask with one recommended action beside each decision; give each command for the user alone in its own code block, on one short line, never inside a sentence.
