# me-pi

[![check](https://github.com/agmxyz/me-pi/actions/workflows/check.yml/badge.svg)](https://github.com/agmxyz/me-pi/actions/workflows/check.yml)

The `@agmxyz/pi` extension suite for [Pi](https://github.com/earendil-works/pi)—orchestration, UX & context control, and optional guardrails—alongside the author's personal reference rig. Every extension can be installed on its own without adopting the rig.

## Extensions

This repository ships **10** installable Pi extensions (`pi.extensions` in [`package.json`](package.json)), organized into three capability tiers:

### Orchestration

| Package / Extensions | What it does | Install |
|---|---|---|
| [`@agmxyz/pi-chief`](packages/pi-chief/README.md) [![npm](https://img.shields.io/npm/v/@agmxyz/pi-chief)](https://www.npmjs.com/package/@agmxyz/pi-chief) (`chief`) | Deterministic task and PR delivery state machine (`/chief`) that drives headless Pi executors in isolated worktrees. [Changelog](packages/pi-chief/CHANGELOG.md) | `pi install npm:@agmxyz/pi-chief` |
| [`@agmxyz/pi-workers`](packages/pi-workers/README.md) [![npm](https://img.shields.io/npm/v/@agmxyz/pi-workers)](https://www.npmjs.com/package/@agmxyz/pi-workers) (`delegate`, `skill`) | Hands searches, research, and reviews to read-only workers, plus on-demand skill loading. [Delegation guide](packages/pi-workers/docs/delegate.md) · [Changelog](packages/pi-workers/CHANGELOG.md) | `pi install npm:@agmxyz/pi-workers` |

`pi-workers`' workers are **not sandboxed**: they run with your OS permissions and can read your project. They never edit it—your session makes every change.

### UX & Context Control

| Extension | What it does | Git filter entry |
|---|---|---|
| [`autocompact`](docs/extensions.md#autocompact) | `/autocompact <pct\|auto>` sets the current model's auto-compaction threshold to a `%` of max context (`35–80%`) or `auto` for Pi's default. | `"extensions/autocompact.ts"` |
| [`steps`](docs/extensions.md#steps) | Live checklist of the model's plan below the editor, with elapsed time and transcript headings. | `"extensions/steps.ts"` |
| [`compact-tools`](docs/extensions.md#compact-tools) | One-line rows for tool calls; output shows only on failure. | `"extensions/compact-tools.ts"` |
| [`minimal-footer`](docs/extensions.md#minimal-footer) | One-line footer: folder, branch, context use, and model. | `"extensions/minimal-footer.ts"` |
| [`watch`](docs/extensions.md#watch) | Shows background commands in the footer and wakes the model once when they end. | `"extensions/watch.ts"` |
| [`hide-thinking-label`](docs/extensions.md#hide-thinking-label) | Removes Pi's `Thinking...` label for hidden thinking blocks. | `"extensions/hide-thinking-label.ts"` |

<img src="docs/img/steps.png" width="520" alt="The steps checklist below the editor: two steps done, &quot;Fix LRU bug · 2s&quot; running, one pending, above the footer.">

<img src="docs/img/compact-tools.png" width="520" alt="Compact tool rows in the transcript under step headings: &quot;2 calls, nothing changed&quot;, &quot;$ npm test · 26 lines&quot;, &quot;edit src/cache.js · +6 −1&quot;.">

### Optional Guardrails

| Extension | What it does | Git filter entry |
|---|---|---|
| [`guard`](docs/extensions.md#guard) | **Off by default**; opt in per session or task (`ME_PI_GUARD=on` or `/guard on`; read-only delegate workers stay guarded by default). Asks before risky bash commands (force pushes, pushes to `main`/`master`, git discards, non-disposable recursive `rm`, symlinked `node_modules` npm installs). | `"extensions/guard.ts"` |

## Install

Pick the path that fits what you want to adopt:

### Path 1: Published npm packages (Orchestration)

Install either or both versioned packages, then restart Pi or run `/reload`:

```sh
pi install npm:@agmxyz/pi-chief
pi install npm:@agmxyz/pi-workers
```

### Path 2: Git-filtered standalone extensions (zero-overlap composition)

To add UX, context-control, or guardrail extensions—either standalone or alongside the npm packages above—add `git:github.com/agmxyz/me-pi` to `packages` in `~/.pi/agent/settings.json` with an `extensions` filter naming only the standalone extensions you want, then run `/reload`:

```json
{
  "packages": [
    {
      "source": "git:github.com/agmxyz/me-pi",
      "extensions": [
        "extensions/autocompact.ts",
        "extensions/steps.ts",
        "extensions/compact-tools.ts",
        "extensions/minimal-footer.ts",
        "extensions/guard.ts"
      ]
    }
  ]
}
```

Because this filter omits `extensions/chief.ts`, `extensions/delegate.ts`, and `extensions/skill.ts`, it composes with zero overlap alongside `npm:@agmxyz/pi-chief` and `npm:@agmxyz/pi-workers`.

Without a filter, `pi install git:github.com/agmxyz/me-pi` loads all **10** extensions in this repository (`chief`, `delegate`, `skill`, plus all 7 standalone extensions), so never combine an unfiltered Git install with the npm packages.

### Path 3: Optional maintainer full rig

To adopt the full working-tree rig—all 10 extensions, personal `GLOBAL_AGENTS.md` policy, and user skills—read [`docs/setup.md`](docs/setup.md) first or use its copy-paste [Install with Pi prompt](docs/setup.md#install-with-pi) to back up your existing Pi config and clear collisions before running `./install.sh`.

## Author's Reference Rig

Everything below is the author's personal Pi setup and runs directly from a local checkout's working tree. You do not need any of it to use the extensions above.

- [`GLOBAL_AGENTS.md`](GLOBAL_AGENTS.md): personal global policy for Pi sessions
- [`skills/`](skills): personal user-level skills
- [`.agents/skills/`](.agents/skills): skills scoped only to this repository
- [`install.sh`](install.sh): links the rig machine-wide; read [`docs/setup.md`](docs/setup.md) before running it

**Maintenance note:** The published npm packages (`@agmxyz/pi-chief` and `@agmxyz/pi-workers`) follow semantic versioning with release changelogs. The standalone extensions under `extensions/` and the reference rig files track `main` directly and evolve with the author's workflow.

## Contributing

Node ≥22.19.

```sh
npm ci
npm run check                    # lint, comment ratchet, typecheck, tests, installer test
npm run fix                      # apply Biome fixes
node --test test/guard.test.ts   # one test file
```

- Follow [docs/coding-standards.md](docs/coding-standards.md) and [GLOSSARY.md](GLOSSARY.md).
- A user-visible change to `packages/pi-workers/` or `packages/pi-chief/` adds a line under `## [Unreleased]` in that package's `CHANGELOG.md` (create the heading if missing).
- Before changing `GLOBAL_AGENTS.md` or the delegate tool's prompt, description or schema, run the [routing evals](evals/README.md). They cost real money and don't run in CI.

## License

[MIT](LICENSE)
