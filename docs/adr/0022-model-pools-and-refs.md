# Model pools pick per-model thinking and model refs resolve to canonical provider/id like Pi

`delegate-config` holds two model pools (scout, worker) loaded from `delegate.json`. Each entry pins a thinking level for its model, and refs are resolved to a canonical `provider/id` the same way Pi's `--model` resolves them, so workers and retry correlation agree with Pi. Validation never inspects or returns credential material.

## Rules

- `ModelPool.models`: the first entry is the role default; every entry sets the thinking level whenever a run names that model.
- `ModelPool.thinking` is the level for models without an entry (the session model when the pool is empty); omitted means the main session's level.
- `ModelSet.readOnlySkills` lists the skills read-only workers may see and load; omitted means all.
- `ModelSet.costCapUsd` is the per-worker hard cost cap in USD; `false` turns the cap off; omitted means the default cap.
- `loadModelSet`: a missing config file means both pools use the main session's model and thinking.
- `ResolvedRun.model` undefined means Pi's session model.
- `resolveRun`: scouts use only `low` or `off`; other roles use the selected model's configured thinking level.
- `ModelRefRegistry.hasConfiguredAuth` is optional because older Pi lacks it; resolution falls back to `getAvailable` by provider.
- `validateOneOffModel` checks unlisted explicit models without inspecting or returning credential material.
- `canonicalModel`: without a registry, or for an unknown ref (Pi may still accept a custom id or `:thinking` suffix), the ref passes through unchanged; an ambiguous ref fails as it would in Pi.

## Consequences

- A worker launched with a canonical ref matches the provider/model Pi reports in `auto_retry_start` correlation.
