# @agmxyz/pi-chief

[![check](https://github.com/agmxyz/me-pi/actions/workflows/check.yml/badge.svg)](https://github.com/agmxyz/me-pi/actions/workflows/check.yml)
[![npm](https://img.shields.io/npm/v/@agmxyz/pi-chief)](https://www.npmjs.com/package/@agmxyz/pi-chief)

Deterministic task and pull-request delivery for [Pi](https://github.com/earendil-works/pi).

In an interactive Pi session inside a Git repository, `/chief` claims the repo lease and drives headless `pi` sessions (**executors**) to write, check, commit, and deliver pull requests. Chief never edits repository files or runs builds directly.

Chief also works in an existing plain non-Git directory with the `none` landing; later external edits are surfaced for the user. `branch`, `pr`, and `base` require Git and are refused there. Plain-directory state lives under `${CHIEF_STATE_DIR}` or, when that is unset, `${XDG_STATE_HOME:-~/.local/state}/pi-chief`, so Chief stores nothing inside the plain directory.

## Two actors (+ optional companions)

- **Chief** (`@agmxyz/pi-chief`, `/chief`): the state machine and interactive Pi session. It splits work into tasks, writes briefs, watches runs, holds approvals, gates PRs, and merges them.
- **Executors** (headless `pi` sessions): single-task headless `pi` sessions that Chief starts in isolated Git worktrees, an existing checkout, or a plain directory to perform their assigned work.

Optional companions:

- **[`@agmxyz/pi-workers`](https://github.com/agmxyz/me-pi/blob/main/packages/pi-workers/README.md)**: read-only `delegate` workers (`scout`, `general`) for exploration, research, and review.
- **[`guard`](https://github.com/agmxyz/me-pi/blob/main/docs/extensions.md#guard)** (`extensions/guard.ts` from `me-pi`): opt-in risky-bash protection. Off by default; run `/guard on` or `/guard off` to change subsequent executor runs.

## How a run goes

1. **Start Chief:** Open an interactive Pi session in your Git repository or plain directory and run `/chief`.
2. **Assign work:** Describe tasks or issues. Chief writes briefs and launches headless `pi` executors in the landing's checkout or plain directory.
3. **Monitor runs:** Watch live executor tool calls above the editor. Chief answers grounded questions from named sources and escalates user questions (`/chief answer <task> <words>`).
4. **Approve and gate:** Review approval requests with `/chief approve` (or `ctrl+alt+a`). Chief runs PR gate checks, watches CI, and launches bounded fix rounds on failure.
5. **Merge and clean up:** Chief merges green PRs in per-base order and removes finished worktrees.

## Stalled runs

A live run has two clocks. Its deadline (90 minutes from launch) marks it `OVERDUE`. Its stall time (15 minutes, or `add <task> --stall <minutes>`, a whole number above 0) marks it `STALLED` when its `stream.jsonl` shows no progress for that long (most stream lines carry no time, so the last progress is dated by the next timestamped line or the file's last write, which can only make `STALLED` late, never early): `status` adds the line `STALLED: no progress for N min; last tool: <tool> "<command head>"`. Progress is a tool start or end, new message content, or new output from a running tool; keepalive usage entries such as `cache_warm` and repeated tool output are not. The chief is woken once per stalled run and you get one warning toast. Detection itself stops nothing; a run with no `stream.jsonl` yet is judged only by its deadline.

On a `STALLED` wake, the chief may `cancel` the run without asking and start one automatic fix round whose message quotes the pre-kill snapshot and requires a timeout on the hung command. Before signalling `SIGTERM` then `SIGKILL` to the run's process group, `cancel` writes `snapshot.md` into the run's directory (process tree, hung command with output tail, and the last 50 stream events) and records the stop cause as `stalled` (distinct from `overdue` and `crash`). The worktree and commits stay intact. A second stall of the same task hits the existing retry cap and goes to you (`/chief lift <task>`). `OVERDUE` runs without a stall still wait for you to decide whether to wait or `cancel`.

## Install

Requires Node ≥22.19.0 with `git`, `ps`, and `pi` on `PATH`. GitHub PR delivery also requires `gh`; GitLab merge request delivery on gitlab.com requires `glab`.

```sh
pi install npm:@agmxyz/pi-chief
```

Restart Pi or run `/reload`. Chief runs standalone with zero runtime dependencies, enforces its own repo write fence, and shows live executor tool activity above the editor.

### Optional companions

Install read-only workers from npm:

```sh
pi install npm:@agmxyz/pi-workers
```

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

To track `main` from Git instead of npm, load `"extensions/chief.ts"` from `git:github.com/agmxyz/me-pi`. Do not combine overlapping Git filter entries with the npm packages.

## Commands

Run `/chief` in an interactive Pi session inside the target Git repository or plain directory. `/reload` keeps the lease: the reloaded extension takes it up again in the same session, with its `chief` tool, badge and activity, and no takeover confirm. If the reloaded extension does not come back, typing `/chief` in the same session takes the lease up again. Quitting, `/new`, `/resume` and `/fork` release it.

When a pi-chief `.ts` file (top level or `extensions/`) changed on disk since the session loaded it, a typed `/chief` command runs nothing: it names the changed files and reloads Pi (or, while a response runs, asks you to `/reload`), and you type it again. The approval box refuses to open or to record a choice on changed code, names the files, and asks you to `/reload` first.

User-only commands in the Chief session:

- `/chief approve` or `ctrl+alt+a`: opens the oldest waiting approval request, one at a time. `/chief approve <task>` opens that task's request or records one approval for its next run.
- `/chief answer <task> <words>`: answers a task in `ASKED(user)`.
- `/chief drop <task>`: stops a task permanently; linked issues stay open.
- `/chief lift <task>`: resets the retry cap after two consecutive failures.
- `/chief cleanup <task> [task ...]`: removes each named worktree and keeps its branch.
- `/chief gc`: deletes `runs/*/stream.jsonl` of every finished (`MERGED`, `ACCEPTED` or `DROPPED`) task and prints how many files and bytes it reclaimed. Active and queued tasks are untouched, and `report.md`, `contract.md`, `stderr.log` and `events.jsonl` are kept. Automatic cleanup of a merged or dropped task's worktree deletes that task's run streams the same way.
- `/guard on` or `/guard off` (with `guard` loaded): sets guard for future executor runs. Live runs keep their initial state.

Drop, lift, cleanup and an answer in your words are only typed by you: the `chief` tool refuses them, and the chief asks you, with its recommendation, when one is due.

- `/chief trust` (or `/chief trust <task>` for a `pr` task, whose config is read from its base): opens a box showing the committed `.pi/chief.json` and its sha256, with "No" first, and records `config-trusted` for that hash only on "Yes". See [Trust](#trust).

Setup, in any Pi session in the repo (no lease needed):

- `/chief setup --check`: read-only report of the committed `.pi/chief.json` (absent, invalid, or valid with its sha256 and whether it is trusted), a legacy `config.json` to migrate, the forge adapter (`gh`, `glab` or none), the default branch, the merge methods the forge allows (project settings and the default branch's rules), the method `merge` would use for task PRs and for spec PRs, and the top-level `.env*` file names. It never opens a `.env*` file, runs no `setup`, and writes nothing.
- `/chief setup`: the same report, then a starter `.pi/chief.json` for you to commit. It writes nothing. The starter holds the `.env` copy `setup` and the `.env*` `notes` line of [Gitignored `.env` files](#gitignored-env-files) when a top-level `.env` exists, and is otherwise empty; with a legacy `config.json` it is that file's migration.

Both run in any mode: in print mode the report goes to standard output, and in JSON and RPC modes it is sent as a `chief` message. The `chief` tool and the script refuse `setup` and `trust`.

## Configuration (`.pi/chief.json`)

Commit `.pi/chief.json` to the repo to describe it to Chief. Every key is optional:

```json
{
  "base": "main",
  "setup": "test -f .env || cp \"$CHIEF_MAIN_CHECKOUT/.env\" .env",
  "check": "npm run check",
  "notes": ["Follow docs/coding-standards.md."],
  "protect": ["migrations/**"],
  "autoMerge": false,
  "maxParallel": 4
}
```

- `base`: the default base of a `pr` task when `add` has no `--base`; without it, the remote's default branch.
- `setup`: shell command run in each new worktree with `CHIEF_MAIN_CHECKOUT`, `CHIEF_TASK` (the task ID), and `CHIEF_WORKTREE` (the worktree path) set. Runs with Chief's environment outside `guard` and must be idempotent. Needs [trust](#trust).
- `check`: the repo's check. Each contract names it as the check the executor runs alone and quotes.
- `notes`: list of one-line rules appended to every executor contract. Applies with `guard` off too and grants no approval. A status mapping here opts into chief-only external tracker status sync ([docs/tracker-sync.md](docs/tracker-sync.md)).
- `protect`: list of glob patterns (`*` within a path segment, `**` across segments, `?` one character), matched against repo-relative paths with no leading `/`. A pattern starting with `/` or `./` or ending with `/` is refused, and so is a bare name that is a directory of the base's tree unless `<name>/**` is listed too: write `migrations/**` (keep `migrations` beside it only when it also names a base). A base whose name matches is a protected base, and a PR that changes a path matching one (old or new name) needs your approval, whatever its base. `.pi/chief.json` is always protected.
- `autoMerge`: `true` or `false`. `true` lets `merge` take a gated green PR into a protected base without your approval, as merge when green does; it needs [trust](#trust), and a `protect` path or a hold still blocks it.
- `maxParallel`: whole number from 1 to 4; at most this many tasks launch or run at once (4 without it).

Chief reads the file from the committed tree with `git`, never from a working tree or a task worktree: each run of a `pr` task fetches its base and reads `origin/<base>:.pi/chief.json`; everything else reads the main checkout's `HEAD`, and `status` also reads the last fetched base of each active `pr` task. An uncommitted edit is not read. Any other key or a value of the wrong type is refused, naming the key. A plain directory has no `.pi/chief.json` and runs with none of these keys.

The caps are fixed: at most 4 tasks run at once (fewer with `maxParallel`), 3 red-CI fix rounds per `pr` run, and 3 grounded answers from Chief per task before it escalates.

### Trust

Committing `.pi/chief.json` is not consent to run its shell command or to merge on its word, as a clone's file is whatever its authors wrote. While the file sets `setup` or `"autoMerge": true`, `launch`, `round` and `answer` refuse until you type `/chief trust` and choose "Yes" for that file's sha256, which records a `config-trusted` event in `events.jsonl`. Any change to the file changes its hash and needs trusting again. Only the most recently trusted hash counts: trusting a new version revokes the old one, so a file brought back to an older version (an executor can move `HEAD` in the main checkout) needs trusting again, and a default branch and a spec base with different `setup` ask again on each switch. A file that sets neither needs no trust. Strings may hold no control or format characters (bidi overrides, zero-width characters), and the trust box escapes every non-ASCII character, so what you read is what runs. `status` shows an untrusted file at `HEAD` and at the last fetched base of each active `pr` task. The event log is the trust store: a process that can write `events.jsonl` can forge trust, as it can an approval.

### Legacy `config.json`

`<repo>.worktrees/.chief/config.json` is no longer read. While it exists, every command that reads the config refuses and prints the `.pi/chief.json` to commit (`setupCommand` becomes `setup`, `contractNotes` becomes `notes`, and the removed keys are dropped); `/chief` and `/chief setup` show the same. Commit it, then delete the old file.

Merge methods come from the forge: `merge` takes the methods the forge allows for the base (GitHub: the repository's `allow_merge_commit`, `allow_squash_merge` and `allow_rebase_merge`, narrowed by a rule that requires linear history; GitLab: the project's `merge_method` and `squash_option`) and picks `squash`, then `merge`, then `rebase` for a task PR, and `merge`, then `squash`, then `rebase` for a spec PR (one whose head is another task's base). `gate` and `status` name the method `merge` would use now, with the allowed methods it was chosen from; `merge` decides it again when it runs. When the forge's methods or the base's branch rules cannot be read, or the forge allows none, the method is unknown and `merge` refuses.

### Merge authority

`merge <task>` decides at merge time, from the forge and the `.pi/chief.json` committed on the PR's base (fetched first), whether it needs your approval:

- A **protected base** is the default branch, a PR-only branch, a base whose rules cannot be read, or a base matching `protect`. It merges on your approval of the gated commit, on merge when green in force, or when the base's `.pi/chief.json` sets `"autoMerge": true` and that exact file is trusted.
- Any other base is **unprotected**: a gated green PR merges when the chief calls `merge`, without asking you.
- On any base, only your approval of the gated commit merges a PR when the base's `.pi/chief.json` cannot be read (its `protect` list is unknown), when the PR's changed paths match `protect` or include `.pi/chief.json`, when they cannot be read at the gated commit, or while the task is held. `hold` works on any `pr` task and voids merge when green; merge when green never lifts it, and `request --merge-when-green` refuses a held task. The hold stays: an approval pinned to an earlier commit no longer merges after the head moves, and the chief can hold again to revoke your approval.

On a refusal, `merge` and `status` name the reason (`merge refused: ...`) and route to `request <task> --merge`, whose box you approve.

See [Setup recipes](#setup-recipes) for per-repo patterns.

## Setup recipes

These recipes work on any stack and forge. Combine the ones a repo needs into one `.pi/chief.json`; each command is a single shell string, so join the steps of several recipes with `&&`. `setup` runs in the new worktree. Chief refuses a setup that leaves the worktree dirty or moves its branch or commit, so everything setup creates must be ignored by Git.

### Gitignored `.env` files

Copy secrets from the main checkout, and tell executors not to touch them:

```json
{
  "setup": "test -f .env || cp \"$CHIEF_MAIN_CHECKOUT/.env\" .env",
  "notes": ["Never read, print, or edit .env* files."]
}
```

- `.env` must be in `.gitignore`; otherwise the copy is an untracked file and setup fails on a dirty worktree.
- The `notes` line is instruction-only: `guard` does not block `.env` reads or writes, and Chief is not a sandbox. Do not copy in a secret an executor must not be able to read.

### Dependencies

Install per worktree when installs are fast or the tool writes into the dependency directory:

```json
{ "setup": "uv sync --frozen" }
```

```json
{ "setup": "test -d node_modules || npm ci" }
```

Or share the main checkout's dependencies read-only through a symlink:

```json
{
  "setup": "test -L node_modules || ln -s \"$CHIEF_MAIN_CHECKOUT/node_modules\" node_modules",
  "notes": ["Treat a linked node_modules as read-only: never run npm ci or npm install in this worktree. Report BLOCKED with any missing dependency."]
}
```

- Ignore the link with a pattern without a trailing slash (`node_modules`, not `node_modules/`): a slash pattern matches only directories, so the link shows as untracked and setup fails.
- An install through the link writes into the main checkout's dependencies, and `npm ci` empties them; use the link only where the `notes` rule holds.

### Git hooks

Linked worktrees run the main checkout's `.git/hooks/` (or an absolute `core.hooksPath`) without any setup. A relative `core.hooksPath` resolves inside each worktree, so a generated, ignored hooks directory (such as husky's `.husky/_`) is missing there and hooks do not run. Install hooks once in the main checkout, and keep hook installers out of worktrees:

```json
{ "notes": ["Never run pre-commit install or another hook installer: hooks are installed in the main checkout."] }
```

In a worktree, `pre-commit install` overwrites the main checkout's shared `.git/hooks/pre-commit`, or exits 1 when `core.hooksPath` is set.

To turn hooks off in Chief's worktrees while the main checkout keeps them, enable per-worktree config once in the main checkout:

```sh
git config extensions.worktreeConfig true
```

Then set the path per worktree in `setup`:

```json
{ "setup": "git config --worktree core.hooksPath /dev/null" }
```

If the main `.git/config` sets `core.worktree` or `core.bare`, move them to the main checkout's `config.worktree` first (see `git help worktree`). Without `extensions.worktreeConfig`, `git config --worktree` exits 128 in a repo with linked worktrees and setup fails. The setting is written to that worktree's `config.worktree` under the main `.git` directory, so it leaves the worktree clean and goes away with it.

### Per-task resources

Derive per-task names and ports from `CHIEF_TASK`. Task IDs may start with a digit and contain hyphens, so prefix and sanitize them before using them as SQL identifiers or hostnames. This Postgres example writes the task's database into the copied `.env`; drop it yourself once the task is done:

```json
{
  "setup": "db=test_$(printf '%s' \"$CHIEF_TASK\" | tr -c 'a-z0-9' '_'); cp \"$CHIEF_MAIN_CHECKOUT/.env\" .env && printf 'DATABASE_URL=postgres:///%s\\nPORT=%s\\n' \"$db\" $((20000 + $(printf '%s' \"$CHIEF_TASK\" | cksum | cut -d' ' -f1) % 1000 * 10)) >> .env && { psql -lqt | cut -d'|' -f1 | grep -qw \"$db\" || createdb \"$db\"; }"
}
```

- For task `417-setup-recipes` the database is `test_417_setup_recipes` and the ports start at a block of ten derived from the ID; two IDs may share a block, so check that a port is free before binding when that matters.
- Setup may run again on a retried launch, so create only what is missing.
- Postgres truncates identifiers past 63 bytes; keep task IDs short or cut the name (`| cut -c1-58`) so a rerun finds the database it made.

### Check command, test policy, and standing rules

- Put the repo's check in `check` and its test policy in `notes`, one rule per line, so every executor contract carries them:

  ```json
  { "check": "make check", "notes": ["Run tests with `pytest -x`; never skip or weaken a test to pass."] }
  ```

- Choose the branch a task starts from and merges into with `add <task> --base <branch>`; without it, a `pr` task uses `base`, or else the remote's default branch.
- Keep standing rules that are not one-liners for every executor (decisions, preferences, why a task was split) as files in Chief's notes area (the `/chief` activation message names its path as the one exempt from the `edit` and `write` block), and have the chief copy what applies into each brief.

### Trusted script paths

`setup` runs outside `guard` with Chief's environment. Move a long recipe into a script in the main checkout and call it by absolute path, never by a path relative to the worktree: a relative path runs whatever the task branch contains.

```json
{ "setup": "sh \"$CHIEF_MAIN_CHECKOUT/scripts/chief-setup.sh\"" }
```

## Architecture

`@agmxyz/pi-chief` has zero runtime dependencies, zero imports outside the package root, and no build step (`chief-cli.mjs` strips TypeScript natively on Node ≥22.19). Chief loads `SKILL.md` dynamically on `/chief` activation and does not expose it in Pi's `/skill:` list (`pi.skills: []`); it reads `docs/spec-flow.md`, `docs/edge-cases.md` and `docs/tracker-sync.md` only when `SKILL.md` points it there.

Modules form a strict acyclic graph with one owning module per invariant:

- **Core engine (Layers 0-8, no Pi TUI imports):**
  - **Layer 0:** `types.ts` (domain types, refusal errors), `guard-protocol.ts` (`pi.events`/env constants), `forge.ts` (`Forge` seam, GitHub and gitlab.com adapters, chosen by the `origin` URL).
  - **Layer 1:** `store.ts` (SQLite lock, event log, `.pi/chief.json` validation and trust), `workspace.ts` (plain-directory places and content hashing).
  - **Layer 2:** `git.ts` (Git and plain checkout inspection, worktrees), `contract.ts` (brief validation, fenced contracts).
  - **Layer 3:** `process.ts` (process ownership, the poll's reconcile, headless `pi` launch), `setup.ts` (`/chief setup` inspection, report and starter `.pi/chief.json`).
  - **Layer 4:** `delivery.ts` (PR gate, per-base merges, cleanup).
  - **Layer 5:** `approvals.ts` (approval requests, merge-when-green), `status.ts` (status views).
  - **Layer 6:** `runner.ts` (`Runner` implementation).
  - **Layer 7:** `cli.ts` (CLI dispatch).
  - **Layer 8:** `chief-cli.mjs` (executable entrypoint).
- **Extension layer (`extensions/`):** `extensions/chief.ts` (entrypoint: wires the modules below, the write fence, session start and shutdown), `extensions/chief-lease.ts` (the held lease and its cached places), `extensions/chief-activate.ts` (`/chief` claim and activation message), `extensions/chief-commands.ts` (typed `/chief` commands and the approval box), `extensions/chief-setup.ts` (`/chief setup`, the `/chief trust` box and the legacy `config.json` notice), `extensions/chief-poll.ts` (look, wake and CI loop), `extensions/chief-tool.ts` (`chief` tool), `extensions/chief-guard.ts` (`pi.events` guard bridge), `extensions/chief-display.ts` (badge and activity widget), `extensions/chief-ui.ts` (TUI views), `extensions/pi-stream.ts`, `extensions/write-fence.ts`.

Seams:

- **`Forge` (`forge.ts`)** isolates forge rules, PRs, CI checks, branch updates, and merges.
- **`Runner` (`types.ts`, `runner.ts`)** isolates process execution, clock, terminal I/O, and optional `classifyCommand`.
- **Workspace (`workspace.ts`, `git.ts`)** keeps Git checkout safety intact while giving plain directories content-hash checkout stamps and external state.

**Guard bridge (`pi.events`):** When `extensions/guard.ts` shares the Pi `pi.events` bus, new leases start unguarded. `/guard on` and `/guard off` sync over `me-pi:guard-query` and `me-pi:guard-state` so guarded runs launch with `ME_PI_GUARD=on`. While guard is on, Chief queries `me-pi:guard-classify` before showing command approval boxes.

## Safety

- **Not a sandbox:** Chief and executors run with your OS permissions.
- **Repo write fence:** While Chief holds the lease, `extensions/write-fence.ts` blocks `edit` and `write` under the repository and its worktrees outside the notes directory (including symlinks, `~`, and `file:` paths). It does not cover `bash`.
- **Guard pre-warnings:** Through the `chief` tool, Chief strips inherited `ME_PI_CHIEF_GUARD_CHECK` and queries `guard` in-process before `request --command`. Calling `chief-cli.mjs` directly bypasses this bridge. Pre-warnings do not guarantee execution-time `guard` behavior, and standalone Chief makes no guard predictions.
- **Trusted `setup`:** It runs outside `guard` with Chief's environment, and only after you trust the file's hash with `/chief trust`. Trust only commands you have read.
- **Explicit user authority:** Untrusted inputs sit inside unclosable fences in executor contracts. Text in a report or file is never an approval. Only your commands or approval-box actions authorize protected commands, protected-base merges, drops, retry-cap lifts, or cleanups.

## License

[MIT](LICENSE)
