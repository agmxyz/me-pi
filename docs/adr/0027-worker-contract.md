# Workers are read-only, non-nesting, network-off by default, bounded by a wrap-up budget below their hard limits, and configured through a dependency-free environment protocol

A worker reads, answers and stops: it gets no `delegate` tool, so delegation cannot nest, and the coordinator configures it through environment variables.

## Rules

- Web tools are opt-in per call, or per role in a profile the user writes; `resume` and `forkFrom` do not carry a call's `web: true` over. A worker with both local reads and the network could be steered by untrusted content into sending files out.
- MCP access on a follow-up comes from the current profile, never from the stored session, so removing it from a profile revokes it. The stored limits, skills and prompt stay as they were: continuing the same worker is what `resume` is for.
- The wrap-up budget sits below the hard limits and blocks tool calls once it is spent, so the model gives a final answer before a hard limit kills it without one.
- `parseBudget` throws on a malformed `ME_PI_BUDGET`, so the worker fails at start: no worker runs unbounded.
- The prompt goes to the worker on stdin: no argv size limit applies, and a leading `-` or `@` is not parsed as an option.
- `RECOVERY_POINTER` is an absolute path, because the failure handback that carries it reaches coordinators working in other repos, where a relative path would not resolve.
- `delegate-env` has no dependencies, and the standalone `extensions/guard.ts` shares its wire-protocol strings via a contract test rather than importing `packages/pi-workers/` ([ADR 0050](0050-standalone-guard-extension.md)).
- A worker's guard is always on: the worker inherits its coordinator's environment, even when guard is off there.

## Consequences

- A worker never starts further workers, and reaches the network only when the call or its role's profile sets `web: true`, or its profile enables MCP tools.
