# The steps widget shows only a plan the model touched in the current or last prompt, and only in the TUI

A plan left from an earlier prompt may be finished, stale or unrelated, and the widget cannot tell which. So it stays hidden until the model touches it again, and only the model declares a plan finished. The `plan` tool and its widget exist only in TUI sessions, so delegate workers (JSON mode) get no tool and no prompt text, and spend no tokens on it.

## Rules

- Any new message for the model hides the plan. It is hidden on `message_start`, not `before_agent_start`, because a queued follow-up or a background job's report joins the running loop without a `before_agent_start`.
- `session_start` resets `running`, because a session switched in the middle of a run sends no `agent_end` for the old one.

## Consequences

- An earlier prompt's plan is invisible until the model calls `plan` again; the tool's prompt guidelines tell the model so.
