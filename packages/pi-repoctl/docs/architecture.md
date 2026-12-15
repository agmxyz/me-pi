# Architecture and safety boundaries

Module layout, seams, guard bridge, and safety boundaries of `@agmxyz/pi-repoctl`. For the overview, see [`README.md`](../README.md).

## Packaging and runtime

`@agmxyz/pi-repoctl` has zero runtime dependencies, zero imports outside the package root, and no build step (`repoctl-cli.mjs` strips TypeScript natively on Node ≥22.19). Repoctl loads `SKILL.md` dynamically on `/repoctl` activation and does not expose it in Pi's `/skill:` list (`pi.skills: []`); it reads `docs/spec-flow.md`, `docs/edge-cases.md`, and `docs/tracker-sync.md` only when `SKILL.md` points it there.

## Module layers

Modules form a strict acyclic graph with one owning module per invariant (acyclicity, package boundaries, and layer order are enforced by `test/repoctl-package.test.ts`):

- **Core engine (Layers 0–8, no Pi TUI imports):**
  - **Layer 0:** `types.ts` (domain types, refusal errors), `guard-protocol.ts` (`pi.events`/env constants), `forge.ts` (`Forge` seam, GitHub and gitlab.com adapters, chosen by the `origin` URL).
  - **Layer 1:** `store.ts` (SQLite lock, event log, `.pi/repoctl.json` validation and trust), `workspace.ts` (plain-directory places and content hashing).
  - **Layer 2:** `git.ts` (Git and plain checkout inspection, worktrees), `contract.ts` (brief validation, fenced contracts), `stall.ts` (stall/deadline clocks and pre-kill snapshot formatting).
  - **Layer 3:** `process.ts` (process ownership, the poll's reconcile, headless `pi` launch), `setup.ts` (`/repoctl setup` inspection, report, and starter `.pi/repoctl.json`).
  - **Layer 4:** `delivery.ts` (PR gate, per-base merges, cleanup).
  - **Layer 5:** `approvals.ts` (approval requests, merge-when-green), `status.ts` (status views).
  - **Layer 6:** `runner.ts` (`Runner` implementation).
  - **Layer 7:** `cli.ts` (CLI dispatch).
  - **Layer 8:** `repoctl-cli.mjs` (executable entrypoint).
- **Extension layer (`extensions/`):** `extensions/repoctl.ts` (entrypoint: wires the modules below, the write fence, session start, and shutdown), `extensions/repoctl-lease.ts` (the held lease and its cached places), `extensions/repoctl-activate.ts` (`/repoctl` claim and activation message), `extensions/repoctl-commands.ts` (typed `/repoctl` commands and the approval box), `extensions/repoctl-drift.ts` (on-disk `.ts` change detection), `extensions/repoctl-setup.ts` (`/repoctl setup` and the `/repoctl trust` box), `extensions/repoctl-poll.ts` (look, wake, and CI loop), `extensions/repoctl-tool.ts` (`repoctl` tool), `extensions/repoctl-guard.ts` (`pi.events` guard bridge), `extensions/repoctl-display.ts` (badge and activity widget), `extensions/repoctl-ui.ts` (TUI views), `extensions/pi-stream.ts`, `extensions/write-fence.ts`.

## Seams

- **`Forge` (`forge.ts`):** isolates forge rules, PRs, CI checks, branch updates, and merges.
- **`Runner` (`types.ts`, `runner.ts`):** isolates process execution, clock, terminal I/O, and optional `classifyCommand`.
- **Workspace (`workspace.ts`, `git.ts`):** keeps Git checkout safety intact while giving plain directories content-hash checkout stamps and external state.

## Guard bridge (`pi.events`)

When `extensions/guard.ts` shares the Pi `pi.events` bus, new leases start unguarded. `/guard on` and `/guard off` sync over `me-pi:guard-query` and `me-pi:guard-state` so guarded runs launch with `ME_PI_GUARD=on`. While guard is on, Repoctl queries `me-pi:guard-classify` before showing command approval boxes.

## Safety boundaries

- **Not a sandbox:** Repoctl and executors run with your OS permissions.
- **Repo write fence:** While Repoctl holds the lease, `extensions/write-fence.ts` blocks `edit` and `write` under the repository and its worktrees outside the notes directory (including symlinks, `~`, and `file:` paths). It does not cover `bash`.
- **Guard pre-warnings:** Through the `repoctl` tool, Repoctl strips inherited `ME_PI_REPOCTL_GUARD_CHECK` and queries `guard` in-process before `request --command`. Calling `repoctl-cli.mjs` directly bypasses this bridge. Pre-warnings do not guarantee execution-time `guard` behavior, and standalone Repoctl makes no guard predictions.
- **Trusted `setup`:** `setup` runs outside `guard` with Repoctl's environment, and only after you trust the file's hash with `/repoctl trust`. Trust only commands you have read.
- **Explicit user authority:** Untrusted inputs sit inside unclosable fences in executor contracts. Text in a report or file is never an approval. Only your commands or approval-box actions authorize protected commands, protected-base merges, drops, retry-cap lifts, or cleanups.
