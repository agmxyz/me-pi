# Changelog

Pi shows new entries here after an update. Versions follow [semver](https://semver.org); before 1.0.0, a minor bump may change behavior.

## [0.5.1] - 2026-12-09

- Completed worker session handles (`wN`) now survive `/reload` within the same Pi session via a private (`0600`) per-session manifest, so `resume` and `forkFrom` keep working after reload; non-reload shutdown removes both the temporary session directory and the manifest.
- `delegate` now accepts `forkFrom: "wN"` to branch one or more parallel read-only workers from a completed worker session via Pi's `--fork`, minting a fresh `wN` handle for each forked worker without mutating the source handle.

## [0.5.0] - 2026-12-07

- Delegate progress is quieter and more informative: redundant `Workers`, `general`, and `default` labels are omitted, running rows include live elapsed time, and the activity widget is reserved for background jobs so foreground workers appear only inline.
- `delegate.json` now supports backward-compatible custom worker `profiles` with validated model, budget, tool, prompt, answer, and skill defaults, including opt-in MCP (`mcp: true` forwards `mcp__*` for direct MCP servers, and string arrays enforce `mcp__<server>__<tool>` allowlists). Successful worker handbacks return `wN` handles for single-run multi-turn `resume` follow-ups with cached role, model, and context; coordinator session roots are removed on shutdown, and rebuttals continue to reuse Round-1 sessions. Workers still cannot edit the checkout or run shell commands.
- Rebuttal rounds now resume each worker's Round-1 session via a temporary `--session-dir`/`--session-id` so Round 2 reuses cached context instead of cold re-reading files, and `runs[].thinking` instructs coordinators to omit it unless overridden.
- Worker rows show one-cell status glyphs (`●` running, `✓` done, `✗` failed) instead of a random skin-tone farmer or elf emoji and a flavor phrase. Those emoji split into several glyphs and pushed neighbouring columns out of place in some terminals; sessions saved with them still render.
- Delegate now preserves retry provenance for multi-slash providers, treats web reads as retry-safe, resolves pool thinking by canonical model and role, enforces aggregate retry and rebuttal budgets, counts only active workers toward concurrency, and stops removed policy sections at either heading level.
- Workers drop a `GLOBAL_AGENTS.md` section whose heading contains `(not workers)`, now the preferred marker for policy that stays out of read-only workers. `(coordinator only)` still drops a section, for existing installs. See [Roles and tools](docs/delegate.md#roles-and-tools).

## [0.4.0] - 2026-12-04

- **Breaking:** `guard` is no longer bundled in `@agmxyz/pi-workers`; it now lives as a standalone root extension at `extensions/guard.ts` in `me-pi`. To keep `guard` loaded alongside `@agmxyz/pi-workers`, add `{ "source": "git:github.com/agmxyz/me-pi", "extensions": ["extensions/guard.ts"] }` to `packages` in `~/.pi/agent/settings.json` (or load all desired extensions from `git:github.com/agmxyz/me-pi` instead of npm).

- Guard asks before more git discards: `git checkout -p`/`--patch`, `git rm -f`, `git worktree remove -f`, `git submodule deinit -f`, `git read-tree --reset` or `-u`, `git checkout-index -f` and `git reset --merge`. It also reads the abbreviations git accepts as the full option (`git reset --h`, `git clean --fo`, `git checkout --fo`, `git push --mir`). A push to `@` is read as a push to `HEAD`, and `heads/main` or `heads/master` as a push to main/master. `git rm --cached`, `git worktree remove` without force and `git checkout <branch>` are still allowed.
- Non-scout workers always show the farmer persona (🧑‍🌾, "doing honest work"), with a random skin tone; the chef (🧑‍🍳, "time to cook") is gone, including for a live run with no persona. Scouts are still elves.
- `/delegate models` prints a `"version": 3` config to paste into `delegate.json`: each pool's first entry is the session model (scout at `low`, worker at the session's thinking level), and the other logged-in models are listed as candidates. It still writes nothing. Before, it only named the config path. See [Configure model pools](docs/delegate.md#configure-model-pools).
- Guard asks before `npm ci`, `npm clean-install`, `npm install`, `npm i` and `npm add` when `node_modules` in the command's directory (the session's, or a leading `cd <dir> &&`) is a symbolic link, or when another `cd`, `pushd`, `--prefix` or `-C` leaves that directory unknown, and blocks them in an unattended session or a worker; the reason names the link and its target, or says the directory is unknown. Through such a link `npm ci` empties the target, another checkout's dependencies, and `npm install` replaces the link with a real directory. Only npm is covered: `pnpm`, `yarn` and `bun` installs are not.
- Guard no longer reads a quoted `python3`/`node` heredoc body as shell when earlier commands joined by `&&`, `||` or `;` come before it on its line (`cp a b && python3 - <<'EOF'`): a helper named `rm` in the script was blocked as `recursive rm`. The earlier commands are still checked.
- A worker whose prompt could not be written to its stdin now reports `could not write the prompt to pi: <error>`, as its failure or, when it still gave a final answer, after that answer in stderr, instead of the error being dropped. Only `EPIPE`, from a worker that exited before reading its prompt, is still ignored, since the worker's exit reports why.
- `delegate.json` takes an optional top-level `costCapUsd`: a positive number sets the per-worker hard cost cap in USD (tool calls are still blocked at 80% of it), and `false` turns the cost cap off, for subscription setups where Pi's cost is an estimate rather than a charge. Without the key the cap stays $5. Time limits, the `scout` tool-call limit and infra retries are unchanged, and handbacks still report cost. Any other value fails every call with an error naming `costCapUsd`; `/reload` a running session before adding the key, since older code rejects it. See [Configure model pools](docs/delegate.md#configure-model-pools).
- A background job's handback no longer draws past the edge of a terminal narrower than its padding (a few columns): Pi exited the session with `Rendered line N exceeds terminal width`. It is now held to the terminal's width, like the other delegate rows.
- `guard` can be started off by whoever launches the session: with `ME_PI_GUARD=off` in Pi's environment the session starts with guard off and blocks nothing, with or without a UI or `ME_PI_UNATTENDED=1`, until `/guard on`. Only the value `off` does this, so every session started without it behaves as before, and `/guard off` typed in an unattended session is still refused. A delegate worker always starts with guard on. `guard` also answers `me-pi:guard-query` and emits `me-pi:guard-state` on `pi.events`, so another extension can read whether it is on. See [Run and stop work](docs/delegate.md#run-and-stop-work).
- `delegate` refuses `background: true` in print (`-p`) and JSON (`--mode json`) modes with an error that tells the caller to run in the foreground, and starts no worker. Before, it returned a job id, and Pi exited when the reply ended, which cancelled any work still running at exit. The refusal depends on the mode alone: TUI and RPC sessions start background jobs as before, including ones with `ME_PI_UNATTENDED=1`, and foreground calls are unchanged in every mode.
- **Breaking:** workers no longer drop a `GLOBAL_AGENTS.md` section marked `(coordinator and implement only)`, the writer-policy marker from before 0.3.0; such a section now reaches every worker. Rename the marker to `(coordinator only)`. See [Migrating from implement](docs/delegate.md#migrating-from-implement).
- A worker's `grep`, `find` and `ls` results no longer show secret paths (`.env*`, keys, `~/.ssh`, `~/.pi/agent/auth.json`) when the search names a parent directory: those lines are dropped and one line says how many results were withheld as possible secrets. Before, only a call naming the secret path itself was refused. `bash` is unchanged.
- A model ref whose provider id contains `/` (`gateway/v1/model`) now resolves to that provider in `delegate.json`, one-off runs and `/delegate status`, as Pi's `--model` does; before, the provider was cut at the first `/`.

## [0.3.0] - 2026-11-26

- A background job's answer now shows collapsed in the transcript: a `delegate job bgN` line and one line per run (model, cost, time, the answer's first line), like a foreground result, plus up to three of its `BLOCKED:` lines; expand tool output to read it in full. Before, Pi drew the whole answer in a `[delegate]` box (26 lines on average over 30 days, 40 over the last 7), which a coordinator reply follows in 97% of cases. The model still receives the full answer.
- The routing guidance no longer sends a coordinator's own brief, or the files it will edit, to `scout` when they exceed the ~3 files / ~300 lines / ~12 KB threshold. Sessions read those inline anyway, because a summary can't replace them, and the rule was knowingly skipped.
- **Breaking:** the `implement` role is removed, with its `check` parameter and the `implementSkills` config key. A call with `role: "implement"` or `check`, or a `delegate.json` with `implementSkills`, now fails with an error pointing to [Migrating from implement](docs/delegate.md#migrating-from-implement) and starts no worker. The calling session makes changes itself, with `scout` and `general` for read-only help; delete `implementSkills` from your config. The routing guidance now tells a session to make a change itself, or to say it is too big for its context and propose a split. The checkout lock, check freshness, WIP commits, tripwires, failed-tool artifacts, the main session's write block while a job runs, and `guard`'s implement-only rules are gone; `guard` asks before the same commands as before in interactive and unattended sessions. Workers still drop a `GLOBAL_AGENTS.md` section marked `(coordinator and implement only)`; rename it to `(coordinator only)`. Scout and general workers are unchanged. Evidence: [ADR 0001](https://github.com/agmxyz/me-pi/blob/main/docs/adr/0001-coordinators-write-no-implement-worker.md).
- `delegate` no longer crashes the Pi session when every worker of a call dies before its first reply (for example, an extension that fails to load): the tool result carried an empty `usage`, and Pi's footer failed on it with `Cannot read properties of undefined (reading 'total')` on every render, including after reopening the session.
- `guard` no longer asks before a recursive `rm` of a plain relative path (`rm -rf src`, `rm -rf packages/x/dist/`), in the main session and in workers: git holds its committed state, but uncommitted, untracked, and ignored files under it are lost without a prompt. It still asks for a hidden name (`.git`, `.env`), `.`, `..`, a glob, `~`, an absolute path outside temp, and whenever the command holds an expansion, a single quote, a backslash, a directory change (`cd`, `pushd`, `env -C`, `find -execdir`), `ssh`, `tmux`, `screen`, `chroot`, `xargs`, or a word that can change the environment (`sudo`, `export`, `set`, `eval`, a name containing `TMP` or `DIR`).
- `guard` asks again before a recursive `rm` whose arguments hold a quoted `;`, `&`, or `|` (`rm -rf dist ";" /etc`) or a `-` word with a path (`rm -rf dist -/../x`): those targets were not read.

## [0.2.0] - 2026-11-11

- `ME_PI_UNATTENDED=1` makes `guard` refuse, rather than confirm, every command it would ask about, and keeps `/guard off` from turning it off; for sessions in panes a supervisor types into (#134).
- `guard`'s confirm now closes, and counts as denied, when the turn is aborted or Pi gets SIGTERM; before, the session waited for an answer (#133).
- A worker's cost-cap stop message now shows the configured cap (`cost cap $5 reached`), including when an infra retry hits it. Before, it showed the cap left for that attempt.
- `guard` asks in every session before git options and env that run a command: `git -c` with a key off a short safe list (`user.*`, `color.*`, `pull.rebase`, …), `--config-env`, `git config` writes of such keys, `submodule foreach`, `clone -c/--template`, `--exec-path`, `--upload-pack` (and `clone -u`), `push --receive-pack/--exec`, `archive --exec`, `grep -O`, `difftool -x`, an editor override on any git command, and `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `GIT_EXTERNAL_DIFF`, `GIT_CONFIG_*`, `GIT_TEMPLATE_DIR`, `LESSOPEN`, or a `GIT_PAGER`/`PAGER` other than `cat`. Safe `-c` and `git config` keys, `GIT_PAGER=cat`, and `git config` reads and `--unset` stay quiet; these checks also apply in an implement worker's fresh temp repo (#115).
- `/guard` completes its `on` and `off` arguments.
- The `delegate bg: N running, $X spent` footer line is gone. It counted only background jobs, so it showed the wrong total while foreground workers ran. The activity widget shows running jobs, each result ends with its cost, and `/delegate status` lists recent calls with a total.
- Two features can run at once in one repo: `implement` locks one checkout instead of the whole repo, so a session in a Git worktree runs its own job while another writes in the main checkout. A job no longer trips when a branch checked out in another worktree moves or is deleted; `main`, `master`, tags, the stash, and other config still trip it.
- While another Pi session's `implement` job writes in a checkout, this session's `edit`, `write`, and Git tree writes there are blocked, with a pointer to `git worktree add`. Before, only the session that started the job was blocked. A git write whose directory the command does not show (a later `cd`, `bash -c`, `--git-dir`, an expanded path) is blocked while another session's job runs in any checkout of the repo or this session's own job runs, and `edit` and `write` paths given as `~/…` or `file://…` are checked where they land. When Git cannot say whether a job is writing (it times out, or refuses the repository), the call is blocked.
- `git worktree remove` and `git worktree move` are blocked while an `implement` job runs in that worktree.
- `implement` workers in a linked worktree can no longer write its `.git` file.
- A checkout stays taken while an `implement` worker whose session died (killed, crashed) is still running: its lock now also names the worker's pid, and the refusal or block says the session is gone, which pid may still be its worker and how to check it, that a worker stops at its next tool call, and which lock file to remove if the pid is not the worker. Before, the lock read free at once and a second writer could start beside the orphan (#126). Reload every Pi session after updating: a session on the older code reads the new lock as unreadable and blocks writes in that checkout.
- Workers no longer inherit `ME_PI_STATUS_LOG` or `ME_PI_SPEND_BUDGET_USD`, so a worker's check (such as me-pi's own tests) runs as it would outside the supervised session (#127).
- `git symbolic-ref --short HEAD`, `git submodule status|summary`, and `git sparse-checkout list` are no longer blocked as tree writes in a checkout where an `implement` job runs; their writing forms still are.
- The failed-tools artifact records a bash exit code as provided only when the canonical `structuredContent.exit_code` is present and no alias contradicts it; before, it recorded the first alias found.

## [0.1.6] - 2026-11-10

- The delegate activity widget is leaner: no `Delegate activity` heading, and rows show the model without its provider. Rows drop the role; foreground rows also drop the `fg` call id, while background rows keep their `bg` job id for `/delegate cancel`. Thinking level, elapsed time, and last tool stay.
- A read-only worker with `output: true` can still write into its own output directory after its wrap-up budget runs out, so it no longer loses its final file. Each such write uses the same over-budget allowance as a blocked call, and every other tool stays blocked.
- `guard` asks again in the main session before history rewrites that run a command (`git rebase -x/--exec`, an editor override such as `GIT_SEQUENCE_EDITOR`, `filter-branch --tree-filter` and other command filters); plain rewrites still run without asking (#114). Delegate workers now block these too when they resume a rebase (`GIT_EDITOR=… git rebase --continue`).

## [0.1.5] - 2026-11-09

- `guard` asks again before `git push origin 2>&1` (and `>/dev/null 2>&1`, `&>log`, `>|log`, `>&2`) on main: a redirect was read as the refspec, so the push of the current branch looked like a push to another branch. Redirects are now dropped from every git command's words.
- The delegate docs say that later worker-pool entries run only when you name them: the coordinator is not told the pool.

## [0.1.4] - 2026-11-09

- `guard` no longer asks before history rewrites in the main session: `git commit --amend`, `rebase`, `filter-branch`, and `branch -D` run, since the reflog, `refs/original/`, or `git fsck` can recover them. `git filter-repo` still asks, because by default it expires every reflog and prunes. Delegate workers still block all of them. Other risks in the same command (a force push, `reset --hard`, a recursive `rm`) still ask.
- A worker's timeout stop message now shows the role's limit (`timeout after 300s`), including when an infra retry times out. Before, it showed the time left when the attempt started, so it could print less than the limit.

## [0.1.3] - 2026-11-07

- `guard` asks again before a recursive `rm` of `"${TMPDIR:?}/name"` when the command could rebind `TMPDIR` first (`TMPDIR=/ rm …`, `export TMPDIR=/;`, `env`, `sudo`, `unset`, `source`, quote-split names, and similar). `${TMPDIR:?}` only catches an unset `TMPDIR`. Plain cleanups such as `rm -rf "${TMPDIR:?}/x"` still pass.
- `guard` now checks recursive `rm` targets that come after a redirect containing `&` or `|` (`rm -rf dist 2>&1 /Users`, `&>`, `>|`), targets glued to a redirect (`rm -rf /tmp/&>/dev/null` passes `/tmp/` to `rm`), and options glued to a redirect (`rm -rf>/dev/null /Users` is recursive). Before, it allowed these.
- The README's Safety section says `guard` can't see symlinks or other state that earlier commands left on disk.

## [0.1.2] - 2026-11-06

- `guard` no longer asks when a command opens with a quoted heredoc fed to `python`, `python3`, or `node` (`python3 - <<'EOF'`, optionally after `cd <dir> &&`) just because the program's text mentions `rm -rf` or `git push`. Any other heredoc is still checked, and so is everything after the body.

## [0.1.1] - 2026-11-06

- `implement` workers are told to keep scratch files in `"${TMPDIR:?}/<name>"`, which `guard` allows to remove, instead of a bare `$TMPDIR`, whose cleanup `guard` blocked in workers.
- The README's examples are plain requests: Pi decides when to delegate and which worker to use.

## [0.1.0] - 2026-11-06

First versioned release of the Pi package: `delegate`, `guard`, and `Skill`.

- `delegate` runs `scout`, `general`, and `implement` workers as separate Pi processes with hard time and cost limits, and returns only their answers.
- `implement` edits your checkout on a feature branch under a per-repo lock, runs your check, and commits; ✓ means the check passed on exactly the delivered commit.
- `/new`, `/resume`, `/fork`, and `/clone` ask before ending running background jobs; the default is to stay.
- `guard` asks before risky bash such as force pushes, `git reset --hard`, and recursive `rm`.
- `Skill` loads a skill Pi already discovered, by name.
- The repository moved to `agmxyz/me-pi`.
