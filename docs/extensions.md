# Small extensions

What each small extension in this repo shows and how to use it. The [README](../README.md#extensions) has one line for each and how to install them.

## `steps`

Source: [`extensions/steps.ts`](../extensions/steps.ts) · filter entry: `"extensions/steps.ts"`

<img src="img/steps.png" width="520" alt="The steps checklist below the editor: two steps done, &quot;Fix LRU bug · 2s&quot; running, one pending, above the footer.">

A live checklist below the editor, which the model sets through a `plan` tool. The current step shows how long it has run, and each step the model starts leaves one heading in the transcript (`▸ 2/5 Wire the parser`). Between prompts the plan shrinks to one summary row.

`/steps off` turns it off for new sessions and this one (other open sessions on `/reload`); `/steps on` turns it back on.

## `watch`

Source: [`extensions/watch.ts`](../extensions/watch.ts) · filter entry: `"extensions/watch.ts"`

Background work the model started shows in the footer, and the model is woken once when it ends. It costs no tokens while the work runs: the extension only runs `ps`, and never signals a process.

The model registers the work with the `watch` tool:

| Parameter | Meaning |
|---|---|
| `label` | Name shown in the footer |
| `pid` | The wrapper shell that launched the work, not the job inside it |
| `progress` | Optional file that gains one line per finished item |
| `total` | Optional item count |
| `exitFile` | Optional file the wrapper writes `$?` to; it must not exist yet |
| `stream` | Optional JSON event file of a headless Pi run (`pi -p --mode json > stream.jsonl`) |
| `drop` | `watch({ label, drop: true })` removes a watch |

The footer shows one fragment per watch:

| Footer | Meaning |
|---|---|
| `⏵ sweep 7/24 · last +1 23m · 2h41m` | Running: items done, time since the last item finished, time watched |
| `⏵ t181 · bash npm run check 2m ago · 25m` | Running with a `stream`: the run's last tool call and how long ago it was first seen. A `?`, alone or before the call, means a newer call may be unread |
| `✓ sweep exit 0` | Finished; `✗ sweep exit 1` for a non-zero exit |
| `✗ sweep died, no exit status` | The pid is gone and there is no exit file |
| `? sweep unchecked (<reason>)` | `ps` failed, or the progress or stream file cannot be read |

The stream's text stays in the footer: it never enters a message to the model. Watches survive `/reload` and resume; `/new` starts with none, and the work goes on unwatched. An ended watch leaves the footer on your next prompt.

## `minimal-footer`

Source: [`extensions/minimal-footer.ts`](../extensions/minimal-footer.ts) · filter entry: `"extensions/minimal-footer.ts"`

One-line footer: `folder (branch)  ctx%/window (auto)` left, `model • thinking` right; extension statuses on a second line. `(auto)` means Pi auto-compacts at its default point; `(auto 50%)` means a setting moves that point for the current model.

## `autocompact`

Source: [`extensions/autocompact.ts`](../extensions/autocompact.ts) · filter entry: `"extensions/autocompact.ts"`

`/autocompact 50` makes Pi auto-compact the current model at 50% of its context window (whole numbers 35 to 80), in every project; `/autocompact auto` returns it to Pi's default; `/autocompact` alone shows the current threshold and where it comes from.

## `compact-tools`

Source: [`extensions/compact-tools.ts`](../extensions/compact-tools.ts) · filter entry: `"extensions/compact-tools.ts"`

<img src="img/compact-tools.png" width="520" alt="Compact tool rows in the transcript under step headings: &quot;2 calls, nothing changed&quot;, &quot;$ npm test · 26 lines&quot;, &quot;edit src/cache.js · +6 −1&quot;.">

One-line rows for tool calls while tool output is collapsed, with no background box. A row shows what was done, not what came back: a glyph, what ran, and facts such as `40 lines · 4.2s`.

| Glyph | Meaning |
|---|---|
| `●` | Running |
| `✓` | Done |
| `✗` | Failed |
| `?` | Passed, but as a `;` or newline sequence without `set -e`, so an earlier statement may have failed unseen |

- **Output.** Only a failure shows output: the end of a failed command's output, with its error-like lines in red. `ctrl+o` expands a row to show everything.
- **Codemode and chief.** Collapsed rows hide the script, nested call list, and chief status preview. A codemode row counts nested failures when Pi supplies them; its glyph still reflects the outer script. A failed call shows a short reason. Expand to see the original details.
- **Live area.** One row above the editor, from the first tool call on. While the agent works it shows the newest running call and its time; when it stops, a line that sums up the run: `✗ open: npm run lint · exit 1 · 2 files changed · 6 calls · 1m 12s`. Otherwise it stays blank, so the editor does not move.
- **What folds.** A call known to change nothing (`read`, `rg`, `git log`, a passing `npm test`) keeps no line once another step follows it; those that open a stretch of work become one count (`⋮ 5 calls, nothing changed`). Failures, writes, edits, commands the extension does not know, and a call followed by the model's text keep their line.
- **Passed later.** A failed call that passes later shrinks to `✗ … · passed later` while it is still on screen.

## `hide-thinking-label`

Source: [`extensions/hide-thinking-label.ts`](../extensions/hide-thinking-label.ts) · filter entry: `"extensions/hide-thinking-label.ts"`

Removes the `Thinking...` label, and the blank lines around it, that Pi shows for a hidden thinking block.

## `chief`

Source: [`extensions/chief.ts`](../extensions/chief.ts) · filter entry: `"extensions/chief.ts"`

`/chief` makes an interactive session the repo's chief, which coordinates tasks through headless Pi coordinator sessions and tracks their runs and results. It needs a Git install of this repo, because it imports the script in `skills/chief/` and files of `packages/pi-workers`. Load `extensions/guard.ts` and `extensions/delegate.ts` with it; the chief uses delegate to re-review a result. Guard in the chief's session decides what the chief records: `/guard off` there starts runs unguarded, and without guard there it records no guard state. A coordinator itself is guarded only when its own Pi settings load guard. The chief also needs `git`, `gh`, `ps` and `pi` on `PATH`, and Node ≥22.19. Configuration and use: [setup](setup.md#using-chief).
