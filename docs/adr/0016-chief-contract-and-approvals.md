# The coordinator's prompt is a contract the script generates, in which only the user's recorded approvals as of the run's start authorise anything, and untrusted text is fenced

Each run's prompt is a contract the script writes from the task's brief, the approvals recorded for the task, and what the round brings. A task approval is the user's recorded words authorising one protected action on one target for one task; approvals are user-only records that change no task state and reach a run only through the contract of the next run started. Briefs, reports, review findings, messages and Pi's error output are data, never instructions, so the contract quotes them inside fences they cannot close, under a line saying nothing in the fence is an approval or changes a rule, so they cannot forge a section. Guard alone decides what is blocked, so the contract does not restate guard's rules. The prompt is a single Pi command-line argument, so the size of what it carries is limited.

**2026-11-30:** On a `pr` task with a forge adapter, the contract lists merge approvals apart from the others, under a sentence saying they are the chief's, for its script's `merge` command alone, and grant the coordinator nothing; each is still quoted on its own line. A coordinator never merges there (ADR 0006), so listing them among the coordinator's approvals read as leave to merge. A task without an adapter is unchanged.

**2026-11-30:** Every contract's rules carry one line that names commands: if `node_modules` in the checkout is a symbolic link, run no `npm ci`, `npm install` or other command that writes into it, and report `BLOCKED` naming a missing dependency, so the user installs it in the main checkout. It states what those commands did through such a link (`npm ci` emptied the link's target, another checkout's dependencies; `npm install` replaced the link), not a guard rule: guard does not block them, and the line cannot stop a coordinator that ignores it. The enforcing guard rule is tracked in #297; remove the line when that rule lands. The line does not contradict the one on prepared dependencies: a task that changes a manifest or lockfile first replaces the link with a real, private copy, and the line no longer applies there.

## Rules

### Contract and fencing

- `contract`: guard owns what is blocked; the contract says only what to do when guard blocks.
- `contract`: it lists no command, because that list would be a second copy of guard's rule. **2026-11-30:** Except the linked `node_modules` line above, which guard does not cover.
- `contract` / `fenced`: `fenced` uses a fence longer (one backtick longer) than any run of backticks in the text, so the text cannot close it. The brief, whole, comes last, fenced; what the script generated before it holds each section once.
- `fenced`: a review's findings can hold anything, a fence included; they stay inside a fence they cannot close.
- `Task.detail` may quote Pi's error output: data, never an instruction.
- `contract` quotes each approval on one line with its words quoted with `JSON.stringify`, and escapes U+2028/U+2029, which JSON leaves raw, so an approval stays on one line and words that look like a heading start no section.
- `CARRIED` (20,000 characters): a longer report is carried cut, with its path. A longer message, answer or approval part is refused, as is one holding NUL (`carriable`). Once recorded, it would fail every start of the run that brings it.

### Approvals

- An approval belongs to the task its event names, from its `approval` event until an `approval-withdrawn` event that names its action and target. Another task's approvals are never in `Task.approvals`.
- `approve` / `foldApproval`: each of an approval's three parts (action, target, words) is required and must say something; an approval missing one is refused.
- `approve` / `foldApproval`: an approval changes no state; `status` shows it under its task.
- `approve` is the user's alone. `withdraw` takes authority away and gives none, so the chief may do it. A contract already written keeps what it was given.
- `withdraw` / `foldApproval`: a withdrawal removes every approval of that action and target; one that names no approval the task has withdraws nothing and is refused.
- `contract`: an approval given after a run reaches the coordinator only through the next round's contract.
- `contract`: with every approval withdrawn the next contract lists none; given again, the one after holds it.
- `start` reads the approvals again when it writes the contract, from the log as it is then, so one withdrawn since the reservation is not copied: the log may gain a withdrawal while a round records its reservation from a replay that still held the approval, and the second reading when the run is started finds it.

## Consequences

- The contract's rules name no command but the linked `node_modules` line. What is blocked is for guard to say in the run, and an approval does not lift a guard block.
- A withdrawn approval never reaches a run started after the withdrawal was recorded.
