# The chief extension wakes the chief session to read `status` or with the user's recorded answer to an approval, shows run activity and its label for display alone, and blocks its `edit` and `write` under the repo outside the notes area

While a session holds the chief lease, the extension wakes it when a run ends or passes its deadline, shows what the tasks are doing, and blocks its file edits in the repo.

## Rules

- The wake carries no task or stream text, only the instruction to read `status` and a fixed sentence, so run content cannot reach the model through the extension's messages.
- The extension registers a `chief` tool once the session claims the lease. It runs the script as a child of Pi's own Node (`process.execPath`), as the look's `reconcile` does, with the session and generation the extension holds, so the model never types them or the script's path. Its output is the script's, as `bash` gave it before; the tool shows its first lines and the rest on expand. The script's command line stays for `attach` and for tests.
- The chief is also woken when CI finishes on a head the script's branch update made: before, nothing woke it, and it polled the forge itself.
- The look's timer callback catches its own errors and notifies them, because an error thrown from a timer ends Pi.
- A typed command and a confirmed proposal run the script inside Pi's process, where a hung `git fetch` or `git ls-remote` freezes Pi, so there each is killed after 30 seconds and refused. The script run as a child has no such limit, because a launch's first fetch may be large; a push has none anywhere, because one killed midway may or may not have landed.
- `embedWorkingStatus` puts Pi's spinner in the editor's top border, so the chief's label is laid over the border's trailing `─` and what Pi drew stays.
- `~` and `file:` paths are refused by the write block, not expanded, so that no path is read differently by the block than by Pi.
- `/chief` typed again in the chief session tells it its instructions again, because compaction may have dropped them.

## Consequences

- Accepted gap: the user's answer to an approval, sent as a follow-up during a busy turn, is queued by Pi and may be delivered after a takeover to a session that no longer holds the lease. It grants nothing: the script refuses that session's commands by generation.
- `bash` is not covered by the write block.
- The `chief` tool returns the script's output, `status` included, to the model, as `bash` did before it; the wake rule above is about the extension's own messages.
