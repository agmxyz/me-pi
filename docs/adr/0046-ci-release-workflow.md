# CI runs the repo's single check gate on Linux, and releases publish from a merged release PR idempotently

`check.yml` runs the same gate as `AGENTS.md` (`npm run check --prefix extensions`; the steps live in `package.json`) on Linux only, with macOS covered by local runs. `release.yml` publishes `@agmxyz/pi-workers` when a release PR is merged, with each step skipping what npm or GitHub already has so re-running is safe.

## Rules

- `check.yml` runs on `ubuntu-latest` only by choice; macOS is covered by local runs of the same check.
- `check.yml` uses a depth-1 checkout, which still gives a `HEAD` for `git diff --check HEAD` in the check script.
- `check.yml` runs `npm run check --prefix extensions`, the same gate as `AGENTS.md`; the steps live in `package.json`, not the workflow.
- A release PR bumps `version` in `package.json`, `packages/pi-workers/package.json` and `package-lock.json`, and renames `## [Unreleased]` in `packages/pi-workers/CHANGELOG.md` to `## [x.y.z] - YYYY-MM-DD`.
- Merging it runs `release.yml`: check, publish to npm with provenance, then tag `pi-workers@x.y.z` and create a GitHub release from that CHANGELOG section.
- Each release step skips what npm or GitHub already has, so re-running is safe.
- The release job needs `contents: write` for the tag and GitHub release and `id-token: write` for npm trusted publishing.
- The release job uses no npm cache: a release must not restore state written by other runs.
- Trusted publishing needs npm >= 11.5.1 and Node 22.19 ships npm 10, so the job installs a newer npm before `npm publish`; provenance is automatic.

## Consequences

- macOS-specific breakage is caught only by local runs.
