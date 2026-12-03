# me-pi

[![check](https://github.com/agmxyz/me-pi/actions/workflows/check.yml/badge.svg)](https://github.com/agmxyz/me-pi/actions/workflows/check.yml)

My [Pi](https://github.com/earendil-works/pi) setup, shared as a reference rather than a product. It changes as my workflow does. It contains extensions you can install on their own.

## Extensions

| Extension | What it does | Install |
|---|---|---|
| [`pi-workers`](packages/pi-workers/README.md) [![npm](https://img.shields.io/npm/v/@agmxyz/pi-workers)](https://www.npmjs.com/package/@agmxyz/pi-workers) | Hands searches, research and reviews to read-only workers. [Delegation guide](packages/pi-workers/docs/delegate.md) · [Changelog](packages/pi-workers/CHANGELOG.md) | `pi install npm:@agmxyz/pi-workers` |
| [`@agmxyz/pi-chief`](packages/pi-chief/README.md) | Deterministic task and PR delivery state machine (`/chief`) that drives headless Pi executors. Works standalone; optionally add [`guard`](docs/extensions.md#guard) and `@agmxyz/pi-workers`. [Changelog](packages/pi-chief/CHANGELOG.md) | Local path or `"extensions/chief.ts"` (not yet on npm) |
| [`guard`](docs/extensions.md#guard) | Asks before risky bash commands (force pushes, pushes to `main`/`master`, git discards, non-disposable recursive `rm`, symlinked `node_modules` npm installs). | `"extensions/guard.ts"` |
| [`steps`](docs/extensions.md#steps) | Live checklist of the model's plan below the editor. | `"extensions/steps.ts"` |
| [`watch`](docs/extensions.md#watch) | Shows background commands in the footer and wakes the model once when they end. | `"extensions/watch.ts"` |
| [`minimal-footer`](docs/extensions.md#minimal-footer) | One-line footer: folder, branch, context use, model. | `"extensions/minimal-footer.ts"` |
| [`autocompact`](docs/extensions.md#autocompact) | `/autocompact 50` makes Pi auto-compact the current model at 50% of its context window. | `"extensions/autocompact.ts"` |
| [`compact-tools`](docs/extensions.md#compact-tools) | One-line rows for tool calls; output shows only on failure. | `"extensions/compact-tools.ts"` |
| [`hide-thinking-label`](docs/extensions.md#hide-thinking-label) | Removes Pi's `Thinking...` label for hidden thinking. | `"extensions/hide-thinking-label.ts"` |

pi-workers' workers are **not sandboxed**: they run with your OS permissions and can read your project. They never edit it: your session makes every change.

Install pi-workers with its command, then restart Pi or run `/reload`. For the others, add this repo to `packages` in `~/.pi/agent/settings.json` with the filter entries you want, then run `/reload`:

```json
{ "packages": [{ "source": "git:github.com/agmxyz/me-pi", "extensions": ["extensions/steps.ts", "extensions/minimal-footer.ts"] }] }
```

For the chief, the recommended setup loads guard and delegate from this same Git source, so one source provides every extension; use it instead of the npm install:

```json
{ "packages": [{ "source": "git:github.com/agmxyz/me-pi", "extensions": ["extensions/chief.ts", "extensions/guard.ts", "extensions/delegate.ts", "extensions/skill.ts"] }] }
```

Without a filter, `pi install git:github.com/agmxyz/me-pi` loads all eight plus the pi-workers extensions, so don't combine it with the npm install.

## Setup

My personal setup; it runs this checkout's working tree. You don't need it to use an extension.

- [`GLOBAL_AGENTS.md`](GLOBAL_AGENTS.md): my global policy for Pi sessions
- [`skills/`](skills): user-level skills
- [`.agents/skills/`](.agents/skills): skills only for this repo
- [`install.sh`](install.sh): installs the setup machine-wide; read [docs/setup.md](docs/setup.md) first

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
