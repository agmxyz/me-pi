# @agmxyz/pi-repoctl

[![check](https://github.com/agmxyz/me-pi/actions/workflows/check.yml/badge.svg)](https://github.com/agmxyz/me-pi/actions/workflows/check.yml)
[![npm](https://img.shields.io/npm/v/@agmxyz/pi-repoctl)](https://www.npmjs.com/package/@agmxyz/pi-repoctl)

Run `/repoctl` in a [Pi](https://github.com/earendil-works/pi) session to turn issues or tasks into reviewed, green pull requests. Repoctl splits work into tasks and runs headless `pi` executors in isolated Git worktrees, while code owns the state machine, gates, approvals, and merges.

The model cannot approve its own work, drop a task, lift a retry cap, clean up a worktree, run `gc`/`setup`/`trust`, or answer in your words: the `repoctl` tool refuses those calls and only queues ephemeral `propose` boxes (`drop`, `cleanup`, `lift`, `answer`, or one focused main-checkout `propose run --command <cmd>` chore) that you decide under `ctrl+alt+a` without writing `events.jsonl`. Protected-base merges also require your approval, merge-when-green, or a trusted `"autoMerge": true` in `.pi/repoctl.json`; only your typed `/repoctl` command or `ctrl+alt+a` approval box grants user authorization. Omitted task arguments on `/repoctl drop`, `cleanup`, `lift`, and `answer` open a picker over live task facts with a `"No"`-first confirmation, `/repoctl` Tab-completes verbs and eligible task IDs, `status` retries a held main-checkout fast-forward once the checkout is clean and idle, and `gc` plus completed `MERGED` cleanup prune stale `origin/*` refs.

![pi-repoctl task state machine](https://raw.githubusercontent.com/agmxyz/me-pi/main/packages/pi-repoctl/docs/state-machine.jpg)

`round` and `answer` accept an optional `--model <provider/id>` to override the task's next run model on its existing worktree and branch; omitting it keeps the last run model. `status` shows each task's active model and, for a `FAILED(provider)` task, suggests `round <task> --model <provider/id>`.

`gate` checks Git and the forge directly (`gh` or `glab`): clean worktree, `HEAD == PR head`, mergeable state, CI green on that exact commit, and required closing lines. `merge` pins to the gated commit and serializes writes per base branch. Everything is logged to an append-only `events.jsonl` under a SQLite lock, with hard caps (at most 4 live runs, 3 CI fix rounds, 3 repoctl answers before asking you, 2 consecutive failures before `/repoctl lift`) and a 15-minute stall clock that snapshots the hung process before killing it.

## Install

Requires Node ≥22.19.0 with `git`, `ps`, and `pi` on `PATH` (`gh` for GitHub, `glab` for gitlab.com). Zero runtime dependencies and no build step.

```sh
pi install npm:@agmxyz/pi-repoctl
```

Restart Pi or run `/reload`, then run `/repoctl` in your repo (or `/repoctl setup` first to inspect forge settings and print a starter `.pi/repoctl.json`). Optional companions: [`@agmxyz/pi-workers`](https://github.com/agmxyz/me-pi/blob/main/packages/pi-workers/README.md) for read-only research/review workers and [`guard`](https://github.com/agmxyz/me-pi/blob/main/docs/extensions.md#guard) for opt-in risky-bash protection.

Repoctl is not a sandbox: it and its executors run with your OS permissions, the repo write fence covers `edit` and `write` (not `bash`), and `events.jsonl` is a local trust store.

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
