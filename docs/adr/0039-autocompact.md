# /autocompact sets Pi's own per-model reserveTokens in the global settings file, leaves compacting to Pi, and never reloads Pi without asking

Pi compacts when context tokens exceed `window - reserveTokens`, so `/autocompact` compacts nothing itself. It writes one value, `compaction.modelOverrides["provider/id"].reserveTokens`, and only in the global settings file (`~/.pi/agent/settings.json`), never a project file, so the value follows the model across projects.

## Rules

- The write goes through Pi's own settings lock, so a concurrent Pi write is not lost, and the reserve is resolved by Pi's `SettingsManager`, so the command and the footer report what Pi will do.
- A threshold under 60,000 tokens is refused: Pi keeps the last 20,000 tokens unsummarised by default, so a threshold near that would compact almost every turn.
- A running session reads settings only on `/reload`, and `/reload` ends background delegate jobs. So the command never reloads unasked: it offers a reload, with "No" first.
- Nothing follows a successful `ctx.reload()` in the handler: the `ctx` is stale after it.
- Pi refuses a reload while streaming or compacting before it shuts anything down, so after a failed `ctx.reload()` the same `ctx` can still report the failure.

## Consequences

- A new value is not active in a running session until `/reload`; the reply says so.
- A project `.pi/settings.json` override for the same model wins over the global value; the reply says so.
