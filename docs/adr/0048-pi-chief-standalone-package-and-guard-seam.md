# `@agmxyz/pi-chief` is a standalone sibling package decoupled from `@agmxyz/pi-workers` via `pi.events`, hides its internal skill with `skills: []`, and keeps the root `extensions/chief.ts` re-export

On 2026-12-02 we co-located Chief's extension, judgment skill, state machine, forge adapter, stream reader, and write fence into `packages/pi-chief/` as a standalone, zero-dependency sibling Pi package (`@agmxyz/pi-chief`). Pi loads installed packages with separate module roots, so Chief cannot import internal modules from `@agmxyz/pi-workers` and still install alone.

## Rules

- **Zero cross-package imports.** Every import inside `packages/pi-chief/` stays inside the package root (plus Node built-ins and optional Pi host `peerDependencies`). Small helpers (`extensions/write-fence.ts` and `extensions/pi-stream.ts`) live inside `packages/pi-chief/` rather than in a third shared npm package, while the rig's root stream reader stays for `watch`.
- **`pi.events` guard seam.** Command classification stays owned solely by the standalone `extensions/guard.ts` extension (extracted from `@agmxyz/pi-workers` in [ADR 0050](0050-standalone-guard-extension.md)), which answers `me-pi:guard-classify` (`{ command, branch, reply }`) synchronously on Pi's `pi.events` bus. On `request --command`, Chief's extension strips any inherited `ME_PI_CHIEF_GUARD_CHECK`, queries `me-pi:guard-classify` for the task's branch, and passes `{ branch, risk }` to the CLI subprocess only when `guard` replies with a risk; `Runner.classifyCommand` verifies the branch still matches before emitting a pre-warning. Standalone Chief receives no reply and emits no warning. Wire-protocol constants in `packages/pi-chief/guard-protocol.ts` are locked to `extensions/guard.ts` and `packages/pi-workers/extensions/delegate-env.ts` by a contract test.
- **Internal skill via `skills: []`.** `packages/pi-chief/package.json` declares `pi.extensions: ["extensions/chief.ts"]` and `pi.skills: []` so `packages/pi-chief/SKILL.md` is read dynamically at `/chief` activation and never exposed in Pi's `/skill:` list. The legacy top-level `skills/chief/` directory is removed because `/chief` activation prints the resolved `chief-cli.mjs` path dynamically for `attach`.
- **Root entrypoint compatibility (extending [ADR 0040](0040-root-entrypoint-compat.md)).** Root `extensions/chief.ts` stays as a thin re-export of `packages/pi-chief/extensions/chief.ts` until existing Git-install package filters naming it migrate to `@agmxyz/pi-chief`.

## Considered options

- **Direct imports from `@agmxyz/pi-workers`.** Rejected: breaks standalone `@agmxyz/pi-chief` installs because Pi resolves installed packages under separate module roots.
- **Extract a third shared npm package for path fencing, stream reading, and guard protocol constants.** Rejected: adds versioning, release, and dependency overhead for ~150 lines of stable helper code and six wire-protocol strings.
- **Expose `SKILL.md` as an auto-discovered Pi skill.** Rejected: Chief's judgment skill only applies to an active `/chief` session and would clutter Pi's `/skill:` list.

## Consequences

- `extensions/write-fence.ts` and `extensions/pi-stream.ts` are maintained separately from `@agmxyz/pi-workers` and root `watch`, and a contract test must keep `guard-protocol.ts` aligned with `extensions/guard.ts` and `packages/pi-workers/extensions/delegate-env.ts`.
- Standalone Chief cannot warn whether `guard` would block a requested command and does not substitute for `guard` inside executor sessions.
- Removing root `extensions/chief.ts` before existing Git-install filters migrate would break those installs.
