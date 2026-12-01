# Workers are read-only, non-nesting, network-off by default, bounded by a wrap-up budget below their hard limits, and configured through a dependency-free environment protocol

A worker reads, answers and stops: it gets no `delegate` tool, so delegation cannot nest, and the coordinator configures it through environment variables.

## Rules

- Web tools are opt-in per call: a worker with both local reads and the network could be steered by untrusted content into sending files out.
- The wrap-up budget sits below the hard limits and blocks tool calls once it is spent, so the model gives a final answer before a hard limit kills it without one.
- A malformed budget makes the worker throw at start: no worker runs unbounded.
- The prompt goes to the worker on stdin: no argv size limit applies, and a leading `-` or `@` is not parsed as an option.
- `RECOVERY_POINTER` is an absolute path, because the global policy that points to it is loaded in other repos.
- `delegate-env` has no dependencies, so `guard` can import it without an import cycle.
- A worker's guard is always on: the worker inherits its coordinator's environment, and `ME_PI_GUARD=off` there was decided for the coordinator.

## Consequences

- A worker cannot reach the network or start further workers unless the coordinator's call allows it.
