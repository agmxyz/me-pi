# A collapsed tool row enters the transcript only once the next step shows what became of it, and folds by what followed

While tool output is collapsed, the transcript shows what was done, not what came back: a row is one line with a status glyph, what ran, and facts about the result; only a failure shows output, its end, because that is what the reader has to act on. A call stays out of the transcript (shown only in the live area) until the next step shows what became of it. What followed decides how it folds: followed by another step, a call known to change nothing keeps no line; followed by text, it keeps its line, because it is usually the check the reply rests on. A line once drawn is not taken back. Rows cannot see their neighbours, so the module keeps its own model of the session's calls from Pi's message events.

## Rules

- Followed by another step, a call known to change nothing (a lookup, or a check that passed) keeps no line; silent rows that open a block or stand under a heading become one count (`⋮ N calls, nothing changed`) so a stretch of work always leaves a trace, and the count stays when rows with lines follow (`foldedRun`).
- Any other call keeps its line, as does a passing run of a command that failed before with no pass in between: it shows how the failure ended; later passes show nothing new (`failedBefore`).
- Followed by text, a call keeps its line, also a lookup; it keeps it when more steps follow that text (`transcript.spoken`, `superseded`).
- Text that comes before any call of its message is what the reader saw the previous step end on; the message's first text or call settles the previous step (`noteMessage`).
- A failure, a write and an edit show as soon as the call ends, and stay. A failed command loses its output and dims (`passed later`) once the same command passes later.
- One-line rows that follow each other close up into one block; a row with a heading starts its own run (`joins`). A folded row that the next joins draws nothing: the last row of the run draws them all.
- `transcript` is kept from Pi's message events because a row cannot see its neighbours; a hidden `Thinking...` label between two rows is not text and does not start a new block.
- `transcript.rows` survives a new session because a row can draw before its call is known; on reload only rows of the session that was left are dropped (`reload`).
- A call this module was not told of is never held back (`unsettled`).
- A tool that draws its own shell (`ownShell`, e.g. `plan`) has its call line drawn as a heading over the first row of its message that this module draws (`carrier`, `headings`); while the message is still streaming the line is held, since that row may yet come (`drawnElsewhere`).
- A tool that draws its own row draws it as soon as it is called, if at all; a call made before a call that shows at once is in the transcript too (`overtaken`, `liveArea`).
- A tool that draws its own call is left on screen while it runs, since it may show progress no summary has (`drawsOwn`).
- The row is registered in `transcript.rows` before Pi's rendering returns, so neighbours query it with the latest context and a failed Pi-drawn call does not stay folded from an earlier render; a tool that draws its own row registers none.
- With no run under way, and at `agent_end` also when stopped, nothing more follows the last step (`settle`); every message of a loaded session is complete (`transcript.closed`).
- A read's result is the file, not printed output: it gets no line count in the live area.

## Consequences

- A row's final shape depends on later messages, so rows are recomputed from shared module state on every frame.
