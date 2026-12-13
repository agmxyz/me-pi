# Chief reads a committed `.pi/chief.json`, runs its setup and honours its autoMerge only after the user trusts its hash

Amends [ADR 0006](0006-script-merges-gated-pull-requests.md) and [ADR 0009](0009-chief-lease-and-user-authority.md). On 2026-12-13 we decided that a repo describes itself to Chief in one committed JSON file, `.pi/chief.json`, in place of the hidden local `<repo>.worktrees/.chief/config.json`. Its keys are all optional: `base`, `setup`, `check`, `notes`, `protect`, `autoMerge` and `maxParallel`. Any other key, or a value of the wrong type, is refused by name; a string with a control or format character (`\p{Cc}`, `\p{Cf}`, such as a bidi override or a zero-width character) is refused, so the `setup` the user reads is the one `sh -c` runs. The trust box also escapes every non-ASCII character it shows.

Chief reads the file from a committed tree with `git` (`rev-parse <ref>:.pi/chief.json`, then `cat-file blob`), never from a working tree or a task worktree. Each run of a `pr` task (`launch`, `round` or `answer`) first fetches its base, which overwrites a local ref a run may have moved, and reads `refs/remotes/origin/<base>`; a base ref that names no commit is refused, not read as no config. Everything else (`add`'s default base, `status`, `/chief setup`, and tasks without a `pr` landing) reads the main checkout's `HEAD`. No run reads a task branch's copy.

Committing the file is not consent. A clone's `.pi/chief.json` is whatever its authors wrote, and `setup` runs as a shell command outside `guard` with the chief's environment, while `"autoMerge": true` lets the script merge into a protected base without a per-PR approval. So while the file sets `setup` or `"autoMerge": true`, `launch`, `round` and `answer` refuse until the user trusts the file's exact bytes: the user types `/chief trust` (or `/chief trust <task>` for a `pr` task's base), Pi's process shows the file and its sha256 in a select whose first (Enter) option is "No", and only "Yes" runs the script's `trust --sha256 <hash>` as caller `user`. The script reads the file again and records `config-trusted {sha256}` in `events.jsonl` only when the hash is still the confirmed one. The `chief` tool and the script refuse `trust` from the chief. A file that sets neither key applies with no trust prompt: `base`, `check`, `notes`, `protect` and `maxParallel` change what the chief asks of an executor, never what runs outside one.

A legacy `config.json` refuses every command that reads the config and prints the equivalent `.pi/chief.json` (`setupCommand` as `setup`, `contractNotes` as `notes`). `/chief setup` writes nothing: it reports the committed file and its trust and prints a starter for the user to commit.

## Considered options

- **Keep the hidden local `config.json`.** Rejected: repo facts such as the check command and the default base belong with the repo, reviewed and versioned with it, not in each user's state directory.
- **Read the file from the working tree.** Rejected: an uncommitted edit, or a task branch checked out in the main checkout, would change what Chief runs; the committed tree is what the repo's reviewers saw.
- **Trust the file because it is committed.** Rejected: cloning a repo would then be consent to run its `setup` and to merge on its word.
- **Trust by path or by repo, once.** Rejected: a later commit could change `setup` with no new prompt. A hash pins the exact bytes the user read, and a changed file asks again.
- **Prompt for every key.** Rejected: inert keys only shape the contract and the queue; a prompt for them trains the user to click through the one that matters.
- **Let the chief's tool record trust.** Rejected: the model would then decide what runs outside `guard`; trust stays the user's, as approvals are (ADR 0009).
- **Write the starter file from `/chief setup`.** Rejected: the file is committed by the user through the repo's own review, and Chief does not edit the repo.

## Consequences

- `autoMerge` and `protect` are parsed, validated and trust-gated here; the merge behaviour they drive is decided separately ([#464](https://github.com/agmxyz/me-pi/issues/464)). The authority to merge into a protected base stays the user's per PR until then, as ADR 0006 records.
- Only the most recently trusted sha256 counts: a new `config-trusted` event replaces the trust of every earlier one, and replay folds the log the same way. An executor shares the main checkout's refs, so it could otherwise move `HEAD` back to an older, once-trusted version whose `setup` the user has since replaced; with one trusted hash, that version needs trusting again. The cost is that two versions in use at once, such as a default branch and a spec base with different `setup`, cannot both be trusted: each switch asks again.
- The event log is the trust store, as it is for approvals: a process that can write `events.jsonl` can forge a `config-trusted` line.
- An executor shares the main checkout's refs and can move the branch its `HEAD` names, so for tasks without a `pr` landing a run can change the inert keys (`notes`, `check`, `maxParallel`, `base`) that later runs read. The risk is accepted: an executor that ignores its contract can do more than that already, and `setup` or `autoMerge` changed this way, or brought back from an older version, has a hash other than the one trusted and needs trusting again.
- A `pr` task's config follows its base: a spec branch can carry a `setup` the default branch does not, and needs its own trust. `status` shows an untrusted line for the base config of each active `pr` task, read from its last fetched `origin/<base>`.
- `maxParallel` can only lower the live cap of 4; a value above it is refused.
- A log with a `config-trusted` line cannot be replayed by an earlier pi-chief.
- A user with a legacy `config.json` must commit the printed `.pi/chief.json` and delete the old file before Chief reads anything again.
