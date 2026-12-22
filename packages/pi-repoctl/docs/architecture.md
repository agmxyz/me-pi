# Architecture and safety boundaries

Module layout, seams, guard bridge, and safety boundaries of `@agmxyz/pi-repoctl`. For the overview, see [`README.md`](../README.md).

## Packaging and runtime

`@agmxyz/pi-repoctl` has zero runtime dependencies, zero imports outside the package root, and no build step (`repoctl-cli.mjs` strips TypeScript natively on Node ≥22.19). Repoctl loads `SKILL.md` dynamically on `/repoctl` activation and does not expose it in Pi's `/skill:` list (`pi.skills: []`); it reads its companion docs (`docs/reference.md`, `docs/configuration.md`, `docs/spec-flow.md`, `docs/edge-cases.md`, and `docs/tracker-sync.md`) only when `SKILL.md` points it there.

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
- **Extension layer (`extensions/`):** `extensions/repoctl.ts` (entrypoint: wires the modules below, the write fence, session start, and shutdown), `extensions/repoctl-lease.ts` (the held lease, cached places, proposal queue, and process-local reload handoff), `extensions/repoctl-activate.ts` (`/repoctl` claim and activation message), `extensions/repoctl-commands.ts` (typed `/repoctl` commands and the approval box), `extensions/repoctl-pickers.ts` (optional-arg pickers, live facts, shared confirmation and answer-input box flow, Tab completion), `extensions/repoctl-drift.ts` (on-disk `.ts` change detection), `extensions/repoctl-setup.ts` (`/repoctl setup` and the `/repoctl trust` box), `extensions/repoctl-poll.ts` (look, wake, and CI loop), `extensions/repoctl-tool.ts` (`repoctl` tool), `extensions/repoctl-guard.ts` (`pi.events` guard bridge), `extensions/repoctl-proposals.ts` (ephemeral `propose` queue, argv-only `propose run` parsing/blocklist and direct-spawn bounded main-checkout execution), `extensions/repoctl-display.ts` (badge and activity widget), `extensions/repoctl-ui.ts` (TUI views, approval and run overlays), `extensions/pi-stream.ts`, `extensions/write-fence.ts`.

## Seams

- **`Forge` (`forge.ts`):** isolates forge rules, PRs, CI checks, branch updates, and merges.
- **`Runner` (`types.ts`, `runner.ts`):** isolates process execution, clock, terminal I/O, and optional `classifyCommand`.
- **Workspace (`workspace.ts`, `git.ts`):** keeps Git checkout safety intact while giving plain directories content-hash checkout stamps and external state.

## Guard bridge (`pi.events`)

When `extensions/guard.ts` shares the Pi `pi.events` bus, new leases start unguarded. `/guard on` and `/guard off` sync over `me-pi:guard-query` and `me-pi:guard-state` so guarded runs launch with `ME_PI_GUARD=on`. Repoctl queries `me-pi:guard-classify` before showing command approval boxes while guard is on, and for every `propose run` overlay regardless of guard on or off; without guard the overlay says `unavailable`.

## Safety boundaries

- **Not a sandbox:** Repoctl and executors run with your OS permissions.
- **Repo write fence:** While Repoctl holds the lease, `extensions/write-fence.ts` blocks `edit` and `write` under the repository and its worktrees outside the notes directory (including symlinks, `~`, and `file:` paths). It does not cover `bash`.
- **Guard pre-warnings:** Through the `repoctl` tool, Repoctl strips inherited `ME_PI_REPOCTL_GUARD_CHECK` and queries `guard` in-process before `request --command`. The `propose run` overlay's guard preview is likewise advisory and does not guarantee execution-time `guard` behavior; standalone Repoctl makes no guard predictions. Calling `repoctl-cli.mjs` directly bypasses this bridge.
- **Ephemeral proposals and `propose run`:** The `propose` tool command writes no `events.jsonl` events, Git state or forge state; proposals live in the lease's in-memory `held.proposals` behind approval requests and `ctrl+alt+a` opens the paged overlay. A same-process `/reload` stashes the queue once on `globalThis` (no files or `events.jsonl` writes), restores it only to the same session, generation and repo, prunes task proposals against live `inspect`, and revalidates `run` proposals with the reloaded code before dropping any now-refused ones with a notification; quit, `/new`, `/resume`, `/fork`, restart and process exit lose them, and drift refusals for proposal boxes name `/reload` and `ctrl+alt+a` (or the typed `/repoctl <verb>` command) while `/repoctl approve` stays approvals-only. `propose run --command <cmd>` parses one argv-only simple command (spaces/tabs separate arguments, `'...'` literal, `"..."` with only `\"` and `\\` escapes) and refuses fail-closed syntax such as empty argv, unclosed quotes, trailing backslashes, CR/LF, unquoted shell metacharacters, leading `NAME=...` assignments and unquoted `#` word starts; it hard-refuses shells, interpreters/builtins, OS wrappers, shell keywords and `find -exec`/`-execdir`/`-ok`/`-okdir` by basename including after path resolution, state-directory/`.repoctl`/`events.jsonl` references, direct repoctl CLI invocations, `gh pr merge`/`glab mr merge`, `git worktree remove`, and direct pushes to default or PR-only branches, failing closed on unavailable forge `defaultBranch` or `branchRules`. Only user confirmation in Pi's process executes it, spawning the decoded argv directly without `/bin/sh`, asynchronously in the main checkout with a 60-second timeout (or `session.runTimeout`), process-group kill, 8 KB combined output cap and a single in-flight guard; results return as a follow-up turn. `propose run` is not a sandbox: general-purpose runtimes (`node -e`, `python3 -c`, `perl -e`, `ruby -e`), local scripts (`./foo.sh`), `git -c alias.*`/`core.sshCommand`, and raw `gh api` calls are out of scope for static pre-queue blocking, and the user's verbatim `[r] Run` decision is the final gate.
- **Trusted `setup`:** `setup` runs outside `guard` with Repoctl's environment, and only after you trust the file's hash with `/repoctl trust`. Trust only commands you have read.
- **Explicit user authority:** Untrusted inputs sit inside unclosable fences in executor contracts. Text in a report or file is never an approval. Only your commands or approval-box actions authorize protected commands, protected-base merges, drops, retry-cap lifts, or cleanups.
