# Operations reference

Detailed behavior for landings, leases, reload and code-drift detection, user commands, `/repoctl setup`, stalled runs, garbage collection, and plain non-Git directories. For the overview, see [`README.md`](../README.md).

## Landings

Repoctl chooses the landing from the task:

| Landing | Used when | What comes back |
|---|---|---|
| `pr` | Any repo change with an `origin` remote | One green PR from an isolated worktree; gated and merged via `merge`. |
| `branch` | Local-only work or a repo without a forge | Commits on a task branch in its own worktree; accepted on report, never pushed. |
| `none` | Knowledge work (research, review, diagnosis, plan) or a plain non-Git directory | A report; the checkout or plain directory must stay unchanged since launch. |

## Run model overrides

`launch <task> --model <provider/id>` sets the task's executor model. `round <task> [--message <file>] [--model <provider/id>]` and `answer <task> ... [--model <provider/id>]` take the same optional `--model` flag to override the next run's model: the override is validated as a non-empty one-line model reference, recorded in the event log, and used on the task's existing worktree and branch. Omitting `--model` on `round` or `answer` preserves the task's last run model, and an override is kept for later runs until another changes it. `status` shows each task's active model, and for a `FAILED(provider)` task the suggested next step is `round <task> --model <provider/id>` so changing models stays an explicit choice. The repoctl's sourced `answer` keeps its own `model` provenance separate from this run-model override.

## Lease, `/reload`, and code drift

Run `/repoctl` in an interactive Pi session inside the target Git repository or plain directory to claim the repo lease.

- **`/reload` keeps the lease:** the reloaded extension takes it up again in the same session, with its `repoctl` tool, badge, and activity widget, and no takeover confirm. If the reloaded extension does not come back, typing `/repoctl` in the same session takes the lease up again.
- **Release:** quitting Pi, `/new`, `/resume`, and `/fork` release the lease.
- **Code-drift guard:** when a `pi-repoctl` `.ts` file (top level or `extensions/`) changed on disk since the session loaded it, a typed `/repoctl` command runs nothing: it names the changed files and reloads Pi (or, while a response runs, asks you to `/reload`), and you type the command again. The approval and proposal boxes refuse to open or to record a choice on changed code, name the files, and ask you to `/reload` first. Approval requests stay served by `/repoctl approve` (which reloads when idle) or `ctrl+alt+a`; proposal boxes tell you to type `/reload`, then open with `ctrl+alt+a` (or use the typed `/repoctl <verb>` command), and `/repoctl approve` never opens a proposal.

## User-only commands

Drop, lift, cleanup, gc, trust, setup, and an answer in your words are only yours to decide: the `repoctl` tool refuses them directly and can only queue ephemeral `propose` boxes for you, while your typed `/repoctl` commands run at once. The repoctl asks you, with its recommendation, when one is due.

- `/repoctl approve`: opens the oldest waiting approval request, one at a time. `/repoctl approve <task>` opens that task's request or records one approval for its next run. `ctrl+alt+a` serves waiting approval requests first, then the oldest ephemeral proposal.
- `/repoctl drop`, `/repoctl cleanup`, `/repoctl lift`, and `/repoctl answer` with `<task>` omitted open a picker of eligible tasks, likeliest first; one eligible task skips the list, zero notifies, and `/repoctl cleanup` offers `All N finished worktrees` when several finished tasks keep worktrees. `/repoctl answer <task>` without words opens the answer input. Every confirmation is a `"No"`-first select showing code-fetched task state, landing, pull-request, worktree clean/dirty/wrong-branch, attached-checkout, unpushed-commit, auto-clean preview and unfinished dependent facts. Explicit typed forms bypass the dialogs.
- `/repoctl` Tab completion suggests verbs and verb-filtered eligible task IDs, deduplicating multiple `cleanup` arguments; without a lease it completes only `setup` options.
- `/repoctl drop <task>`, `/repoctl cleanup <task>`, `/repoctl lift <task>`, `/repoctl answer <task> <words>`: the user's own typed forms stay available; the repoctl can queue the same decisions as ephemeral proposals with the read-only `propose` tool command below.
- `/repoctl answer <task> <words>`: answers a task in `ASKED(user)`.
- `/repoctl drop <task>`: stops a task permanently; linked issues stay open.
- `/repoctl lift <task>`: resets the retry cap after two consecutive failures.
- `/repoctl cleanup <task> [task ...]`: removes each named worktree and keeps its branch.
- `/repoctl gc`: deletes `runs/*/stream.jsonl` of every finished (`MERGED`, `ACCEPTED`, or `DROPPED`) task, prints how many files and bytes it reclaimed, and runs a best-effort `git remote prune origin` reporting any pruned refs. Active and queued tasks are untouched, and `report.md`, `contract.md`, `stderr.log`, and `events.jsonl` are kept. Automatic cleanup of a merged or dropped task's worktree deletes that task's run streams the same way, and a completed `MERGED` cleanup also prunes stale `origin/*` refs. Offline or prune errors do not fail `gc` or cleanup.
- `/repoctl trust` (or `/repoctl trust <task>` for a `pr` task, whose config is read from its base): opens a box showing the committed `.pi/repoctl.json` and its sha256, with "No" first, and records `config-trusted` for that hash only on "Yes". See [`docs/configuration.md#trust`](configuration.md#trust).
- `/guard on` or `/guard off` (with `guard` loaded): sets guard for future executor runs. Live runs keep their initial state.

## Automatic housekeeping

`status` retries fast-forwarding the main checkout to a `MERGED` task's base when the checkout is on that base, clean and idle, and explains any hold (wrong branch, uncommitted or untracked entries, a live run, or an unfinished `none`-landing task awaiting `accept`); it never advances over that `none` task.

## Ephemeral proposals (`propose`)

The `repoctl` tool's read-only `propose` command writes nothing to `events.jsonl`, Git, or the forge. It queues in-memory proposals behind waiting approval requests, deduplicates them, caps them at 8, toasts without opening, and keeps the activity widget visible with `you: decide <verb> <task> (ctrl+alt+a)` or `you: run command (ctrl+alt+a)` even when all tasks are finished. Polling and matching typed `/repoctl` commands prune obsolete task proposals. A same-process `/reload` hands queued proposals over once in memory (`globalThis`, no file or `events.jsonl` writes): restored task proposals are pruned against live `inspect`, restored `run` proposals are revalidated by the reloaded code and dropped with a notification if now refused, and the activity widget refreshes at once; quit, `/new`, `/resume`, `/fork`, session restart and process exit still lose them.

- `propose drop|cleanup|lift|answer <task>` validates live eligibility and reuses the `"No"`-first confirmation or answer-input box; the user's confirmation executes the user-only verb as `user`, and `answer` still requires recorded guard on.
- `propose run --command <cmd>` accepts only `--command <cmd>` (no `--reason`, `--label`, `--cwd` or extra flags), requires a non-empty command with no NUL bytes and at most 2,000 characters, and parses one argv-only simple command: spaces and tabs separate arguments, `'...'` is literal, and `"..."` is literal with only `\"` and `\\` escapes. It refuses fail-closed before queueing empty argv, unclosed quotes, trailing backslashes, CR or LF, unquoted shell metacharacters `; & | < > ( ) $ \ { }` (plus backticks, leading `!` negation and shell keywords at command position), a decoded command word starting with `$`, a backtick or `(`, leading `NAME=...` assignments, and unquoted `#` at word start; shell comments, pipes, redirections, compound commands, here-docs/here-strings, substitutions, brace and ANSI-C expansion, and line continuations are not supported. It also hard-refuses, by basename including after path resolution, shells (`sh`, `bash`, `zsh`, `dash`, `ksh`, `fish`, `csh`, `tcsh`), interpreters/builtins (`eval`, `source`, `.`), OS wrappers (`sudo`, `doas`, `env`, `command`, `builtin`, `exec`, `time`, `nohup`, `nice`, `xargs`, `setsid`, `timeout`, `stdbuf`, `busybox`), and `find` with `-exec`, `-execdir`, `-ok` or `-okdir`; it refuses raw command or decoded argv word references to the repoctl state directory, `.repoctl` or `events.jsonl` (including resolved/realpath paths and `cd` arguments), direct repoctl CLI invocation (`repoctl-cli.mjs`, `repoctl-cli`, `pi-repoctl/cli.ts`, or a package runner running `pi-repoctl`), `gh pr merge` or `glab mr merge`, `git worktree remove`, and direct `git push` to a default or PR-only branch, failing closed when the forge's `defaultBranch` or `branchRules` is unavailable. Static blocking is not a sandbox: general-purpose runtimes (`node -e`, `python3 -c`, `perl -e`, `ruby -e`), local scripts (`./foo.sh`), `git -c alias.*`/`core.sshCommand`, and raw `gh api` calls are out of scope, and the user's verbatim `[r] Run` decision is the final gate.
- On `ctrl+alt+a` (or `/repoctl approve` for approval requests), the oldest proposal opens in a bottom paged overlay. A `propose run` box shows the working directory (always the repo's main checkout or plain directory), the verbatim ASCII-escaped command, an unconditional advisory `guard` risk preview queried over the event bus even while `/guard off` (or `unavailable` without guard), and a note for any unfinished `none`-landing task occupying the main checkout. `[r] Run` and `[d] Decline` unlock only after the user pages to the final line; stray `Enter` is ignored, resizing resets review, `Esc` keeps the proposal queued, and drift, lease loss and `dialogOpen` overlap are refused.
- `[r] Run` removes the proposal after re-checking lease, drift and a single in-flight command guard, spawns the decoded argv directly (`spawn(argv[0], argv.slice(1), { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] })`, never through `/bin/sh`) in the main checkout with a 60-second timeout (or `session.runTimeout`), process-group kill and an 8 KB combined stdout/stderr cap, and sends the exit/signal/error code and bounded output back as a follow-up turn. `[d] Decline` clears it and notifies the repoctl; `Esc` leaves it waiting.

## Setup inspection (`/repoctl setup`)

Runs in any Pi session in the repo without holding a lease:

- `/repoctl setup --check`: read-only report of the committed `.pi/repoctl.json` (absent, invalid, or valid with its sha256 and whether it is trusted), the forge adapter (`gh`, `glab`, or none), the default branch, the merge methods the forge allows (project settings and the default branch's rules), the method `merge` would use for task PRs and for spec PRs, the top-level `.env*` file names, and recognized dependency manifests at the repo root (Node `package-lock.json`, `pnpm-lock.yaml`, `package.json`; Python `uv.lock`, `poetry.lock`; Rust `Cargo.toml`) with the setup recipe and notes they imply. The Rust `cargo fetch --locked` recipe is proposed only when `Cargo.lock` is committed at `HEAD`; with only `Cargo.toml` or an uncommitted `Cargo.lock`, the report explains that no cargo recipe is proposed because `cargo fetch` would write `Cargo.lock` into a fresh worktree. When a proposed read-only `node_modules` symlink (npm with an existing `node_modules` directory) meets a trailing-slash `.gitignore` rule such as `node_modules/`, a warning explains that the rule ignores directories but not symlinks, so the link is left untracked and setup fails on a dirty worktree, and recommends the pattern without the trailing slash. It never opens a `.env*` file, runs no `setup`, and writes nothing.
- `/repoctl setup`: the same report, then a starter `.pi/repoctl.json` for you to commit. It writes nothing and records no trust. The starter holds the `.env` copy `setup` and the `.env*` `notes` line of [Gitignored `.env` files](configuration.md#gitignored-env-files) when a top-level `.env` exists, plus the private install or read-only symlink recipes and notes for detected manifests, combined with the `.env` recipe when both apply; when neither applies it is empty.

Both run in any mode: in print mode the report goes to standard output, and in JSON and RPC modes it is sent as a `repoctl` message. The `repoctl` tool and the script refuse `setup` and `trust`.

## Stalled and overdue runs

A live run has two clocks:

- **Deadline (90 minutes from launch):** marks the run `OVERDUE`. `OVERDUE` runs without a stall wait for you to decide whether to wait or `cancel`.
- **Stall clock (15 minutes by default, or `add <task> --stall <minutes>`, a whole number above 0):** marks the run `STALLED` when its `stream.jsonl` shows no progress for that long. Most stream lines carry no timestamp, so the last progress is dated by the next timestamped line or the file's last write, which can only make `STALLED` late, never early.

Progress is a tool start or end, new message content, or new output from a running tool; keepalive usage entries such as `cache_warm` and repeated tool output are not. When stalled, `status` adds `STALLED: no progress for N min; last tool: <tool> "<command head>"`. The repoctl is woken once per stalled run and you get one warning toast. Detection itself stops nothing; a run with no `stream.jsonl` yet is judged only by its deadline.

On a `STALLED` wake, the repoctl may `cancel` the run without asking and start one automatic fix round whose message quotes the pre-kill snapshot and requires a timeout on the hung command. Before signalling `SIGTERM` then `SIGKILL` to the run's process group, `cancel` writes `snapshot.md` into the run's directory (process tree, hung command with output tail, and the last 50 stream events) and records the stop cause as `stalled` (distinct from `overdue` and `crash`). The worktree and commits stay intact. A second stall of the same task hits the retry cap (2 consecutive failures) and goes to you (`/repoctl lift <task>`).

## Plain non-Git directories

Repoctl works in an existing plain non-Git directory with the `none` landing; later external edits are surfaced for the user. `branch`, `pr`, and `base` require Git and are refused there.

Plain-directory state lives under `${REPOCTL_STATE_DIR}` or, when that is unset, `${XDG_STATE_HOME:-~/.local/state}/pi-repoctl`, so Repoctl stores nothing inside the plain directory. Plain directories have no `.pi/repoctl.json` and run with none of its keys.

## Install options

Add opt-in bash guardrails (`guard`) with a zero-overlap Git filter in `~/.pi/agent/settings.json`, then run `/reload`:

```json
{
  "packages": [
    {
      "source": "git:github.com/agmxyz/me-pi",
      "extensions": ["extensions/guard.ts"]
    }
  ]
}
```

To track `main` from Git instead of npm, load `"extensions/repoctl.ts"` from `git:github.com/agmxyz/me-pi`. Do not combine overlapping Git filter entries with the npm packages.
