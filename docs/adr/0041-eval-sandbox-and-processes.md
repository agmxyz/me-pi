# Every eval attempt runs Pi in an isolated sandbox that cannot touch the live rig, and every process it starts is swept before anything is measured or removed

Eval runners build one isolated Pi home per attempt. Pi starts under `env -i` with only the sandbox env, loads me-pi from a history-less clone, and gets no credential or user config from the live machine. This keeps a real-spend eval from changing the user's rig, pushing with their keys, or reading the hidden oracle; a run compares the live `~/.pi/agent` settings before and after. A stop from any path (cap, timeout, end, error, signal) ends the same way: stop the target, then sweep every process tied to the sandbox's directories. Nothing is measured until the sweep is done, so no process can change the worktree under the measurement, and nothing is deleted under a process that survived.

## Rules

- The sandbox trusts its project (`defaultProjectTrust: "always"`, `--approve`): the me-pi clone holds `.agents/skills`, so Pi 1.6 would ask to trust the project, and nobody is there to answer.
- OpenSSH reads `~/.ssh` from the passwd home, not `$HOME`, so a sandboxed `HOME` does not hide the user's keys. Git is told to refuse the ssh transport (`protocol.ssh.allow=never`) instead.
- The runner sets no `GIT_SSH_COMMAND`: it leaks into the target's own tests, and a target that asserts it is unset then fails its check.
- macOS caps Unix socket paths near 104 bytes, so the tmux socket and the sandbox's `TMPDIR` are short paths under `/tmp`, not directories inside the sandbox root.
- The synthetic suite's hidden tests and references are the runner's oracle. Deleting `evals/synth` from the clone's tree is not enough, because `git show` recovers it from git's objects; the clone is restarted as one commit with no history.
- Killing the tmux session does not reach delegate workers: they run detached in their own process groups, name the sandbox only in their environment, and have their cwd in the worktree. So processes are found by command line and by working directory.
- `lsof` exits 1 when it could not inspect some processes; its output for the rest is still complete. A signal that fails with EPERM means the process exists and is not ours, so it counts as alive.
- `finally` does not run when a signal ends the process, so the SIGINT and SIGTERM handlers run the cleanup themselves.

## Consequences

- A change to the live `~/.pi/agent` during a run is only reported as a warning, since it may be the user's.
- A sandbox with a process that survived SIGKILL stays on disk and is reported.
