# compact-tools trusts a shell command's evidence only as far as it reaches: a pass settles a failure only when its exit code speaks for that command, and a command changes nothing only when every program in it is on an allow-list

The shell reports one exit code: a pipe reports the last program's, a sequence the last statement's. compact-tools therefore only lets a pass settle a failure, or show `✓`, when the exit code covers the command that failed, and compares commands by what ran rather than by their plumbing. Likewise a row may drop its line only when its call is known to change nothing, so `changesNothing` fails closed: a command is harmless only if each part is a listed read/wait/report program or check (`CHANGES_NOTHING`), and any program the list does not name counts as one that changed something.

## Rules

### Exit codes and settling failures

- Commands are compared by `sameCommand`: without leading shell options, without a trailing `2>&1` or `| tail`/`| head` output cap, and without a runner in front (`RUNNER`: `uv run`, `npx`, `poetry run`, `bundle exec`), since with or without it the same check ran. A leading `cd <dir>` says where it ran, not what it did (`CD_PREFIX`).
- A pass proves itself and each part of a plain `&&` chain, since the chain stops at the first failure (`proved`). With `;`, `||`, a pipe, `&` or a substitution a part may have failed unseen, and after `cd`, `pushd`, `source`, `.`, `export` or `git checkout`/`switch`/`stash` the parts ran in another place or state (`MOVES`).
- Quoted text and `2>&1` hold no operator; `bareCommand` masks them keeping their length so parts can be cut from the original command.
- A piped command passes whatever its first program did unless `pipefail` is set (`provesPass`); such calls are kept in `Run.unproven` and do not settle failures.
- A sequence split by `;` or newline only proves its last statement: the row glyph is `?`, not `✓` (`sequence`, `Summary.unproven`). A leading `cd` and `set` are not statements of their own, and once `set -e`/`set -o errexit` has run the shell stops at the first failure.
- A failed lookup that only found nothing (a `read` of a missing file, or a lone `rg`/`grep`/`git grep` with exit 1 and no output) is not an open failure; in a sequence or chain the exit code may be another program's, so only a single search qualifies (`lookedUpNothing`).

### Changes-nothing allow-list

- `CHANGES_NOTHING` lists programs that read, wait or report, and checks (test runs, linters, type checks); none leaves a change behind. Options that make them write (`-o`, `--update`, `--write`, `--fix`, `-X` on `gh api`, …) exclude them.
- `git fetch` only moves remote-tracking branches unless an option or refspec makes it do more.
- `git -C <dir>` is normalised to `git`: where it runs does not decide whether it changes anything.
- `awk` programs sit in quotes, so writes or commands in them are looked for in the command as typed (`PROGRAM_CHANGES`).
- The only `sed` use counted harmless is printing lines by number or pattern (`sed -n '3,9p'`); any other script, or an option after it (`-i`, a second `-e`), keeps the line (`SED_PRINTS`).
- Scratch work under the temp directory (redirect, `tee`, `mkdir`) counts as changing nothing unless it lands in a directory the work is done in; a path with `..` or a variable, or a `tee`/`mkdir` with several paths, is not trusted (`SCRATCH`). `inTemp` adds a trailing `/` and maps `/private/tmp` to `/tmp` to compare containment.

### Parsing the command

- A here-document is text for the program before it, not a command; interpreter scripts (here-doc or `-c`/`-e`) are scanned with `SCRIPT_CHANGES`.
- Nothing runs inside single quotes; `$(...)` and backticks run commands of their own and are checked recursively; double quotes are then text. Process substitution is not looked into, so such a command keeps its line.
- A lone `&` splits the command: each side is a command of its own.

## Consequences

- Some genuine passes do not settle a failure and some rows show `?`.
- Harmless but unlisted commands keep their line.
