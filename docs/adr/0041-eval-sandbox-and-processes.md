# Every eval attempt runs Pi in an isolated sandbox that cannot touch the live rig, and every process it starts is swept before anything is measured or removed

Eval runners build one isolated Pi home per attempt. Pi starts under `env -i` with only the sandbox env, loads me-pi from a history-less clone, and gets no credential or user config from the live machine. This keeps a real-spend eval from changing the user's rig, pushing with their keys, or reading the hidden oracle; the live rig is snapshotted before and after so any change shows up. Delegate workers run detached in their own process groups, so killing the tmux session does not reach them. A stop from any path (cap, timeout, end, error, signal) therefore ends the same way: stop the target, then sweep every process tied to the sandbox's directories. Nothing is measured until the sweep is done, and nothing is deleted under a process that survived.

## Rules

### Sandbox home and environment

- `createSandbox` points HOME, TMPDIR and PI_CODING_AGENT_DIR (= `$HOME/.pi/agent`, where delegate.json and the worker auth fence also resolve) inside the sandbox. Pi loads me-pi from a clone of `ref` through settings, as workers do. It never runs `install.sh` and never touches live settings or the live checkout.
- `Sandbox.env` is the whole environment for Pi; nothing else is inherited.
- `SandboxOptions.auth` is an eval credential linked as the sandbox's auth.json, never the live `~/.pi/agent/auth.json`. `refuseLive` refuses auth and package paths under the real home's `.pi/` (`SandboxOptions.realHome`).
- `SandboxOptions.packages` (full-rig) are loaded before me-pi, as the live rig does.
- Settings set `defaultProjectTrust: "always"` because the clone holds `.agents/skills`. Without it Pi 1.6 asks to trust the project and never reaches the prompt; the live rig trusts me-pi.
- `piCommand` in `evals/live.ts` passes `--approve` for the same reason, so every sandboxed Pi (the routing runner and the A/B runner) gets it. The target is a remote-less clone, so its project resources (e.g. `.agents/skills`) load as in the live rig, and nobody answers the project-trust prompt.
- `coordinatorEnv`: Pi runs under `env -i`, so it inherits no GitHub token. OpenSSH reads `~/.ssh` from the passwd home, not `$HOME`, so git refuses the ssh transport through `protocol.ssh.allow=never` with `GIT_TERMINAL_PROMPT=0`: the agent cannot push with the user's keys.
- `coordinatorEnv` must not use `GIT_SSH_COMMAND`. It leaks into the target's own tests (piops asserts it is unset for local clones) and fails their check.
- `coordinatorEnv` sets `ME_PI_UNATTENDED=1` for both arms: nobody answers a dialog, so guard refuses instead of waiting.
- `PI_LIVE_TIMEOUT` is set from the runner's timeout because pi-live.sh reads its settle timeout from the env it inherits. The runner's own timer stops Pi at the same bound.

### Repos, clones and the oracle

- `SandboxOptions.repo` and `Task.repo` are cloned and never modified. `cloneAt` removes the remote so nothing in the clone can reach the source repository.
- The synthetic suite's hidden tests and references are the runner's oracle, and no agent may read them from me-pi, in the tree or in git's objects. `createSandbox` deletes `evals/synth` from `src` and restarts `src` as one commit with no history (`Sandbox.src`). `Sandbox.commit` records the commit `ref` resolved to in `repo`.
- Because `src` has no history, `evals/run.ts` reads recorded hashes from the source repo at `sandbox.commit`. The sandbox copy's hashes would not match.
- Synthetic targets (`fixtureRepo` and `targetEnv` in `evals/ab.ts`) are built with a fixed identity, fixed dates and no user config, so the target's first commit (the attempts' base) is identical every sweep.
- `liveSnapshot` hashes what a run must leave untouched in the live rig. It leaves out Pi sessions and checkouts on purpose, because the user may be working.

### Sandbox directories and sockets

- `sandboxDirs` lists every directory a sandbox owns. Processes are found by these, and `removeSandbox` deletes them.
- macOS caps Unix socket paths near 104 bytes. `socketOf` puts the tmux socket under `/tmp`. `Sandbox.tmp` is a short `/tmp/mpe-XXXXXX` rather than a directory inside `root`, so a target's own sockets under TMPDIR fit.
- `createSandbox` keeps the unresolved `/tmp/mpe-…` path (not `/private/tmp/…`) because the short path is the point; the sweep resolves it when matching working directories.

### Finding and sweeping processes

- `startTarget` registers one `halt` per target. `halt` kills the tmux session, then runs `sweepProcesses` over `sandboxDirs` plus the pane pid.
- `panePid`: the pane's process is Pi itself, because `env -i` execs it.
- `processesWith` finds processes by command line (`pgrep -f`, path as a literal string) and by working directory (`lsof`). Delegate workers name the sandbox only in their environment and run with cwd in the attempt's worktree, so the command line alone misses them.
- `pgrep` exiting 1 means nothing matched. `lsof` exiting 1 means some processes could not be inspected, and its output for the rest is still complete.
- `alive`: ESRCH means no such process. EPERM means the process exists but is not ours to signal, so it counts as alive. Any other error propagates.
- `signal` skips a pid that exited in between, and also one it may not signal (EPERM), so the rest are still signalled. The skipped EPERM pid stays alive for the sweep to report as a survivor.
- `sweepProcesses` waits up to `graceMs`, then sends SIGTERM, then SIGKILL. It throws when any process survives SIGKILL.
- `survived`: a sandbox root where a process survived SIGKILL is never deleted.

### Attempt lifecycle and shutdown

- `runAttempt` halts in `finally` before measuring, because an implement worker's shutdown WIP commit would race the measurement.
- `runAttempt` stops when the deadline passed while Pi started, since nothing halted it then.
- The watchdog reads the session log through `completeLines`. Pi is still writing it, and a half-written last line would throw outside any cleanup.
- `shell` runs setup and check commands asynchronously, so the watchdogs of parallel attempts keep ticking. It kills the command's process group at `limitMs`.
- `finish` runs once, from the normal end or a signal, and removes nothing until every started target is halted. `finally` does not run when a signal ends the process, so the SIGINT/SIGTERM handlers call `finish` first.

## Consequences

- A change to the live `~/.pi/agent` during a run is reported as a warning after the run, since it may be the user's.
- A target whose tests check `GIT_SSH_COMMAND` still passes its own check inside an attempt.
- A sandbox with a process that survived SIGKILL stays on disk and is reported.
