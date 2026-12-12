# @agmxyz/pi-chief

[![check](https://github.com/agmxyz/me-pi/actions/workflows/check.yml/badge.svg)](https://github.com/agmxyz/me-pi/actions/workflows/check.yml)
[![npm](https://img.shields.io/npm/v/@agmxyz/pi-chief)](https://www.npmjs.com/package/@agmxyz/pi-chief)

Deterministic task and pull-request delivery for [Pi](https://github.com/earendil-works/pi).

In an interactive Pi session inside a Git repository, `/chief` claims the repo lease and drives headless `pi` sessions (**executors**) to write, check, commit, and deliver pull requests. Chief never edits repository files or runs builds directly.

Chief also works in an existing plain non-Git directory with `none` and `in-place` landings. An `in-place` executor edits the directory directly and is accepted with its changes instead of making a commit; later external edits are surfaced for the user. `branch`, `pr`, and `base` require Git and are refused there. Plain-directory state lives under `${CHIEF_STATE_DIR}` or, when that is unset, `${XDG_STATE_HOME:-~/.local/state}/pi-chief`, so Chief stores nothing inside the plain directory.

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

A live run has two clocks. Its deadline (90 minutes from launch, or `add <task> --deadline <minutes>`) marks it `OVERDUE`. Its stall time (15 minutes, or `add <task> --stall <minutes>`, a whole number above 0) marks it `STALLED` when its `stream.jsonl` shows no progress for that long (most stream lines carry no time, so the last progress is dated by the next timestamped line or the file's last write, which can only make `STALLED` late, never early): `status` adds the line `STALLED: no progress for N min; last tool: <tool> "<command head>"`. Progress is a tool start or end, new message content, or new output from a running tool; keepalive usage entries such as `cache_warm` and repeated tool output are not. The chief is woken once per stalled run and you get one warning toast. Detection itself stops nothing; a run with no `stream.jsonl` yet is judged only by its deadline.

On a `STALLED` wake, the chief may `cancel` the run without asking and start one automatic fix round whose message quotes the pre-kill snapshot and requires a timeout on the hung command. Before signalling `SIGTERM` then `SIGKILL` to the run's process group, `cancel` writes `snapshot.md` into the run's directory (process tree, hung command with output tail, and the last 50 stream events) and records the stop cause as `stalled` (distinct from `overdue` and `crash`). The worktree and commits stay intact. A second stall of the same task hits the existing retry cap and goes to you (`propose <task> lift`). `OVERDUE` runs without a stall still wait for you to decide whether to wait or `cancel`.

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

- `/chief approve` or `ctrl+alt+a`: opens the oldest waiting approval request or decision, one at a time. `/chief approve <task>` opens that task's request or records one approval for its next run.
- `/chief answer <task> <words>`: answers a task in `ASKED(user)`.
- `/chief drop <task>`: stops a task permanently; linked issues stay open.
- `/chief lift <task>`: resets the retry cap after two consecutive failures.
- `/chief cleanup <task> [task ...]`: removes each named worktree and keeps its branch.
- `/chief gc`: deletes `runs/*/stream.jsonl` of every finished (`MERGED`, `ACCEPTED` or `DROPPED`) task and prints how many files and bytes it reclaimed. Active and queued tasks are untouched, and `report.md`, `contract.md`, `stderr.log` and `events.jsonl` are kept. Automatic cleanup of a merged or dropped task's worktree deletes that task's run streams the same way.
- `/guard on` or `/guard off` (with `guard` loaded): sets guard for future executor runs. Live runs keep their initial state.

You rarely type drop, lift, cleanup or answer: the chief proposes them with `propose <task> <drop|lift|cleanup>` or `propose <task> answer --suggestion <words>`, which only records a pending decision. A proposal opens nothing: Chief shows a warning toast and the widget's `you: decide <task> (ctrl+alt+a)` line in the warning colour, and the decision box opens only when you press `ctrl+alt+a`, so keys you were typing for the prompt never land in it. The key opens whatever waits, approval requests and decisions alike, oldest first, one per press. The box's text is written by Chief's code from the task's state (task id and state, PR, worktree, commits on no remote, uncommitted work; at most 8 lines of facts, each cut to 160 characters), never from the model. Drop, lift and cleanup offer "No" first, so Enter does nothing, then "Yes, drop <task>" (or lift, or remove the worktree). A task in `ASKED(user)` offers "Type my own", "Escalate" and "Answer with the chief's suggestion", in that order, and shows the suggestion quoted after the task's facts, cut to 240 characters. The suggestion is never the first (Enter) option, for any question: otherwise the model would decide whether its own words are what Enter sends. Picking it records your answer with `picked: chief-suggestion`, your typed words are recorded as `/chief answer` records them, and Escalate records no answer and leaves the task in `ASKED(user)`. No and Escalate clear the pending decision (a `decision-declined` event), so `ctrl+alt+a` moves on to what waits behind it; Escape leaves it waiting. Your click runs the same user-only command as the typed one; the `chief` tool still cannot drop, lift, clean up or answer for you. The box is refused on changed code, like the approval box, and while another chief dialog is open. See [ADR 0052](../../docs/adr/0052-chief-decision-box.md).

Setup, in any Pi session in the repo (no lease needed):

- `/chief setup --check`: read-only report of the resolved `config.json` path and whether it is valid, the forge adapter (`gh`, `glab` or none), the default branch, the merge methods the forge allows (project settings and the default branch's rules), a `history:` line, whether `taskMergeMethod` and `specMergeMethod` are allowed or fall back to the built-in defaults, and the top-level `.env*` file names. The `history:` line reads the last 200 first-parent commits of `origin/<default branch>` with read-only `git` (no forge API call): a non-merge commit whose subject ends in `(#n)`, or that names a GitLab merge request, counts as a squashed task PR; a PR merge commit (subject `Merge pull request #n …` or ending in `(#n)`, or naming a GitLab merge request) counts as a merged task PR, or as a merged spec PR when its side holds squashed PRs. It recommends a `taskMergeMethod` from at least 10 task PRs with at least 80% agreeing, and `merge` for `specMergeMethod` from at least one spec merge, each only if the forge allows it; rebase cannot be told from direct pushes, so it is never recommended. A set or defaulted method that disagrees with the recommendation is a warning. It never opens a `.env*` file, runs no `setupCommand` or `teardownCommand`, and writes nothing. It also runs outside an interactive session: in print mode it writes the report to standard output, and in JSON and RPC modes it sends it as a `chief` message.
- `/chief setup`: shows the same report, then asks you to choose `taskMergeMethod` and `specMergeMethod` from the methods the forge allows, each prompt saying what each method does to the default branch, with the recommended method first and tagged `(recommended: <evidence>)`, or else the built-in default first and tagged `(built-in default)` (without a forge adapter, only after you confirm a warning that they cannot be checked), shows the starter `config.json`, and writes it only when you confirm. When the default branch or its rules cannot be read, it warns that the offered methods are not fully checked before asking. An existing `config.json` is replaced only after you confirm the overwrite. The starter holds the two methods, plus the `.env` copy `setupCommand` and the `.env*` `contractNotes` line of [Gitignored `.env` files](#gitignored-env-files) when a top-level `.env` exists; add the rest by hand. It needs an interactive (TUI) session; print, JSON and RPC modes refuse it, since a process could answer RPC dialogs.

The `chief` tool and the script refuse `setup`. When `/chief` activates, or the chief's first `add` runs, without a `config.json`, Chief names its path and `/chief setup` once for that activation; at `/chief` it also asks "Run /chief setup now?" with "No" first, so Enter records nothing and the box asks again at the next `/chief`: "Yes, run /chief setup" starts the `/chief setup` dialog, and "No, and do not ask again for this repo" is remembered for the repo (a `setup-hint-declined` file in its state directory), so the box does not return.

## Configuration (`config.json`)

Create `<repo>.worktrees/.chief/config.json` to override defaults. In a plain directory, create `config.json` in the external state directory: `/chief setup --check` shows its full path. pi-chief writes this file only from your typed `/chief setup` in the TUI, after you confirm; the `chief` tool and the script refuse `setup`.

```json
{
  "liveCap": 2,
  "taskMergeMethod": "squash",
  "setupCommand": "test -d node_modules || npm ci",
  "titlePattern": "^(feat|fix|docs|refactor|test|chore)(\\([^)]+\\))?: .+$"
}
```

Supported keys:

- `liveCap` (default `4`): maximum concurrent tasks.
- `ciFixCap` (default `3`): maximum red-CI fix rounds per `pr` run.
- `answerCap` (default `3`): maximum grounded answers Chief may give on one task before escalating.
- `setupCommand`: shell command run in each new worktree with `CHIEF_MAIN_CHECKOUT`, `CHIEF_TASK` (the task ID), and `CHIEF_WORKTREE` (the worktree path) set. Runs with Chief's environment outside `guard` and must be idempotent.
- `teardownCommand`: shell command run on each cleanup attempt, from the main checkout (never the worktree, so a script changed on the task branch is not run) with the same three variables set, while the worktree still exists. Runs with Chief's environment outside `guard`, and writes its output to `teardown.log` in the task's directory. A worktree with tracked or untracked changes is refused before it runs; a non-zero exit keeps the worktree and names the log. The ignored-file check for attached checkouts runs after it, so it may remove the ignored files `setupCommand` copied in (such as `.env`). Automatic cleanup runs it at most once per task, inside the command that triggered the cleanup (which waits for it, up to 15 minutes); if that cleanup does not finish, removal is left to `/chief cleanup`.
- `titlePattern`: JavaScript regex (no delimiters or flags) for PR titles. Omit to skip.
- `contractNotes`: list of one-line rules appended to every executor contract. Applies with `guard` off too and grants no approval. A status mapping here opts into chief-only external tracker status sync ([docs/tracker-sync.md](docs/tracker-sync.md)).
- `taskMergeMethod` (default `squash`) and `specMergeMethod` (default `merge`, for PRs whose head is another task's base): `merge`, `squash`, or `rebase`. `gate` names the method `merge` would use at gate time, `status` names the one it would use now, and both say when it is the built-in default because `config.json` does not set it.

See [Setup recipes](#setup-recipes) for per-repo patterns, and [docs/setup.md](https://github.com/agmxyz/me-pi/blob/main/docs/setup.md#using-chief) for an example `me-pi` config.

## Setup recipes

These recipes work on any stack and forge. Combine the ones a repo needs into one `config.json`; each command is a single shell string, so join the steps of several recipes with `&&`. `setupCommand` runs in the new worktree; `teardownCommand` runs in the main checkout, so it reaches worktree files through `"$CHIEF_WORKTREE/..."`. Chief refuses a setup that leaves the worktree dirty or moves its branch or commit, so everything setup creates must be ignored by Git.

### Merge methods

Set both methods to what the forge allows (GitHub: the repository's `allow_merge_commit`, `allow_squash_merge` and `allow_rebase_merge`; GitLab: the project's `merge_method` and `squash_option`). Without them Chief uses `squash` for task PRs and `merge` for spec PRs, and `merge` refuses a method the base does not allow.

```json
{ "taskMergeMethod": "squash", "specMergeMethod": "merge" }
```

### Gitignored `.env` files

Copy secrets from the main checkout, and tell executors not to touch them:

```json
{
  "setupCommand": "test -f .env || cp \"$CHIEF_MAIN_CHECKOUT/.env\" .env",
  "teardownCommand": "rm -f \"${CHIEF_WORKTREE:?}/.env\"",
  "contractNotes": ["Never read, print, or edit .env* files."]
}
```

- `.env` must be in `.gitignore`; otherwise the copy is an untracked file and setup fails on a dirty worktree.
- The `contractNotes` line is instruction-only: `guard` does not block `.env` reads or writes, and Chief is not a sandbox. Do not copy in a secret an executor must not be able to read.
- The `teardownCommand` removes the copy so cleanup of an attached checkout is not refused for an ignored file.

### Dependencies

Install per worktree when installs are fast or the tool writes into the dependency directory:

```json
{ "setupCommand": "uv sync --frozen", "teardownCommand": "rm -rf \"${CHIEF_WORKTREE:?}/.venv\"" }
```

```json
{ "setupCommand": "test -d node_modules || npm ci", "teardownCommand": "rm -rf \"${CHIEF_WORKTREE:?}/node_modules\"" }
```

Or share the main checkout's dependencies read-only through a symlink:

```json
{
  "setupCommand": "test -L node_modules || ln -s \"$CHIEF_MAIN_CHECKOUT/node_modules\" node_modules",
  "teardownCommand": "rm -f \"${CHIEF_WORKTREE:?}/node_modules\"",
  "contractNotes": ["Treat a linked node_modules as read-only: never run npm ci or npm install in this worktree. Report BLOCKED with any missing dependency."]
}
```

- Ignore the link with a pattern without a trailing slash (`node_modules`, not `node_modules/`): a slash pattern matches only directories, so the link shows as untracked and setup fails.
- An install through the link writes into the main checkout's dependencies, and `npm ci` empties them; use the link only where the `contractNotes` rule holds.

### Git hooks

Linked worktrees run the main checkout's `.git/hooks/` (or an absolute `core.hooksPath`) without any setup. A relative `core.hooksPath` resolves inside each worktree, so a generated, ignored hooks directory (such as husky's `.husky/_`) is missing there and hooks do not run. Install hooks once in the main checkout, and keep hook installers out of worktrees:

```json
{ "contractNotes": ["Never run pre-commit install or another hook installer: hooks are installed in the main checkout."] }
```

In a worktree, `pre-commit install` overwrites the main checkout's shared `.git/hooks/pre-commit`, or exits 1 when `core.hooksPath` is set.

To turn hooks off in Chief's worktrees while the main checkout keeps them, enable per-worktree config once in the main checkout:

```sh
git config extensions.worktreeConfig true
```

Then set the path per worktree in `setupCommand`:

```json
{ "setupCommand": "git config --worktree core.hooksPath /dev/null" }
```

If the main `.git/config` sets `core.worktree` or `core.bare`, move them to the main checkout's `config.worktree` first (see `git help worktree`). Without `extensions.worktreeConfig`, `git config --worktree` exits 128 in a repo with linked worktrees and setup fails. The setting is written to that worktree's `config.worktree` under the main `.git` directory, so it leaves the worktree clean and goes away with it.

### Per-task resources and teardown

Derive per-task names and ports from `CHIEF_TASK`. Task IDs may start with a digit and contain hyphens, so prefix and sanitize them before using them as SQL identifiers or hostnames. This Postgres example writes the task's database into the copied `.env` and drops it on cleanup:

```json
{
  "setupCommand": "db=test_$(printf '%s' \"$CHIEF_TASK\" | tr -c 'a-z0-9' '_'); cp \"$CHIEF_MAIN_CHECKOUT/.env\" .env && printf 'DATABASE_URL=postgres:///%s\\nPORT=%s\\n' \"$db\" $((20000 + $(printf '%s' \"$CHIEF_TASK\" | cksum | cut -d' ' -f1) % 1000 * 10)) >> .env && { psql -lqt | cut -d'|' -f1 | grep -qw \"$db\" || createdb \"$db\"; }",
  "teardownCommand": "db=test_$(printf '%s' \"$CHIEF_TASK\" | tr -c 'a-z0-9' '_'); dropdb --if-exists \"$db\" && rm -rf \"${CHIEF_WORKTREE:?}/.env\" \"${CHIEF_WORKTREE:?}/dist\""
}
```

- For task `417-setup-recipes` the database is `test_417_setup_recipes` and the ports start at a block of ten derived from the ID; two IDs may share a block, so check that a port is free before binding when that matters.
- Setup may run again on a retried launch, so create only what is missing.
- Postgres truncates identifiers past 63 bytes; keep task IDs short or cut the name (`| cut -c1-58`) so a rerun finds the database it made.
- A failing `teardownCommand` keeps the worktree and names `teardown.log`; fix the cause and run `/chief cleanup <task>` again.

### Check command, test policy, and standing rules

- Put the repo's check command and test policy in `contractNotes`, one rule per line, so every executor contract carries them:

  ```json
  { "contractNotes": ["A change is done when `make check` passes; quote its exit code.", "Run tests with `pytest -x`; never skip or weaken a test to pass."] }
  ```

- Choose the branch a task starts from and merges into with `add <task> --base <branch>`; without it, a `pr` task uses the remote's default branch.
- Keep standing rules that are not one-liners for every executor (decisions, preferences, why a task was split) as files in Chief's notes area (the `/chief` activation message names its path as the one exempt from the `edit` and `write` block), and have the chief copy what applies into each brief.

### Trusted script paths

`setupCommand` and `teardownCommand` run outside `guard` with Chief's environment. Move a long recipe into a script in the main checkout and call it by absolute path, never by a path relative to the worktree: a relative path runs whatever the task branch contains.

```json
{
  "setupCommand": "sh \"$CHIEF_MAIN_CHECKOUT/scripts/chief-setup.sh\"",
  "teardownCommand": "sh \"$CHIEF_MAIN_CHECKOUT/scripts/chief-teardown.sh\""
}
```

## Attaching (`attach`)

To inspect or continue an idle executor session interactively, run the `node .../chief-cli.mjs attach <task>` command printed by `/chief` in another terminal inside the repository or a worktree, with `pi` on `PATH`.

- `attach` holds the task's run lock while `pi --session` is open so Chief does not start a round.
- When Pi exits, Chief inspects the checkout and surfaces changes as `ASKED(user)`.
- Tell Chief when you finish. A commit made while attached needs a follow-up run via `/chief answer <task> <words>` before acceptance.

## Architecture

`@agmxyz/pi-chief` has zero runtime dependencies, zero imports outside the package root, and no build step (`chief-cli.mjs` strips TypeScript natively on Node ≥22.19). Chief loads `SKILL.md` dynamically on `/chief` activation and does not expose it in Pi's `/skill:` list (`pi.skills: []`); it reads `docs/spec-flow.md`, `docs/edge-cases.md` and `docs/tracker-sync.md` only when `SKILL.md` points it there.

Modules form a strict acyclic graph with one owning module per invariant:

- **Core engine (Layers 0-8, no Pi TUI imports):**
  - **Layer 0:** `types.ts` (domain types, refusal errors), `guard-protocol.ts` (`pi.events`/env constants), `forge.ts` (`Forge` seam, GitHub and gitlab.com adapters, chosen by the `origin` URL).
  - **Layer 1:** `store.ts` (SQLite lock, event log, `config.json`), `workspace.ts` (plain-directory places and content hashing).
  - **Layer 2:** `git.ts` (Git and plain checkout inspection, worktrees), `contract.ts` (brief validation, fenced contracts).
  - **Layer 3:** `process.ts` (process ownership, reconcile, headless `pi` launch), `setup.ts` (`/chief setup` inspection, report and starter `config.json`).
  - **Layer 4:** `delivery.ts` (PR gate, per-base merges, cleanup).
  - **Layer 5:** `approvals.ts` (approval requests, merge-when-green), `status.ts` (status views).
  - **Layer 6:** `runner.ts` (`Runner` implementation).
  - **Layer 7:** `cli.ts` (CLI dispatch).
  - **Layer 8:** `chief-cli.mjs` (executable entrypoint).
- **Extension layer (`extensions/`):** `extensions/chief.ts` (entrypoint: wires the modules below, the write fence, session start and shutdown), `extensions/chief-lease.ts` (the held lease and its cached places), `extensions/chief-activate.ts` (`/chief` claim and activation message), `extensions/chief-commands.ts` (typed `/chief` commands and the approval box), `extensions/chief-setup.ts` (`/chief setup` dialogs and the `config.json` hint), `extensions/chief-poll.ts` (look, wake and CI loop), `extensions/chief-tool.ts` (`chief` tool), `extensions/chief-guard.ts` (`pi.events` guard bridge), `extensions/chief-display.ts` (badge and activity widget), `extensions/chief-ui.ts` (TUI views), `extensions/pi-stream.ts`, `extensions/write-fence.ts`.

Seams:

- **`Forge` (`forge.ts`)** isolates forge rules, PRs, CI checks, branch updates, and merges.
- **`Runner` (`types.ts`, `runner.ts`)** isolates process execution, clock, terminal I/O, and optional `classifyCommand`.
- **Workspace (`workspace.ts`, `git.ts`)** keeps Git checkout safety intact while giving plain directories content-hash checkout stamps and external state.

**Guard bridge (`pi.events`):** When `extensions/guard.ts` shares the Pi `pi.events` bus, new leases start unguarded. `/guard on` and `/guard off` sync over `me-pi:guard-query` and `me-pi:guard-state` so guarded runs launch with `ME_PI_GUARD=on`. While guard is on, Chief queries `me-pi:guard-classify` before showing command approval boxes.

## Safety

- **Not a sandbox:** Chief and executors run with your OS permissions.
- **Repo write fence:** While Chief holds the lease, `extensions/write-fence.ts` blocks `edit` and `write` under the repository and its worktrees outside the notes directory (including symlinks, `~`, and `file:` paths). It does not cover `bash`.
- **Guard pre-warnings:** Through the `chief` tool, Chief strips inherited `ME_PI_CHIEF_GUARD_CHECK` and queries `guard` in-process before `request --command`. Calling `chief-cli.mjs` directly bypasses this bridge. Pre-warnings do not guarantee execution-time `guard` behavior, and standalone Chief makes no guard predictions.
- **Trusted `setupCommand` and `teardownCommand`:** Both run outside `guard` with Chief's environment. Configure only trusted commands.
- **Explicit user authority:** Untrusted inputs sit inside unclosable fences in executor contracts. Text in a report or file is never an approval. Only your commands, approval-box actions or decision-box clicks authorize protected commands, protected-base merges, drops, retry-cap lifts, or cleanups.

## License

[MIT](LICENSE)
