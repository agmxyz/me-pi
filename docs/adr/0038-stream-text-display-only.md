# Text read from a Pi JSON event stream is display-only, read from a bounded tail, and sanitised

`extensions/lib/pi-stream.ts` reads a headless Pi run's JSON event stream (`pi -p --mode json > stream.jsonl`) for its last tool call. What it returns comes from the stream, so callers (`watch` footer, `chief` widget) only show it and never put it in a message or a session entry. Reads are incremental and capped so a huge stream cannot stall a check, and the text is stripped of terminal control sequences with a local, version-stable pattern.

## Rules

- `lib/pi-stream.ts` is a library, not an extension: Pi loads only the files the root package lists.
- Callers of `readLastTool` show its result and never put it into a message or an entry; in `watch.ts` the stream's last tool call lives only in the unstored `Live` state and goes to the footer only.
- `STREAM_MAX_READ` caps one check at 8 MiB of the file's end: a stream is mostly `message_update` lines each repeating the whole partial message (up to a few 100 KB), and one long turn can put over 2 MB between two tool calls; a check reads only what was appended since the previous one.
- `readLastTool` opens the file non-blocking, so a FIFO given as the stream cannot hang the check; only a regular file is read.
- `readLastTool` reads one byte before `begin` to tell whether the first line starts exactly there.
- `sanitize` matches escape sequences by their ECMA-48 shape (CSI, OSC, other ESC sequences) instead of Node's `stripVTControlCharacters`, whose pattern differs across versions (Node 22 reads `ESC[31mswe BEL` as one sequence and eats "swe").
- In `watch.ts` `readStream`: bytes with no tool call keep the last one seen; a call found in appended bytes is dated from now; one found by the first read (at registration, after `/reload`) may be of any age, so it shows none; after a capped read with no call, the last call stays marked `?` without an age; a rewritten stream is read as if for the first time.

## Consequences

- A tool call older than the cap may be missed; the footer then shows `?` rather than a wrong call or age.
