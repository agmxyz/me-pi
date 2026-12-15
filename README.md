# me-pi

[![check](https://github.com/agmxyz/me-pi/actions/workflows/check.yml/badge.svg)](https://github.com/agmxyz/me-pi/actions/workflows/check.yml)

A personal [Pi](https://github.com/earendil-works/pi) setup shared as a reference, split into standalone extensions you can install on their own. In a daily session, the UX extensions fold passing tool calls into one-line rows, pin a live checklist and single-line footer, turn closed questions into a TUI picker, watch background jobs, and move auto-compaction to a per-model percentage. When work scales up, `@agmxyz/pi-workers` sends broad reads and reviews to read-only workers while your session stays the only writer, and `@agmxyz/pi-repoctl` splits work into tasks and runs headless Pi executors in isolated worktrees while code owns the state machine, gates, approvals, and merges.

Nothing in this repository is a sandbox: extensions, workers, and executors run with your OS permissions. `guard` is opt-in risky-bash protection, not a security boundary.

![Plain Pi vs Pi + me-pi side-by-side comparison](docs/img/plain-vs-mepi.png)

*Same natural prompt on a Python HTTP retry & circuit-breaker repo (`retrykit`) in Plain Pi (left) vs Pi + me-pi (right): `compact-tools` replaces verbose tool boxes with one-line rows and red failure excerpts, `choose` turns multi-part API decisions into a tabbed TUI picker (`Backoff jitter` / `Max half-open probes` / `Submit`), `autocompact` pins compaction at 42%, and `minimal-footer` keeps status to one row.*

## Extensions

Installable entries from `pi.extensions` in [`package.json`](package.json):

### Orchestration

| Package / Extensions | Function | Install |
|---|---|---|
| [`@agmxyz/pi-repoctl`](packages/pi-repoctl/README.md) [![npm](https://img.shields.io/npm/v/@agmxyz/pi-repoctl)](https://www.npmjs.com/package/@agmxyz/pi-repoctl) (`repoctl`) | Runs `/repoctl` to turn tasks into gated, green pull requests with headless Pi executors in isolated worktrees while code owns the state machine, gates, approvals, and merges. [Changelog](packages/pi-repoctl/CHANGELOG.md) | `pi install npm:@agmxyz/pi-repoctl` |
| [`@agmxyz/pi-workers`](packages/pi-workers/README.md) [![npm](https://img.shields.io/npm/v/@agmxyz/pi-workers)](https://www.npmjs.com/package/@agmxyz/pi-workers) (`delegate`, `skill`) | Sends searches, research, and reviews to read-only workers (`delegate`), and loads skills on demand (`skill`). [Guide](packages/pi-workers/docs/delegate.md) · [Changelog](packages/pi-workers/CHANGELOG.md) | `pi install npm:@agmxyz/pi-workers` |

### UX & Context Control

| Extension | Function | Git filter entry |
|---|---|---|
| [`compact-tools`](docs/extensions.md#compact-tools) | Collapses tool calls into one-line rows and shows output only on failure. | `"extensions/compact-tools.ts"` |
| [`steps`](docs/extensions.md#steps) | Pins a live plan checklist below the editor with elapsed time and transcript headings. | `"extensions/steps.ts"` |
| [`minimal-footer`](docs/extensions.md#minimal-footer) | Replaces the footer with one line: folder, branch, context use, and model. | `"extensions/minimal-footer.ts"` |
| [`choose`](docs/extensions.md#choose) | Renders a TUI option picker for closed choices (arrow keys + Enter, or type your own). | `"extensions/choose.ts"` |
| [`watch`](docs/extensions.md#watch) | Tracks background commands in the footer and wakes the model once when they end. | `"extensions/watch.ts"` |
| [`autocompact`](docs/extensions.md#autocompact) | Sets the current model's auto-compaction threshold (`35–80%` or `auto`) via `/autocompact`. | `"extensions/autocompact.ts"` |
| [`hide-thinking-label`](docs/extensions.md#hide-thinking-label) | Removes Pi's `Thinking...` label and blank lines around hidden thinking blocks. | `"extensions/hide-thinking-label.ts"` |

### Optional Guardrail

| Extension | Function | Git filter entry |
|---|---|---|
| [`guard`](docs/extensions.md#guard) | **Off by default** (`ME_PI_GUARD=on` or `/guard on`; read-only workers stay guarded). Prompts before risky bash commands such as force pushes, pushes to `main`/`master`, git discards, non-disposable recursive `rm`, and symlinked `node_modules` installs. | `"extensions/guard.ts"` |

## Install

Install only what you want, then restart Pi or run `/reload`:

### 1. npm packages

```sh
pi install npm:@agmxyz/pi-repoctl
pi install npm:@agmxyz/pi-workers
```

### 2. Git-filtered standalone extensions

Add `git:github.com/agmxyz/me-pi` to `packages` in `~/.pi/agent/settings.json` with an `extensions` filter so it does not collide with the npm packages:

```json
{
  "packages": [
    {
      "source": "git:github.com/agmxyz/me-pi",
      "extensions": [
        "extensions/compact-tools.ts",
        "extensions/steps.ts",
        "extensions/minimal-footer.ts",
        "extensions/choose.ts",
        "extensions/autocompact.ts",
        "extensions/hide-thinking-label.ts",
        "extensions/guard.ts"
      ]
    }
  ]
}
```

An unfiltered `pi install git:github.com/agmxyz/me-pi` loads every extension in [`package.json`](package.json); do not combine it with the npm packages.

### 3. Full reference rig (optional)

To link the author's personal policy and skills ([`GLOBAL_AGENTS.md`](GLOBAL_AGENTS.md), [`skills/`](skills), [`.agents/skills/`](.agents/skills)) alongside the extensions from a local checkout, read [`docs/setup.md`](docs/setup.md) or use its [Install with Pi prompt](docs/setup.md#install-with-pi) before running [`install.sh`](install.sh).

`@agmxyz/pi-repoctl` and `@agmxyz/pi-workers` follow semver with changelogs; standalone extensions under `extensions/` and rig files track `main`.

## Docs

| Guide | Covers |
|---|---|
| [`@agmxyz/pi-repoctl`](packages/pi-repoctl/README.md) | Repoctl overview, state machine, [configuration](packages/pi-repoctl/docs/configuration.md), [operations](packages/pi-repoctl/docs/reference.md), and [architecture & safety](packages/pi-repoctl/docs/architecture.md) |
| [`@agmxyz/pi-workers`](packages/pi-workers/README.md) | Read-only workers overview and [delegation guide](packages/pi-workers/docs/delegate.md) (roles, pools, limits, recovery) |
| [`docs/extensions.md`](docs/extensions.md) | Behavior, flags, and commands for each standalone extension |
| [`docs/setup.md`](docs/setup.md) | Full reference rig setup, repoctl quota tick scheduler, and uninstall |
| [`GLOSSARY.md`](GLOSSARY.md) | Canonical terms across code, prompts, and docs |

## Contributing

Requires Node ≥22.19.

```sh
npm ci
npm run check                    # lint, comment ratchet, typecheck, tests, installer test
npm run fix                      # apply Biome fixes
node --test test/guard.test.ts   # run one test file
```

Follow [`docs/coding-standards.md`](docs/coding-standards.md) and [`GLOSSARY.md`](GLOSSARY.md). For user-visible changes to `packages/pi-workers/` or `packages/pi-repoctl/`, add a fragment file `packages/<pkg>/changelog.d/<slug>.md` (bullets starting with `- `) instead of editing `CHANGELOG.md`. Run the [routing evals](evals/README.md) before changing `GLOBAL_AGENTS.md` or the delegate tool's prompt, description, or schema (paid API calls; not run in CI).

## License

[MIT](LICENSE)
