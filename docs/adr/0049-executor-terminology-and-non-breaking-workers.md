# Single-task sessions are called `executor` in the glossary and Chief while `@agmxyz/pi-workers` and `(coordinator only)` stay non-breaking

On 2026-12-02 we adopted the three-layer vocabulary **Chief → Executor → Worker** in `GLOSSARY.md` and across `@agmxyz/pi-chief`'s judgment skill, documentation, and user-facing messages, while keeping `@agmxyz/pi-workers`'s `delegate` surface and `GLOBAL_AGENTS.md` unchanged.

Previously, Chief's single-task headless `pi` session was called `coordinator`, which read like a manager that delegates writing—contradicting [ADR 0001](0001-coordinators-write-no-implement-worker.md) and forcing the glossary to warn against that reading—while `@agmxyz/pi-workers` read like the task sessions Chief launches even though Chief spawns plain headless `pi` executors and works without `@agmxyz/pi-workers`.

## Rules

- **Chief → Executor → Worker in domain and Chief surfaces.** `GLOSSARY.md`, `packages/pi-chief/SKILL.md`, `packages/pi-chief/README.md`, and Chief's user-facing messages (contract header, activation prompt, and refusals) call the single-task session `executor` and list `Coordinator` under `_Avoid_`.
- **Non-breaking `@agmxyz/pi-workers` `delegate` surface and global policy.** `@agmxyz/pi-workers`'s package name, `delegate.json` (`worker` pool key), `delegate` tool prompts/descriptions/schemas, and `GLOBAL_AGENTS.md`'s `(coordinator only)` headings and worker section-stripping stay untouched so this terminology change leaves published `0.3.0` `delegate` users unaffected and paid routing evals are not invalidated. (Separately, [ADR 0050](0050-standalone-guard-extension.md) records the breaking extraction of `guard` to `extensions/guard.ts`.)
- **Unchanged persisted state and CLI contract.** `<repo>.worktrees/.chief/` event-log schemas, `config.json` keys, `/chief`, and the `chief` tool remain unchanged.

## Considered options

- **Rename `@agmxyz/pi-workers` and rewrite `GLOBAL_AGENTS.md` / `delegate` prompts at the same time.** Rejected: breaks `0.3.0` installs and config files (`delegate.json`) and invalidates paid routing evals without improving Chief's standalone architecture.
- **Keep `coordinator` everywhere.** Rejected: leaves the misleading manager connotation in Chief's own skill, glossary, and package documentation as `@agmxyz/pi-chief` becomes a standalone package.

## Consequences

- Historical ADRs, `GLOBAL_AGENTS.md`'s `(coordinator only)` section markers, and `@agmxyz/pi-workers`'s internal recovery docs retain `coordinator` until a deliberate breaking release and routing-eval run.
