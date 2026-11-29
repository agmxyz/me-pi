# Handbacks are capped for the main context, background jobs belong to the session that started them, and delegate's TUI is for the user only

A worker's answer is trimmed before it enters the coordinator's context, with full texts saved to files. Background jobs run detached from the turn but are tied to their session: its shutdown stops them and drops their answers. `delegate-render` draws call previews, live progress, results and background handbacks. The model never sees it; it gets the tool's text content. Every line is cut to the terminal width, and sessions saved by older versions still render.

## Rules

### Handback content

- `HANDBACK_CEILING` caps what a read-only answer may put in the main context; the head carries findings and the tail the caveats.
- `MAX_FORMAT`: a call's `answer` replaces the role's answer format; the cap keeps it a format, not a second task.
- `listOutput`: file names come from the worker; one with control characters is quoted so it cannot add lines to the result.
- `saveFull` stores full texts the main session may need but should not carry: truncated answers and round-1 answers.
- `filesLine` gives paths only; the main session copies or reads the drafts it needs.
- `prepareArguments` rejects the removed `implement` role and `check` parameter because Pi validates arguments against the schema before `execute`, and the schema knows neither.
- The handback `details` carry `job` and `failed` for the renderer's job line; `evals/score.ts` reads the view.
- Result `usage` is set only when workers reported usage: a worker that died before its first reply has none, and Pi reads `cost.total` from any usage it is given.

### Background jobs

- Background mode is refused in print and JSON modes: the run exits when its reply ends, which ends the job before its answer can arrive.
- The call captures its session's `shutdown.signal`: that session's shutdown stops the call and drops a background answer, since after shutdown the answer has nowhere to go.
- The turn's abort does not stop a background job; `/delegate cancel` and session shutdown do.
- A cancelled job reports without starting a turn: the user stopped it.
- Pi offers no hook before `/reload` or exit, so those still end background jobs unasked; switch and fork ask first.
- The confirm dialog lists "No" first so a reflexive Enter keeps the jobs; Escape keeps them too.

### Rendering

- A worker's persona is picked once per worker so rerenders, progress, the widget and the rebuttal round all keep it.
- `DEFAULT_PERSONA` covers views from older sessions that carry no persona.
- `ActivityWidgetRow` and `activityWidget` hold only safe, prompt-independent worker metadata; the caller supplies sanitized values.
- `Lines.render` flattens line breaks first: a break inside a line has no width but still moves the cursor.
- `progressLines` is also the plain text non-TUI modes show.
- `renderHandback`: collapsed shows the job line, the collapsed result and the answer's BLOCKED lines, which need the reader; a view-less handback (an error path) shows its first lines and then the BLOCKED lines, so one may show twice. It is indented by `outputPad` like a tool result; Pi's custom message component adds the blank line above.
- `renderHandback` reads the job from the content's first line for sessions from before `details.job` existed.
- `renderHandback` cuts what Pi's `Box` draws to the width, because the box keeps its padding on a terminal narrower than both sides of it.

## Consequences

- Long answers cost the main context at most the ceiling plus a path to the rest.
- Rendering changes never alter what the model receives.
