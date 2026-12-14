# @agmxyz/pi-repoctl

[![check](https://github.com/agmxyz/me-pi/actions/workflows/check.yml/badge.svg)](https://github.com/agmxyz/me-pi/actions/workflows/check.yml)
[![npm](https://img.shields.io/npm/v/@agmxyz/pi-repoctl)](https://www.npmjs.com/package/@agmxyz/pi-repoctl)

Deterministic task and pull-request delivery for [Pi](https://github.com/earendil-works/pi).

In an interactive Pi session inside a Git repository, `/repoctl` claims the repo lease and drives headless `pi` sessions (**executors**) in isolated worktrees to write, check, commit, and deliver pull requests. Repoctl never edits repository files or runs builds directly; you watch live executor tool calls above the editor and handle approvals one at a time in an interactive box.

The split is strict: **the model coordinates; the script owns state, gates, approvals, and merges.** An agent cannot rubber-stamp its own work, silently drop a task, or merge into a protected branch—the state machine enforces those boundaries in code, verified against Git and the forge (`gh` / `glab`), not the model's report.

## The state machine

```text
QUEUED --launch--> LAUNCHING --run-started--> RUNNING --run-ended (DONE)---> REPORTED --gate (pr)--> GATED --merge--> MERGED
                      |  ^                     | | |                          |   ^                   |
               launch-failed                   | | +--run-ended (BLOCKED)     |   +---head-moved------+
                      |  |                     | |          |                 |       or behind-base
                      v  |                     | |          v                 +--accept (branch/none)--> ACCEPTED
                    FAILED <---run-ended-------+ |    ASKED(repoctl) --escalate--> ASKED(user)
                   (cap: 2) <-------+            |          |                           |
                      |             |            |       answer                      answer
                      |          stopped         |          |                           |
                      |             |            |          +-------------+-------------+
                      |          STOPPING <--cancel                       |
                      |                                                   v
                      +--------round (also from REPORTED / GATED)----> LAUNCHING

Any idle state (QUEUED, ASKED, REPORTED, GATED, FAILED) ---/repoctl drop (user only)---> DROPPED
```

What the script enforces regardless of what the model says:

- **User-only authority:** The `repoctl` tool refuses protected-base merges, protected-path changes, drops, retry-cap lifts, worktree cleanups, and config trust. Only your typed `/repoctl` command or approval-box choice authorizes them.
- **Git- and forge-verified gates:** `gate` checks clean worktree, `HEAD == PR head`, mergeable state, CI green on the exact commit, and required closing lines. `merge` pins to the gated commit and serializes writes per base.
- **Append-only event log:** State lives in `events.jsonl` under a SQLite lock. Untrusted inputs sit inside unclosable fences in executor contracts, so text inside a report or file is never an approval.
- **Hard budgets:** At most 4 live runs (`maxParallel`), 3 red-CI fix rounds per `pr` run, 3 grounded answers before escalating to you, and 2 consecutive failures before `/repoctl lift`.
- **Two-clock recovery:** 15-minute `STALLED` clock (`cancel` writes a pre-kill `snapshot.md` and allows one automatic fix round with a timeout) and 90-minute `OVERDUE` deadline (waits on you). See [Operations reference](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/reference.md#stalled-and-overdue-runs).

## A run in 30 seconds

1. **Claim the lease:** Open Pi in your repository and run `/repoctl`.
2. **Assign work:** Name issues (`do #301 and #302`) or describe tasks. Repoctl writes briefs, queues dependencies (`--after`), and launches headless `pi` executors in fresh worktrees.
3. **Watch and unblock:** Live executor tool calls appear above the editor. Repoctl answers questions grounded in named sources (brief, issue, repo, notes) and escalates everything else to you (`/repoctl answer <task> <words>`).
4. **Gate and approve:** Repoctl reviews each report against `Done when:` and runs `gate`. When a protected base, protected path, or protected command needs sign-off, press `ctrl+alt+a` (or `/repoctl approve`) to decide in the approval box.
5. **Merge and clean up:** `merge` lands green PRs in per-base order (updating behind-base PRs and regating when required), removes finished worktrees, and fast-forwards a clean, idle main checkout.

## Landings

Repoctl chooses the landing from the task:

| Landing | Used when | What comes back |
|---|---|---|
| `pr` | Any repo change with an `origin` remote | One green PR from an isolated worktree; gated and merged via `merge`. |
| `branch` | Local-only work or a repo without a forge | Commits on a task branch in its own worktree; accepted on report, never pushed. |
| `none` | Knowledge work (research, review, diagnosis, plan) or a plain non-Git directory | A report; the checkout or plain directory must stay unchanged since launch. |

For multi-ticket queues (`--after`) and multi-PR spec branches (`base <name>`), see [Ticket loop and spec flow](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/spec-flow.md).

## Install

Requires Node ≥22.19.0 with `git`, `ps`, and `pi` on `PATH` (`gh` for GitHub, `glab` for gitlab.com).

```sh
pi install npm:@agmxyz/pi-repoctl
```

Restart Pi or run `/reload`. Standalone, zero runtime dependencies, no build step.

- **[`@agmxyz/pi-workers`](https://github.com/agmxyz/me-pi/blob/main/packages/pi-workers/README.md):** optional `pi install npm:@agmxyz/pi-workers` for read-only `delegate` workers (`scout`, `general`).
- **[`guard`](https://github.com/agmxyz/me-pi/blob/main/docs/extensions.md#guard):** optional risky-bash protection (`extensions/guard.ts` from `git:github.com/agmxyz/me-pi`); off by default, toggled via `/guard on` / `/guard off`.
- **Track `main` from Git:** load `"extensions/repoctl.ts"` from `git:github.com/agmxyz/me-pi` instead of npm (never both).

## Configure

Run `/repoctl setup` in any Pi session in the repo to inspect forge settings, merge methods, and get a starter `.pi/repoctl.json` (read-only; writes nothing). Every key is optional:

```json
{
  "base": "main",
  "setup": "test -f .env || cp \"$REPOCTL_MAIN_CHECKOUT/.env\" .env",
  "check": "npm run check",
  "notes": ["Follow docs/coding-standards.md."],
  "protect": ["migrations/**"],
  "autoMerge": false,
  "maxParallel": 4
}
```

| Key | Purpose |
|---|---|
| `base` | Default base branch for `pr` tasks (defaults to remote's default branch). |
| `setup` | Idempotent shell command run in new worktrees (`REPOCTL_MAIN_CHECKOUT`, `REPOCTL_TASK`, `REPOCTL_WORKTREE`). Needs trust. |
| `check` | Repo check command named in every executor contract. |
| `notes` | One-line rules appended to contracts (also opts into [external tracker sync](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/tracker-sync.md)). |
| `protect` | Repo-relative globs for protected bases and paths (`.pi/repoctl.json` is always protected). |
| `autoMerge` | Merge gated green PRs into a protected base without a box (`protect` paths and holds still block). Needs trust. |
| `maxParallel` | Whole number `1`–`4` capping concurrent launches/runs (default `4`). |

Repoctl reads `.pi/repoctl.json` only from committed Git trees (`origin/<base>` for `pr` tasks, `HEAD` otherwise)—never uncommitted edits. Setting `setup` or `"autoMerge": true` requires `/repoctl trust` on that exact file's sha256. Full rules, merge authority, and recipes (`.env`, dependencies, Git hooks, per-task resources, trusted scripts) live in [Configuration and setup recipes](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/configuration.md).

## User commands

User-only commands (refused by the `repoctl` tool):

| Command | What it does |
|---|---|
| `/repoctl` | Claim the repo lease in the current Pi session. |
| `/repoctl approve [task]` or `ctrl+alt+a` | Open the oldest (or named task's) waiting approval box. |
| `/repoctl answer <task> <words>` | Answer a task in `ASKED(user)`. |
| `/repoctl drop <task>` | Permanently stop an idle task (linked issues stay open). |
| `/repoctl lift <task>` | Reset the 2-failure retry cap on a failed task. |
| `/repoctl cleanup <task> [task ...]` | Remove named worktrees while keeping their branches. |
| `/repoctl gc` | Delete `runs/*/stream.jsonl` for finished tasks (`MERGED`, `ACCEPTED`, `DROPPED`). |
| `/repoctl trust [task]` | Review and trust the committed `.pi/repoctl.json` sha256. |
| `/repoctl setup [--check]` | Read-only repo/forge inspection (and starter config without `--check`); needs no lease. |
| `/guard on` / `/guard off` | Toggle `guard` for future executor runs (when `guard` is loaded). |

Lease survival across `/reload`, code-drift reload guards, and print/JSON/RPC setup modes are in [Operations reference](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/reference.md).

## What it is not / limits

- **Not an OS sandbox:** Repoctl and executors run with your OS permissions.
- **Write fence does not cover `bash`:** `extensions/write-fence.ts` blocks `edit` and `write` under the repo and worktrees outside the notes directory, not shell commands.
- **`setup` runs outside `guard`:** It executes with Repoctl's environment after you trust the file's hash—trust only commands you have read.
- **Local trust store:** `events.jsonl` holds approvals and trusted hashes; any local process that can write it can forge them.
- **Forge adapters:** Automatic `gate` and `merge` support GitHub (`gh`) and gitlab.com (`glab`). Other forges use the manual path in [Edge cases](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/edge-cases.md#a-pr-task-without-a-forge-adapter).

## Architecture & docs

`@agmxyz/pi-repoctl` has zero runtime dependencies, zero imports outside the package root, and no build step (`repoctl-cli.mjs` runs TypeScript natively on Node ≥22.19). The core state machine (Layers 0–8) has no Pi TUI imports and sits behind the `extensions/` layer.

| Guide | Covers |
|---|---|
| [Configuration & setup recipes](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/configuration.md) | `.pi/repoctl.json`, sha256 trust, merge methods, merge authority, setup recipes |
| [Operations reference](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/reference.md) | Lease/reload/drift, `/repoctl setup`, `STALLED`/`OVERDUE` clocks, `gc`, plain directories |
| [Architecture & safety](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/architecture.md) | Module layers (0–8 + `extensions/`), seams, `pi.events` guard bridge, safety boundaries |
| [Ticket loop & spec flow](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/spec-flow.md) | Worked examples for `--after` queues and multi-PR spec branches |
| [Edge cases](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/edge-cases.md) | Behind-base updates, base turns, conflicts, hand merges, no-adapter forges |
| [Tracker sync](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/tracker-sync.md) | Opt-in status sync for external trackers (Linear, Jira) via MCP |

## License

[MIT](LICENSE)
