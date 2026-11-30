# A run's guard state is the one the chief's session recorded on the lease when the run was reserved, set only by the user through the extension, defaulting to on, and nothing runs unguarded while a guard-on state is unrecorded

Whether a coordinator run is guarded is decided once, at reservation, from the guard state the chief lease records for the session holding it, and the run keeps it for its whole life; it follows the user's `/guard` choice in the chief's session, not anything a process inherits. Guard decides what it blocks (`packages/pi-workers/extensions/guard.ts`), and the chief script names no command (**2026-11-30:** but for the contract's line on a linked `node_modules`, below). The guard state reaches the lease only through the extension in Pi's own process, which asks guard for it at the claim, takes it from guard after every `/guard on|off`, and records it on the lease as the user's. The extension holds no rule of guard's; it only relays guard's state through `GUARD_QUERY_EVENT` and `GUARD_STATE_EVENT`. A model's `bash` runs the script as a separate process, and that process cannot turn guard off for coordinators. Every new lease starts with guard on, so while a guard-on state is unrecorded the previous recorded state (off) would leak into new runs; the extension therefore blocks every path that could start a run until the recording succeeds.

## Rules

### Who owns and records the state

- What guard blocks is guard's alone to say; `skills/chief/chief.ts` names no command, and the contract's rules name none either. **2026-11-30:** Except one line on a linked `node_modules`, which guard does not cover ([ADR 0016](0016-chief-contract-and-approvals.md)).
- The env variables a session starts with (`ENV_GUARD`, `ENV_UNATTENDED`, `GUARD_OFF`) are imported from their owner, `delegate-env.ts`, and not redefined.
- `guardState` (`guard on|off`) is taken only from a `user` caller (the extension); the guard state of the chief's session is the user's, never a process's.
- `guardState`: run as a process, which is all a model's `bash` reaches, the script records no guard state.
- A lease starts with guard on (`foldLease`). `guardState` appends `lease-guard` only when the requested state differs from the lease's: `on` on a fresh lease records nothing, a repeated request records nothing, and `on` after a recorded `off` is recorded.
- `guardState`: a session that does not hold the lease records none, and the next lease starts with guard on.
- `guardLine`: only the user changes guard; an approval does not reach guard, and a live run keeps the state it started with.

### Starting a run

- `start`: a run starts with the guard state the chief's session has when the run is reserved; `start` copies the lease's guard state into the reservation, and the run keeps it whatever the session does later (`Task.unguarded`).
- `start`: with no guard state recorded, the run is guarded, whatever the launching process inherited.
- `applyEvent` refuses a `launch`/`round`/`answer` carrying `guard: "off"` unless the held lease says its session has guard off. The caller cannot set it.
- `startPi` sets `ENV_GUARD=off` only for a run reserved unguarded. Otherwise it deletes `ENV_GUARD`, so nothing the wrapper inherited can say off.
- `start`: after the user types `/guard off` in the chief's session, the next run, including an answer's, starts unguarded.
- `start`: a round takes the state current then too; with guard on again, the command is blocked again.
- `start`: a takeover between the reservation and the wrapper's start leaves the run as it was reserved; the new chief's lease starts with guard on, so its round is guarded.
- `status` / `start`: a cancelled run is shown as it started; a retry after `/guard on` starts a new session, guarded.
- `reconcile` / `start`: a lost run recorded by reconcile is shown as it started; a retry with guard still off is unguarded again.
- `status`: `status` shows the task whose run was unguarded, after the run too; a task launched after a toggle takes the new state, while an earlier task's run is still shown as it started.
- `contract` / `fold`: a run reports what guard blocked, with guard's reason, and the chief has it as a question.

### While the state is unrecorded

- `recordGuard` is called at the claim, before the session can start a run, and on every `GUARD_STATE_EVENT`.
- A recording that fails is shown once and kept as `Held.unrecorded`; every look and every typed `/chief` command tries again first, saying nothing more.
- A session displaced since holds no lease, so its retried guard state is refused by the script.
- While `unrecorded.enabled`, the `tool_call` handler blocks `bash`, which is the model's only way to `launch`, `round` and `answer`.
- While `unrecorded.enabled`, the user's `/chief answer` is refused before the script is asked: the run it starts would be unguarded.
- While `unrecorded.enabled`, `wake` sends no wake: a session whose bash is blocked could not read `status`.
- An unrecorded `/guard off` leaves runs guarded and blocks nothing.

## Consequences

- A model cannot turn guard off for its own runs; only the user's session command can.
- A run that is already live keeps its guard state after `/guard on` or `/guard off`, and the command output says so.
- `status` and `state` show `unguarded` for such runs and leases.
- A failing script can stall the chief's bash until the recording succeeds; the user is told and can type `/guard on` again.
