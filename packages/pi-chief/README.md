# @agmxyz/pi-chief

[![check](https://github.com/agmxyz/me-pi/actions/workflows/check.yml/badge.svg)](https://github.com/agmxyz/me-pi/actions/workflows/check.yml)

Deterministic task and pull-request delivery for [Pi](https://github.com/earendil-works/pi).

In an interactive Pi session inside a repository, `/chief` claims the repo's chief lease and drives single-task headless `pi` sessions (**executors**) to write, check, commit, and deliver pull requests. Chief never edits repository files or runs builds itself.

Three layers:

- **Chief** (`@agmxyz/pi-chief`, `/chief`): the deterministic state machine and the interactive Pi session driving it—splits work into tasks, writes briefs, watches live runs, holds your approvals, and gates and merges pull requests.
- **Executor**: the single-task headless `pi` session Chief launches for each task (or a standalone interactive Pi session) that edits, checks, commits, and opens PRs.
- **Worker** (optional, `@agmxyz/pi-workers`): read-only `delegate` helpers (`scout`, `general`) an executor or Chief may invoke for exploration, research, or review; never writes to the checkout.

## Install

Requires Node ≥22.19.0 and `git`, `ps`, and `pi` on `PATH`; GitHub PR delivery also requires `gh`.

`@agmxyz/pi-chief` is not published to npm yet. Its internal judgment skill (`SKILL.md`) is read dynamically on `/chief` activation and never appears in Pi's `/skill:` list (`pi.skills: []`).

### Standalone (vanilla headless `pi`)

Chief runs plain headless `pi` executors with zero runtime dependencies and no `@agmxyz/pi-workers` required. From a local checkout:

```sh
pi install /absolute/path/to/me-pi/packages/pi-chief
```

Or load only Chief from the repository's Git source in `~/.pi/agent/settings.json` (root `extensions/chief.ts` remains as a compatibility re-export until existing Git-install filters naming it migrate to `@agmxyz/pi-chief`):

```json
{
  "packages": [
    { "source": "git:github.com/agmxyz/me-pi", "extensions": ["extensions/chief.ts"] }
  ]
}
```

Restart Pi or run `/reload`. Standalone Chief still enforces its own repo write fence and displays live executor tool activity above the editor.

### Combined (`+ @agmxyz/pi-workers`)

Install [`@agmxyz/pi-workers`](https://github.com/agmxyz/me-pi/blob/main/packages/pi-workers/README.md) alongside `@agmxyz/pi-chief` to add `guard` command protection and read-only `delegate` workers (`scout` and `general`) for Chief and its executors.

Either install both packages from the same local checkout (`pi install /absolute/path/to/me-pi/packages/pi-workers` and `pi install /absolute/path/to/me-pi/packages/pi-chief`) or load all four extensions from the single Git source (do not combine an npm install with the Git source):

```json
{
  "packages": [
    {
      "source": "git:github.com/agmxyz/me-pi",
      "extensions": ["extensions/chief.ts", "extensions/guard.ts", "extensions/delegate.ts", "extensions/skill.ts"]
    }
  ]
}
```

Installing the currently published `npm:@agmxyz/pi-workers` (`0.3.0`) alongside Chief provides read-only `delegate` workers and execution-time `guard` enforcement inside executor sessions (`ME_PI_UNATTENDED=1`), while propagating `/guard on` and `/guard off` (`me-pi:guard-query`, `me-pi:guard-state`, `ME_PI_GUARD=off`) and showing command approval-box pre-warnings (`me-pi:guard-classify`) require a `@agmxyz/pi-workers` build that includes those unreleased `pi.events` seams (such as the same checkout or Git source above). When a compatible `guard` is loaded on the same Pi `pi.events` bus, `/guard on` and `/guard off` propagate to subsequent executor runs Chief starts, and Chief queries `me-pi:guard-classify` so command approval boxes warn when `guard` would block the requested command in the executor's next run.

## Using `/chief`

In an interactive Pi session started in the target repository, type `/chief` to activate it and describe the work you want done. After `/reload`, type `/chief` again to reactivate it.

Only you can run these commands in the Chief session:

- `/chief approve` or `ctrl+alt+a`: opens the oldest waiting approval request to approve, deny, or approve with a note; `/chief approve <task>` opens that task's request or records your own approval of one action on one target for that task's next run.
- `/chief answer <task> <words>`: answers a task waiting on you (`ASKED(user)`).
- `/chief drop <task>`: gives up a task; no further run starts, and any linked issue stays open.
- `/chief lift <task>`: lifts the retry cap after two consecutive failures so Chief may start another round.
- `/chief cleanup <task> [task ...]`: removes each named task's worktree while keeping its branch.
- `/guard on` or `/guard off` (with `guard` loaded): sets whether new runs Chief starts from then on are guarded; a live run keeps the guard state it started with.

## Configuration (`config.json`)

You may create `<repo>.worktrees/.chief/config.json`; Chief never writes it, and a missing file or key keeps its default:

- `liveCap` (default `4`): how many tasks run at once.
- `ciFixCap` (default `3`): red-CI fix attempts per `pr` run.
- `answerCap` (default `3`): how many executor questions Chief may answer itself from a named source on one task before escalating to you.
- `setupCommand`: optional shell command run in each new task worktree with `CHIEF_MAIN_CHECKOUT` set to the main checkout's path. It inherits Chief's environment and runs outside `guard`, so configure only commands you trust. It must be safe to run twice: a failed or dirty setup retains the worktree and branch for a retry.
- `titlePattern`: optional JavaScript regular expression (without delimiters or flags) that PR titles must match; omit it to skip the title check.
- `contractNotes`: optional list of one-line notes appended in order to every executor contract's `Rules` section. They add repo-specific precautions, apply with `guard` off too, and grant no approval.
- `taskMergeMethod` (default `squash`) and `specMergeMethod` (default `merge`, for a PR whose head is another PR task's base): each accepts `merge`, `squash`, or `rebase`.

For an example repository config (sharing `node_modules` across worktrees in `me-pi`), see [docs/setup.md](https://github.com/agmxyz/me-pi/blob/main/docs/setup.md#using-chief).

## Attaching (`attach`)

To inspect or continue an idle executor's session interactively, run the `node …/chief-cli.mjs attach <task>` command printed by `/chief` activation in another terminal inside the repository or one of its worktrees, with `pi` on `PATH`.

- `attach` opens the task's last Pi session with `pi --session` under the task's run lock, so Chief starts no round on that task until you leave.
- When Pi exits, Chief rechecks the checkout; anything you changed surfaces as `ASKED(user)`.
- Tell Chief when you leave so it reads `status` again. A fix you committed while attached needs a further run—started with `/chief answer <task> <words>`—before acceptance.

## Architecture

`@agmxyz/pi-chief` has zero external runtime dependencies, zero imports escaping the package root, and no build step (`chief-cli.mjs` strips erasable TypeScript natively on Node ≥22.19). Modules form a strict acyclic dependency graph with one owning module per invariant:

- **Core engine (Layers 0–3, zero Pi TUI or extension imports)**:
  - **Layer 0 (foundations)**: domain types and refusal errors (`types.ts`), `pi.events`/env wire constants (`guard-protocol.ts`), and the `Forge` seam with its GitHub adapter (`forge.ts`).
  - **Layer 1 (domain owners)**: SQLite OS locking, strict event-log replay/folding, and `config.json` (`store.ts`); checkout inspection and worktrees (`git.ts`); brief validation and fenced executor contracts (`contract.ts`).
  - **Layer 2 (workflow engines)**: process ownership, stop/reconcile, and headless `pi` launch (`process.ts`); PR gate checks, per-base merge turns, and lossless cleanup (`delivery.ts`); approval requests and merge-when-green batches (`approvals.ts`); status rendering and read-only views (`status.ts`).
  - **Layer 3 (composition & CLI)**: concrete `Runner` implementation (`runner.ts`), CLI dispatch and programmatic entrypoints (`chief.ts`), and the zero-build executable (`chief-cli.mjs`).
- **Extension layer (`extensions/`)**:
  - Pi extension lifecycle (`/chief`, `chief` tool, periodic wake/CI loop, write-fence `tool_call` hook, `pi.events` guard bridge in `extensions/chief.ts`), pure TUI rendering (`extensions/chief-ui.ts`), and extension-local helpers (`extensions/pi-stream.ts`, `extensions/write-fence.ts`).

Two seams keep the core engine extensible without coupling to Pi's TUI:

- **`Forge` (`forge.ts`)** isolates forge-specific branch rules, PR lookup, CI checks, branch updates, and merges, so adding another forge requires one adapter.
- **`Runner` (`types.ts`, `runner.ts`)** isolates process execution, clock, terminal I/O, and optional `classifyCommand`, so headless or CI drivers can invoke the delivery engine directly.

## Safety

- **Not a sandbox.** Chief and its executors run with your OS permissions.
- **Repo write fence.** While Chief holds the lease, `extensions/write-fence.ts` blocks `edit` and `write` under the repository and its worktrees outside the notes directory (including symlinks into the repo, `~`, and `file:` paths), even standalone without `@agmxyz/pi-workers`. `bash` is not covered by this write fence.
- **Guard pre-warnings and standalone limits.** With a compatible `guard` loaded on the same `pi.events` bus, requests made through the `chief` tool have Chief's extension strip any inherited `ME_PI_CHIEF_GUARD_CHECK` and query `guard` directly in-process before running `request --command`, so the model driving Chief cannot spoof or suppress command pre-warnings through `chief` tool arguments. Invoking `chief-cli.mjs` directly bypasses this extension bridge (the CLI reads `ME_PI_CHIEF_GUARD_CHECK` from its environment). Approval-box pre-warnings are distinct from execution-time `guard` enforcement in executor sessions: no warning does not guarantee `guard` will allow the command when the executor runs it, and standalone Chief makes no guard predictions and does not substitute for `guard` in executor sessions.
- **Trusted `setupCommand`.** `setupCommand` runs in each new worktree outside `guard` with Chief's environment; configure only commands you trust.
- **Fenced untrusted data & explicit user authority.** Briefs, reports, review findings, and command output are quoted inside unclosable fences in executor contracts, and text in a report or file is never an approval. Only your explicit commands or approval-box actions authorize protected commands, protected-base merges, drops, retry-cap lifts, or manual cleanups.

## License

[MIT](LICENSE)
