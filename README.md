# me-pi

[![check](https://github.com/agmxyz/me-pi/actions/workflows/check.yml/badge.svg)](https://github.com/agmxyz/me-pi/actions/workflows/check.yml)

My [Pi](https://github.com/earendil-works/pi) setup, shared as a reference rather than a product. It changes as my workflow does.

It contains extensions you can install on their own for orchestration, UX and context control, and optional guardrails.

## Extensions

This repository contains **11** installable Pi extensions (`pi.extensions` in [`package.json`](package.json)) in three tiers.

### Orchestration

| Package / Extensions | Function | Install |
|---|---|---|
| [`@agmxyz/pi-repoctl`](packages/pi-repoctl/README.md) [![npm](https://img.shields.io/npm/v/@agmxyz/pi-repoctl)](https://www.npmjs.com/package/@agmxyz/pi-repoctl) (`repoctl`) | Runs a task and PR delivery state machine (`/repoctl`) that drives headless Pi executors in isolated worktrees. [Changelog](packages/pi-repoctl/CHANGELOG.md) | `pi install npm:@agmxyz/pi-repoctl` |
| [`@agmxyz/pi-workers`](packages/pi-workers/README.md) [![npm](https://img.shields.io/npm/v/@agmxyz/pi-workers)](https://www.npmjs.com/package/@agmxyz/pi-workers) (`delegate`, `skill`) | Sends searches, research, and reviews to read-only workers, and loads skills on demand. [Guide](packages/pi-workers/docs/delegate.md) · [Changelog](packages/pi-workers/CHANGELOG.md) | `pi install npm:@agmxyz/pi-workers` |

Workers in `@agmxyz/pi-workers` are **not sandboxed**. They run with your OS permissions and can read your project, but they never edit files.

### UX & Context Control

| Extension | Function | Git filter entry |
|---|---|---|
| [`autocompact`](docs/extensions.md#autocompact) | Sets the current model's auto-compaction threshold to a `%` of max context (`35–80%`) or `auto` for Pi's default (`/autocompact <pct\|auto>`). | `"extensions/autocompact.ts"` |
| [`steps`](docs/extensions.md#steps) | Shows the model's live plan checklist below the editor with elapsed time and transcript headings. | `"extensions/steps.ts"` |
| [`compact-tools`](docs/extensions.md#compact-tools) | Collapses tool calls into one-line rows and shows output only on failure. | `"extensions/compact-tools.ts"` |
| [`minimal-footer`](docs/extensions.md#minimal-footer) | Replaces the footer with one line: folder, branch, context use, and model. | `"extensions/minimal-footer.ts"` |
| [`watch`](docs/extensions.md#watch) | Tracks background commands in the footer and wakes the model once when they end. | `"extensions/watch.ts"` |
| [`choose`](docs/extensions.md#choose) | Lets the model put questions to you in the TUI: pick an option with the arrow keys and Enter, or type your own. | `"extensions/choose.ts"` |
| [`hide-thinking-label`](docs/extensions.md#hide-thinking-label) | Removes Pi's `Thinking...` label for hidden thinking blocks. | `"extensions/hide-thinking-label.ts"` |

<img src="docs/img/steps.png" width="520" alt="The steps checklist below the editor: two steps done, &quot;Fix LRU bug · 2s&quot; running, one pending, above the footer.">

<img src="docs/img/compact-tools.png" width="520" alt="Compact tool rows in the transcript under step headings: &quot;2 calls, nothing changed&quot;, &quot;$ npm test · 26 lines&quot;, &quot;edit src/cache.js · +6 −1&quot;.">

### Optional Guardrails

| Extension | Function | Git filter entry |
|---|---|---|
| [`guard`](docs/extensions.md#guard) | **Off by default.** Enable per session or task (`ME_PI_GUARD=on` or `/guard on`; read-only delegate workers stay guarded by default). Prompts before risky bash commands: force pushes, pushes to `main`/`master`, git discards, non-disposable recursive `rm`, and symlinked `node_modules` npm installs. | `"extensions/guard.ts"` |

## Install

Choose one path:

### 1. npm packages (Orchestration)

Run one or both commands, then restart Pi or run `/reload`:

```sh
pi install npm:@agmxyz/pi-repoctl
pi install npm:@agmxyz/pi-workers
```

### 2. Git-filtered standalone extensions (zero overlap)

Add `git:github.com/agmxyz/me-pi` to `packages` in `~/.pi/agent/settings.json` with an `extensions` filter, then run `/reload`:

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

This filter excludes `extensions/repoctl.ts`, `extensions/delegate.ts`, and `extensions/skill.ts`, so it does not collide with the npm packages.

An unfiltered `pi install git:github.com/agmxyz/me-pi` loads all **11** extensions. Do not combine it with the npm packages.

### 3. Full reference rig (optional)

To install all 11 extensions together with the author's global policy and skills, read [`docs/setup.md`](docs/setup.md) or use the copy-paste [Install with Pi prompt](docs/setup.md#install-with-pi) before you run `./install.sh`.

## Author's Reference Rig

These files are the author's personal Pi setup and run from a local checkout. You do not need them to use the extensions above.

- [`GLOBAL_AGENTS.md`](GLOBAL_AGENTS.md): global policy for Pi sessions
- [`skills/`](skills): user-level skills
- [`.agents/skills/`](.agents/skills): skills scoped to this repository
- [`install.sh`](install.sh): links the rig machine-wide (read [`docs/setup.md`](docs/setup.md) first)

**Maintenance note:** `@agmxyz/pi-repoctl` and `@agmxyz/pi-workers` follow semver with changelogs. Standalone extensions under `extensions/` and rig files track `main`.

## Contributing

Requires Node ≥22.19.

```sh
npm ci
npm run check                    # lint, comment ratchet, typecheck, tests, installer test
npm run fix                      # apply Biome fixes
node --test test/guard.test.ts   # run one test file
```

- Follow [docs/coding-standards.md](docs/coding-standards.md) and [GLOSSARY.md](GLOSSARY.md).
- Add a uniquely named fragment file `packages/<pkg>/changelog.d/<slug>.md` (starting with `- `) for user-visible changes to `packages/pi-workers/` or `packages/pi-repoctl/` instead of editing `CHANGELOG.md` directly.
- Run the [routing evals](evals/README.md) before you change `GLOBAL_AGENTS.md` or the delegate tool's prompt, description, or schema. They use paid API calls and do not run in CI.

## License

[MIT](LICENSE)
