# The chief drives headless Pi coordinators, with no terminal multiplexer, daemon, or pi-durable

On 2026-11-27 we decided that the per-repo chief is an ordinary interactive Pi session, and that each coordinator run is a separate one-shot Pi process in the task's checkout. The user required a chief that does not depend on herdr; one process per run keeps every coordinator a real Pi session with the same extensions, skills and policy, and leaves nothing running that can take all coordinators down at once.

## Considered options

- **Coordinators in herdr panes, woken by typing into the chief's pane** (what the retired `batch-chief` skill did). Rejected: it ties the chief to one terminal tool, and a wake typed into a pane can answer an open guard dialog.
- **A per-repo daemon owning long-lived `pi --mode rpc` coordinators.** Rejected for now: it allows steering mid-run and keeps background jobs alive, but one daemon crash or upgrade ends every coordinator, and it adds socket and lifecycle code. Revisit if one process per run proves too limiting.
- **A host built on `@earendil-works/pi-durable`.** Rejected: as of 1.6.1 it is a separate runtime from Pi sessions, is marked experimental, and has no cross-process locking, so the lease would still be ours to write.

## Consequences

- Two runs on one session are not refused by Pi 1.6.1 and silently fork the session (spike of 2026-11-27), so a per-task run lock is required and attach must take it.
- A background delegate job's answer was not visible after a one-shot run exited; whether the job was cancelled or finished unseen was not determined. One-shot runs therefore refuse `background: true`.

## Addendum (2026-12-08): `@earendil-works/pi-durable@1.8.0` re-evaluation and upstream readiness gate

On 2026-12-08 we re-evaluated `@earendil-works/pi-durable@1.8.0` against `@agmxyz/pi-chief@0.2.0` and `@agmxyz/pi-workers@0.5.0`. Core `me-pi` packages (`@agmxyz/pi-chief` and `@agmxyz/pi-workers`) remain zero-dependency and do not embed `pi-durable`.

### Durability boundary

- **World-Side-Effect Durability** belongs to zero-dependency `pi-chief`: OS process identity, PGID/PPID reaping, Git and plain-directory drift detection, monotonic Chief lease fencing, and approval-gated Landing delivery.
- **Cognitive / Orchestration-Graph Durability** (sub-turn checkpoints, forkable contexts, signal-gated parks, and resumable fan-out graphs) stays strictly above `chief-cli.mjs` in an optional separate companion if ever needed, never inside `@agmxyz/pi-chief` or `@agmxyz/pi-workers`.

### What changed in `pi-durable@1.8.0` vs. remaining disqualifiers

- **Improved since 1.6.1:** visible `restartLimit` faults, `defineSignal` for external wakeups, and `beforeTool` hooks capable of parking a run.
- **Still disqualifying for core `me-pi` packages:**
  - Marked `Experimental` with breaking releases.
  - Heavy footprint: 92 packages / 136 MB not bundled in `pi`.
  - No cross-process SQLite locking (the Chief lease and single-writer fencing remain ours to own).
  - `NodeExecutionEnv` orphan subprocess leaks when a run stops or is reaped.
  - Unconfined `CodingTools` without `me-pi`'s read-only Worker fence or Chief write fence.
  - Separate runtime from `pi --session` and loaded Pi extensions/skills, breaking the one-process-per-Executor session model.
  - `beforeTool` `{ sleep }` vs. `{ kind: "sleep" }` silent-bypass hazard where a mistyped sleep return silently proceeds instead of parking.

### Upstream readiness gate

Revisit embedding `pi-durable` in core `me-pi` packages only when all six conditions hold upstream:

1. **Stability:** `Experimental` label removed with a semver stability commitment for durable state schemas and hook APIs.
2. **Packaging:** Shipped as part of `pi` (or a minimal, bounded runtime dependency) rather than 92 extra packages / 136 MB.
3. **Cross-process locking:** Built-in cross-process SQLite/lease coordination safe for concurrent CLI calls and the interactive Chief session.
4. **Process-group hygiene:** `NodeExecutionEnv` guarantees process-group (PGID/PPID) cleanup with no orphan subprocess leaks on cancellation, timeout, or crash.
5. **Session & fence parity:** Runs directly on `pi --session` with loaded extensions, skills, and enforceable Executor/Worker tool fences rather than a separate unconfined `CodingTools` runtime.
6. **Fail-closed hook contracts:** `beforeTool` rejects malformed or unknown return shapes (such as `{ sleep }` vs. `{ kind: "sleep" }`) instead of silently bypassing parks.
