# CI runs the repo's single check gate on Linux, and releases publish public packages from a merged release PR idempotently

`check.yml` runs the same gate as `AGENTS.md` and `release.yml` publishes any public package under `packages/*` when a release PR is merged; the release procedure, and why re-running it is safe, is the header comment of `release.yml`. The rules below give the reasons the workflows do not show.

## Rules

- `check.yml` runs on Linux only by choice; macOS is covered by local runs of the same check.
- A single shared workflow filename (`.github/workflows/release.yml`) publishes every public package under `packages/*`, so npm OIDC Trusted Publishing for each `@agmxyz/pi-*` package binds to one workflow.
- A package is released only when it is not `private`, its version is absent from npm or GitHub releases, and its `CHANGELOG.md` has a non-empty `## [<version>]` section; unreleased changes live as per-change fragments under `packages/<pkg>/changelog.d/<slug>.md` (never shipped in npm tarballs) and are folded into `## [<version>] - YYYY-MM-DD` by `node scripts/release-changelog.ts <pkg> <version>` in the release PR so parallel package tasks do not serialize or conflict on `CHANGELOG.md`.
- When any package needs publishing, the release job runs `npm ci`, `npm run check --prefix extensions`, and the newer `npm` install once before publishing each pending package with provenance and creating each missing `<pkg>@<version>` tag and GitHub release.
- The private root manifest (`package.json`) is decoupled from individual package versions and changelogs.
- The release job uses no npm cache: a release must not restore state written by other runs.
- The release job needs `contents: write` for the tag and GitHub release, and `id-token: write` for npm trusted publishing.
- Trusted publishing needs npm >= 11.5.1 and Node 22.19 ships npm 10, so the job installs a newer npm before `npm publish`.

## Consequences

- macOS-specific breakage is caught only by local runs.
