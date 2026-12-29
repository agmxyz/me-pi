# The script merges pull requests pinned to their gated commit

> **Amended by [ADR 0054](0054-chief-repo-config-trust-and-automerge.md).** A committed `.pi/chief.json` may set `"autoMerge": true`, which applies only after the user trusts the file's sha256 with `/chief trust`.

On 2026-11-28 we decided that PR delivery is one landing with a base, and that where the forge has an adapter the chief's script, not the chief or a coordinator, merges a gated PR pinned to its head. A coordinator pushes its task branch and opens one PR without approval, because the landing itself authorises that. The chief may merge into an unprotected base such as a spec branch; a merge into a protected base needs the user's approval. Without an adapter, a coordinator merges by contract on the user's explicit words, and the chief accepts the report rather than verifying the merge.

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
- Chief merge and update attempts take a per-base lock and persist a one-hour turn across an update, re-review and re-gating. Another chief task on that base must wait; different bases do not. A recorded merge, failure or user wait frees the turn, and the deadline permits recovery from a stopped holder or stalled CI. Retrying an unexpired turn does not extend its deadline. Expiry permits takeover but does not establish a FIFO queue or guarantee which contender proceeds next.
- A merge whose outcome is unknown keeps its intent, and `round`, `drop`, `cleanup` and `hold` are refused. `merge` releases it ([#572](https://github.com/agmxyz/me-pi/issues/572)) when a fresh read shows the PR closed, or open at the gated commit after a rejected retry. If the PR is open but red, conflicting or no longer authorized, it releases it one hour after the intent. A first request that lands after that is recorded as a merge by hand, unless the checkout has newer commits, which `status` reports, or the task was dropped. An unreadable PR, rules or CI never releases it.
- The turn coordinates only this chief state directory. External writers and forge operations whose outcome is still unknown after the deadline can race a later turn; the deadline trades complete serialization for bounded recovery. Gates and merge approvals remain pinned to their commits, and every updated head needs a new review and gate.
