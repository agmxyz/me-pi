# The steps widget shows only a plan the model touched in the current or last prompt, and only in the TUI

The `plan` tool and its widget exist only in TUI sessions; delegate workers (JSON mode) get no tool, no prompt text and no tokens. Pi's tool blocks already show what is running, so without a plan nothing is shown. Because a plan from an earlier prompt may be finished, stale or unrelated and the widget cannot tell which, it stays hidden until the model touches it again. Only the model declares a plan finished.

## Rules

- `steps.ts` registers the `plan` tool on `session_start` only when `ctx.mode` is `tui`; the `/steps` command toggles active tools only when a TUI session registered it.
- `fresh` gates the widget: any new message for the model (user prompt, queued follow-up, background job report) hides the plan via `message_start`, because queued messages join the running loop without `before_agent_start`.
- `restore` rebuilds the plan from the active branch's latest `plan` tool result, so after resume, `/fork` or `/tree` the model can pick it up with `done` alone; it stays hidden until the model does.
- `session_start` resets `running`: a session switched mid-run gets no `agent_end` from the old one; the next `agent_start` sets it again.
- The model marks the plan finished in its last call, which may still run, so the last step shows as current until the agent stops.
- A run that ends with steps left shows as paused, whatever stopped it.
- `oneLine` turns newlines and tabs into spaces (they would take a terminal row the renderer does not count) and drops escape sequences and control characters, which move the cursor; `renderResult` applies it to plans saved before steps were made one-line.
- `headed`: a call draws a heading for the step it started; a call that finishes the plan from before its last step draws the last step's heading, since that step's work has no heading yet. New steps have no step before them, so the replaced count is ignored.
- A call that starts a step leaves its heading in the transcript once and never changes it; other calls have no row; a failed call shows its error.
- `renderCall` caches its rows until the call's result or the width changes, because Pi draws every row on every frame.

## Consequences

- An earlier prompt's plan is invisible until the model calls `plan` again; the prompt guidelines tell it so.
