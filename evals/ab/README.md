# Coordinator A/B eval

Runs real implementation tasks under two coordinator skills and compares the results:

- **Arm A**: `implement-me-pi`.
- **Arm B**: `implement-direct` (`evals/ab/skills/implement-direct/`, linked only into arm B's sandbox).

In both arms the coordinator edits, checks, and commits itself, with read-only `scout` and `general` helpers. The comparison this runner was built for, a coordinator that hands edits to an `implement` worker against one that writes, is decided in [ADR 0001](../../docs/adr/0001-coordinators-write-no-implement-worker.md), which holds its evidence.

Both arms get the same brief, check, review requirement, and report format, through a contract rendered from `contract.md`. The runner judges each attempt from the worktree and logs it leaves. It does not trust the agent's report.

**Real spend.** Each attempt is a full implementation run with real model calls, often several dollars to tens of dollars. Never run it in `npm run check` or CI. The tmux and model paths are tested only by real runs.

## Task file

Write a JSON task file outside the repo, for example `~/.local/state/me-pi-evals/tasks/<id>.json`. Do not commit a real one. `task.example.json` shows the shape:

| Field | Meaning |
|---|---|
| `id` | Name used in attempt ids and the record file |
| `repo` | Absolute path of the target git repository. It is cloned with no remote and never modified |
| `base` | Commit SHA each worktree starts from. It is also the fixed review point |
| `branch` | Branch created at `base` in each worktree |
| `brief` | Absolute path of the brief. It is copied into each attempt |
| `check` | The exact check command. The coordinator runs it, and the runner re-runs it on the final HEAD, in the worktree and in a fresh clone |
| `setup` | Commands run in the worktree, with the sandbox env, before Pi starts (e.g. `["npm ci"]`) |
| `coordinator` | `{provider, model, thinking}` for the coordinator |
| `pool` | The sandbox's `delegate.json` (version 3) |
| `coordinators` | Instead of `coordinator`: a list of `{provider, model, thinking}`. Each attempt runs one; its pool is `pool` (default `evals/pools/codex.json`) with `scout` and `worker` set to that coordinator's model |
| `reference` | Optional SHA of a known-good result. It is fetched only after the session, so the agent never sees it |
| `baseline` | Optional free-form object, copied into every record |

## Run

Credentials work as in [`../README.md`](../README.md#credentials): use a dedicated eval login outside `~/.pi`. Every attempt links the same `--auth` file. If an OAuth token is refreshed while attempts run in parallel, two Pis may race to rotate it and one may be logged out. The runner refreshes the login once before the first attempt, but a run can outlast the token. So `--jobs` defaults to 1. Raise it only with an API-key login, or accept that risk.

```sh
node evals/ab.ts --task ~/.local/state/me-pi-evals/tasks/x.json --dry-run          # no credentials, no model calls
node evals/ab.ts --task <file> --auth <file> --skill ~/.agents/skills/code-review   # A1, B1
node evals/ab.ts --task <file> --auth <file> --skill <dir> --n 3 --arm B             # three arm-B runs
node evals/ab.ts --task <t1> --task <t2> --auth <file> --skill <dir> --n 2           # t1 A1, t1 B1, t2 A1, t2 B1, t1 A2…
node evals/ab.ts --task <t1> --task <t2> --auth <file> --skill <dir> --n 2 --resume <records.jsonl>
```

`--dry-run` builds every sandbox, runs `setup`, writes the contract, starts Pi, and checks that the startup screen lists the arm's skill and `delegate.ts`.

| Option | Default | Meaning |
|---|---|---|
| `--task` | `--task` or `--tasks` required | A task file; repeat for several tasks (ids must differ) |
| `--tasks` | | A JSON array of task entries (e.g. `evals/synth/tasks.json`), added to the `--task` ones |
| `--arm` | both | `A` or `B`; repeat for both |
| `--n` | 1 | Attempts per task and arm |
| `--jobs` | 1 | Attempts in parallel. See the OAuth race above |
| `--auth` | required unless `--dry-run` | The eval credential file |
| `--skill`, `--extension`, `--package` | none, none, `npm:pi-web-access@0.46.0` | As in `run.ts`. Arms need `code-review` for the review step |
| `--cap` | 25 | Cap in USD per attempt, on Pi's cost estimate. A worker's cost is known only when its job finishes, so one running job can overshoot it |
| `--timeout-min` | 120 | Active-time limit per attempt, and the limit for the setup and re-check commands |
| `--out` | `~/.local/state/me-pi-evals/ab-<id>-<sweep>.jsonl`, or `ab-multi-<sweep>.jsonl` with several tasks | Record file. Patches go to the same path without `.jsonl` |
| `--resume` | none | A record file from an interrupted sweep: `completed`, `capped` and `void` attempts are skipped, `timeout` and `incomplete` ones run again, and new records are appended. Pass the same `--task`, `--tasks`, `--arm`, and `--n` as before |
| `--root`, `--keep` | OS temp, off | Where sandboxes go, and whether to keep them |

**Short TMPDIR.** Each sandbox's `TMPDIR` is its own `/tmp/mpe-XXXXXX`, not a directory under `--root`: macOS caps Unix socket paths near 104 bytes, and a target's tests that create sockets under a longer `TMPDIR` fail with `EINVAL`.

**No sleep.** A machine that sleeps mid-attempt spoils the timing, so on macOS the runner holds `caffeinate` for the whole sweep; without it the runner warns and goes on. `caffeinate -s` blocks system sleep only on AC power: on battery a closed lid still sleeps the Mac. An attempt the machine slept through is recorded `incomplete`, and `--resume` runs it again.

**What the coordinator cannot do.** Pi runs under `env -i`, so it has no `GH_TOKEN` or `GITHUB_TOKEN`, and git refuses every ssh remote (`fatal: transport 'ssh' not allowed`) and cannot prompt, so the agent cannot push with your keys. Coordinators run with `ME_PI_UNATTENDED=1` but without `ME_PI_GUARD=on`, so guard is off and does not refuse risky commands.

Ctrl-C stops every started attempt and its processes before removing the sandboxes. Records and patches stay outside the repo; post only summary tables.

## Synthetic suite

`evals/synth/` holds a TypeScript fixture repo and tasks with hidden tests and a known-good reference. `evals/synth/tasks.json` lists the sweep's tasks:

```sh
node evals/ab.ts --tasks evals/synth/tasks.json --auth <file> --skill ~/.agents/skills/code-review --n 2
```

`evals/synth/verify.sh <tasks-dir> <id>` checks one task's oracle offline; `<tasks-dir>` must be an absolute path.

**The oracle is hidden, not fenced.** The target repo never holds the hidden tests, the reference, or `meta.json`, and every sandbox's me-pi clone has `evals/synth` removed from its tree and its git history. The agent can still reach the live checkout by absolute path; the runner does not fence it.
