# /autocompact sets Pi's own per-model reserveTokens in the global settings file, leaves compacting to Pi, and never reloads Pi without asking

Pi compacts when context tokens exceed `window - reserveTokens`, so `/autocompact` does no compacting itself: it only writes `compaction.modelOverrides["provider/id"].reserveTokens` in the global settings file (`~/.pi/agent/settings.json`), never a project file. The value then follows the model across projects. Reserve resolution and validation are delegated to Pi's `SettingsManager` so the extension and the footer agree with what Pi actually does. A running session reads settings only on `/reload`, and `/reload` ends background delegate jobs, so `/autocompact` reports whether the saved value is active now and only offers a reload, defaulting to keeping running work.

## Rules

### Writing the reserve

- `writeGlobalReserve` writes only the global settings file, as a read-modify-write under Pi's own settings lock, so concurrent Pi writes are not lost.
- `setModelReserve` keeps every other key; `auto` removes only `reserveTokens` and drops an override entry left empty.
- A project `.pi/settings.json` override for the same model wins over the global one; the command's reply says so.
- A threshold under 60,000 tokens (`MIN_THRESHOLD_TOKENS`) is refused: Pi keeps the last 20,000 tokens unsummarised by default, so a threshold near that would compact almost every turn.

### Resolving and displaying the reserve

- `resolveReserve` resolves reserve tokens the way Pi does: model override, then `compaction.reserveTokens`, then Pi's default.
- `compactionLabel` treats a reserve at or above the window as compacting on every turn ("auto every turn").
- `minimal-footer` recomputes the compaction label only when the model or the session's compaction settings change (a model switch, the settings menu's auto-compact toggle, a reload); a broken setting warns once per change.
- The session's settings are a snapshot taken at startup, not re-read from disk; the settings menu's auto-compact toggle changes them without a reload (as `test/autocompact.test.ts` and `test/minimal-footer.test.ts` model).

### Reload consent

- The command handler never reloads unasked; it offers a reload only after a change, and only when it can run now (UI present and the agent idle).
- The reload prompt lists "No" first, so a reflexive Enter keeps running work; Escape keeps it too.
- When reading the resulting threshold fails after a write, the reply reports the write beside the failure, not as a failure alone, since the write may already have happened.
- Pi refuses a reload while streaming or compacting before it shuts anything down, so after a failed `ctx.reload()` the same `ctx` can still report the failure.
- After a successful reload the `ctx` is stale: nothing may follow `ctx.reload()` in the handler.

## Consequences

- A new value is not active in a running session until `/reload`.
- A value saved while the agent is busy (or declined) stays inactive until the next `/reload`; the reply says so.
