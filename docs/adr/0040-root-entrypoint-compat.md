# Root extensions re-export the pi-workers entrypoints so existing Git installs and filters keep working

The root `extensions/delegate.ts`, `extensions/guard.ts` and `extensions/skill.ts` exist as entrypoints for Git installs of me-pi: existing package filters name those paths, so they stay even though the implementation lives in `packages/pi-workers/`.

## Rules

- `extensions/delegate.ts`, `extensions/guard.ts` and `extensions/skill.ts` stay at those paths as root entrypoints; package filters in existing installs reference them by name.

## Consequences

- Moving or renaming these files breaks existing Git installs whose filters name them.
