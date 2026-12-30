# Handbacks are capped for the main context, background jobs belong to the session that started them, and delegate's TUI is for the user only

A worker's answer is cut to a cap before it enters the coordinator's context, and the full text is saved to a file: the coordinator delegates to keep a large read out of its context. A background job's answer can only go to the session that started it, so that session's end stops the job. What the TUI draws is never what the model receives.

## Rules

- Pi validates a call's arguments against the schema before `execute` runs, so the removed `implement` role and `check` parameter are rejected in `prepareArguments`, the only place that can still explain the removal.
- Pi offers no hook before `/reload` or exit, so those end background jobs unasked and their answers are lost. Switching or forking an interactive session asks first while background jobs run, and the dialog lists "No" first, so a reflexive Enter keeps the jobs.
- Pi reads `cost.total` from any usage it is given, so a result carries usage only when a worker reported some.
- A line break inside a line has no width but still moves the cursor, so every line is flattened before it is cut to the terminal width.
- Pi's `Box` keeps its padding on a terminal narrower than that padding, so delegate cuts what the box draws.
- Sessions saved by older versions must still render, so the renderer accepts handbacks that lack later fields such as the job id and the worker's persona.
- A round's progress updates run in worker event handlers and timers, where a thrown error would end Pi, hang the call, or free the places of workers still running. So an error from such an update is caught there, and the first one is put in the answer's footer, where both the coordinator and the user see it. It does not mark the call failed: the workers' answers are whole.
- A call keeps its record, and so its places, until every worker it started has ended, even when one of them rejects.

## Consequences

- A long answer costs the main context at most the cap plus a path to the rest.
