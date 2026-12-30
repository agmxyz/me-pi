# Use and recover delegate workers

The `delegate` tool starts child Pi workers, each with its role's tools and a deadline. A worker sees only the brief it is given, not the main conversation or the skills the coordinator loaded, so the brief must carry the paths, context, and acceptance criteria. Workers are read-only and have no shell: the coordinator (the session that calls `delegate`) passes any command output or diff as a file path, and makes every change itself. Installation and the `Skill` extension are in the [README](../README.md). Risky-bash protection is provided by the standalone [`guard`](https://github.com/agmxyz/me-pi/blob/main/docs/extensions.md#guard) extension (`extensions/guard.ts` in `me-pi`).

## Roles and tools

- `general` is the default, for read-only work of any kind: investigation, review, research, or challenging a plan. Set `answer` for a specific answer format.
- `scout` is a short, bounded local lookup with path-and-line evidence.
- Custom names in `profiles` select a configured worker profile; `profiles.general` and `profiles.scout` override built-in defaults without changing their model pools.
- `web: true`, on the call or in the role's profile, turns on web tools; `resume` and `forkFrom` do not carry a call's `web: true` over, so pass it again. A profile's still applies to a follow-up, unless the source worker had the same role and ran without web. They come from the separately installed `pi-web-access` extension (`pi install npm:pi-web-access`). A web-enabled worker reads project files as well as fetched pages, so enable web only when outside sources are needed.
- `output: true` adds the `write` tool, restricted to that worker's own new directory under the OS temp directory; the result reports its path. Review and copy any draft you want to keep.
- `runs` repeats the same task once per model, for a second opinion or a panel; `rebuttal: true` lets each run answer the others.

Workers load the same global and repo `AGENTS.md` as the main session, minus every `## ` section whose heading contains `(not workers)`. Mark a policy section that way when it should be excluded from read-only workers; `(coordinator only)` is still accepted for backward compatibility with existing installs, until the next breaking release. Name in the brief any skill the worker should load with `Skill`. Workers cannot delegate.

A successful handback includes `Resume: wN` for each worker and exposes its role, model, thinking, session directory, and session id in `details.sessions`. If the temporary root cannot be created, the worker keeps its prior ephemeral behavior and the handback explicitly reports `Resume unavailable: …` with `details.sessionError` instead. Pass `resume: "wN"` with a new `task` for a multi-turn follow-up in that worker's cached context, or `forkFrom: "wN"` to branch one or more new parallel workers from that completed session via Pi's `--fork` without mutating `wN`. Each successful forked worker mints its own new `wN` handle that can be resumed or forked later. Role and model default to the source worker; override `role` or `runs` entries when needed. A follow-up in the same role keeps the source worker's cost cap, timeout, tool-call cap, skills, and prompt, but takes `mcp` from the current profile, so MCP access you remove there is gone from follow-ups too. `resume` accepts exactly one run and cannot be combined with `forkFrom` or `rebuttal: true`; `forkFrom` supports both single runs and multi-run panels (including `rebuttal: true`). While a call is resuming `wN`, another `resume` or `forkFrom` of it is refused, because both would use one session file. A `forkFrom` call copies that file once, when it is accepted, and every worker and retry starts from the copy, so you can `resume` `wN` while its forks run. The copy stays in the session root and is removed with it. Rebuttals continue to reuse Round-1 sessions automatically. Handles belong to the current Pi session: `/reload` preserves completed `wN` handles and their temporary session root via a private (`0600`) per-session manifest so `resume` and `forkFrom` keep working after reload; non-reload `session_shutdown` (quit, `/new`, `/resume`, `/fork`) removes both the temporary session root and its manifest.

## Coordinate work

The extension does not enforce one writer per checkout. For a second writing session, run `git worktree add ../<repo>.worktrees/<name> -b <branch>` and start Pi there: a session cannot move into another directory.

### Coordinator recovery

A failed handback links this section by absolute path. Recovery is coordinator policy, not runtime enforcement.

- Repair ordinary completed failures (a failed test, lint, or typecheck) within the authorized task without asking.
- A failed worker run may be rerun or rephrased within the same scope; another model or provider needs the user's consent.
- After an interruption, check the repository's state first: branch, tip, status, and what the last commands changed. Never repeat a destructive or external command until that state shows its outcome. When the state cannot be explained, stop and report BLOCKED with the evidence.
- A guard-denied action stays denied: never retry or relay it through another tool, worker, path, session, model, account, or provider.
- Recovery grants no approval: remote publication, destructive local actions, secret access, configuration changes, installs, reloads, and policy activation still need the user.

## Configure model pools

Optional model pools live at `~/.pi/agent/delegate.json` (set `ME_PI_DELEGATE_CONFIG` to use another path). Without a file, workers use the main session's model and thinking level.

```json
{
  "version": 3,
  "scout": {
    "models": [{ "model": "provider/scout-model", "thinking": "low" }]
  },
  "worker": {
    "models": [{ "model": "provider/worker-model", "thinking": "medium" }]
  },
  "profiles": {
    "ops": {
      "thinking": "medium",
      "timeoutSecs": 300,
      "toolCalls": 20,
      "mcp": ["mcp__ops__status"],
      "prompt": "Report operational status without changing resources.",
      "answer": "A compact status table.",
      "skills": ["research"]
    }
  }
}
```

Edit the file yourself, then `/reload`. `/delegate models` prints a config to paste into that path, with the session model first in each pool and the other logged-in models listed as candidates; `/delegate status` shows what each pool ref resolves to, whether it is usable, and missing tools.

- **Pools.** `scout` serves scouts; `worker` serves `general`. The first entry is the role's default model. Later entries are not a failover sequence: they only set the thinking level for a run that names that model. The coordinator is not told the pool, so a later entry runs only when you ask for it by name, for example "review this with Sonnet".
- **Model refs.** A ref is `provider/id` or, as with Pi's `--model`, a bare model id when exactly one logged-in provider offers it (for example `z-ai/glm-5.3-flash` resolves to `openrouter/z-ai/glm-5.3-flash`). An ambiguous ref fails the call; a ref Pi's catalog does not match is passed to Pi unchanged. An unusable one-off ref (unknown, ambiguous, or without a usable login) fails before any worker starts with `BLOCKER: retrying cannot help`, and never falls back to a pool entry or another provider.
- **Thinking.** Each entry needs a `thinking` value from `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. An optional pool-level `thinking` applies to models without an entry of their own; without it the session level is used.
- **`readOnlySkills`** (optional, top level) lists the skills workers see in their prompt and can load with `Skill`, for example `["code-review", "research"]`. Without it they see all discovered skills. A listed name that Pi did not discover is ignored.
- **`costCapUsd`** (optional, top level) is the hard cap on Pi's estimated cost per worker run: a positive number of USD (`"costCapUsd": 2`), or `false` for no cost cap (`"costCapUsd": false`). The default is $5. Any other value (`0`, a negative number, a string, `true`, `null`) fails every call with an error naming `costCapUsd`. With a subscription (for example `claude-code` or `openai-codex`), Pi's cost is an estimate at API list prices, not a charge, so a subscription-only setup can use `false` and rely on the time limits, which do not change.
- **`profiles`** (optional, top level) maps worker names to defaults. Names match `/^[a-z][a-z0-9-]*$/`; `implement` is reserved. A profile can set `thinking`, `timeoutSecs`, `costCapUsd`, `toolCalls`, `web`, `output`, `mcp`, `prompt`, `answer`, and `skills`. Unknown keys and invalid values fail with the profile path. `prompt` is a non-empty system-prompt suffix of at most 2000 characters; `answer` is at most 400. `skills` replaces `readOnlySkills` for that profile. `timeoutSecs` is a positive number of at most 2147483 (the longest timer Node.js can hold), and `toolCalls` is a positive integer or `false` for no count cap. Profiles never add `edit`, `bash`, or repository `write`; only the existing `output` temp-directory exception is available.
- **Profile MCP.** MCP is off by default. `"mcp": true` omits `--no-mcp` and appends `mcp__*` to `--tools` so direct-exposure MCP tools (`"exposure": "direct"` in `mcp.json`) are callable. An array such as `["mcp__ops__status"]` enables only those literal MCP tool names (wildcards are rejected) and the worker fence denies every other `mcp__*` call; an empty array is MCP-off. MCP servers and their permissions remain Pi configuration; review what they can do before opting in.
- **Precedence.** Explicit `web`, `output`, and `answer` call parameters override profile defaults, as does `runs[].thinking`. A profile `costCapUsd` overrides the top-level value for that role. Custom roles use the `worker` pool.

Only `"version": 3` is accepted. An older file (v1 `{ "models": [...], "default": ... }` or v2 string-list pools) fails every call until it is rewritten in the shape above, and so does a file with an unknown key; the file is never rewritten for you. A session must `/reload` after an upgrade before you add a key the new version introduced.

The `review` pool was removed, and a file that still has a `review` key fails every call. Move the `review.models` entries not already listed into `worker.models` after the first entry, delete `review`, and `/reload`. For a second-opinion review, pass `runs: [{ model: "<review model>" }]`.

A run can set either field for one call, for example `runs: [{ model: "provider/model", thinking: "high" }]`; this never changes `delegate.json`. A model named this way need not be in a pool, but Pi must report it as available. An omitted thinking level falls back to the profile's `thinking`, then the model's entry, then the pool level, then the session level.

Each run uses exactly one model and never switches to another pool entry or provider, whatever the failure. Choosing another model after a failure is the coordinator's call, with the user's consent.

## Run and stop work

For a long task, ask Pi to use `background: true`. It returns a `bg<n>` job ID; `/delegate status` shows running jobs and recent calls, and `/delegate cancel <id>` requests cancellation. `/reload`, session replacement, or Pi exit ends background jobs. While any job runs, `/new`, `/resume`, `/fork`, and `/clone` ask first; Pi has no such hook for `/reload` or exit, so wait for jobs before reloading. In print (`-p`) and JSON (`--mode json`) modes Pi exits when the reply ends, so `background: true` returns an error there and starts no worker.

These variables are read from the environment Pi starts in:

- `ME_PI_STATUS_LOG=<path>`, for a supervisor that watches a file: when a coordinator turn ends on a provider error after Pi's own retries, the extension appends one `<ISO time> STOPPED: <infra|account|model-access|model/task>: <error>` line (account and model-access failures add `(BLOCKER: needs the user)`). A coordinator that stalls without an error, or a session killed outright, leaves no line.
- `ME_PI_SPEND_BUDGET_USD=<n>` adds `WARNING:` and then `BUDGET:` lines to that log, and UI warnings, once the session's estimated spend (coordinator turns plus workers) passes 80% and 100% of the budget. The total survives `/reload` and starts at zero in any other session start. Pi's cost is an estimate and the extension cannot see a provider's account limit, so set the budget below it.
- `ME_PI_UNATTENDED=1` and `ME_PI_GUARD=on` (default off) configure the standalone [`guard`](https://github.com/agmxyz/me-pi/blob/main/docs/extensions.md#guard) extension when loaded. Workers inherit `ME_PI_UNATTENDED` (not `ME_PI_STATUS_LOG` or `ME_PI_SPEND_BUDGET_USD`), and a worker always starts with `guard` on.

## Safety and recovery

This is not a sandbox: Pi extensions and the coordinator's Bash run with Pi's operating-system permissions. Workers can read project files; web-enabled ones combine local reads with network access, so treat fetched content as untrusted data. When the standalone `guard` extension is loaded and on (default off in main sessions), it asks before matching risky Bash commands (or blocks them when there is no UI or `ME_PI_UNATTENDED=1` is set), and emits `me-pi:guard-stop` on `pi.events` so worker provenance records denials. Use a clean feature branch and review the result.

### Limits

- **Time.** 5 minutes for `scout`, 15 minutes for `general` and custom roles, unless the profile sets `timeoutSecs`. On timeout the worker's process group is stopped.
- **Cost.** A cap per run on Pi's estimated cost (default $5; see [`costCapUsd`](#configure-model-pools)). The estimate may be absent or overshoot, and is not billing authorization.
- **Wrap-up.** Tool calls are blocked at 80% of the time or cost limit to prompt a final answer; a worker that ignores three such blocks is terminated on the next blocked call. An `output: true` worker can still `write` into its own directory after that point, and each such write counts as one of the three.
- **Tool calls.** `scout` is capped at 60; `general` and custom roles have no count limit. A profile can set a positive `toolCalls` cap or disable the built-in cap with `false`. The count starts again with each retry and each rebuttal round, unlike the cost cap and time limit, which those share.
- **Concurrency.** At most four workers run at once, across calls. A `rebuttal: true` call holds room for all its runs until round two starts, so another call can be refused while fewer than four workers show as running.
- **Progress errors.** An error from a progress update while workers run does not stop the call or free their places. The answer comes back as usual, with the first such error in its footer as `Progress updates failed: <error>`.
- **Answers.** Workers are asked for answers under ~300 words. An answer over 4 KiB reaches the main session as its head, `[N bytes cut]`, up to three cut `BLOCKED:` lines, and its last 600 bytes, with a path to the full answer.

The coordinator itself has no cap: whoever started it watches for one that is stuck or looping.

### Failure classes and retries

A failed run names its class when the provider's final error explains it: `Failure class: infra` (a provider HTTP error such as 409/429/5xx, a request timeout, or a network failure), `Failure class: account` (a quota, key, or billing limit), or `Failure class: model-access` (a workspace `403` permission error such as disabled model access, a missing model, or an unusable catalog ref). `account` and `model-access` failures end with `BLOCKER: retrying cannot help`. Every other failure, including a limit, cancellation, or crash, is a model/task failure. An `infra` failure is retried on the same model, at most twice (after 15 s, then 60 s), only when the failed attempt ran nothing but reads, and within the call's original deadline and cost cap. Anything else is reported, not retried, and never falls back to another pool entry or provider.

### Cancellation

Cancellation stops the worker's process group, or the wait before a retry. A worker has no edits to roll back, and a cancelled output worker's drafts stay in its temp directory.

## Migrating from implement

`@agmxyz/pi-workers` 0.3.0 removed the `implement` role, its `check` parameter, and the `implementSkills` config key ([ADR 0001](https://github.com/agmxyz/me-pi/blob/main/docs/adr/0001-coordinators-write-no-implement-worker.md) has the evidence). A `delegate` call with `role: "implement"` or `check`, or a `delegate.json` with `implementSkills`, fails with an error pointing here and starts no worker; the config file is never rewritten.

- **Calls.** Make the change in the calling session: edit, run the check, and commit there. Use `scout` or `general` for read-only exploration and review. A change too big for one session's context is split by whoever starts the session (you, or a repoctl launching one executor per part).
- **Config.** Delete the `implementSkills` key and `/reload`. `readOnlySkills` is unchanged.
- **Policy.** Rename a `GLOBAL_AGENTS.md` section marker `(coordinator and implement only)` to `(not workers)`: workers no longer drop a section with the old marker.
- **Locks.** No session takes `me-pi-implement.lock` any more; one left in a checkout's git dir by an older version can be deleted.
