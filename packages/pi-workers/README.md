# pi-workers

[![check](https://github.com/agmxyz/me-pi/actions/workflows/check.yml/badge.svg)](https://github.com/agmxyz/me-pi/actions/workflows/check.yml)

Keep long searches, file dumps and review noise out of your main [Pi](https://github.com/earendil-works/pi) session. `delegate` sends a task to a separate worker and brings back an answer, so you can focus on what to do with it.

Work with Pi as usual. When a task would flood the session, such as a broad search or a large review, Pi hands it to a read-only worker and briefs it; you don't need to write agent files. Your session makes every change itself. It's developed in [me-pi](https://github.com/agmxyz/me-pi), my Pi setup, if you want to see the workflow around it.

## Install and try it

Requires Pi 1.5.0 (the version CI tests) on macOS or Linux (CI covers Linux; macOS is tested locally).

```sh
pi install npm:@agmxyz/pi-workers
```

To track `main` instead, install `git:github.com/agmxyz/me-pi`. Install only one of the two: the Git package includes these extensions too.

Restart Pi or run `/reload`, then just work. You don't name roles: Pi decides when a task is worth delegating and which worker gets it. Small reads and every edit stay in your session. For example:

- "Where does this project handle configuration?" A search of unknown scope goes to a read-only worker, and you get back a few lines with `path:line` evidence.
- "Review this branch's diff for correctness." A large diff goes to a reviewer; for a small one, Pi reads it itself.
- "Add a 30 s default timeout; `npm test` must pass." Pi edits, runs your check and commits in your session, and asks a worker to review a large diff.

The routing is prompt guidance to your model, so it can misjudge. Steer it when you want: "use a worker for this", "do this in the background" (in an interactive session; [print and JSON runs refuse it](https://github.com/agmxyz/me-pi/blob/main/packages/pi-workers/docs/delegate.md#run-and-stop-work)), or "have Opus 5.5 and Sol 6.1 challenge this plan and cross-check each other" (the models must be available in Pi).

Workers are not sandboxed: they run with your OS permissions and can read your project. See [Safety](#safety).

Upgrading from 0.2? The `implement` role is gone: see [Migrating from implement](https://github.com/agmxyz/me-pi/blob/main/packages/pi-workers/docs/delegate.md#migrating-from-implement).

Switching from a Git install? Run `pi remove git:github.com/agmxyz/me-pi` (or `git:github.com/0bmario/me-pi`, the old URL) first, so Pi doesn't load the extensions twice.

## What's in the package

- **`delegate`** runs read-only workers: `scout` for a short search with `path:line` evidence, `general` for any investigation, and optional custom profiles for research, writing, operations, or code. Workers load your own `AGENTS.md` and skills. Successful calls return `wN` handles for multi-turn `resume` follow-ups or parallel `forkFrom` branches with cached context. `/delegate status` shows jobs and model resolution; `/delegate cancel <id>` requests cancellation.
- **`Skill`** loads an already-discovered skill by name.

For risky-bash protection (`guard`), install the standalone [`guard`](https://github.com/agmxyz/me-pi/blob/main/docs/extensions.md#guard) extension from `me-pi` (`"extensions/guard.ts"`).

Roles, limits, environment variables and recovery are in the [delegation guide](https://github.com/agmxyz/me-pi/blob/main/packages/pi-workers/docs/delegate.md).

## Why use it?

- **Keep the main context focused.** A worker can search files or review a diff and return findings instead of filling the session with its process.
- **One writer.** Only your session edits; workers read, research and review, so nothing writes behind your back.
- **Limits by default.** Hard time limits (5 / 15 min for `scout` / `general`), a $5 cap on Pi's estimated cost per run (configurable, or off), and at most four workers at once.
- **No blind retries.** An infrastructure failure (HTTP 409/429/5xx, timeout, network) is retried on the same model only after an attempt that did nothing but read. Permanent account and model-access/catalog failures (quota or billing limits, workspace 403 permission errors, missing or unusable models) fail fast with `BLOCKER: retrying cannot help` and are never retried. pi-workers never switches models on its own.

## Where it's weaker

- **Delegated writing.** Workers don't edit the checkout, even with a custom profile. For a second feature at the same time, add a Git worktree and start a Pi session there; `delegate` does not create or clean up worktrees for you.
- **Long-lived jobs.** Background jobs end on `/reload`, a session switch, or Pi exit. Completed `wN` handles survive `/reload` within the same Pi session, and their temporary worker sessions and manifest are removed on session exit or switch.
- **A live view or built-in chains.** You see progress and the final answer, not the worker's conversation; workflows beyond that depend on your own skills.

Packages such as [`pi-subagents`](https://www.npmjs.com/package/pi-subagents) and [`pi-side-agents`](https://www.npmjs.com/package/pi-side-agents) aim at some of these; compare before choosing.

## Configure

Everything here is optional.

Model pools live in `~/.pi/agent/delegate.json` (set `ME_PI_DELEGATE_CONFIG` to use another path). Without it, workers use your session's model.

```json
{
  "version": 3,
  "scout": { "models": [{ "model": "provider/fast-model", "thinking": "low" }] },
  "worker": { "models": [{ "model": "provider/strong-model", "thinking": "medium" }] },
  "profiles": {
    "ops": {
      "thinking": "medium",
      "timeoutSecs": 300,
      "toolCalls": 20,
      "mcp": ["mcp__ops__status"],
      "prompt": "Report status without changing resources."
    }
  }
}
```

`scout` serves scouts and `worker` serves `general` and custom profiles. Profiles can set `thinking`, `timeoutSecs`, `costCapUsd`, `toolCalls`, `web`, `output`, `mcp`, `prompt`, `answer`, and `skills`; explicit call parameters take precedence. They never grant `edit`, `bash`, or repository `write`. MCP stays off unless a profile opts in, and an `mcp__*` allowlist is enforced in the worker. All keys and validation rules are in [Configure model pools](https://github.com/agmxyz/me-pi/blob/main/packages/pi-workers/docs/delegate.md#configure-model-pools).

After a successful call, use `resume: "w1"` with a new `task` to continue that worker with its cached role, model, and context, or `forkFrom: "w1"` to branch one or more parallel workers from that completed session without mutating `w1` (each successful fork mints its own `wN` handle). `resume` takes one run and cannot be combined with `forkFrom` or `rebuttal: true`; `forkFrom` supports single runs and panels (including `rebuttal: true`), and panel rebuttals reuse their Round-1 sessions automatically. See [Roles and tools](https://github.com/agmxyz/me-pi/blob/main/packages/pi-workers/docs/delegate.md#roles-and-tools).

Calls with `web: true` need web tools: `pi install npm:pi-web-access`.

## Safety

- Not a sandbox. Extensions and workers run with your OS permissions; the secret-path fence (and optional standalone `guard`) are guardrails, not security boundaries.
- Worker file-read tools refuse common secret paths (`.env*`, keys, `~/.ssh`, `~/.pi/agent/auth.json`) and withhold them from search results.
- The [recovery rules](https://github.com/agmxyz/me-pi/blob/main/packages/pi-workers/docs/delegate.md#coordinator-recovery) are guidance for the main session, not runtime enforcement.
- pi-workers itself sends nothing anywhere; workers talk only to your configured model providers, plus fetched pages when web tools are on and MCP servers a profile enables.

## Uninstall

```sh
pi remove npm:@agmxyz/pi-workers   # or git:github.com/agmxyz/me-pi
rm ~/.pi/agent/delegate.json   # if you created it
```

## License

[MIT](https://github.com/agmxyz/me-pi/blob/main/LICENSE)
