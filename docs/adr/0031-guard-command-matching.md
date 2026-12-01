# Guard pattern-matches bash the way bash runs it, fails toward asking when it cannot tell, and pins every reported bypass as a regression row

Guard is the only rule for local git and rm safety. It is a pattern match, not a parser: `classify` in `packages/pi-workers/extensions/guard.ts` reads bash with regular expressions that model bash's own word, redirect, heredoc and assignment rules, and where a form is ambiguous it judges every plausible reading and asks if any is risky. A false prompt is fine; a miss is not. It sees bash only, so it misses commands it cannot read, such as interpreter code or a non-recursive rm. Its coverage is held by a regression corpus in `test/guard.test.ts`, whose rows come from bypasses reported in guard PR reviews and fixes.

## Rules

### Scope and limits

- Guard is the safety net for irreversible bash commands: force push, main push, history rewrites, resets, discards, recursive rm.
- This is the only rule for local git and rm safety.
- It is a pattern match, not a parser: it sees bash only.
- It misses commands it cannot read: interpreter code, a non-recursive rm.
- `npmInstallRisk` asks before `npm ci`, `npm clean-install`, `npm install`, `npm i` or `npm add` when `node_modules` in the session's directory, or in the directory of a leading `cd <dir> &&`, is a symbolic link, because through such a link `npm ci` empties the target (another checkout's dependencies) and `npm install` replaces the link with a real directory (#297); any other `cd`/`pushd` before the install, or `--prefix`/`-C` in its arguments, makes the directory unknown and asks. It reads the file system when the command arrives, and covers only those npm forms: not other npm aliases, `env -C`, pnpm, yarn or bun.
- How a command starts another Pi is not looked at: one started with `ME_PI_GUARD=off`, like one started with `--no-extensions`, has no guard, and neither command is asked about.

### Session behaviour

- With a UI guard asks for confirmation; without one (print mode), or in an unattended session (`ME_PI_UNATTENDED=1`), it blocks.
- `/guard on|off` toggles it for the current session, except that an unattended session refuses `off`.
- A session starts on, unless whoever launched it set `ME_PI_GUARD=off`: it then starts off and blocks nothing, unattended or not, until `/guard on` (after which an unattended session cannot turn it off again). A delegate worker always starts on.
- Other extensions read the session's state from guard: `GUARD_QUERY_EVENT` asks for it, and `GUARD_STATE_EVENT` says it after every `/guard on|off`.

### Command positions and arguments

- `AT_COMMAND`: a command position is the start of a line or command, after `;`, `&`, `|`, `(`, `{`, a backtick, `$(`, a shell keyword (`then`, `do`, `else`), a wrapper with its options (`env -i`, `xargs -0`, `sudo`, `nohup`, `time`, `exec`, `rtk [proxy]`, `command`), `eval`, `find -exec`, or a shell's `-c`, plus optional `NAME=value`/`NAME+=value` prefixes and a directory path; this keeps mentions such as `grep 'git push'` from matching.
- `ARGS` steps over redirects containing `&` or `|` (`2>&1`, `>&2`, `&>`, `&>>`, `>|`) so later words are read (later rm words are still targets), and stops at `;`, `&&`, `||`, `|`, `|&`, a lone `&`, and newline.
- `GIT_COMMAND`/`RM_COMMAND` use lookaheads so a command nested in another one's arguments is found.
- `MESSAGE_ARG`: a quoted commit message is text unless it runs a command (`$(` or a backtick in double quotes).
- Command substitution and nested commands inside a message argument still run and are classified.

### Redirects

- `REDIRECT` is read before quotes are dropped (a quoted `">"` is an argument); `REDIRECT_OPERATOR` takes the next word as its file, while `2>&1`, `>&2` and `>file` carry their own operand.
- `gitReadings` drops redirects (a redirect is not a remote or refspec: `git push origin 2>&1` pushes the current branch, #93) and keeps the part before a glued redirect; with quotes or escapes, the whole words are a second reading and callers take the riskiest.
- A redirect glued to an option or refspec keeps the part before it (`main&>/dev/null` is `main`; `--force&>x` is `--force`; `rm -rf&>x` still gets `-rf`; `rm -rf /tmp/&>/dev/null` gets the root `/tmp/`).
- Quoted `<>` cannot be told from a redirect, so quoted words are also read whole; each reading is judged on its own, and the whole-word reading never hides a current-branch push.
- bash ends a glued redirect at its word: `git push origin&>x "y"` pushes branch `y`, not main.

### Recursive rm

- A recursive rm asks unless every target is a plain relative path, a build directory, or a temp entry.
- `DISPOSABLE`: build directories and named temp entries may be removed recursively without asking; never a temp root or a glob in it (`/tmp/*`), and never bare `$TMPDIR/…`, which becomes `/…` when TMPDIR is unset. `/tmp/x/*` is fine; `/tmp/x*` is not.
- `RELATIVE`: a plain relative path (no hidden or `..` segment, glob, expansion, `~`, or absolute path) may be removed (`rm -rf` included) because git holds its committed state, only when the command is plain by the TMPDIR rule and has no directory change, other host or session, or hidden targets (`cd`, `env -C`, `find -execdir`, `ssh`, `tmux`, `xargs`).
- `rmArgs`: a word with a glued redirect yields both the part before it and the whole word, so a redirect can neither hide a temp root nor make a word disposable; an option with a glued redirect (`-rf&>log`) counts as recursive with no trusted targets; targets are undefined when a word holds `<>&|` in arguments with quotes or escapes; an odd quote count means the match ended early inside a quote; a `-` word with a path is a target (after `--`, or for BSD rm after the first target).

### TMPDIR rebinding

- `tmpdirMayChange`: `${TMPDIR:?}` is trusted only if the command cannot rebind TMPDIR first; outside those expansions the command must be plain characters, never spell `TMP` or `DIR` once quotes are dropped, and call nothing that changes the environment or writes a variable, including `.` at a command start unless a path continues it.
- `${TMPDIR:?}` only catches an unset TMPDIR, not one the command rebinds first; any rebinding (assignment, export, declare, read, printf -v, sourcing, `env`, `sudo`) makes the temp path untrusted.
- A quote-split prefix (`TMP""DIR=/ rm`) is a failing command, not an assignment, but builtins such as `export` and `declare` still take it as an assignment.
- Privilege wrappers (`doas`, `su`, `runuser`, `pkexec`, `sudo`) may reset the environment, so they rebind TMPDIR wherever they appear in the command.
- `.` followed by a redirect still sources a file.

### Push targets

- `CD`: after `cd`/`pushd`, a bare push may target another repository's branch.
- A bare push from another directory (`cd ../other && git push`, `git -C ../other push`) targets an unknown branch and asks.
- The branch is read before the command runs, so a checkout or switch before a push makes the target unknown.
- `PUSH_VALUE_OPTIONS` take a separate value word so it is not mistaken for the remote or a refspec; with `--repo`, every positional word is a refspec.
- `pushRisk`: a refspec's destination is after `:`; with no refspec (or `HEAD`) the current branch is pushed, which is unknown after a directory change.

### History rewrites and git forms that run a command

- Plain history rewrites only block in delegate workers; ones that run a command (`rebase -x`, an editor override, a `filter-branch` command filter or `--setup`) ask in every session (see `classify`).
- Git options and env that run a command (`-c alias.x=…`, `--upload-pack`, `submodule foreach`, `GIT_SSH_COMMAND`, `GIT_PAGER`, `git config core.pager …`) ask in both modes; routine forms of the same commands stay quiet in both.
- With `historyRewrites: false`, a resumed rebase (`--continue`, `--abort`) without an editor override runs nothing new and is allowed.
- `git filter-repo` always asks, even with `historyRewrites: false`, because it expires every reflog and prunes by default.
- `EDITOR_OVERRIDE` is matched anywhere because `GIT_COMMAND` does not capture env prefixes; `EDITOR_ENV` is case-sensitive so a `core.editor` key or `editor=` text does not match, while `-c core.editor=…` and `git config core.editor …` count as config writes.
- `COMMAND_FILTER`: `filter-branch` filters and `--setup` run a command; `--subdirectory-filter` does not.
- `REBASE_EXEC` matches `--exec` and the prefixes git accepts, `-x`, glued `-xcmd`, or a short cluster holding x; a cluster where x is another option's value matches too, failing closed.
- `EXEC_ENV`: `GIT_CONFIG_*` can set any key, `GIT_TEMPLATE_DIR` installs hooks, and `LESSOPEN`/`LESSCLOSE` run through the default `less` pager; `GIT_CONFIG_NOSYSTEM` does not match.
- `PAGER_ENV`/`PAGER_KEY`: a pager runs its value except `cat` or empty; `+=` appends to an unknown value.
- `EXEC_PATH`: `--exec-path` with a value runs git's commands from there; alone it prints the path.
- `hasLong`: any prefix git accepts counts; a prefix git finds ambiguous fails closed.
- `gitRunsCommand`: a short cluster holding the letter matches even where it is another option's value, failing closed; `-u` is `--upload-pack` only on clone (`fetch -u` is `--update-head-ok`); `clone --template` asks because a template directory's hooks run during the clone.

### Git config

- `CONFIG_ENV`: `--config-env` reads any config value from the environment.
- `SAFE_CONFIG_KEYS` lists keys that never run a command; `*` is one section or subkey segment.
- `CLONE_CONFIG_OPTION` accepts `-c` glued or in a short cluster and `--config` or a prefix of it; a cluster where c is another option's value fails closed.
- `configOptionRisk`: a config key without `=` is set to true.
- `configLeavesValues`: after the key, a word is part of the value (`alias.x '!cmd -l'`).
- `configWriteRisk`: reads, removals and a key alone are quiet; value words are rejoined with single spaces so only a plain `cat` counts; `rename-section` asks because it can move any keys into place.

### Heredocs

- `TEXT_HEREDOC`: a heredoc read by `cat` or `git` is text; a heredoc fed to a shell is still scanned.
- `SCRIPT_OPENER`/`withoutScriptHeredoc`: only a `python3`/`node` heredoc that opens on the first line has its body dropped, alone, after `cd <dir> &&`, or as a bare `python3`/`node` after plain-word commands joined by `&&`, `||` or `;`; those commands stay scanned, and `PREFIX_MAY_REBIND_SCRIPT` keeps the body scanned when they visibly could make the bare name run something else (they name it, rebind or set names, open a compound command, or pass a backup option that builds a file name); a file put on `PATH` under that name is not traced, here or by an earlier command, since it sits in no quote or other heredoc and its output goes to no pipe, file or substitution; the body ends where bash ends it, and a carriage return or unterminated body fails closed.
- A quoted heredoc that opens a python/node program is program text: shell words in its strings are not commands; an unquoted or escaped-delimiter heredoc stays scanned.
- Only an opening program heredoc counts: not one inside quotes or another heredoc, piped on to a shell, or written to a file that is later run.
- A heredoc body ends where bash ends it (exact delimiter line), and the rest of the command must not run the output or the written file.

### Regression corpus

- Each row in the must-ask regression test in `test/guard.test.ts` was a bypass reported in a guard PR's review or fix; a guard change adds each new bypass as a row tagged with its source issue.
- The #95 rows come from that draft PR's review corpus and review rounds.
- Rows are checked with both `historyRewrites: false` and `historyRewrites: true`.

## Consequences

- Unusual but safe commands sometimes prompt; that cost is accepted over missing a destructive one.
- Guard asks for some commands bash would run harmlessly; it does not allow a command whose risky reading it can see.
- Destructive work done by interpreter code or a non-recursive rm passes guard unasked.
- A Pi started by a command with `ME_PI_GUARD=off` or `--no-extensions` runs without guard, and the command starting it is not asked about.
- A guard change that reopens a past bypass fails the suite.
