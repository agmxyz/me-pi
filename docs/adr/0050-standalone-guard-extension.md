# `guard` is a standalone root extension at `extensions/guard.ts`, decoupled from `@agmxyz/pi-workers`

On 2026-12-03 we extracted `guard` out of `packages/pi-workers/` into a self-contained root extension at `extensions/guard.ts`, matching the other standalone extensions (`minimal-footer`, `steps`, `watch`, `autocompact`, `compact-tools`, `hide-thinking-label`). Risky-bash protection is orthogonal to read-only worker delegation, and both Chief and interactive sessions use `guard` without needing `@agmxyz/pi-workers`.

## Rules

- **Self-contained root extension.** `extensions/guard.ts` carries its own implementation and inlines the small env constants and helpers (`ME_PI_RUN`, `ME_PI_DELEGATE_JOB_ID`, `ME_PI_DELEGATE_ATTEMPT`, `ME_PI_UNATTENDED`, `ME_PI_GUARD`, `GUARD_OFF`) with zero imports from `packages/pi-workers/`.
- **`@agmxyz/pi-workers` ships only `delegate` and `skill`.** `packages/pi-workers/package.json` declares `extensions/delegate.ts` and `extensions/skill.ts`; `delegate-worker.ts` reads `GUARD_STOP_EVENT` from `delegate-env.ts` so worker provenance still records guard denials when `extensions/guard.ts` is loaded on the same `pi.events` bus.
- **Wire-protocol parity.** `test/chief-package.test.ts` pins all shared `pi.events` names and environment variable names across `extensions/guard.ts`, `packages/pi-chief/guard-protocol.ts`, and `packages/pi-workers/extensions/delegate-env.ts`.
- **Existing Git filters keep working.** Because `extensions/guard.ts` stays at the same root path, Git-install filters naming `"extensions/guard.ts"` continue to load it unchanged.

## Considered options

- **Keep `guard` inside `@agmxyz/pi-workers`.** Rejected: forces users who want `guard` alongside `@agmxyz/pi-chief` or alone to install or filter `pi-workers`, and couples an unrelated bash safety hook to the worker package's release cycle.
- **Publish `@agmxyz/pi-guard` as a third npm package.** Rejected: `guard` is a single self-contained TypeScript file with zero dependencies outside `@earendil-works/pi-coding-agent`, matching the other standalone root extensions in `extensions/`.

## Consequences

- Removing `guard` from `@agmxyz/pi-workers` is a breaking change for npm consumers of `@agmxyz/pi-workers` who relied on it being bundled; they must add `"extensions/guard.ts"` from `git:github.com/agmxyz/me-pi` if they still want it.
- `@agmxyz/pi-workers`, `@agmxyz/pi-chief`, and `extensions/guard.ts` can each be installed and composed independently over `pi.events`.
