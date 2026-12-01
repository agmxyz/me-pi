# Optional full rig setup

`./install.sh` installs the author's personal rig for every Pi session and project on this machine. For delegation only, install the package instead: `pi install npm:@agmxyz/pi-workers` ([pi-workers](../packages/pi-workers/README.md)).

Before you run it:

- Read `GLOBAL_AGENTS.md` and `install.sh`: the first becomes the policy of every Pi session.
- Put `pi` on `PATH`; the script stops without it.
- Run it from the live checkout's main session, never from a worktree, temp clone, or worker: it registers the path of the checkout it runs in.
- Remove earlier installs, or their extensions load twice: `pi remove` an installed `npm:@agmxyz/pi-workers` or `git:github.com/agmxyz/me-pi`, and delete copies of the rig's extensions (the `pi.extensions` list in `package.json`) from `~/.pi/agent/extensions/`. A leftover `steps.ts` or `watch.ts` registers the `plan` or `watch` tool a second time.

What it changes:

- Links `GLOBAL_AGENTS.md` to `~/.pi/agent/AGENTS.md`. If another file or link is there, it stops with an error and changes nothing.
- Links the `implement-me-pi` and `ticket-readiness` skills under `~/.pi/agent/skills/`, so every project sees them. If either name is taken there by anything but a link to this checkout's skill, or exists under `~/.agents/skills/`, it stops with an error and changes nothing. The repo-only skills in `.agents/skills/` are not linked: Pi loads them only in sessions started inside this checkout, after you grant project trust.
- Registers this checkout as a Pi package by its local path. Pi then runs whichever branch and working tree are checked out here; after a `git pull` or branch switch, `/reload` picks up the change.
- Installs the unpinned npm package `pi-web-access`, which supplies the web tools a delegate call uses when it sets `web: true`.
- Copies Pi's `interactive-shell.ts` and `handoff.ts` examples into `~/.pi/agent/extensions/` if absent; an existing copy is never overwritten.
- Runs `rtk init --global --agent pi` if `rtk` is on `PATH`.

For model pools, worker operation, and recovery, see the [delegate guide](../packages/pi-workers/docs/delegate.md).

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
- `contractNotes`: an optional list of one-line notes, printed in order at the end of every contract's Rules. They add repo-specific precautions, apply with guard off too, and grant no approval.
- `taskMergeMethod` (default `squash`) and `specMergeMethod` (default `merge`, for a PR whose head is another PR task's base): each accepts `merge`, `squash` or `rebase`.

For this repo, to share the main checkout's dependencies without installing in each worktree, use this config (do not commit it):

```json
{"setupCommand":"test -L node_modules || ln -s \"$CHIEF_MAIN_CHECKOUT/node_modules\" node_modules","titlePattern":"^(feat|fix|docs|refactor|test|chore|build|ci|perf|style|revert)\\([^)]+\\): .+$",
"contractNotes":["Treat a linked `node_modules` as read-only: writes reach the main checkout. Report BLOCKED with any missing dependency.","For implementation, read and follow `skills/implement-me-pi/SKILL.md`; the `Skill` tool refuses it.","Reviewers: `claude-code/claude-opus-5-5` at medium only; list \"no cross-family reviewer\" under Not verified.","Run tests with `node --test --test-timeout=60000`; stop a run that hangs past it and count the failures already printed.","If only the widget elapsed-time assertion differs by one second, rerun the check once and report both results."]}
```

This command assumes `node_modules` is absent or already the intended link; it must not be used where that name is a real directory. Never run `npm ci` or `npm install` in a worktree while its `node_modules` is the link: `npm ci` through the link empties the main checkout's `node_modules` and then replaces the link with a real directory, and `npm install` replaces the link with a real directory.

When a coordinator needs your decision, the chief explains the question. Answer in the chief session with `/chief answer <task> <words>`.

Only you can use these, in the chief session:

- `/chief approve` or `ctrl+alt+a`: opens the oldest waiting approval request, where you approve, deny or approve with a note; `/chief approve <task>` opens that task's request; if it has none, it records your own approval of one action on one target for that task's next run.
- `/chief drop <task>`: gives up a task; it gets no further run, and any issue it was for stays open.
- `/chief lift <task>`: lifts the retry cap of a task that failed twice in a row, so the chief may start another round.
- `/chief cleanup <task> [task ...]`: removes each named task's worktree and keeps its branch.
- `/guard on` or `/guard off`: turns guard on or off in this session, which also sets whether the runs the chief starts from then on are guarded; a live run keeps the guard state it started with.

To inspect or continue an idle coordinator, run `node /path/to/me-pi/skills/chief/chief.ts attach <task>` in another terminal in the coordinated repo or one of its worktrees, with `pi` on `PATH`; the activation message gives the exact script path. Tell the chief when you leave so it can read status again. A fix you committed there needs a further run, started with `/chief answer <task> <words>`, before acceptance.

## Undo

```sh
rm ~/.pi/agent/AGENTS.md                     # only if it links to this checkout's GLOBAL_AGENTS.md
rm ~/.pi/agent/skills/implement-me-pi ~/.pi/agent/skills/ticket-readiness
pi remove /path/to/me-pi                     # this checkout
pi remove npm:pi-web-access                  # unless you use it elsewhere
rm ~/.pi/agent/extensions/interactive-shell.ts ~/.pi/agent/extensions/handoff.ts   # if unedited
rtk init --global --agent pi --uninstall     # only if install.sh set it up and you don't want it
```
