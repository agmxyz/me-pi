# Model pools pick per-model thinking and model refs resolve to canonical provider/id like Pi

Delegate resolves a model ref to `provider/id` the same way Pi's `--model` does, so the worker it launches and the retry correlation agree with Pi.

## Rules

- An unknown ref in `delegate.json` passes through unchanged, because Pi may still accept a custom id or a `:thinking` suffix; an ambiguous ref fails as it would in Pi.
- `ModelRefRegistry.hasConfiguredAuth` is treated as optional because older Pi lacks it.
- Validating a model never inspects or returns credential material.

## Consequences

- A worker launched with a canonical ref matches the provider and model Pi reports in `auto_retry_start`.
