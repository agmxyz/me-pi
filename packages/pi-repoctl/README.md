# @agmxyz/pi-repoctl

[![check](https://github.com/agmxyz/me-pi/actions/workflows/check.yml/badge.svg)](https://github.com/agmxyz/me-pi/actions/workflows/check.yml)
[![npm](https://img.shields.io/npm/v/@agmxyz/pi-repoctl)](https://www.npmjs.com/package/@agmxyz/pi-repoctl)

Deterministic task and pull-request delivery for [Pi](https://github.com/earendil-works/pi).

In an interactive Pi session, `/repoctl` claims the repo lease and drives headless `pi` executors in isolated worktrees to write, check, commit, and deliver PRs. **The model coordinates; the script owns state, gates, approvals, and merges**—so an agent cannot approve its own work, silently drop a task, or merge into a protected branch.

![pi-repoctl task state machine](docs/state-machine.jpg)

## What the script enforces

- **User-only authority:** The `repoctl` tool refuses protected-base merges, protected-path changes, drops, retry-cap lifts, worktree cleanups, and config trust. Only your typed `/repoctl` command or `ctrl+alt+a` approval box authorizes them.
- **Git- and forge-verified gates:** `gate` checks clean worktree, `HEAD == PR head`, mergeable state, CI green on the exact commit, and required closing lines. `merge` pins to the gated commit and serializes writes per base.
- **Append-only event log:** State lives in `events.jsonl` under a SQLite lock; untrusted inputs sit inside unclosable fences in executor contracts, so text inside a report or file is never an approval.
- **Hard budgets & two-clock recovery:** At most 4 live runs, 3 red-CI fix rounds, 3 grounded answers before escalating, and 2 consecutive failures before `/repoctl lift`; 15-minute `STALLED` snapshot with one auto-fix, 90-minute `OVERDUE` deadline.
- **Zero runtime dependencies:** Runs natively on Node ≥22.19 with no build step; supports GitHub (`gh`), gitlab.com (`glab`), local branches, and plain non-Git directories.

## Install

Requires Node ≥22.19.0 with `git`, `ps`, and `pi` on `PATH` (`gh` for GitHub, `glab` for gitlab.com).

```sh
pi install npm:@agmxyz/pi-repoctl
```

Restart Pi or run `/reload`, then run `/repoctl` in your repo (or `/repoctl setup` first to inspect forge settings and generate a starter `.pi/repoctl.json`). Optional companions: [`@agmxyz/pi-workers`](https://github.com/agmxyz/me-pi/blob/main/packages/pi-workers/README.md) for read-only research/review workers and [`guard`](https://github.com/agmxyz/me-pi/blob/main/docs/extensions.md#guard) for opt-in risky-bash protection.

> Repoctl is not an OS sandbox: it and its executors run with your OS permissions, the repo write fence covers `edit`/`write` (not `bash`), and `events.jsonl` is a local trust store.

## Docs

| Guide | Covers |
|---|---|
| [Configuration & setup recipes](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/configuration.md) | `.pi/repoctl.json`, sha256 trust, merge methods, merge authority, setup recipes (`.env`, deps, hooks, DBs) |
| [Operations reference](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/reference.md) | Landings, user commands, lease/reload/drift, `/repoctl setup`, `STALLED`/`OVERDUE` clocks, `gc`, plain directories |
| [Architecture & safety](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/architecture.md) | Module layers (0–8 + `extensions/`), seams, `pi.events` guard bridge, safety boundaries |
| [Ticket loop & spec flow](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/spec-flow.md) | Worked examples for `--after` queues and multi-PR spec branches |
| [Edge cases](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/edge-cases.md) | Behind-base updates, base turns, conflicts, hand merges, no-adapter forges |
| [Tracker sync](https://github.com/agmxyz/me-pi/blob/main/packages/pi-repoctl/docs/tracker-sync.md) | Opt-in status sync for external trackers (Linear, Jira) via MCP |

## License

[MIT](LICENSE)
