# A run's guard state is the one the chief's session recorded on the lease when the run was reserved, set only by the user through the extension, defaulting to on, and nothing runs unguarded while a guard-on state is unrecorded

Whether a coordinator run is guarded is fixed when the run is reserved, from the guard state the chief lease records, and the run keeps it for its whole life. That state reaches the lease only through the extension in Pi's own process, which relays the user's `/guard` choice. A model's `bash` or `chief` tool runs the script as a separate process, so a model cannot turn guard off for its own runs.

Every new lease starts with guard on. When the user turns guard on again after a recorded off and that recording fails, the lease still says off, and the recorded off would leak into new runs: the extension therefore blocks the session's `bash` and its `chief` tool, the model's two ways to start a run, until the recording succeeds.

## Consequences

- A failing script can stall the chief's `bash` and `chief` tool until the recording succeeds; the user is told and can type `/guard on` again.
- The `chief` tool, added after this decision, is a second way to start a run beside `bash`, so it takes the same block; it passes the session and generation the extension holds, so the script's lease check is unchanged.
