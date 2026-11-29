# One PR landing has a base; a spec branch is a base, not a second landing

On 2026-11-28 we decided that PR delivery is one landing, fixed at launch with its base: ticket tasks target `main`, while tasks for a spec target its spec branch, followed by a final PR to `main`. A coordinator finishes when its PR is green on its exact head. This gives both flows the same task model without a separate delivery stage.

## Considered options

- **Deliver after `branch`.** Rejected: delivery would be another step after a task was already done.
- **A separate spec landing.** Rejected: the base distinguishes the flows.
- **Local merges as in `implement-spec`.** Rejected: each ticket gets its own PR and CI.

## Consequences

- One task has one worktree, branch and PR; the base is fixed at launch.
- The four landings remain available, with `pr` the default for any change; local landings remain for local work and repos without GitHub.
