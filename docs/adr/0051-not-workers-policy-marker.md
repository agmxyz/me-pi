# `(not workers)` is the preferred `GLOBAL_AGENTS.md` policy marker, with `(coordinator only)` kept as a compatibility alias until the next breaking release

On 2026-12-06 we made `(not workers)` the preferred marker for a `## ` section of `GLOBAL_AGENTS.md` that stays out of read-only `@agmxyz/pi-workers` workers, kept `(coordinator only)` as a non-breaking alias, and merged `GLOBAL_AGENTS.md`'s `## Approval (coordinator only)` and `## Remote approval (coordinator only)` into one `## Approval (not workers)` section. `GLOSSARY.md` retired `Coordinator` for Chief → Executor → Worker, and the filter's meaning is "excluded from read-only workers", not coordinator policy.

## Rules

- **`(not workers)` is the preferred marker, matched by containment.** `packages/pi-workers/extensions/delegate-worker.ts` strips every `## ` section whose heading contains `(not workers)`; any text may surround the parenthesised marker in the heading.
- **`(coordinator only)` keeps stripping a section, until the next breaking release.** It is a compatibility path for `@agmxyz/pi-workers` `0.3.0` installs, and `packages/pi-workers/docs/delegate.md` states that removal condition.
- **One approval section, with unchanged bullets.** `GLOBAL_AGENTS.md` carries a single `## Approval (not workers)` section, merging the former `## Approval (coordinator only)` and `## Remote approval (coordinator only)`. Every bullet's words are unchanged: the denied-action bullet first, the three remote-approval bullets next, and `After a failed worker run, another model or provider needs my consent.` last.
- **This supersedes ADR 0049's marker sequencing.** The [ADR 0049](0049-executor-terminology-and-non-breaking-workers.md) consequence that `GLOBAL_AGENTS.md`'s `(coordinator only)` markers retain `coordinator` until a deliberate breaking release and routing-eval run no longer holds. Its Chief → Executor → Worker vocabulary decision stays in force, and 0049 is left as the dated record.

## Considered options

- **Keep `(coordinator only)` as the only marker.** Rejected: it reads as coordinator policy, while the filter is "excluded from read-only workers", and `Coordinator` is retired in the glossary.
- **Renaming to `(not workers)` with no alias.** Rejected: breaks existing `@agmxyz/pi-workers` `0.3.0` installs, whose `GLOBAL_AGENTS.md` still marks sections `(coordinator only)`, and needs a breaking release to land.
- **Matching both markers with one alternation regex.** Not taken: two `policySection` patterns (`NOT_WORKERS` and `LEGACY_COORDINATOR_ONLY`) keep the helper meaning one literal marker and name the compatibility path, with the same behaviour for a caller.

## Consequences

- The routing evals are paid and were not run in this change; they are run by hand before merge. This ADR does not claim they passed or that routing is unchanged.
- Keeping the alias costs one extra pattern and one extra replacement pass until the next breaking release, when the compatibility path can be removed and the filter returns to one marker.
