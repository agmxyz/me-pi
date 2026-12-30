# Configuration, trust, merge authority, and setup recipes

This guide covers `.pi/repoctl.json`, how Repoctl reads and trusts it, how `merge` chooses merge methods and enforces merge authority, and per-repo setup recipes. For the overview, see [`README.md`](../README.md).

## `.pi/repoctl.json`

Commit `.pi/repoctl.json` to the repository to describe it to Repoctl. Every key is optional:

```json
{
  "base": "main",
  "setup": "test -f .env || cp \"$REPOCTL_MAIN_CHECKOUT/.env\" .env",
  "check": "npm run check",
  "fastCheck": "npm run typecheck",
  "notes": ["Follow docs/coding-standards.md."],
  "protect": ["migrations/**"],
  "autoMerge": false,
  "maxParallel": 4
}
```

- `base`: the default base of a `pr` task when `add` has no `--base`; without it, the remote's default branch.
- `setup`: shell command run in each new worktree with `REPOCTL_MAIN_CHECKOUT`, `REPOCTL_TASK` (the task ID), and `REPOCTL_WORKTREE` (the worktree path) set. Runs with Repoctl's environment outside `guard` and must be idempotent. Needs [Trust](#trust).
- `check`: the repo's check command, the fallback local check when `fastCheck` does not apply. Contracts that require a local check name it as the check the executor runs alone and quotes.
- `fastCheck`: a faster local check command for every `pr` run (run 1 and follow-ups) when the remote has a forge adapter. On those runs the contract names it as the local check the executor runs alone, with focused tests for its changes, and quotes; exact-head green CI verified by `gate` is the full check, and the full suite is not rerun locally unless the change touches shared config/infra or CI fails. `branch` landings, no-adapter remotes, and configs without it fall back to `check` (or the repo's check) when a local check is required. Needs no trust of its own.
- `notes`: list of one-line rules appended to every executor contract. Applies with `guard` off too and grants no approval. A status mapping here opts into repoctl-only external tracker status sync ([`docs/tracker-sync.md`](tracker-sync.md)).
- `protect`: list of glob patterns (`*` within a path segment, `**` across segments, `?` one character), matched against repo-relative paths with no leading `/`. A pattern starting with `/` or `./` or ending with `/` is refused, and so is a bare name that is a directory of the base's tree unless `<name>/**` is listed too: write `migrations/**` (keep `migrations` beside it only when it also names a base). A base whose name matches is a protected base, and a PR that changes a path matching one (old or new name) needs your approval, whatever its base. `.pi/repoctl.json` is always protected.
- `autoMerge`: `true` or `false`. `true` lets `merge` take a gated green PR into a protected base without your approval, as merge when green does; it needs [Trust](#trust), and a `protect` path or a hold still blocks it.
- `maxParallel`: whole number from 1 to 4; at most this many tasks launch or run at once (4 without it).

Repoctl reads the file from the committed tree with `git`, never from a working tree or a task worktree: each run, `merge` or `trust <task>` of a `pr` task fetches its base and reads `origin/<base>:.pi/repoctl.json`; everything else reads the main checkout's `HEAD`, and `status` also reads the last fetched base of each active `pr` task. An uncommitted edit is not read. Any other key or a value of the wrong type is refused, naming the key. A plain directory has no `.pi/repoctl.json` and runs with none of these keys.

The caps are fixed: at most 4 tasks run at once (fewer with `maxParallel`), 3 red-CI fixes per `pr` run, and 3 grounded answers from Repoctl per task before it escalates.

## Trust

Committing `.pi/repoctl.json` is not consent to run its shell command or to merge on its word, as a clone's file is whatever its authors wrote. While the file sets `setup` or `"autoMerge": true`, `launch`, `round` and `answer` refuse until you type `/repoctl trust` (or `/repoctl trust <task>` for a `pr` task, whose config is read from its base) and choose "Yes" for that file's sha256, which records a `config-trusted` event in `events.jsonl`.

Any change to the file changes its hash and needs trusting again. Only the most recently trusted hash counts: trusting a new version revokes the old one, so a file brought back to an older version (an executor can move `HEAD` in the main checkout) needs trusting again, and a default branch and a spec base with different `setup` ask again on each switch. A file that sets neither `setup` nor `"autoMerge": true` needs no trust, with or without `fastCheck`.

Strings may hold no control or format characters (bidi overrides, zero-width characters), and the trust box escapes every non-ASCII character, so what you read is what runs. `status` shows an untrusted file at `HEAD` and at the last fetched base of each active `pr` task. The event log is the trust store: a process that can write `events.jsonl` can forge trust, as it can an approval.

## Merge methods

Merge methods come from the forge: `merge` takes the methods the forge allows for the base (GitHub: the repository's `allow_merge_commit`, `allow_squash_merge` and `allow_rebase_merge`, narrowed by a rule that requires linear history; GitLab: the project's `merge_method` and `squash_option`) and picks `squash`, then `merge`, then `rebase` for a task PR, and `merge`, then `squash`, then `rebase` for a spec PR (one whose head is another task's base). `gate` and `status` name the method `merge` would use now, with the allowed methods it was chosen from; `merge` decides it again when it runs. When the forge's methods or the base's branch rules cannot be read, or the forge allows none, the method is unknown and `merge` refuses.

## Merge authority

`merge <task>` decides at merge time, from the forge and the `.pi/repoctl.json` committed on the PR's base (fetched first), whether it needs your approval:

- A **protected base** is the default branch, a PR-only branch, a base whose rules cannot be read, or a base matching `protect`. It merges on your approval of the gated commit, on merge when green in force, or when the base's `.pi/repoctl.json` sets `"autoMerge": true` and that exact file is trusted.
- Any other base is **unprotected**: a gated green PR merges when the repoctl calls `merge`, without asking you.
- On any base, only your approval of the gated commit merges a PR when the base's `.pi/repoctl.json` cannot be read (its `protect` list is unknown), when the PR's changed paths match `protect` or include `.pi/repoctl.json`, when they cannot be read at the gated commit, or while the task is held. `hold` works on any `pr` task and voids merge when green; merge when green never lifts it, and `request --merge-when-green` refuses a held task. The hold stays: an approval pinned to an earlier commit no longer merges after the head moves, and the repoctl can hold again to revoke your approval.

On a refusal, `merge` and `status` name the reason (`merge refused: ...`) and route to `request <task> --merge`, whose box you approve.

## Setup recipes

These recipes work on any stack and forge. Combine the ones a repo needs into one `.pi/repoctl.json`; each command is a single shell string, so join the steps of several recipes with `&&`. `setup` runs in the new worktree. Repoctl refuses a setup that leaves the worktree dirty or moves its branch or commit, so everything setup creates must be ignored by Git.

### Gitignored `.env` files

Copy secrets from the main checkout, and tell executors not to touch them:

```json
{
  "setup": "test -f .env || cp \"$REPOCTL_MAIN_CHECKOUT/.env\" .env",
  "notes": ["Never read, print, or edit .env* files."]
}
```

- `.env` must be in `.gitignore`; otherwise the copy is an untracked file and setup fails on a dirty worktree.
- The `notes` line is instruction-only: `guard` does not block `.env` reads or writes, and Repoctl is not a sandbox. Do not copy in a secret an executor must not be able to read.

### Dependencies

Install per worktree when installs are fast or the tool writes into the dependency directory:

```json
{ "setup": "uv sync --frozen" }
```

```json
{ "setup": "poetry install --no-root" }
```

```json
{ "setup": "pnpm install --frozen-lockfile" }
```

```json
{ "setup": "cargo fetch --locked" }
```

```json
{ "setup": "test -d node_modules || npm ci" }
```

Or share the main checkout's npm dependencies read-only through a symlink when the main checkout has `node_modules`:

```json
{
  "setup": "test -L node_modules || ln -s \"$REPOCTL_MAIN_CHECKOUT/node_modules\" node_modules",
  "notes": ["Treat a linked node_modules as read-only: never run npm ci or npm install in this worktree. Report BLOCKED with any missing dependency."]
}
```

- `/repoctl setup` detects Node (`package-lock.json`, `pnpm-lock.yaml`, `package.json`), Python (`uv.lock`, `poetry.lock`), and Rust (`Cargo.toml`) manifests at the repo root and proposes these recipes: private installs for `pnpm`, `uv`, `poetry`, and—when `Cargo.lock` is committed at `HEAD`—`cargo fetch --locked`; `test -d node_modules || npm ci` for npm without an existing `node_modules`; and the read-only symlink with its read-only `notes` rule for npm when `node_modules` exists. `cargo fetch --locked` fills Cargo's shared cache without writing build output or `Cargo.lock` into the worktree, so it requires a committed `Cargo.lock`. With only `Cargo.toml` or with an uncommitted `Cargo.lock`, `/repoctl setup` proposes no cargo recipe and explains why: `cargo fetch` would write `Cargo.lock` into a fresh worktree, dirtying it unless ignored; commit `Cargo.lock` to get the recipe.
- Ignore the link with a pattern without a trailing slash (`node_modules`, not `node_modules/`): a slash pattern matches only directories, so the link shows as untracked and setup fails. `/repoctl setup` warns when a trailing-slash `.gitignore` rule conflicts with a proposed symlink recipe.
- An install through the link writes into the main checkout's dependencies, and `npm ci` empties them; use the link only where the `notes` rule holds.

### Git hooks

Linked worktrees run the main checkout's `.git/hooks/` (or an absolute `core.hooksPath`) without any setup. A relative `core.hooksPath` resolves inside each worktree, so a generated, ignored hooks directory (such as husky's `.husky/_`) is missing there and hooks do not run. Install hooks once in the main checkout, and keep hook installers out of worktrees:

```json
{ "notes": ["Never run pre-commit install or another hook installer: hooks are installed in the main checkout."] }
```

In a worktree, `pre-commit install` overwrites the main checkout's shared `.git/hooks/pre-commit`, or exits 1 when `core.hooksPath` is set.

To turn hooks off in Repoctl's worktrees while the main checkout keeps them, enable per-worktree config once in the main checkout:

```sh
git config extensions.worktreeConfig true
```

Then set the path per worktree in `setup`:

```json
{ "setup": "git config --worktree core.hooksPath /dev/null" }
```

If the main `.git/config` sets `core.worktree` or `core.bare`, move them to the main checkout's `config.worktree` first (see `git help worktree`). Without `extensions.worktreeConfig`, `git config --worktree` exits 128 in a repo with linked worktrees and setup fails. The setting is written to that worktree's `config.worktree` under the main `.git` directory, so it leaves the worktree clean and goes away with it.

### Per-task resources

Derive per-task names and ports from `REPOCTL_TASK`. Task IDs may start with a digit and contain hyphens, so prefix and sanitize them before using them as SQL identifiers or hostnames. This Postgres example writes the task's database into the copied `.env`; drop it yourself once the task is done:

```json
{
  "setup": "db=test_$(printf '%s' \"$REPOCTL_TASK\" | tr -c 'a-z0-9' '_'); cp \"$REPOCTL_MAIN_CHECKOUT/.env\" .env && printf 'DATABASE_URL=postgres:///%s\\nPORT=%s\\n' \"$db\" $((20000 + $(printf '%s' \"$REPOCTL_TASK\" | cksum | cut -d' ' -f1) % 1000 * 10)) >> .env && { psql -lqt | cut -d'|' -f1 | grep -qw \"$db\" || createdb \"$db\"; }"
}
```

- For task `417-setup-recipes` the database is `test_417_setup_recipes` and the ports start at a block of ten derived from the ID; two IDs may share a block, so check that a port is free before binding when that matters.
- Setup may run again on a retried launch, so create only what is missing. While processes of an interrupted setup are found, the retry is refused; one that left setup's process group is found only while its parent lives.
- Postgres truncates identifiers past 63 bytes; keep task IDs short or cut the name (`| cut -c1-58`) so a rerun finds the database it made.

### Check command, test policy, and standing rules

- Put the repo's check in `check` and its test policy in `notes`, one rule per line, so every executor contract carries them:

  ```json
  { "check": "make check", "notes": ["Run tests with `pytest -x`; never skip or weaken a test to pass."] }
  ```

- Add `fastCheck` beside `check` for a faster local command plus focused tests on every forge-backed `pr` run while exact-head green CI verified by `gate` remains the full check; `check` stays the fallback for `branch`, no-adapter, and unconfigured repos.

- Choose the branch a task starts from and merges into with `add <task> --base <branch>`; without it, a `pr` task uses `base`, or else the remote's default branch.
- Keep standing rules that are not one-liners for every executor (decisions, preferences, why a task was split) as files in Repoctl's notes area (the `/repoctl` activation message names its path as the one exempt from the `edit` and `write` block), and have the repoctl copy what applies into each brief.

### Trusted script paths

`setup` runs outside `guard` with Repoctl's environment. Move a long recipe into a script in the main checkout and call it by absolute path, never by a path relative to the worktree: a relative path runs whatever the task branch contains. Trust does not cover the script's contents: commit it and list its repo-relative path (`scripts/repoctl-setup.sh`) in `protect`, so a PR that changes it needs your approval.

```json
{ "setup": "sh \"$REPOCTL_MAIN_CHECKOUT/scripts/repoctl-setup.sh\"" }
```
