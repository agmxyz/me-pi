# Coding standards

- Each invariant and state transition has one owning module. Change the rule there; callers request outcomes rather than adding their own special case or copy of it.
- Report partial, unknown, or unavailable outcomes distinctly from success at the interface.
- Keep a compatibility path only for a named consumer, with its removal condition. Delete the exports, tests, and doc references a change makes obsolete.
- Tests for a lifecycle change cover the affected cancellation, timeout, partial-work, cleanup, and recovery paths.
- Tests that touch the file system, git, Pi settings, or spawned processes run inside `mkdtemp` fixtures with `HOME`, `TMPDIR`, and `PI_CODING_AGENT_DIR` pointed there; the real `~/.pi`, `~/.agents`, and this checkout's git state stay untouched. Pure in-memory tests need no fixture.
- A guard change adds each bypass found while making it as a row of the must-ask table in `test/guard.test.ts`.
- Test observable behavior or real contracts at the highest practical seam; skip tests that mirror implementation, assert mock setup, duplicate existing coverage, test test-only helpers, or lock exact prose (docs, skills, or error wording) unless that exact string is an external contract; each new or tightened behavioral test fails against the fault it guards (the pre-fix bug or missing behavior) and passes with the fix.
- A contract change updates its tests and affected `docs/`, `skills/`, and `README.md` text in the same change. Docs hold only what code cannot say: why, safety limits, workflows, and gotchas.
- A `render(width)` never returns a line wider than `width` and never gives a child more width than it got.
- Code carries no comments: `npm run comments` fails on a new one in the files `scripts/comment-ratchet.ts` lists. Say it in a name or a test; record a non-obvious decision as an ADR in `docs/adr/`, and file an issue for a known gap. `comment-baseline.json` holds each file's allowed count and only goes down (`npm run comments:update`).
