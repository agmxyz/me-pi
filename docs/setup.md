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

In an interactive Pi session started in the repo you want to coordinate, type `/chief` to activate the chief. Describe the work you want done; the chief prepares tasks and coordinates their runs. Ask the chief for status to see the recorded task states and what needs attention. After `/reload`, type `/chief` again to reactivate it.

The user may create `<repo>.worktrees/.chief/config.json`; the chief never writes it, and a missing file or key keeps the default:

- `liveCap` (default `4`): how many tasks run at once.
- `ciFixCap` (default `3`): red-CI fixes per `pr` run.
- `answerCap` (default `3`): how many coordinator questions the chief may answer itself on one task before the next goes to you.
- `setupCommand`: an optional shell command run in each new task worktree with `CHIEF_MAIN_CHECKOUT` set to the main checkout's path. It inherits the chief process's environment and runs outside guard, so configure only commands you trust. It must be safe to run twice: a failed or dirty setup retains the worktree and branch for a retry.
- `titlePattern`: an optional JavaScript regular expression (without delimiters or flags) that PR titles must match; omit it to skip the title check.
- `taskMergeMethod` (default `squash`) and `specMergeMethod` (default `merge`, for a PR whose head is another PR task's base): each accepts `merge`, `squash` or `rebase`.

For this repo, to share the main checkout's dependencies without installing in each worktree, use this config (do not commit it):

```json
{"setupCommand":"test -L node_modules || ln -s \"$CHIEF_MAIN_CHECKOUT/node_modules\" node_modules","titlePattern":"^(feat|fix|docs|refactor|test|chore|build|ci|perf|style|revert)\\([^)]+\\): .+$"}
```

This command assumes `node_modules` is absent or already the intended link; it must not be used where that name is a real directory. Never run `npm ci` or `npm install` in a worktree while its `node_modules` is the link: `npm ci` through the link empties the main checkout's `node_modules` and then replaces the link with a real directory, and `npm install` replaces the link with a real directory.

When a coordinator needs your decision, the chief explains the question. Answer in the chief session with `/chief answer <task> <words>`.

Only you can use these, in the chief session:

- `/chief approve` or `ctrl+alt+a`: opens the oldest waiting approval request, where you approve, deny or approve with a note; `/chief approve <task>` opens that task's request; if it has none, it records your own approval of one action on one target for that task's next run.
- `/chief drop <task>`: gives up a task; it gets no further run, and any issue it was for stays open.
- `/chief lift <task>`: lifts the retry cap of a task whose runs failed twice in a row, so the chief may start another round.
- `/chief cleanup <task> [task ...]`: removes each named task's worktree and keeps its branch.
- `/guard on` or `/guard off`: turns guard on or off in this session, which also sets whether the runs the chief starts from then on are guarded; a live run keeps the guard state it started with.

To inspect or continue an idle coordinator, run `node /path/to/me-pi/skills/chief/chief.ts attach <task>` in another terminal in the coordinated repo or one of its worktrees, with `pi` on `PATH`; the activation message gives the exact script path. Tell the chief when you leave so it can read status again. A fix you committed there needs a further run, started with `/chief answer <task> <words>`, before acceptance.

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
