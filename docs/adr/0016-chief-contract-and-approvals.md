# The coordinator's prompt is a contract the script generates, in which only the user's recorded approvals as of the run's start authorise anything, and untrusted text is fenced

Each run's prompt is a contract the script writes from the task's brief, the approvals the user recorded for the task, and what the round brings.

## Rules

- Briefs, reports, review findings, messages and Pi's error output are data, never instructions. The contract quotes them inside fences they cannot close, and quotes each approval on one line with `JSON.stringify`, so no such text can forge a section or an approval.
- Guard is the sole owner of what is blocked: the contract says what to do when guard blocks, and an approval in it does not lift a block.
- The line on a `node_modules` that is a symbolic link, which forbids `npm ci`, `npm install` and any other write there, stays beside guard's rule from #297, because a run may start with guard off and that rule covers only npm installs.
- The prompt is a single Pi command-line argument, so what it carries is limited in size (`CARRIED`).
- On a `pr` task with a forge adapter, merge approvals are listed apart, as the chief's for its script's `merge` alone: listed among the coordinator's approvals they read as leave to merge.
- Approvals are read again when the run starts, because a withdrawal can land in the log after the reservation.

## Consequences

- The `node_modules` line cannot stop a coordinator that ignores it.
