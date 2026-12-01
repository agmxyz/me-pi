# Text read from a Pi JSON event stream is display-only, read from a bounded tail, and sanitised

`extensions/lib/pi-stream.ts` reads the last tool call from a headless Pi run's JSON event stream (`pi -p --mode json > stream.jsonl`). That text was written by another model's run, so its callers (the `watch` footer, the `chief` widget) only show it: it never enters a message or a session entry.

## Rules

- One check reads at most the file's last 8 MiB, and only what was appended since the previous check. A stream is mostly `message_update` lines that each repeat the whole partial message (up to a few 100 KB), and one long turn can put over 2 MB between two tool calls; without a cap a large stream would stall the check.
- The file is opened non-blocking, so a FIFO given as the stream cannot hang the check.
- Escape sequences are stripped with a pattern of our own, not Node's `stripVTControlCharacters`, whose pattern differs across Node versions (Node 22 reads `ESC[31mswe BEL` as one sequence and eats "swe").

## Consequences

- A tool call older than the cap can be missed; the footer then shows `?` rather than a wrong call or age.
