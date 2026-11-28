# The script merges pull requests pinned to their gated commit

On 2026-11-28 we decided that the chief's script merges a gated PR pinned to its head: the chief may merge into a spec branch, while a merge into `main` requires the user's approval. Forge operations go through an interface; GitHub is the first adapter. Without an adapter, a coordinator delivers and merges by contract on the user's explicit words, and the chief accepts the report rather than verifying the merge. That fallback ships untested. This supersedes the earlier decision that the chief never merges and the merge prohibition in ADR 0004.

## Considered options

- **The chief never merges.** Rejected: safe spec-branch merges need no user intervention.
- **Merge by contract everywhere.** Rejected: a prompt alone would protect `main`; guard has no `gh pr merge` rule.
- **Raw `gh` by the chief.** Rejected: the script owns the gate, pinned merge and recorded result.

## Consequences

- A moved head invalidates the gate and any approval; the merge commit is recorded after reconciliation.
- The fallback cannot verify a merge or clean up automatically.
