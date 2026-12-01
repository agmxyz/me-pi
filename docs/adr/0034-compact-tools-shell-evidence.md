# compact-tools trusts a shell command's evidence only as far as it reaches: a pass settles a failure only when its exit code speaks for that command, and a command changes nothing only when every program in it is on an allow-list

A row may hide a failure or drop its line only on evidence, and a shell command gives little of it: one exit code, and no word on what it changed.

## Rules

- The shell reports one exit code for the whole command, so a pass settles an earlier failure only when that code covers the command that failed.
- Without `pipefail` a pipe's exit code is its last program's, so a piped pass proves nothing about the programs before it.
- A `cd` in front of a command moves where it ran, so its pass does not settle a failure of the same command run elsewhere.
- `changesNothing` fails closed: a program the allow-list does not name counts as one that changed something.

## Consequences

- Some real passes do not settle a failure, and harmless but unlisted commands keep their line.
