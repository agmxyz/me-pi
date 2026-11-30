# The coordinator contract is filled from CONTRACT.md alone and fixed once the row moves past launch, and only the user's recorded, non-inferred words authorise an action, with merge kept for the chief

CONTRACT.md beside `batch.ts` holds the only text of the coordinator contract. `contract` fills the placeholders that CONTRACT.md's tables declare and keeps no copy of the text. It writes the contract only between a row's `launch` and its next event, so what the coordinator was told cannot change underneath it. Approvals are recorded in the user's words. An approval recorded with `--inferred` never authorises anything until the user confirms it. A coordinator may hold any confirmed approval except `merge`, which only the chief acts on, and only after the PR head's checks pass.

**2026-11-30:** The `batch-chief` skill this record describes was retired by #231; its helper and tests are gone, and the record stays as history.

## Rules

### Contract generation

- `contract` reads its text, placeholder table and kept-as-written table from CONTRACT.md and holds no copy of them.
- `contract` writes `<run dir>/contract-<n>.md` only between `launch` and the row's next event. A rerun in that window rewrites the run's own derived file.
- `fill` replaces placeholders in one pass, so a value (a user's quote) is never filled itself.
- The table's default `<lenses>` names `<review point>`, so a default taken from the table is filled itself.
- `contract` refuses a placeholder in the contract text that neither table declares, because it would reach the coordinator unfilled. It reads the unfilled text, so a user's quote holding `<...>` is not taken for a placeholder.
- `prompt` requires the contract file only on the task round. Later rounds follow a report, which the contract made the coordinator write.

### Contract content

- The contract names its own stop conditions as BLOCKED reasons, because `implement-me-pi` stops only for its closed list and reason (4) is "a stop condition your contract names itself".
- SKILL.md's export of `ME_PI_STATUS_LOG` must use the path `status` reads (`statusLogPath`).
- CONTRACT.md quotes guard's unattended refusal up to the end of its first sentence, with the risk elided. A test keeps the quote matched to guard's text.
- The contract-boundary test is regression evidence only. It does not replace a human reading Task, Authorised and Rules together.

### Approvals

- `confirmedApprovals`: when approvals cover a row but every one is inferred, the result is a refusal. An inferred scope never authorises an action until the user confirms it.
- `authorisedActions` gives the coordinator one line per confirmed approval covering its row, except `merge`. Having none, or only inferred ones, is a reason to refuse, the same way `launch` and `merge` refuse an inferred scope.

### Merge gate

- `checkFailures` reads `statusCheckRollup`, which belongs to the head commit. Every required check must be present and passed, and no other reported check may be failing or pending.
- `checkFailures`: when the base rules are unknown, at least one check is required.

## Consequences

- A change to the coordinator's instructions goes through `prompt` once the row has moved.
- A launch without a confirmed push approval, or a merge without a confirmed merge approval, is refused.
