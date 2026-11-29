# PR delivery asks only for the merge into main through a request

On 2026-11-28 we decided that a coordinator makes an ordinary, non-force push of its named task branch to a named remote and opens one PR against its base without approval; on the adapter-backed path only a merge into `main` needs the user's approval; without an adapter every merge needs the user's explicit words. The script builds a merge request from gate facts, and the user's keypress approves its action and target at the gated head. Explicit “merge when green” for named tasks is recorded in the user's words without a head pin: the script voids it after `ASKED(user)` or two consecutive failures, and the chief calls `hold` on scope growth or an unresolved Medium-or-higher finding.

## Considered options

- **Standing approvals.** Rejected: the landing itself authorises the task-branch push and PR, so no standing approval mechanism is built. Repo-wide standing merge approval is separately excluded.
- **Approve push and PR separately.** Rejected: ordinary task-branch delivery is part of the landing.
- **Free text only.** Rejected: a stored request lets the user approve what the chief actually proposed with one keypress.

## Consequences

- A request grants nothing; a moved head voids head-pinned approval, not merge-when-green. Every request has an id checked on approval or denial. Merge accepts only an approval from the gate-built merge request or the task-bound merge-when-green request, never free-text approval.
- The box's action, target and facts are not chief text; the labelled why and review judgment are.
- Other protected actions use the same request box, and guard remains independent of approval.
