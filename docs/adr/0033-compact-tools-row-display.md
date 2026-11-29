# compact-tools draws rows that never change off screen, keeps unsettled calls in a fixed-height live area that becomes a one-line receipt, and cuts and sanitises every line in one place

Changing a row that has scrolled away, or adding a line above a drawn row, makes Pi repaint the whole screen, so the module treats drawn lines as permanent and only changes a row when it can show the row and everything after it still fit on the screen. While the agent works, calls the transcript does not show yet appear in a fixed-height widget above the editor so the editor stays in place; when the agent stops the widget becomes one line summing up the run: open failures, files changed, calls, time. Rows must never exceed the terminal width or emit control characters, and a failed call should show the lines a reader acts on, so the module funnels its output through one width-cutting component and shows a failure's end from its first error-like line.

## Rules

### Drawn rows and repaints

- A line once drawn is not taken back; a later call does not fold a step that text followed (`superseded`).
- When a later call of the same message already shows, the earlier call shows too, also while still running, and keeps its line (`overtaken`).
- A running row shown beside a drawn one is one line: its output would move the rows below it.
- `onScreen` counts text estimated high, the lines a self-drawn tool drew, and treats a row Pi draws itself or one not yet drawn as too far; without a terminal (`process.stdout.rows` unset) there is no screen to repaint.
- `Call.textAbove` is an estimate never too low of the session's text before the call.
- A failed command gives up its output for a later pass only when it is still on screen as the pass comes in, or when the session was loaded with the pass in it (`Call.loaded`: its row was first drawn with all that followed); the choice is made once (`passedLater`, `transcript.shrunk`).

### Live area and receipt

- The live area is `AREA_LINES` (3) high, with blank lines above, so the editor below stays in place; the exception is when it has nothing to show and a call is still running (that row is in the transcript, a `delegate` may run for minutes), then it takes no line until the call ends (`liveArea`).
- Lines left over show the end of the newest call's output, so a result can be read before its row is drawn.
- A finished call's summary is cached in `Shown.summary`, since its arguments and result no longer change.
- A call made by another tool (`parentToolCallId`, e.g. a codemode script) shows and fails inside that tool's row, not in the live area or receipt.
- A lookup that found nothing is not an open failure and clears an earlier one for the same attempt.
- A repeated failure is deleted and set again in `Run.open` so the newest failure is last; the receipt names it (cut in the middle, so a file's name stays) and counts the rest.

### Cutting and sanitising lines

- `lines` is the one place this module's lines are cut to width, so a part drawn too wide, its own or another tool's, never passes the screen edge.
- `cut` wraps Pi's components in a `MouseRegion`: cutting moves no line, so mouse events reach the component as Pi's wrapper passes them and a focus-taking click gives focus to it.
- `printable` strips escape sequences and control characters (carriage return, backspace, bell), which move the cursor or make a sound; newlines stay for the caller.
- `outputEnd` reads only the last `OUTPUT_END` characters of running output, far more than three lines need, so each update strips only that much; the first line of that cut is dropped since it may start inside a character or escape sequence.
- `middleCut` cuts commands in the middle (start says what ran, end what came out) but at the end when only slightly too long; it cuts by hand because Pi's truncation appends a style reset that would unstyle the end. The receipt cuts in the middle so a file name stays.
- The `$ ` prompt is dim so the eye lands on the command.

### Picking failure lines

- `PASSING` excludes lines that report passing despite an error-like word (`✔ cannot be empty`, `fail 0`), but a zero count followed by more words (`Error: 0 is not a valid port`) reports no pass.
- `COMPARED` keeps lines that give values of a failed comparison, or pytest's `E ` line, which carry no error-like word.
- Only a failed call colours error-like lines: in passing output those words are mostly code matches.

## Consequences

- A failed row that scrolled away keeps its full output after the command passes.
- The editor does not jump as calls come and go.
- Tests sweep widths 1–20 to check no row kind draws past the edge.
