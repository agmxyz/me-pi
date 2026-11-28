# Use and recover delegate workers

The `delegate` tool starts child `pi --mode json -p --no-session --no-mcp` workers, each in its own process group with role-specific tools and a deadline. On timeout it stops the worker's process group. A worker sees the task you pass, not the main conversation, so include the relevant paths, context, and acceptance criteria. You don't have to ask for a worker: the coordinator delegates on its own when a task meets the [routing rules](#choose-and-close-work), and you can ask for one explicitly, for example “in the background” or “get a second opinion from another model”. Read-only workers cannot run shell commands; the coordinating session must supply any needed command output or diff as a file path. Installation, package filtering, and the separate `guard` and `Skill` extensions are covered in the [README](../README.md).

## Roles and tools

There are two roles, `general` and `scout`, and both are read-only. The coordinator (the session that calls `delegate`) makes every change itself; see [Migrating from implement](#migrating-from-implement) for the role 0.3.0 removed.

- `general` is the default for read-only work of any kind: investigation, review, research, or challenging a plan. The brief defines the work; set `answer` for a specific format (for example severity-ranked `path:line` findings). `scout` is a short, bounded local lookup with path-and-line evidence.
- Web tools are on only when a call sets `web: true`; no role, task wording, or skill name turns them on. They require the separately installed `pi-web-access` extension; me-pi alone provides no web tools (the optional full setup installs the unpinned npm package; to install that extension alone, run `pi install npm:pi-web-access`). Web-enabled workers read project files as well as fetched pages: enable web only when outside sources are needed, and treat fetched content as untrusted data.
- No worker modifies the checkout. `output: true` adds only the `write` tool, restricted to that worker's fresh private directory under the OS temp directory; the result reports its path. It grants no `edit`, Bash, or writes to other temporary paths. The main session must review and copy any draft it wants to keep.

Workers load the same `GLOBAL_AGENTS.md` and repo `AGENTS.md` as the main session, minus policy they cannot use: every worker drops `## ` sections whose heading is marked `(coordinator only)`. Mark a new policy section the same way when it governs only the coordinator.

Workers see neither the main conversation nor the bodies of skills the coordinator loaded: give a self-contained brief, and name any discovered skill the worker should load with `Skill`. Workers cannot delegate; a handback completes only the assigned step. When a skill applies, the coordinator retains its required user decisions and orchestration through completion, including any independent review the skill requires.

## Choose and close work

First honor explicit user-required delegation and any delegation or independent review required by the repo or an applicable skill. Otherwise, delegate only to keep a large read out of the main context or to work in the background: a read over ~3 files, ~300 lines, or ~12 KB, or of unknown scope, goes to `scout`, except your own brief and the files you will edit, and web research to `general` with `web: true`; a few reads or a small edit stay inline, even one that needs a review. Keep coupled decisions with the coordinator. Give each worker a compact, self-contained brief covering scope, deliverable, relevant context and constraints, acceptance evidence, and how to report blockers.

A multi-model panel (`runs`) repeats the same task for each model; decompose work into separate calls with separate briefs. Treat partial answers as incomplete. Explicitly accept or reject each handback. Work from the handback: read only the lines you will act on and spot-check only claims a decision rests on; give a worker any diff or log as a temp file path instead of reading or printing it yourself. Make a change yourself, however many files it spans; when it is too big for your context, say so and propose a split, so the user or a chief can run each part as its own coordinator. Live UI acceptance requires actual observable evidence from the running interface; static inspection alone does not establish it.

### Coordinator artifacts and verification

The coordinator owns its reports outside the checkout. Give workers read-only paths to them and ask for handbacks, not report writes. The coordinator records scope, acceptance evidence, the exact declared check, review coverage, and handback/finding dispositions.

Bound focused test runs with a per-test timeout while iterating, and run the exact check alone after the final edit. An ordinary failed check does not prohibit repair: within the approved scope and remaining budget, fix the cause and rerun. Any relevant edit after a passing check, including formatter or hook writes, makes the affected evidence stale until rerun; passing results must describe the delivered source.

Choose verification at the strongest supported seam that answers the task, exercising the real owner or event seam rather than a mock mirror, and record what the chosen evidence catches and misses. This evidence-driven default needs no routine user approval of internal test seams and does not load `tdd` or require red-first work. An explicit user or repository test-first/red-first requirement for the task overrides that default: load and follow `tdd` for that requirement.

### One writer and frozen review

Keep one writer per checkout: the coordinator. Use remaining capacity for independent readers within the four-worker limit. New work is a branch in place by default. When the user asks for a worktree, or another session is writing in the checkout, the main session runs `git worktree add ../<repo>.worktrees/<name> -b <branch>`, and the user starts a Pi session there: a session cannot move into another directory. Nothing in the extension enforces one writer per checkout; whoever launches coordinators (the user or a chief) gives each its own worktree. Review a frozen source snapshot: identify its commit or captured diff and baseline, and keep the source stable while reviewers inspect it.

### Review coverage and closure

Map critical requirements to end-to-end acceptance evidence at the first usable integration point. Do not add a mandatory panel. A review worker is required only when the user, the repo, or an invoked skill asks for one; when the change is over ~50 changed lines (from `git diff --shortstat`); or, at any size, when it touches security or data (secrets, auth or permissions, guard or fence code, destructive or data-migrating code) or breaks a public contract or config format. That review is one `general` worker covering **Standards** (repository coding standards) and **Spec** (the originating requirements), with the diff in a file. Set its `answer` to severity-ranked findings, and fix them yourself. Below the gate the coordinator reads the diff itself; that read is the review. Skills that require a full two-axis review keep it.

The coordinator dispositions routine findings without asking for approval one finding at a time: record required fixes and verify them, reject findings with evidence, or record justified maintenance deferrals that do not waive required acceptance work. Ask when ambiguity changes implementation or a decision requires new authority; required missing work stays incomplete. For a recurring defect class, inspect analogous sites only within the affected owner/scope.

After local fixes, affected-delta closure names the changed source, affected requirements and checks, and the prior Standards/Spec coverage explicitly carried forward. It is not a full-skill review. Reopen broad review for semantic changes, migrations or cross-owner effects, uncertain impact, regressions in previously covered behavior, or an explicit user request. Every invocation of the full review skill still covers both axes. Stop review rounds when current source is fresh-green, required findings are verified, both axes cover delivered behavior, and maintenance judgments have recorded dispositions; do not require endless clean rounds.

### Coordinator recovery

A failed handback links this section by absolute path. Recovery is coordinator policy, not runtime enforcement. Repair ordinary completed failures (a failed test, lint, or typecheck) within the authorized task without asking. A failed worker run may be rerun or rephrased within the same scope; another model or provider needs the user's consent.

After an interruption, check the repository's state first: branch, tip, status, and what the last commands changed. Never repeat a destructive or external command until that state shows its outcome. When the state cannot be explained, stop and report BLOCKED with the evidence; the caller decides what happens next.

A guard-denied action stays denied: never retry or relay it through another tool, worker, path, session, model, account, or provider. Ask the user for new authority, consequential choices (product, privacy, destructive), or implementation-changing ambiguity, not for routine completed failures. A coordinator running unattended under a contract has nobody to ask: [`implement-me-pi`](https://github.com/agmxyz/me-pi/blob/main/skills/implement-me-pi/SKILL.md) rules on open readings and records them, and stops only for its closed list of reasons. Recovery grants no approval: remote publication, destructive local actions, secret access, configuration changes, installs, reloads, and policy activation stay reserved. Acceptance still requires a fresh passing check on committed work and the review [the gate](#review-coverage-and-closure) requires.

## Configure model pools

Optional model pools live at `~/.pi/agent/delegate.json`. Without a file, workers use the main session's model and thinking level; `scout` thinking is capped at `low` (or remains `off`).

```json
{
  "version": 3,
  "scout": {
    "models": [{ "model": "provider/scout-model", "thinking": "low" }]
  },
  "worker": {
    "models": [{ "model": "provider/worker-model", "thinking": "medium" }]
  }
}
```

Optional top-level `readOnlySkills` lists the skills read-only workers see in their prompt and can load with `Skill`, for example `["code-review", "codebase-design", "diagnosing-bugs", "domain-modeling", "research", "writing-for-agents", "pr"]`; without it they see all discovered skills. A listed name that Pi did not discover is ignored.

Optional top-level `costCapUsd` sets the hard cap on Pi's estimated cost per worker run, for every role: a positive number of USD, or `false` to turn the cost cap off; without it the cap is $5. Tool calls are still blocked at 80% of the cap (see [Limits](#limits)). With a subscription (for example `claude-code` or `openai-codex`), Pi's cost is an estimate at API list prices, not a charge, so a subscription-only setup can rely on the time limits alone:

```json
{
  "version": 3,
  "scout": { "models": [] },
  "worker": { "models": [] },
  "costCapUsd": false
}
```

With the cap off, time limits, the `scout` tool-call limit and infra retries are unchanged, and handbacks still report cost. Any other value (`0`, a negative number, a string, `true`, `null`) fails every call with an error naming `costCapUsd`. A running session must `/reload` before you add the key: older code rejects unknown keys, so a session that has not reloaded fails every `delegate` call.

Only `"version": 3` is accepted; an older config (v1 `{ "models": [...], "default": ... }` or v2 string-list pools) fails with an error until it is rewritten in this shape. Replace the example IDs with models available to your Pi installation: a ref may be `provider/id` or, as with Pi's `--model`, a bare model id when exactly one logged-in provider offers it (for example `z-ai/glm-5.3-flash` resolves to `openrouter/z-ai/glm-5.3-flash`); workers get the resolved `provider/id`; an ambiguous ref fails the call, and a ref Pi's catalog does not match passes through unchanged for Pi to resolve. Each entry needs a `thinking` value: scout entries accept `low` or `off`; worker entries accept `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Optional pool-level `thinking` sets the level for models without a per-model entry; if omitted, the session level is used. `scout` serves scouts; `worker` serves `general`. Pools are role defaults, not allowlists. The first entry is the role's default model, also for concurrent calls; later entries are not a failover sequence. They set the thinking level when a run names that model. The coordinator is not told the pool, so a later entry runs only when you ask for it by name, for example "review this with Sonnet".

The `review` pool was removed: a config that still has a `review` key fails every call with an error pointing here, and the file is never rewritten. To migrate, move the `review.models` entries not already listed into `worker.models` after the first entry, delete `review`, and `/reload`. For a second-opinion review, pass `runs: [{ model: "<review model>" }]`.

For a one-off choice, the coordinator can set either or both fields in a run, for example `runs: [{ model: "provider/model", thinking: "high" }]`; one-off choices never modify `delegate.json`. An omitted model selects the first model in the role's pool, and an explicit thinking level applies to that model. An omitted thinking level keeps the configured per-model default, then the pool-level default, then the session level. Any explicitly named model runs alone and never falls back to another model, even if it is listed in the role's pool. When a role names a model listed only in the other pool, the role's own pool entry for that model still wins if present; otherwise that entry's thinking applies, and for an unlisted model the role's pool-level default and then the session level apply. An unlisted model must resolve the same way to a model Pi's registry reports as available; the tool does no fuzzy matching. Scouts remain capped at `low`, or `off` when requested.

**Cross-model fallback is deferred.** Each run dispatches exactly one model, the one it was given at start, and never switches to another pool entry or provider, whatever the failure; only the same-model infra retry below applies, and a rebuttal round reuses each run's model. Choosing another model after a failure is the coordinator's call, with the user's consent: the delegate infers no approval from a pool, a retry event, or registry metadata. A structured `auto_retry_start` event from Pi is kept as attempt provenance only. Deadlines, budgets, provenance, and safety stops apply to the dispatched run.

Edit the JSON yourself, then `/reload` to reload the extension. `/delegate models` shows the config path; `/delegate status` shows what each pool ref resolves to, whether it is usable, and missing tools.

## Run and stop work

For a long task, ask Pi to use `background: true`. It returns a `bg<n>` job ID; `/delegate status` shows running IDs and recent calls, and `/delegate cancel <id>` requests cancellation. For calls with worker entries, status also shows the stage and each active worker's short model name, thinking level, elapsed time, (for multi-worker calls) worker index, and latest sanitized tool name when available. `/reload`, session replacement, or Pi exit ends background jobs. In print (`-p`) and JSON (`--mode json`) modes, where Pi exits when the reply ends, `background: true` returns an error that tells the caller to run in the foreground and starts no worker; this depends on the mode alone, so a TUI session with `ME_PI_UNATTENDED=1` still starts background jobs. While any run, `/new`, `/resume`, `/fork`, and `/clone` ask first and stay in the session on a no; Pi has no such hook for `/reload` or exit, so wait for jobs before reloading when possible.

For an external supervisor that watches a file rather than the pane, set `ME_PI_STATUS_LOG=<path>` before starting Pi: when a coordinator turn ends on a provider error after Pi's own retries, the extension appends one `<ISO time> STOPPED: <infra|account|model/task>: <error>` line (account limits add `(BLOCKER: needs the user)`). Set `ME_PI_SPEND_BUDGET_USD=<n>` to get `WARNING:` and then `BUDGET:` lines (and UI warnings) once the session's estimated spend, coordinator turns plus delegate workers, passes 80% and 100% of that budget. Pi-reported cost is an estimate; the extension cannot see a provider's key or account limit, so set the budget below it. It also cannot detect a coordinator that stalls without an error or a session killed outright: those leave no line. Workers do not inherit either variable, so neither they nor their commands write to the log or count against the budget twice.

When something other than the user may type into the session's pane (a supervising Pi session or a script prompting it), set `ME_PI_UNATTENDED=1` before starting Pi: a `guard` confirm there is answered by the next Enter that arrives, so `guard` instead refuses every command it would ask about, with or without a UI, and tells the model to take another route or report the command to its supervisor. `/guard off` is refused in that session. Any other value, or none, leaves `guard` as it is. Workers inherit the variable; they cannot confirm anyway.

Whoever launches a session can start it with `guard` off: set `ME_PI_GUARD=off` before starting Pi. That session blocks and asks nothing, with or without a UI and with or without `ME_PI_UNATTENDED=1`, until `/guard on`. Only the value `off` does this; any other value, or none, starts `guard` on, as before. It is the launcher's decision, for a supervisor that starts a session it means to run unguarded: `/guard off` typed in an unattended session is still refused, so a session started on stays on, and one started off and then turned on cannot be turned off again. A delegate worker always starts with `guard` on, whatever its coordinator was started with. Approvals a supervisor records do not reach `guard`: it reads the command and this state, nothing else. So a destructive command the user approved is still blocked in a guarded session, and needs a session started with `guard` off. me-pi's chief works this way: a coordinator's run follows the guard state of the chief session that starts it, guarded unless guard was off there when the run started (the user typed `/guard off`, or started that session with `ME_PI_GUARD=off`), and a run that is live keeps the state it started with.

Other extensions can read the session's state on `pi.events`: emit `me-pi:guard-query` with a function, and `guard` calls it with `{ enabled }` before `emit` returns (a session that does not load `guard` never calls it); `guard` emits `me-pi:guard-state` with `{ enabled }` after every `/guard on` or `/guard off`.

In the TUI, a compact panel above the prompt shows active workers with their foreground `fg<n>` or background `bg<n>` ID, role, current model and thinking level, elapsed seconds, and latest sanitized tool name. It updates as tools start and once per second, and hides when idle. Ctrl+O expands live delegate tool progress to up to eight recent sanitized tool labels per worker; the collapsed view stays compact. A background job's answer arrives collapsed as well: a `delegate job bg<n>` line, one line per run, the footer, and up to three of its `BLOCKED:` lines with a count of the rest; Ctrl+O shows the full answer. The model always receives the full answer. Status never includes task text, tool arguments, or results; the panel also never includes stderr or reasoning.

## Safety and recovery

This is not a sandbox: Pi extensions and the coordinator's Bash run with Pi's operating-system permissions. Workers can read project files; web-enabled ones combine local reads with network access. `guard` asks before matching risky Bash commands (or blocks them when there is no UI or `ME_PI_UNATTENDED=1` is set; it does neither after `/guard off` or in a session started with `ME_PI_GUARD=off`), but it is a pattern matcher, not a parser. Use a clean feature branch and review the result.

### Limits

Workers have hard time limits of 5 minutes for `scout` and 15 minutes for `general`; each run has a nominal cost cap (default $5, configurable with [`costCapUsd`](#configure-model-pools), or off). Pi-reported cost is an estimate; it may be absent or overshoot and is not billing authorization. Tool calls are blocked at 80% of the time or cost limit to prompt a final answer; a worker that ignores three such blocks is terminated on the next blocked call. A worker with `output: true` can still `write` into its own output directory after that point, and each such write counts as one of the three. `scout` alone is capped at 60 tool calls; `general` has no attempt-count gate and remain subject to the time and cost gates. At most four workers can run at once across calls. Workers are asked for answers under ~300 words; an answer over 4 KiB reaches the main session as its head, `[N bytes cut]`, up to three cut `BLOCKED:` lines, and its last 600 bytes, with a path to the full answer. Changed limits take effect only after the runtime loads them. These limits do not make execution safe; per-invocation guard and resource limits remain enforced, and further attempts follow [Coordinator recovery](#coordinator-recovery). The coordinator itself has no cap: whoever started it watches for one that is stuck or looping.

### Infra failures

A failed run names its class when the provider's final error explains it: `Failure class: infra` (provider HTTP error such as 409/429/5xx, request timeout, or network failure) or `Failure class: account` (quota, key, or billing limit: a blocker that retrying cannot fix). Other failures, including every limit, cancellation, or crash stop, are model/task failures. The class comes from the error text and says nothing about effects. An `infra` failure is retried automatically on the same model, at most twice (after 15 s, then 60 s), only when its attempt is fully accounted for and ran nothing but replay-safe reads (Pi's own exhausted retry aside), and only while the tool window has time left. Retries run inside the same delegate call and job, share its original deadline and cost caps, and appear as provenance attempts 2–3 and in the details' `Infra retries`. An infra failure after a write, Bash call, or other stop is reported, not retried. Cross-model fallback stays deferred.

### Cancellation

Cancellation stops the worker's process group; a worker has no edits to roll back, and a cancelled output worker's drafts stay in its temp directory.

### Failure provenance

Each attempt records owner-reported stop facts and tool effects. Two failures are known to have no effect and add no stop fact: a failed read-only call (`read`, `grep`, `find`, `ls`, `Skill`), and an `edit` that Pi's tool rejected before writing. Pi's JSON `tool_execution_update` event carries a tool-supplied `partialResult`; that is partial output, not a side-effect classification, so failed or unfinished calls without a final trusted classification remain `unknown`. Model/error prose is not effect evidence. A guard or fence denial correlated with its call stays in stop provenance; whether the denied work was required is the coordinator's judgment.

## Migrating from implement

`@agmxyz/pi-workers` 0.3.0 removed the `implement` role, its `check` parameter, and the `implementSkills` config key ([ADR 0001](https://github.com/agmxyz/me-pi/blob/main/docs/adr/0001-coordinators-write-no-implement-worker.md) has the evidence). A `delegate` call with `role: "implement"` or `check`, or a `delegate.json` with `implementSkills`, fails with an error pointing here and starts no worker; the config file is never rewritten.

- **Calls.** Make the change in the calling session: edit, run the check, and commit there. Use `scout` or `general` for read-only exploration and review. A change too big for one session's context is split by whoever starts the session (you, or a chief launching one coordinator per part).
- **Config.** Delete the `implementSkills` key and `/reload`. `readOnlySkills` is unchanged.
- **Policy.** Workers still drop a `GLOBAL_AGENTS.md` section marked `(coordinator and implement only)`, as read-only workers did before; rename the marker to `(coordinator only)`, since the old one will stop being recognized in a later release.
- **Locks.** No session takes `me-pi-implement.lock` any more; one left in a checkout's git dir by an older version can be deleted.
