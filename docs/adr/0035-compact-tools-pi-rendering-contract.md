# compact-tools wraps Pi's tool renderers and relies on stated facts of how Pi draws rows and formats results

Pi has no interface for the facts below: they are how it draws rows and words results today. The module is shaped around them, so a change in Pi changes counts, folding or repaints without an error.

## Rules

### How Pi draws rows

- Pi draws every row on every frame.
- Pi asks a row for its call part before its result part.
- Pi puts a blank line only above a row that draws something.
- Pi draws a `read`'s image under the row when the call ends, so that row keeps its line from the start: a line added later would push the image down.
- Changing a row that has scrolled away, or adding a line above a drawn row, makes Pi repaint the whole screen. So a drawn line is permanent, and a row changes only while it and everything after it still fit on the screen.
- The live area above the editor has a fixed height, so the editor does not jump as calls come and go.
- `middleCut` cuts by hand, because Pi's truncation appends a style reset that would unstyle the end of the line.
- A Pi component cut to width is wrapped in a `MouseRegion`, so mouse events still reach it.

### How Pi words results

- Pi ends a failed command's output with `Command exited with code N`, and uses `(no output)` for empty output.
- Pi ends a partial read with a bracketed note on how to continue; it is not a line of the file.
- Pi's display diff marks changed lines with a leading `+` or `-`.

## Consequences

- A failed row that has scrolled away keeps its full output after the command passes.
