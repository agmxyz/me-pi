# The script merges pull requests pinned to their gated commit

On 2026-11-28 we decided that PR delivery is one landing with a base fixed when the task is added, and that the chief's script, not the chief or a coordinator, merges a gated PR pinned to its head. A coordinator pushes its task branch and opens one PR without approval, because the landing itself authorises that. The chief may merge into an unprotected base such as a spec branch; a merge into a protected base (the default branch, a PR-only branch, or a branch whose rules cannot be read) needs the user's approval of a request the script builds from the gate's facts. Forge operations go through an interface; GitHub is the only adapter. Without an adapter, a coordinator delivers and merges by contract on the user's explicit words, and the chief accepts the report rather than verifying the merge.

## Considered options

- **The chief never merges.** Rejected: safe spec-branch merges need no user intervention.
- **Merge by contract everywhere.** Rejected: only a prompt would protect the default branch, since guard has no `gh pr merge` rule; the script is the only gate.
- **Raw `gh` by the chief.** Rejected: the script owns the gate, pinned merge and recorded result.
- **A second forge identity unable to merge into the default branch.** Rejected: re-read the base immediately before merging instead, accepting the remaining race.
- **Deliver after a `branch` landing.** Rejected: delivery would be another step after a task was already done.
- **A separate spec landing.** Rejected: the base distinguishes the flows.
- **Local merges of ticket branches into a spec branch.** Rejected: each ticket gets its own PR and CI.
- **Standing approvals.** Rejected: the landing itself authorises the task-branch push and PR, so no standing approval mechanism is built. Repo-wide standing merge approval is separately excluded.
- **Approve push and PR separately.** Rejected: ordinary task-branch delivery is part of the landing.
- **Free-text approval only.** Rejected: a stored request lets the user approve what the chief actually proposed with one keypress.

## Consequences

- A retarget of the PR between the script's last read of its base and the merge remains possible. The race is accepted: a writer can already merge into the default branch by PR.
- The path without an adapter is untested on a real forge, and it cannot verify a merge or clean up automatically.
- `gh pr update-branch` cannot pin the head it updates, so the script brings a PR up to date through the REST `update-branch` call with `expected_head_sha`.
- With the repository setting `allow_update_branch: false`, that REST call still succeeded (PR #291, 2026-11-30): the setting does not block it.
