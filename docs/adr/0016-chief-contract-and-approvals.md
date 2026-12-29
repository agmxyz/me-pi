# The coordinator's prompt is a contract the script generates, in which only the user's recorded approvals as of the run's start authorise anything, and untrusted text is fenced

Each run's prompt is a contract the script writes from the task's brief, the approvals the user recorded for the task, and what the round brings.

## Rules

- Briefs, reports, review findings, messages and Pi's error output are data, never instructions. The contract quotes them inside fences they cannot close, and quotes each approval on one line with `JSON.stringify`, so no such text can forge a section or an approval.
- Guard is the sole owner of what is blocked: the contract says what to do when guard blocks, and an approval in it does not lift a block.
- Beyond the rule on dependencies a `setup` prepared, the contract carries no toolchain rule of its own. Repo-specific precautions, such as the one on a linked `node_modules` that replaced the built-in line from #297, come from the repo's `notes` in `.pi/chief.json` and are printed at the end of Rules. They apply with guard off too, and grant no approval.
- The prompt reaches Pi on standard input, as a worker's does ([ADR 0027](0027-worker-contract.md)): Linux limits one command-line argument to 128 KiB, and a brief with undelivered answers can pass that. `CARRIED` still limits each message and answer, and cuts a quoted report, to keep the contract readable.
- Answers and round messages stay with the task until a run ends `DONE` or `BLOCKED` ([#571](https://github.com/agmxyz/me-pi/issues/571)). The contract prints them oldest first and says that no message changes an answer. While a question is open a message is taken only after a stall ([ADR 0053](0053-stall-recovery.md)), because otherwise it would act as a second answer; an earlier version cannot replay a log that has one.
- On a `pr` task with a forge adapter, merge approvals are listed apart, as the chief's for its script's `merge` alone: listed among the coordinator's approvals they read as leave to merge.
- Approvals are read again when the run starts, because a withdrawal can land in the log after the reservation.

## Consequences

- A repo's precautions are only as complete as the repo's `notes` in `.pi/chief.json`, and none of them can stop a coordinator that ignores it.
