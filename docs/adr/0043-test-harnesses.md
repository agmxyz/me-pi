# Tests run in a sealed temp environment, drive the code the way Pi does, and pin contracts with fail-closed checks and stated margins

Tests point `HOME`, `TMPDIR` and `PI_CODING_AGENT_DIR` into a temp dir before importing the code (the rule is in `docs/coding-standards.md`). Because the extensions run inside Pi, tests drive them through Pi's real components, theme and event bus, so each such test encodes a fact about Pi that the test code alone does not explain. Structural checks fail closed, so a silent change cannot make a test pass vacuously, and a threshold records why it sits where it does.

## Rules

### Facts about Pi the tests reproduce

- Pi inverts a diff's changed words through chalk, which emits no styles when output is not a terminal, so compact-tools tests set `FORCE_COLOR=3`.
- Pi redraws a running row every second. A test settles every running row, or the timer keeps the process alive.
- Pi learns a row's height as it draws it, then sends a click to the line under it: a click test renders before clicking.
- Pi's `createEventBus()` calls a listener before `emit` returns; the chief asks guard its state that way, so the chief tests' fake Pi uses the real bus.
- Pi expands `~/` to `$HOME` and `file:` paths to file URLs, so the write fence is tested to refuse them even where they would resolve inside the output directory.
- Pi's confirm dialog closes with no answer when its abort signal fires; guard treats that as a block.

### Fail-closed checks

- `overWide` reports a compact-tools row that draws nothing, and the delegate widget's width test fails on an empty render: an empty row proves nothing about width.
- The `scopeWorkerPrompt` test asserts the real `GLOBAL_AGENTS.md` still has its `(coordinator only)` headings, because a renamed marker would make the filter keep the section silently.
- `creditUrls` returns every `url:` value on every frontmatter line, at any nesting and in block or flow style, so a layout the scan does not model is still checked instead of reading as "no credits".
- `test/implementation-skills.test.ts` pins the wording of `implement-me-pi` (a coordinator that writes its own change, its closed list of stops, its steps) and the recovery and migration sections of the delegate guide: these are prose, and nothing else fails when a rule is reworded away.

### Margins

- Wrap-up cost is compared with a tolerance because 0.8 × 12 is 9.600000000000001 in floating point.
- An infra retry keeps the first attempt's deadline. A clock restarted on retry would end near 4000 ms (1 s first attempt + 3 s), so the test asserts under 3500 ms, leaving 500 ms for CI.
- Every wait in `test/chief.test.ts` for the detached wrapper or the fake pi uses the one deadline `WAIT_MS` (120 s). The longest loop it replaced ran up to 300 passes of a 50 ms sleep and one `status` process, so 120 s is no shorter as long as a `status` process takes at most 350 ms; that time was not measured.

## Consequences

- A change in any of the reproduced Pi behaviours shows up as a failing test rather than a silent mismatch.
- Rewording a pinned skill or guide phrase requires updating the test in the same change.
- Changing `LIMITS.wrapUpShare` or retry timing requires recomputing the thresholds.
