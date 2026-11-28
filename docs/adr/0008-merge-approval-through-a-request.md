# PR delivery asks only for the merge into main through a request

On 2026-11-28 we decided that a coordinator makes an ordinary, non-force push of its named task branch to a named remote and opens one PR against its base without approval; only a merge into `main` needs the user's approval. The chief files a request, and the user's keypress approves its action and target at the gated head. Explicit “merge when green” for named work is recorded in the user's words and lapses when the task asks the user a question, on scope growth, two failures or an unresolved Medium-or-higher finding.

## Considered options

- **Standing approvals.** Rejected: no repo-wide standing merge approval is needed.
- **Approve push and PR separately.** Rejected: ordinary task-branch delivery is part of the landing.
- **Free text only.** Rejected: a stored request lets the user approve what the chief actually proposed with one keypress.

## Consequences

- A request grants nothing; a moved head voids merge approval.
- Other protected actions use the same request box, and guard remains independent of approval.
