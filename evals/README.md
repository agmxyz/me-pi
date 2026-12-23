# Routing evals

Manual checks that the always-loaded text (`GLOBAL_AGENTS.md`, `PROMPT_GUIDELINES`, the delegate tool's description and schema) still routes natural requests the way it should. Each attempt is one request in a fresh Pi, scored from that Pi's session log. They make real model calls and spend real money, so they never run in `npm run check` or CI. Run them before merging any change to that text: an edit of a few words can flip routing.

The A/B runner for implementation tasks is in [`ab/README.md`](ab/README.md).

## Generalist evals (`generalist.ts`)

Provider-agnostic baseline checks for both `@agmxyz/pi-workers` (non-git notes survey, ops log JSON triage, multi-round `rebuttal` session reuse) and `@agmxyz/pi-repoctl` (non-git workspace claim, multi-line brief validation, parallel `--landing none` launches, and non-coding RFC executor ceremony):

```sh
node evals/generalist.ts --dry-run  # multiline-brief-add still launches, then cancels, an executor
node evals/generalist.ts --model opencode-go/deepseek-v4.1-flash --thinking low  # tests installed workers; --load-local-workers tests this checkout's
node evals/generalist.ts --suite repoctl --only non-git-workspace,parallel-none,multiline-brief-add
```

Records default to `~/.local/state/me-pi-evals/generalist-<timestamp>.jsonl`.

## Isolation

This covers `run.ts`; `generalist.ts` uses your live Pi environment and login. Each ref gets its own temp root; `HOME` and `PI_CODING_AGENT_DIR` point inside it, next to a clone of the ref with no remote. Pi runs under `env -i` and loads me-pi from that clone. The run never touches `install.sh`, live settings, `delegate.json`, skills, `auth.json`, or the live checkout, and warns if the live settings, `delegate.json`, skills or `auth.json` changed while it ran. Only the Pi binary itself (`~/.pi/agent/install`) is shared.

Personal skills and extensions are not loaded, and routing depends on them. To match a live rig, pass its skills with `--skill <dir>` and its extensions with `--extension <file>`. Compare refs only under the same setup.

## Credentials

`openai-codex` (the coordinator) accepts OAuth only, so it needs a login, not an API key. Make a dedicated eval login once, outside `~/.pi`:

```sh
PI_CODING_AGENT_DIR=~/.config/me-pi-evals/agent pi   # then /login openai-codex, then quit
```

Pass that file with `--auth ~/.config/me-pi-evals/agent/auth.json`. The runner refuses any credential under `~/.pi`. Never copy the live `auth.json`: an OAuth refresh rotates the refresh token, so a copy desyncs the real login. Attempts share the eval login and its subscription quota, and an `account` error stops the sweep.

## Run

```sh
node evals/run.ts --dry-run                       # no credentials, no model calls: Pi starts and loads the policy
node evals/run.ts --auth <file>                   # default checks once against HEAD
node evals/run.ts --auth <file> --only 12 --n 5 --ref main --ref my-branch   # compare two refs
node evals/run.ts --auth <file> --only 3 --skill ~/.agents/skills/code-review
```

| Option | Default | Meaning |
|---|---|---|
| `--ref` | `HEAD` | Ref to test; repeat to compare |
| `--only` | all but opt-in | Comma-separated check ids from `scenarios/routing.json`, which also says what each opt-in check needs |
| `--n` | 1 | Attempts per check and ref. n=1 is noisy; use 5 where wording changed |
| `--jobs` | 4 | Attempts in parallel |
| `--budget` | 3 | `ME_PI_SPEND_BUDGET_USD` per attempt; it warns, it does not enforce |
| `--out` | `~/.local/state/me-pi-evals/<sweep>.jsonl` | Record file |
| `--keep` | off | Keep the sandbox roots for inspection |

The run prints one line per attempt, then a table of passes per check and ref. Cost is Pi's estimate, not the provider's counter. Records stay outside the repo; post only summary tables.
