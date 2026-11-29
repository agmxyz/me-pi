# Classify comments

Your brief names a checkout (read-only for you) and one input file: a JSON list of `{id, at: "file:line[-endLine]", text}`, one entry per code comment, with `at` paths relative to the checkout. Classify EVERY entry. Read the code around each comment (the file, and callers when needed) before judging; do not classify from the comment text alone.

## Categories (exactly one per comment)

- `tautology`: repeats what the code beside it already shows (names, types, control flow, the test title, a section banner such as `// --- helpers ---`, a doc comment that restates the signature or summarises the body). A summary a reader could get by reading the function counts as tautology.
- `excuse`: admits or licenses a hack, shortcut, workaround, known gap, TODO/FIXME, "good enough for now", "best effort", a deliberately swallowed error, a magic sleep/timeout, a copy of logic owned elsewhere, or a brittle dependency on another module's internals. The test: would a reviewer without the comment call the code a defect or a hack?
- `stale`: refers to code, names, files, behavior, issues-in-progress or history that no longer match the checkout (verify against the code; give the evidence), or narrates a past change ("used to", "previously", "now we").
- `decision`: records a non-obvious choice or constraint that the code cannot show: why this approach over an obvious alternative, an external fact about Pi / the OS / a provider that forces the shape, an invariant other modules rely on, a security or data-safety rule.
- `unsure`: only when you truly cannot pick; say why. Keep this under 3% of entries.

A comment that mixes kinds takes the most consequential one: excuse > decision > stale > tautology.

## Output (write into your output directory)

1. `classification.json`: a JSON array with one object per input id, each id exactly once:
   `{"id": 12, "cat": "tautology"}`
   `{"id": 13, "cat": "stale", "why": "<evidence, one line>"}`
   `{"id": 14, "cat": "excuse", "issue": "<kebab-slug>"}`
   `{"id": 15, "cat": "decision", "adr": "<kebab-slug>"}`
   `{"id": 16, "cat": "unsure", "why": "..."}`
2. `issues.json`: one object per excuse slug: `{"slug", "title", "files": ["file:line"], "problem": "<what is hacky, 2-4 sentences>", "fix": "<what a proper implementation does, 1-3 sentences>"}`. Merge excuses that share one underlying hack into one slug.
3. `adrs/<slug>.md`: one ADR per decision slug. Group related decisions: aim for one ADR per design topic (typically 4-15 ADRs for a few hundred comments), never one per comment. Every decision comment's substance must survive in its ADR. Format:

   ```
   # <The decision as one sentence>

   <One paragraph: what was decided and why, in plain present-tense prose.>

   ## Rules

   - <each specific non-obvious rule or constraint from the comments, one bullet each, naming the file/function it governs in backticks>

   ## Consequences

   - <only consequences the comments or code state>
   ```

   State only what the comments and code support. Do not invent dates, rejected options, or history. Do not quote line numbers (they will shift).

## Final answer

Counts per category, the number of issues and ADRs, and any id you could not classify. Nothing else.
