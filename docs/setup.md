# Optional full rig setup

`./install.sh` installs the author's personal rig for every Pi session and project on this machine. For delegation only, install the package instead: `pi install npm:@agmxyz/pi-workers` ([pi-workers](../packages/pi-workers/README.md)).

Before you run it:

- Read `GLOBAL_AGENTS.md` and `install.sh`: the first becomes the policy of every Pi session.
- Put `pi` on `PATH`; the script stops without it.
- Run it from the live checkout's main session, never from a worktree, temp clone, or worker: it registers the path of the checkout it runs in.
- Remove earlier installs, or their extensions load twice: `install.sh` checks `pi list` for earlier me-pi packages, and checks `~/.pi/agent/extensions/` for duplicate copies of the rig's extensions (`pi.extensions` in `package.json`). If it finds any, it stops before changing anything and prints the exact `pi remove` and `rm` commands to run first.

What it changes:

- Links `GLOBAL_AGENTS.md` to `~/.pi/agent/AGENTS.md`. If another file or link is there, it stops with an error and changes nothing.
- Links the `implement-me-pi`, `ticket-readiness`, `test-audit`, and `docs-audit` skills under `~/.pi/agent/skills/`, so every project sees them. If any of those names is taken there by anything but a link to this checkout's skill, or exists under `~/.agents/skills/`, it stops with an error and changes nothing. The repo-only skills in `.agents/skills/` are not linked: Pi loads them only in sessions started inside this checkout, after you grant project trust.
- Registers this checkout as a Pi package by its local path. Pi then runs whichever branch and working tree are checked out here; after a `git pull` or branch switch, `/reload` picks up the change.
- Installs the unpinned npm package `pi-web-access`, which supplies the web tools a delegate call uses when it sets `web: true`.
- Copies Pi's `interactive-shell.ts` and `handoff.ts` examples into `~/.pi/agent/extensions/` if absent; an existing copy is never overwritten.
- Runs `rtk init --global --agent pi` if `rtk` is on `PATH`.

For model pools, worker operation, and recovery, see the [delegate guide](../packages/pi-workers/docs/delegate.md).

## Install with Pi

If you already have a Pi setup and want Pi to handle backups and collisions interactively, start Pi in this checkout and paste:

```text
Install the full me-pi rig from this checkout.

Before changing any files or running install commands:
1. Inspect `pi list`, `~/.pi/agent/AGENTS.md`, `~/.pi/agent/skills/`, `~/.agents/skills/`, and `~/.pi/agent/extensions/` for collisions with this checkout (such as `npm:@agmxyz/pi-workers`, `npm:@agmxyz/pi-repoctl`, a `me-pi` Git source, or duplicate rig extensions).
2. Plan a backup of my existing Pi config files (`settings.json`, `AGENTS.md`, `delegate.json`, and any colliding skills or extensions) into a timestamped backup directory (for example `~/.pi/backup-YYYYMMDD-HHMMSS`). Never touch, read, or copy `auth.json`.
3. Show me the exact install plan: the backup directory and files to copy, any `pi remove` or `rm` commands needed to clear collisions, and `./install.sh`; then wait for my confirmation before mutating anything.

After I confirm, create the backup, clear the collisions, run `./install.sh`, and remind me to run `/reload` when finished.
```

## After install

`install.sh` does not log in or install provider packages. Then:

1. Run `/login` in Pi for each provider you use.
2. For the `claude-code` provider (a Claude subscription), run `pi install https://github.com/earendil-works/pi-claude-code`.
3. Optionally create `~/.pi/agent/delegate.json` to choose worker models; without it, workers use the session's model. See [Configure model pools](../packages/pi-workers/docs/delegate.md#configure-model-pools).
4. Verify: run `/reload`, then `/delegate status` resolves the pools, `/guard` reports `guard off` (the command is absent when your settings exclude `extensions/guard.ts`), and the skills list shows `implement-me-pi`, `ticket-readiness`, `test-audit`, and `docs-audit` (plus `pi-live-test` and `delete-comment` when Pi runs inside this checkout).

## Using `/repoctl`

Generic `/repoctl` usage lives in [`@agmxyz/pi-repoctl`](../packages/pi-repoctl/README.md), user-only commands in [Operations reference](../packages/pi-repoctl/docs/reference.md), safety boundaries in [Architecture and safety](../packages/pi-repoctl/docs/architecture.md), and `.pi/repoctl.json` keys and per-repo recipes (`.env` files, dependencies, Git hooks, per-task resources) in [Configuration and setup recipes](../packages/pi-repoctl/docs/configuration.md#setup-recipes).

This repo commits [`.pi/repoctl.json`](../.pi/repoctl.json), which sets the read-only `node_modules` symlink `setup`, a `fastCheck` for every forge-backed `pr` run, and three standing `notes` (treat the linked `node_modules` as read-only and never run `npm ci` or `npm install` through it; never run `npx biome`; update package manifest `files`, `REPOCTL_PARTS`, and forge-ownership boundaries when adding source files). It sets no `check` key: [`AGENTS.md`](../AGENTS.md) remains the source of truth for each task's check. Run `/repoctl trust` in the main checkout after this lands before its `setup` executes:

```json
{
  "setup": "test -L node_modules || ln -s \"$REPOCTL_MAIN_CHECKOUT/node_modules\" node_modules",
  "fastCheck": "npm run lint && npm run comments && npm run typecheck && git --no-pager diff --check HEAD",
  "notes": [
    "Treat the linked `node_modules` as read-only: never run `npm ci` or `npm install` through it; report BLOCKED with any missing dependency.",
    "Never run `npx biome`: use `./node_modules/.bin/biome` or `npm run ...`.",
    "When adding new source files, update package manifest `files`, `test/repoctl-package.test.ts` `REPOCTL_PARTS`, and forge-ownership boundaries."
  ]
}
```

`setup` must be safe to run twice. The committed symlink command assumes `node_modules` is absent or already the intended link; it must not be used where that name is a real directory. Never run `npm ci` or `npm install` in a worktree while its `node_modules` is the link: `npm ci` through the link empties the main checkout's `node_modules` and then replaces the link with a real directory, and `npm install` replaces the link with a real directory.

### Scheduled provider retry wakes (`launchd` / `cron`)

When an executor stops on a provider retry (`FAILED(provider)` with `resumeAfter`, shown in `status` as `provider retry: resume after <time>`), an interactive `/repoctl` session wakes it automatically. To wake due provider retries while no interactive Repoctl session is open (0 MB idle RAM), schedule `scripts/repoctl-quota-tick.ts` with one or more Git repositories or plain-directory workspaces. On each tick it inspects `state`, skips any workspace with a live or unclear Repoctl lease, leaves idle workspaces untouched with zero writes, and for workspaces with due `FAILED(provider)` tasks (`resumeAfter <= now`) claims a short-lived Repoctl lease, runs `reconcile`, starts a new `round` per due task, and always releases the lease in `finally`. Its runs are unguarded, so it leaves a task whose last run was guarded and says so; to resume that one guarded, open `/repoctl` and type `/guard on`.

**macOS (`launchd`)**: save as `~/Library/LaunchAgents/com.agmxyz.repoctl-quota-tick.plist` and load with `launchctl load -w ~/Library/LaunchAgents/com.agmxyz.repoctl-quota-tick.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.agmxyz.repoctl-quota-tick</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/path/to/me-pi/scripts/repoctl-quota-tick.ts</string>
    <string>/path/to/repo-a</string>
    <string>/path/to/plain-workspace</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>StartInterval</key>
  <integer>300</integer>
  <key>StandardOutPath</key>
  <string>/tmp/repoctl-quota-tick.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/repoctl-quota-tick.err</string>
</dict>
</plist>
```

**Linux / POSIX (`cron`)**: add to `crontab -e`:

```cron
PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin
*/5 * * * * node /path/to/me-pi/scripts/repoctl-quota-tick.ts /path/to/repo-a /path/to/plain-workspace >> /tmp/repoctl-quota-tick.log 2>&1
```

## Undo

```sh
rm ~/.pi/agent/AGENTS.md                     # only if it links to this checkout's GLOBAL_AGENTS.md
rm ~/.pi/agent/skills/implement-me-pi ~/.pi/agent/skills/ticket-readiness ~/.pi/agent/skills/test-audit ~/.pi/agent/skills/docs-audit
pi remove /path/to/me-pi                     # this checkout
pi remove npm:pi-web-access                  # unless you use it elsewhere
rm ~/.pi/agent/extensions/interactive-shell.ts ~/.pi/agent/extensions/handoff.ts   # if unedited
rtk init --global --agent pi --uninstall     # only if install.sh set it up and you don't want it
```
