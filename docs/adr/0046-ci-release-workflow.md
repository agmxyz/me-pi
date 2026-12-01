# CI runs the repo's single check gate on Linux, and releases publish from a merged release PR idempotently

`check.yml` runs the same gate as `AGENTS.md` and `release.yml` publishes `@agmxyz/pi-workers` when a release PR is merged; the release procedure, and why re-running it is safe, is the header comment of `release.yml`. The rules below give the reasons the workflows do not show.

## Rules

- `check.yml` runs on Linux only by choice; macOS is covered by local runs of the same check.
- The release job uses no npm cache: a release must not restore state written by other runs.
- The release job needs `contents: write` for the tag and GitHub release, and `id-token: write` for npm trusted publishing.
- Trusted publishing needs npm >= 11.5.1 and Node 22.19 ships npm 10, so the job installs a newer npm before `npm publish`.

## Consequences

- macOS-specific breakage is caught only by local runs.
