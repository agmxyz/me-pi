# Tests run in a sealed temp environment, drive the code the way Pi does, and pin contracts with fail-closed checks and stated margins

Extensions under test read and write Pi settings, files under the agent dir, git state, and spawn processes and workers, so every test points `HOME`, `TMPDIR` and `PI_CODING_AGENT_DIR` into a temp dir (and seals git configuration) before importing the code; neither the tests nor the workers they launch can reach the real `~/.pi`, `~/.agents`, this checkout or the user's git configuration, and results do not depend on how the tests were started. Because the extensions run inside Pi, tests drive them the way Pi does — through Pi's real components, theme, event bus, tool-definition wrapper and host behaviours — so each such test encodes an external fact about Pi. Shared harnesses isolate each file and each test, control randomness through a single seam, and make structural checks fail closed so a silent change cannot make a test pass vacuously. Skill tests pin the wording that carries each skill's contract, and timing and cost thresholds sit unambiguously on one side of each limit with the reasoning recorded next to them.

## Rules

### Isolated home and environment

- `test/autocompact.test.ts`, `test/minimal-footer.test.ts`, `test/steps.test.ts` and `test/watch.test.ts` set `HOME`, `TMPDIR` and `PI_CODING_AGENT_DIR` to a temp dir before importing the extension.
- `test/helpers/test-home.ts` is imported first by every delegate test file (directly or through `delegate-harness.ts`), before any package module, because `delegate-config` reads the home directory when it loads.
- compact-tools tests: Pi's theme and renderers read the agent dir, so `HOME`, `TMPDIR` and `PI_CODING_AGENT_DIR` point into a temp dir, never the real `~/.pi`.
- `test/chief-extension.test.ts` points `HOME`, `TMPDIR` and `PI_CODING_AGENT_DIR` at the temp root, sets `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`, and deletes `ME_PI_UNATTENDED`, `ME_PI_RUN` and `ME_PI_GUARD`; its sessions are attended main sessions whatever started the test run.
- `test/chief.test.ts`: all files the tests create live under a temp root; the real `~/.pi` and this checkout are never used, and `pi` on `PATH` is the fake.
- `test/chief.test.ts`: `ME_PI_RUN` and `ME_PI_GUARD` are deleted at start: whatever started the tests, they are no delegate worker's and no session started with guard off.
- `gitRepo` (in `test/chief.test.ts`) strips every `GIT_*` variable and sets `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`, so neither git nor the script's children reach this checkout or the user's git configuration.
- `test/install.test.sh` keeps all HOME and package writes under `/tmp`.
- `test/install.test.sh` unsets Git environment overrides and points global/system Git config at `/dev/null`, so fixture Git operations do not load the user's signing policy or hooks.
- `test/install.test.sh` copies the candidate working tree's tracked files, not the previous commit; deleted tracked files stay absent and untracked user files are not treated as installer-owned resources.
- `run_skill_loader` empties `packages` in the fixture settings to disable package installation and network while probing resource discovery.
- Assertions match resolved paths (`/tmp` may become `/private/tmp`) and exclude random temp-path suffixes that could contain `-<digit>` when asserting on reply text.

### Delegate harness state

- Each test file imports the harness (`test/helpers/delegate-harness.ts`) in its own process, so `TEST_HOME`, `FAKE_BIN` and env snapshots are per file.
- `TEST_HOME` is scratch space for the fake pi binary, configs and pid files, and also the isolated HOME set up by `test/helpers/test-home.ts`.
- Multiple `setup()` calls in one test share one original environment snapshot (`setupEnvironments`), so the restore returns to the pre-test environment.
- `setup()` leaves the coordinator's opt-in status variables (`ME_PI_STATUS_LOG`, `ME_PI_SPEND_BUDGET_USD`, set by an eval-style session) unset unless a test asks.
- `setup()` turns same-model infra retries off (`infraRetryDelaysMs: []`) unless a test asks, because other tests classify the first attempt.
- `Math.random` is the persona randomness seam: per worker, one skin tone, then (non-scouts) chef or farmer (`test/delegate-widget-background.test.ts`).

### Driving code the way Pi does

- compact-tools tests render rows through Pi's own `ToolExecutionComponent` and theme.
- `FORCE_COLOR=3` is set in compact-tools tests because Pi inverts a diff's changed words through chalk, which emits no styles when output is not a terminal.
- Pi redraws a running row every second; compact-tools tests settle every running row (`finish`, `rawRow`) so the timer stops and the process can exit.
- A stand-in for the `plan` tool's step draws its call line from what its result left in the row state, so the call has nothing to draw until the result is in.
- Pi learns a row's height as it draws it, then sends a click to the line under it: the click test renders before clicking.
- The chief extension's fake Pi uses `createEventBus()` from Pi, which calls a listener before `emit` returns; the chief asks guard its state that way.
- Tests of the role/check migration error wrap the registered tool the way Pi's tool-definition wrapper hands it to its agent loop (`runToolCall` in `test/delegate-config.test.ts`).
- `initTheme` must run before any render test: Pi sets up its theme before any tool renders, and the Markdown theme needs it (`test/delegate-render.test.ts`).
- `renderCall` must handle empty arguments, because arguments are still streaming in when Pi first renders a call.
- Pi expands `~/` to `$HOME` and `file:` paths to file URLs, so `writeBlockedIn` refuses them even where they would resolve inside the output directory.
- Pi writes `a<NBSP>b/x.md` to `a b/x.md`; a symlink named with the NBSP must not decide the `writeBlockedIn` check.
- Pi's footer reads `usage.cost.total` from every tool result that has a `usage`, so a delegate result whose worker reported none must carry no `usage` key.
- Like Pi's dialog, a confirm whose abort signal fires closes with no answer; guard treats that as a block.

### Real processes, clocks and crash stand-ins

- `test/chief-extension.test.ts` exercises the extension against real git and the real process table.
- The chief script reads the system clock, so a deadline is passed by rewriting logged events' timestamps as older, not by mocking time.
- In `test/chief.test.ts` crash tests the test process stands in for the killed launch in the log and, in `runWrapper`, for the wrapper; `branchReported` deletes the test process from the fake process table so the run's wrapper reads as gone.

### Fail-closed and width checks

- `overWide` reports a compact-tools row that draws nothing at width 20, since an empty row proves nothing about width.
- Sweep rows use their own ids (`sweep-N`) so the compact-tools module's shared transcript, filled by earlier tests, has no call with them.
- Render width checks use real ANSI codes in the test theme so `visibleWidth` measures only visible text (`test/delegate-render.test.ts`).
- A delegate widget row that draws nothing proves nothing about its width, so the width test fails on an empty render.
- The `scopeWorkerPrompt` test asserts the real `GLOBAL_AGENTS.md` still has its `(coordinator only)` headings, because a renamed marker would make the filter keep the section silently (`test/delegate-worker.test.ts`).
- `creditUrls` in `test/skills-wiring.test.ts` returns every `url:` value on every frontmatter line, at any nesting and in block or flow style, so a layout the line-wise scan does not model is still checked (fails closed) instead of reading as "no credits".

### Independent statements of the spec and pinned wording

- The `LIFECYCLE` table restates the task lifecycle of `docs/chief/slice-1.md` independently of `skills/chief/chief.ts` (each state, the events that reach it from QUEUED, the commands it allows), so the test is a second, separate statement of the spec rather than a copy of the code's table.
- `test/implementation-skills.test.ts` pins the steps and rules of the `implement-me-pi` variant that won the synthetic A/B (draft B: 18/18 solvable, s5 3/3 blocked).
- The delegate guide's coordinator-recovery section defers unattended stopping to the skill's closed list instead of restating a rule that conflicts with it; the test asserts that deferral.
- `ticket-readiness` is model-invocable (`disableModelInvocation: false`): it is read-only, and "which tickets are ready?" should reach it without a slash command (`test/fixtures/user-skill-discovery-harness.ts`).

### Timing and cost margins

- With a 100 ms tool deadline (`wrapUpShare: 0.01` of a 10 s timeout) and a 10 s hard kill, a fake retry 1 s after spawn is always at least 900 ms past the tool deadline and about 9 s, less spawn time, before the hard kill (`test/delegate-models.test.ts`).
- An infra retry keeps the first attempt's deadline: a clock restarted on retry would end near 4000 ms (1 s first attempt + 3 s), so the test asserts under 3500 ms, leaving 500 ms for CI (`test/delegate-workers.test.ts`).
- An infra retry gets the cap left after the first attempt's spend: a $4.999 cost is above the $4.998 left after a $0.002 first attempt but below the $5 cap.
- A $11 cost is past the $9.60 wrap-up share (0.8) of a $12 cap but under the cap itself, so only the wrap-up cost limit fires.
- Wrap-up cost is compared with a tolerance because 0.8 × 12 is 9.600000000000001 in floating point (`test/delegate-worker-guards.test.ts`).
- Every wait in `test/chief.test.ts` for the detached wrapper or the fake pi goes through `waitUntil` with the one deadline `WAIT_MS` (120 s). The longest loop it replaced ran one `status` process, then up to 300 passes of a 50 ms sleep and one more `status` process, so 120 s is no shorter as long as a `status` process takes at most 350 ms; that per-pass time was not measured. The helper's own test, with a 200 ms deadline, asserts failure under 2000 ms: past the deadline it makes at most one more 50 ms sleep and one more read (`test/chief.test.ts`).

## Consequences

- Tests cannot reach the real `~/.pi` or `~/.agents`, and leftover env from one test does not leak into the next.
- A test that imports a module before setting the env vars could read or write the developer's real Pi state.
- Tests depend on a working `git` and `ps` on the host.
- compact-tools tests share module-level state and must choose ids that do not collide.
- Tests that simulate a killed launch or wrapper must remove or keep the test process's own pid in `procs` deliberately, since it plays those roles.
- A change in any of the reproduced Pi behaviours shows up as a failing test rather than a silent mismatch.
- Rewording the pinned skill phrases requires updating the tests in the same change.
- Changing `LIMITS.wrapUpShare`, the default cost cap, or retry timing requires recomputing these thresholds.
