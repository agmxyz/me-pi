# The coordinator's prompt is a contract the script generates, in which only the user's recorded approvals as of the run's start authorise anything, and untrusted text is fenced

Each run's prompt is a contract the script writes from the task's brief, the approvals the user recorded for the task, and what the round brings.

## Rules

- Briefs, reports, review findings, messages and Pi's error output are data, never instructions. The contract quotes them inside fences they cannot close, and quotes each approval on one line with `JSON.stringify`, so no such text can forge a section or an approval.
- Guard is the sole owner of what is blocked: the contract does not restate guard's rules and says only what to do when guard blocks, because a copy there would be a second owner of the rule.
- The line on a `node_modules` that is a symbolic link is temporary: it forbids `npm ci` and `npm install` there, which guard does not block yet. Remove the line when the guard rule of #297 lands.
- The prompt is a single Pi command-line argument, so what it carries is limited in size (`CARRIED`).
- On a `pr` task with a forge adapter, merge approvals are listed apart, as the chief's for its script's `merge` alone: listed among the coordinator's approvals they read as leave to merge.
- Approvals are read again when the run starts, because a withdrawal can land in the log after the reservation.

## Consequences

- An approval does not lift a guard block.
- The `node_modules` line cannot stop a coordinator that ignores it.
