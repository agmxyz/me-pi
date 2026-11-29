# compact-tools wraps Pi's tool renderers and relies on stated facts of how Pi draws rows and formats results

The module registers renderers for every tool, keeps Pi's own renderers running, and shapes its output around how Pi draws rows: every row on every frame, the call part before the result part, a blank line only above a row that draws something, and images directly under the row. Several summaries parse Pi's result text conventions.

## Rules

- Collapsed, a row is a glyph line and a few indented lines with no background; expanded it is Pi's own rendering, as is a failure of `write`/`edit` (`PI_DRAWS_FAILURE`: Pi shows what the call tried to change). Pi's renderers always run, to keep their timers and previews current (`compactRenderers`).
- Pi draws every row on every frame, so a row's summary and drawn lines are cached in `RowState` until Pi next updates the row (`refresh`); `hasHeading` is asked for every row on every frame, so it draws nothing.
- `counted` draws a part once immediately at `PROBE_WIDTH`, because rows above are drawn first each frame and must already know whether this one shows.
- Pi asks for the call line before the result; a tool may draw its call from what its result left in state, so `renderResult` measures the call again so rows above know of that line on the same frame.
- A self-shell tool's renderers are passed on unchanged and each gets back the component it made (`lastComponent.inner`), not the counting wrapper.
- A self-drawn tool has no `Row`, so its height comes from the result lines noted in `ownLines`.
- Pi puts a blank line only above a row that draws something (`Row.height`).
- A `read` that returns an image keeps its row at once: Pi draws the image under the row when the call ends, and a head line added later would push it down (`Summary.keep`).
- Pi ends a failed command's output with `Command exited with code N`; the head carries the code instead (`exitCode`). `(no output)` is Pi's stand-in for empty output, not a line (`NO_OUTPUT`).
- Pi ends a partial read with a bracketed note on how to continue; it is not counted as a file line.
- Pi's display diff marks changed lines with a leading `+` or `-` (`edit` summary).
- The live area's clock interval is `unref`ed so it never keeps the process alive.

## Consequences

- Changes to these Pi conventions silently change counts and folding; the tests drive Pi's real `ToolExecutionComponent` to catch that.
