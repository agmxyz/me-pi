# Worker path fences judge paths by where they really point, refuse forms they could resolve differently from Pi, and yield to a wrap-up budget checked first

Delegated workers must not read secrets or write outside their output directory, and must stop once their wrap-up budget is spent. `delegate-fence` blocks worker reads of secret paths and confines `write`/`edit` to the worker's own output directory. Both checks resolve symlinks, including dangling links, fail closed on paths they cannot resolve, and refuse path forms they might resolve differently from Pi. The budget check takes precedence over every other block.

## Rules

### Path resolution

- `realpathOr` resolves symlinks (macOS `/tmp` is `/private/tmp`) and returns the path as given when it does not exist; the tool then reports the missing path.
- `resolvedForms`: when the path cannot be resolved (a dangling link), each hop of the readlink chain is checked, so a link to a missing secret path is still caught.
- `realTarget` returns undefined when an existing entry cannot be resolved, such as a dangling symlink that a write would follow.

### Secret paths

- `SECRET_PATHS` holds both the home path and its resolved form, lowercased, because macOS and Windows filesystems ignore case.
- `SECRET_NAMES` matches credential files by name anywhere; `NOT_SECRET` exempts public keys and example files.
- `secretPathIn` blocks a symlink by where it points, even when the target does not exist (a dangling link to `~/.ssh/...` is still blocked).

### Output-directory writes

- `writeTarget` / `writeBlockedIn`: `~` and `file:` paths are refused rather than expanded, so no check resolves them differently from Pi; a path through a link that leads nowhere is refused as unresolved.
- `writeBlockedIn` refuses a dangling symlink inside the output directory, because the write would follow it out.
- A suggested in-directory path through a symlink that leaves the directory is still blocked when the worker follows it.
- `relativeHint`: tasks often name a relative path, which Pi resolves against the project, so the block message says where it went and where to write instead.
- The output directory is created with `mkdtempSync`, mode 0700.

### Budget precedence

- The budget check runs before the secret and write checks: an over-budget call to a secret path gets the budget reason.
- A worker may ignore three budget blocks; the fourth also terminates the run.
- Past the budget, an output worker may still write into its output directory, but each allowed write counts toward the same allowance, so later calls terminate sooner; once the allowance is gone an in-directory write is blocked and terminates too.

## Consequences

- A write that cannot be proven inside the output directory is blocked.
- A worker that keeps calling tools after the budget is spent is ended rather than allowed to run on.
