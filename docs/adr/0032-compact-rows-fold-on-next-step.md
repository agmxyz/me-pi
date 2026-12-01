# A collapsed tool row enters the transcript only once the next step shows what became of it, and folds by what followed

While tool output is collapsed, a row shows what was done, not what came back. Whether a call is worth a line is known only from what follows it, so a call stays out of the transcript until the next step, and what followed decides how it folds. A failure, a write and an edit do not wait: they show as soon as the call ends.

## Rules

- Followed by another step, a call known to change nothing keeps no line: it left nothing to act on.
- Followed by text, a call keeps its line, because the reply usually rests on it.
- A row Pi draws cannot see its neighbours, so the module keeps its own transcript of the session's calls from Pi's message events.
