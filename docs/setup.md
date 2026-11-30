# Optional full rig setup

This is the author's personal setup, and it runs this checkout's working tree. For delegation only, install the package instead: `pi install npm:@agmxyz/pi-workers`.

`./install.sh` adopts the author's full me-pi rig across all Pi sessions. A package-only install ([pi-workers](../packages/pi-workers/README.md)) needs none of it: it loads the extensions declared in `package.json`, and `pi.skills: []` intentionally keeps the package's conventional skill source directory out of package discovery.

Run `./install.sh` only from the live checkout's main session, never a worktree, temp clone, or worker. If you previously installed `npm:@agmxyz/pi-workers` or `git:github.com/agmxyz/me-pi`, remove that package with `pi remove` before installing this local checkout, to avoid loading the extensions twice. The script requires `pi` on `PATH` and changes personal Pi resources that apply across sessions and projects:

- Links this checkout's `GLOBAL_AGENTS.md` to `~/.pi/agent/AGENTS.md` only when that destination is absent; every Pi session that reads it then uses this policy. An existing file or different link is left unchanged and causes the installer to report an error.
- Links the repo-owned `implement-me-pi` and `ticket-readiness` skill directories under `~/.pi/agent/skills/`, and removes a dangling link there to a repo skill that has been retired (a real directory, or a link whose target exists, is left alone and reported). Pi discovers these user-level skills from any target project; no per-project copies are needed. Package discovery stays gated with `pi.skills: []`; the skills are exposed only through these user-level links. The repo-only `pi-live-test` and `delete-comment` live in `.agents/skills/` and are not linked: Pi loads them only in sessions started inside this checkout, after you grant project trust.
- Preflights the literal repository skill destination paths under `~/.pi/agent/skills/<name>` and `~/.agents/skills/<name>` before setup mutation and leaves existing entries unchanged. It does not scan every discovered directory for duplicate `name` frontmatter in `SKILL.md`, so its preflight is not proof of unique discovery: a renamed pilot under a discovered root such as `~/.agents/skills/` can still collide in Pi's loader. The installer does not migrate a personal copy. For an adopter with a personal pilot, obtain explicit approval before preserving the complete pilot outside all applicable discovery roots and aliases, without a link back, then verify unique discovery through Pi's real loader from each intended project before activation.
- Registers the checkout's root package in Pi and removes a prior `extensions/` package registration when Pi lists that local source, avoiding duplicate extension loading. The root package also loads the rig's `steps.ts` checklist, `watch.ts`, `minimal-footer.ts`, `autocompact.ts`, `compact-tools.ts`, and `hide-thinking-label.ts`; remove any copies of them from `~/.pi/agent/extensions/`, or the `plan` and `watch` tools register twice.
- Installs the unpinned npm package `pi-web-access`, which supplies the web tools used when a delegate call sets `web: true`.
- Does not install Claude Code auth extensions or modify existing Anthropic auth package registrations.
- Copies Pi's `interactive-shell.ts` and `handoff.ts` examples into `~/.pi/agent/extensions/` if absent. Existing copies are not overwritten; differing copies are reported.
- Runs `rtk init --global --agent pi` if `rtk` is available.

Review `GLOBAL_AGENTS.md` and the install script before choosing this setup. Restart Pi or run `/reload` after a successful install to discover the skills. For model pools, worker operation, and recovery, see the [delegate guide](../packages/pi-workers/docs/delegate.md).

An install from before `implement-spec-me-pi` was retired leaves its link at `~/.pi/agent/skills/implement-spec-me-pi`, now dangling; remove it with `rm`.

Pi loads this checkout as a local path, so it runs whichever branch and working tree are checked out here; after a `git pull` or branch switch, `/reload` picks up the change.

## After install

`install.sh` does not log in or install provider packages. Then:

1. Run `/login` in Pi for each provider you use.
2. For the `claude-code` provider (a Claude subscription), run `pi install https://github.com/earendil-works/pi-claude-code`.
3. Optionally create `~/.pi/agent/delegate.json` to choose worker models; without it, workers use the session's model. See [Configure model pools](../packages/pi-workers/docs/delegate.md#configure-model-pools).
4. Verify: run `/reload`, then `/delegate status` resolves the pools, `/guard` reports `guard on` (the command is absent when your settings exclude `extensions/guard.ts`), and the skills list shows `implement-me-pi` and `ticket-readiness` (plus `pi-live-test` and `delete-comment` when Pi runs inside this checkout).

## Using `/chief`

In an interactive Pi session started in the repo you want to coordinate, type `/chief` to activate the chief. Describe the work you want done; the chief prepares tasks and coordinates their runs. Ask the chief for status to see the recorded task states and what needs attention.

The user may create `<repo>.worktrees/.chief/config.json`; the chief never writes it. `liveCap` and `ciFixCap` are positive integers (defaults `4` and `3`); `ciFixCap` limits red-CI fixes per `pr` run. `answerCap` is a positive integer (default `3`): how many coordinator questions the chief may answer itself on one task before the next goes to you. `setupCommand` is an optional shell command run in each new task worktree with `CHIEF_MAIN_CHECKOUT` set to the main checkout's path. The command inherits the chief process's environment and runs outside guard, so configure only commands you trust. It has a 15-minute timeout and must be safe to run twice: a failed or dirty setup retains the worktree and branch for a retry. The setup command's process group is killed after the timeout, and the launch is reported failed within seconds of it. The command is your own, from a config only you write, so the chief guards against a setup that hangs, not against one that hides; these risks are accepted: a descendant that leaves the group (a new session or process group) outlives the timeout; a supervisor killed on its own, or a launcher that dies during setup, leaves setup running, and it may still be writing when a retry starts; a reused process-group id could be signalled, which the supervisor narrows by signalling only before it has seen the group empty. Output goes to a task-state log, named in a failure. A missing file or key keeps the default. `status` shows non-default values.

`titlePattern` is an optional non-empty JavaScript regular expression (without delimiters or flags) for PR titles at the gate; omit it to skip the title check.

`taskMergeMethod` defaults to `squash`; `specMergeMethod` defaults to `merge` for a PR whose head is recorded as another PR task's base. Both accept `merge` (merge commit), `squash`, or `rebase`. `status` shows only non-default methods. The script refuses a method the repository and base rules do not allow. A pending intent retains its original method on retry.

For this repo, to share the main checkout's dependencies without installing in each worktree, use this config (do not commit it):

```json
{"setupCommand":"test -L node_modules || ln -s \"$CHIEF_MAIN_CHECKOUT/node_modules\" node_modules","titlePattern":"^(feat|fix|docs|refactor|test|chore|build|ci|perf|style|revert)\\([^)]+\\): .+$"}
```

This command assumes `node_modules` is absent or already the intended link; it must not be used where that name is a real directory. Never run `npm ci` or `npm install` in a worktree while its `node_modules` is the link: `npm ci` through the link empties the main checkout's `node_modules` and then replaces the link with a real directory, and `npm install` replaces the link with a real directory. Every contract forbids both there, but cannot stop a coordinator that ignores it; the enforcing guard rule is tracked in #297. Coordinators must not install, upgrade or remove dependencies through a prepared shared directory. For a manifest or lockfile change, first replace it with a real private copy and report that replacement.

When a coordinator needs your decision, the chief explains the question. Answer in the chief session with `/chief answer <task> <words>`, replacing `<task>` and `<words>` with the task name and your answer.

To inspect or continue an idle coordinator whose run started Pi, open another interactive terminal in the coordinated repo or one of its worktrees, with `pi` on `PATH`. Run `node /path/to/me-pi/skills/chief/chief.ts attach <task>`, replacing the me-pi checkout path and task name; the activation message gives the exact script path. The checkout must be available: another task cannot be running or attached there. While you are attached, no other run starts and no other task is accepted in that checkout. Tell the chief when you leave so it can read status again. If you changed the checkout, the chief may need your answer; a fix you committed there requires a further run, started with `/chief answer <task> <words>`, before acceptance.

While a task is unfinished, a widget above the editor lists each task's stage, one row per task, and ends with a `you:` line saying what waits on you (an approval, a question, a task at the retry cap) or `you: nothing now`. Activation tells the chief to read status on its next turn. A run ending or becoming overdue also wakes the active chief to read status between turns, and so does CI finishing on a pull request the script brought up to date with its base (read through the forge every 30 seconds, only while such a pull request waits for CI); wakes can coalesce and are not live progress updates in the chief UI. An answer you give in the approval box (approve, deny or approve with a note), or a typed `/chief approve <task>`, also wakes the chief, with the script's one-line record of it, after its running turn if it is busy, so you need not tell it. After `/reload`, type `/chief` again to reactivate it. See the [chief slice-1 spec](chief/slice-1.md) for the state and wake details.

## Undo

```sh
rm ~/.pi/agent/AGENTS.md                     # only if it links to this checkout's GLOBAL_AGENTS.md
rm ~/.pi/agent/skills/implement-me-pi ~/.pi/agent/skills/ticket-readiness
rm ~/.pi/agent/skills/pi-live-test ~/.pi/agent/skills/implement-spec-me-pi   # left by older installs, if present
pi remove /path/to/me-pi                     # this checkout
pi remove npm:pi-web-access                  # unless you use it elsewhere
rm ~/.pi/agent/extensions/interactive-shell.ts ~/.pi/agent/extensions/handoff.ts   # if unedited
rtk init --global --agent pi --uninstall     # only if install.sh set it up and you don't want it
```
