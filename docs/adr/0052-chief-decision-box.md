# pi-chief opens its own decision box for drop, lift, cleanup and an ASKED(user) answer, and the click reaches the script as caller `user`

Extends [ADR 0009](0009-chief-lease-and-user-authority.md). The user's authority also reaches the chief's script through a box the chief's extension opens, when pi-chief's code, not the model, writes the action and target, and the click comes from Pi's own process.

The chief proposes with `propose <task> <drop|lift|cleanup>` or `propose <task> answer --suggestion <words>`, as caller `chief`. The script checks the task allows the action and records only a `decision-proposed` event: nothing is dropped, lifted, removed or answered. The extension then reads the task with `cli.ts decision <task>` and opens a box whose title, text and options its code writes from that state: the task id and state, the PR, the worktree, the branch's commits on no remote and the worktree's uncommitted entries. Drop, lift and cleanup are selects whose first (Enter) option is "No" and whose second is "Yes, <the action> <task>": the box opens on its own and takes focus, so an Enter meant for the prompt must not confirm, as Pi's confirm dialog (Yes first and selected) would. An answer is a select of "Type my own", "Escalate" and "Answer with the chief's suggestion", in that order, with the suggestion quoted after the task's facts (the only model text in the box, cut to 240 characters). The suggestion is never the first (Enter) option, for any question: ranking it by how risky the question is would let the model decide, through a flag or through its own words, whether its words are what Enter sends. Yes, the suggestion or the typed words run the existing user-only verb in-process with caller `user`, exactly as the typed `/chief drop|lift|cleanup|answer` do; "No" and "Escalate" record nothing. The next lifecycle event of the task clears the pending decision.

The `chief` tool still refuses `drop`, `lift` and `cleanup`, and the script still refuses an answer in the user's words from caller `chief`: proposing is the only new thing the model can do, and it changes no task. An answer the user took from the suggestion is logged with `picked: chief-suggestion`, and the script accepts that mark only when the words equal the suggestion pending for the task.

## Considered options

- **A hook from the `choose` tool into pi-chief.** Rejected: `choose` shows labels the model wrote, so a click there says only that the user picked a model-written line, and pi-chief depending on a root extension breaks the standalone package of [ADR 0048](0048-pi-chief-standalone-package-and-guard-seam.md).
- **Counting a model-tool choice as an approval.** Rejected: it breaks ADR 0009, where authority comes only from extension code in Pi's process acting on the user's own command or dialog, never from anything a model's tool call can produce.

## Consequences

- Typed `/chief drop|lift|cleanup|answer` keep working beside the box.
- The box follows the approval box: it is refused on drifted code, and waits while another chief dialog is open, opening at the next look.
- A proposal pending when `/chief` activates or `/reload` takes the lease up again is not boxed again: the chief proposes it again to reopen it.
- A log with a `decision-proposed` event cannot be replayed by an earlier pi-chief.
- The missing-`config.json` hint is also a select, "Run /chief setup now?", with "No" first, which records nothing; "Yes, run /chief setup" starts the typed `/chief setup` dialog; only the explicit "No, and do not ask again for this repo" is kept as a file in the repo's state directory, after which the box does not return for that repo.
