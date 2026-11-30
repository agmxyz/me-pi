# Batch cleanup deletes only the run's own scratch and live directories, built from the real run path, and hands everything else to the user

`cleanup` frees a run's resources without ever deleting something it does not own. It removes only `scratch/` and `live/` under the real run directory, and only once every coordinator has quit. It never follows a symlink. It lists remote branches, scratch paths a report names, and a behind base for the user without touching them. It clears only its own run's current pointer.

**2026-11-30:** The `batch-chief` skill this record describes was retired by #231; its helper and tests are gone, and the record stays as history.

## Rules

- `DISPOSABLE` (`scratch`, `live`) are the only directories `cleanup` removes, once every coordinator has quit. Nothing else is ever removed.
- `realRunDir` builds the deletion roots from the real run directory alone, never from report, event or command-line text. It refuses unless the run directory is a real directory directly inside the real batch directory.
- `isLink` uses `lstat` because `existsSync` follows links and misses a dangling one.
- `removeBelow` reads each entry with `lstat`, so a symlink is unlinked as a file and never followed. Containment is checked again right before each removal.
- `liveStart` puts a clone (not a worktree) of the main checkout at the gated SHA in `<run dir>/live/<n>/`, so no other checkout's lock holds it up. An existing clean clone is fetched and reused, and nothing is deleted.
- When a live check is still owed, `live/` stays because the owed check runs from its clone; `scratch/` goes once the coordinators are gone.
- `removeDisposable` reports an entry it could not read as left, rather than losing the outcome, because the coordinators are already gone.
- `scratchPathsLeft` reads a report's `## Scratch paths left` entries as written, never resolving them. Those entries, the remote branches of merged rows, and a behind base (`handOver`) are listed for the user, never removed, and are no reason to keep the run: the helper does not own them.
- An older-version run's `scratch` and `live` are listed for the same reason: that run's contract never gave them to the helper.
- `handOver`: `git merge-base --is-ancestor` exiting 1 means origin's head is not in HEAD. "not a valid commit" means origin has a commit this checkout never fetched. Both count as behind.
- `cleanup` clears the current pointer only if it still names this run. A preflight since cleanup began may have made another run current, and that pointer belongs to that run.
- Tests match effects by row id but leave out the random temp root, because it can contain `t5` and would let #6's calls in (#170).
- A test makes the current pointer a directory so that unlink refuses it whoever runs the test.

## Consequences

- A run with an unconfirmed coordinator or a failed resource check keeps `scratch` and `live` and stays open.
