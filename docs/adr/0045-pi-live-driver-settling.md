# pi-live.sh infers Pi's state from the screen and never resends a prompt that may have been delivered

The live-test driver controls Pi through tmux or a herdr pane. tmux cannot report Pi's state, so readiness is inferred from the screen; and since a prompt costs money, a resend happens only when the failure proves the prompt was dropped.

## Rules

- `settle` treats Pi as settled when the screen stops changing for `SETTLE_S` seconds (the delegate widget ticks while work runs).
- `cmd_start` sets an EXIT trap to kill the tmux session until it prints the target, because a failed start prints no target and nothing else could stop the session.
- `cmd_ask` on herdr retries only an `agent_prompt_stalled` failure (a prompt sent while Pi is still reloading is dropped), once; any other failure may have delivered the prompt, and a resend would pay for it twice.

## Consequences

- A screen that stays unchanged for the settle window while Pi is still working is read as settled.
