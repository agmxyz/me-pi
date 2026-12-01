# compact-tools wraps Pi's tool renderers and relies on stated facts of how Pi draws rows and formats results

The module wraps Pi's renderers for every tool. Pi has no interface for the facts below: they are how it draws rows and formats results today. The module is shaped around them, so a change in Pi changes counts, folding or repaints without an error.

## Rules

### How Pi draws rows

- Pi draws every row on every frame, so a row's lines are cached until Pi next updates the row.
- Pi asks a row for its call part before its result part, so a call line that depends on the result is measured again when the result is drawn.
- Pi puts a blank line only above a row that draws something, so a row that draws nothing takes no space.
- Pi draws a `read`'s image under the row when the call ends, so that row shows at once: a line added above it later would push the image down.
- Changing a row that has scrolled away, or adding a line above a drawn row, makes Pi repaint the whole screen. So the module treats a drawn line as permanent, and a row changes only while it and everything after it still fit on the screen.

### What the module does around Pi

- Once it has shown in a session, the live area above the editor is always one row, cut to width and never removed, so the editor does not jump as calls come and go: Pi does not clear rows when what sits below the transcript shrinks.
- `middleCut` cuts by hand, because Pi's truncation appends a style reset that would unstyle the end of the line.
- A Pi component cut to width is wrapped in a `MouseRegion`, so mouse events still reach it.

### How Pi formats results

- Pi ends a failed command's output with `Command exited with code N`, and uses `(no output)` for empty output.
- Pi ends a partial read with a bracketed note on how to continue; it is not a line of the file.
- Pi's display diff marks changed lines with a leading `+` or `-`.

## Consequences

- A failed row that scrolled away before its command passed keeps its full output.
