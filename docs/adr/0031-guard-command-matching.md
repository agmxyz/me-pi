# Guard pattern-matches bash the way bash runs it, fails toward asking when it cannot tell, and pins every reported bypass as a regression row

Guard is the only rule for local git and rm safety. It is a pattern match, not a parser: `classify` in `packages/pi-workers/extensions/guard.ts` reads bash with regular expressions that follow bash's own word, redirect, heredoc and assignment rules. Where a form is ambiguous it judges every plausible reading and asks if any is risky: a false prompt is accepted, a miss is not. The patterns are in the code and the tables in `test/guard.test.ts` pin them; this records the reasons and limits they cannot show.

## Rules

- Quoted `<>` cannot be told from a redirect, so git arguments are read both ways, as a redirect and as whole words, and each reading is judged on its own; a recursive rm treats its targets as unknown and asks.
- A recursive rm of a plain relative path is allowed without asking when the command plainly stays in its directory, because git holds its committed state.
- `${TMPDIR:?}` only catches an unset TMPDIR, not one the command rebinds first, so a temp path is trusted only when the command cannot rebind it. Privilege wrappers (`sudo`, `doas`, `su`, `runuser`, `pkexec`) may reset the environment, so they count as a rebinding wherever they appear.
- Guard asks before `npm ci`, `npm clean-install`, `npm install`, `npm i` or `npm add` when `node_modules` in the command's directory is a symbolic link, because through such a link `npm ci` empties the target (another checkout's dependencies) and `npm install` replaces the link with a real directory (#297). It also asks when a `cd`, `pushd`, `--prefix` or `-C` leaves that directory unknown.
- A quoted heredoc that opens a `python3` or `node` program is program text, so its body is not scanned as shell, also after plain commands joined by `&&`, `||` or `;` (#296). The body stays scanned when those commands visibly could make the bare name run something else.
- Each bypass reported in a guard PR's review or fix becomes a row in the must-ask regression test in `test/guard.test.ts`, tagged with its issue.

## Consequences

- Unusual but safe commands sometimes prompt; that cost is accepted over missing a destructive one.
- Guard sees bash only: destructive work done by interpreter code or a non-recursive rm passes unasked.
- How a command starts another Pi is not looked at: a Pi started with `ME_PI_GUARD=off` or `--no-extensions` runs without guard, and the command starting it is not asked about.
- A file put on `PATH` as `python3` or `node` is not traced when an earlier command put it there, or this one did without spelling the name (for example by copying a directory that holds it); a heredoc fed to it is still skipped as program text (#296).
- The npm rule reads the file system when the command arrives and covers only those npm forms: not other npm aliases, `env -C`, pnpm, yarn or bun.
- A guard change that reopens a past bypass fails the suite.
