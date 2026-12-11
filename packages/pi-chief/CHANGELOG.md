# Changelog

## [Unreleased]

- Every executor contract, whatever its landing, requires a timeout on each command that can block (tests, installs, servers, network calls) and forbids waiting on a command without a bound.
- A waiting approval stands out in the theme's warning colour: its "requests approval" toast is a warning instead of info, and the widget draws a task row's `approval waiting (ctrl+alt+a)` part and the `you: ...` line (an approval or a task that waits on you) in warning yellow. `ctrl+alt+a` and the approval box are unchanged.
- The chief's wake message reads ``chief: status changed; call the `chief` tool with `status --short`.`` with a semicolon in place of the dash.
- `/chief setup --check` reports the `config.json` path and validity, the forge adapter, the default branch, whether `taskMergeMethod` and `specMergeMethod` are allowed by the forge's merge settings and branch rules or fall back to the built-in defaults, and top-level `.env*` names (never opened), and changes nothing. `/chief setup` asks you to choose both methods from the allowed ones and writes a starter `config.json` only after you confirm, and an existing one only after you confirm the overwrite. The `chief` tool and the script refuse `setup`. `/chief`, or the first `add`, without `config.json` names its path and `/chief setup` once per activation.
- A `Forge` implementation must now provide `name`, the adapter's label in `/chief setup` reports.
- `/reload` keeps the chief lease instead of releasing it: the reloaded extension of the same session and process takes it up again with its `chief` tool, badge and activity, and no takeover confirm. Quit, `/new`, `/resume` and `/fork` still release it.
- A typed `/chief` command refuses to run when a pi-chief `.ts` file changed on disk since load: it names the files and reloads Pi so the command can be typed again on the new code. The approval box refuses to open or resolve on changed code and asks for `/reload`, and a typed `/guard on|off` is not recorded on changed code.
- The chief's 5-second look and each `chief` tool return no longer spawn `git rev-parse` or scan the whole process table: they reuse the places resolved at `/chief` and read only the lease holder's pid with `ps -p`. `cli.ts state` output is unchanged.
- Chief may sync status alone on an external tracker (such as Linear or Jira) through the user's MCP tools, only when the user states the status mapping in `contractNotes` or in their own words; comments, labels, edits, closes and executor tracker writes stay forbidden. See `docs/tracker-sync.md`; no tracker adapter or config key is added.
- The `chief` tool takes and lists only the chief's own commands: `help`, `help <command>` and `<command> --help` show the 17 chief commands in tool-arg syntax with no `--session`/`--generation`, and an extension-internal, user-only or terminal-only command (`state`, `ci`, `claim`, `release`, `guard`, `resolve`, `drop`, `lift`, `cleanup`, `approve`, `attach`) or an unknown one is refused with a one-line redirect before the script runs. Direct `cli.ts help` is unchanged.
- Chief's activation prompt is about half as large: `SKILL.md` keeps the chief's judgment in under 10.5 KB, the spec flow, ticket loop, merge-failure recovery, no-adapter merge and `attach` playbooks move to `docs/spec-flow.md` and `docs/edge-cases.md` (read on demand), and the `/chief` activation message keeps only session facts.
- `gate` and `status` name the merge method `merge` will use for a gated PR (`taskMergeMethod`, or `specMergeMethod` on a spec-head PR), and say when it is the built-in default because `config.json` does not set it. `status` shows both methods whenever a `pr` task is unfinished, including when they equal the defaults.
- The README adds stack-agnostic setup recipes: explicit merge methods, copying a gitignored `.env`, per-worktree or symlinked dependencies, Git hooks across worktrees (with a per-worktree `core.hooksPath /dev/null` opt-out), per-task databases and ports with a matching `teardownCommand`, check and test policy in `contractNotes`, and calling helper scripts through `$CHIEF_MAIN_CHECKOUT`.
- Chief passes `CHIEF_TASK` and `CHIEF_WORKTREE` alongside `CHIEF_MAIN_CHECKOUT` to `setupCommand`, and runs an optional `teardownCommand` from the main checkout on manual and automatic cleanup: after the dirty-tree check, before the attached-checkout ignored-file check, logging to the task's `teardown.log` and keeping the worktree when it fails. Automatic cleanup runs it at most once and then leaves removal to `/chief cleanup`.
- The `chief` tool reads bare `status` as `status --short` and takes `status --full` for the full multi-task view, so the chief's routine status reads stay small; `status --short` no longer carries finished tasks merged without a box past its filter. Typed `/chief status` and the script's own `status` are unchanged.
- Chief delivers, gates and merges merge requests on a gitlab.com `origin` through `glab`: a protected branch (explicit, wildcard or inherited) reads as PR-only, unreadable protection refuses rather than counting as unprotected, the head pipeline is the one required check when the project requires a passing pipeline, and merges are pinned to the gated head. GitLab has no branch update, so a project that requires fast-forward or semi-linear merges refuses `merge` on a behind MR until a round merges the base in. Self-hosted GitLab remotes have no adapter.

## [0.2.0] - 2026-12-07

- Chief suppresses spurious post-acceptance `status changed` wakes when a finished task was already acted on during the chief's turn, and tightens read-only `none` contracts to avoid unnecessary checkout/report verification shell calls.
- Chief simplifies the editor top border label to `chief` (omitting redundant repo name and generation) and removes the redundant `● chief ...` bottom footer status line, and live tool previews strip repo, worktree, and `.chief` state path prefixes from both `path` and `command` arguments and tail-truncate long paths so filenames stay visible in narrow panes.
- Chief adds atomic queued-brief replacement and comprehensive CLI help, quiet type-stripping warnings, reload lease-release notices, bounded executor review instructions, and provider quota cooldowns with structured failure metadata and one wake per due task run.
- Chief works in plain non-Git directories with `none` and `in-place` landings, deterministic content-change detection, state stored outside the directory, and clear refusals for Git-only landings and commands.
- Chief validates briefs at `add` (supporting multi-line Markdown `Goal:`, `Done when:`, `Landing:`, and `Scope:` sections), allows concurrent read-only `--landing none` runs on the same checkout, and tailors `--landing none` contracts to skip unnecessary code-review/test ceremony.
- Chief uses a width-safe single-cell `●` status glyph instead of the `👨‍🍳` ZWJ emoji, omits `you: nothing now` and redundant ungrouped `chief` headings, excludes dropped tasks from `✓ N done`, trims leading `cd <worktree> &&` and worktree path prefixes from live tool previews, and refreshes the status/widget immediately after `chief` tool calls.

## [0.1.0] - 2026-12-04

- Chief can load independently of pi-workers. When guard is loaded alongside
  Chief, approval requests can still show guard's command pre-warnings.
- Chief's judgment skill, user-facing messages, and documentation refer to
  single-task sessions as executors.
- New Chief leases default to unguarded to match `guard`'s opt-in default;
  `/guard on` propagates `ME_PI_GUARD=on` to subsequent executor runs, badges
  guarded runs in `status`, and enables approval-box guard pre-warnings.
