# Root extensions re-export package entrypoints so existing Git installs and filters keep working

The root `extensions/delegate.ts`, `extensions/skill.ts`, and `extensions/chief.ts` exist as entrypoints for Git installs of me-pi: existing package filters name those paths, so they stay even though their implementations live in `packages/pi-workers/` and `packages/pi-chief/` (extended for Chief by [ADR 0048](0048-pi-chief-standalone-package-and-guard-seam.md)). `extensions/guard.ts` previously re-exported from `packages/pi-workers/` and is now a standalone root extension ([ADR 0050](0050-standalone-guard-extension.md)).

## Rules

- `extensions/delegate.ts`, `extensions/skill.ts`, and `extensions/chief.ts` stay at those paths as root entrypoints; package filters in existing installs reference them by name.

## Consequences

- Moving or renaming these files breaks existing Git installs whose filters name them.
