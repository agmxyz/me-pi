# Test audit rubric

Classification and evidence contract for `test-audit` (used both by read-only shard workers and inline audits). Read every test body alongside its owning production code; classify from code, never from test titles or file names. Operate read-only: inspect code and return structured findings.

Your brief gives you the repository path, review SHA, documented standards and test invariants, and the test files you own.

## Evidence and invariant rules

- **Ground every finding in code.** Cite exact `file:lines` for both the test body and the owning production code path (`Target code`).
- **Verify every cover.** Any `Subsumed` or `Merge` finding names the exact covering test `file:lines` after reading that test body and confirming it exercises the same branch, invariant, and failure mode.
- **Respect mandated tests.** A test required by a documented standard or invariant in the brief (for example: a security bypass table, invariant sweep, compliance check, or isolation requirement) is **mandated**. Keep mandated tests out of `Delete`; report one only with action `Fix` or `Tighten` (when it is **dead**, **fault-blind**, **tautological**, or a **change-detector**).
- **Keep complementary seams.** A unit test pinning a pure boundary condition and an integration test exercising the full pipeline are **complementary** when each catches faults the other misses. Mark a test **subsumed** only when the stronger test catches every fault the weaker one catches.

## Classification buckets

Assign each finding to the primary bucket that best explains the defect:

1. **Tautological / mirror**
   - Re-implements production logic inside the test to compute the expected value, asserts its own mock/stub setup instead of production behavior, or tests a test-only helper rather than production code.
   - *Proof:* cite both the mirrored logic or mock echo in the test and the bypassed production path.
   - *Action:* `Delete` (when covered at a real seam) or `Tighten` (replace with an independent **oracle** against production code).

2. **Change-detector / prose-mirror**
   - Pins internal helper calls, private state, mock call counts or ordering, or exact prose (docs, prompts, skills, UI copy, error text) where no external protocol, wire format, or documented contract requires that structure or wording.
   - *Proof:* show the internal wiring or uncontracted prose pinned and why a behavior-preserving refactor or copy edit breaks the test without breaking callers.
   - *Action:* `Delete` (when the observable contract is covered elsewhere) or `Tighten` (assert the observable **seam** outcome instead).

3. **Subsumed / duplicate**
   - Covers a branch and invariant already proved by a stronger test at a higher or cleaner **seam**, repeats permutations hitting the exact same production code path with no distinct failure mode, or guards a relic of a removed or unreachable feature.
   - *Proof:* cite the exact covering test `file:lines` (or removed-feature code `file:lines`) and confirm identical branch and failure mode.
   - *Action:* `Delete` or `Merge` (fold any unique input row or assertion into the covering test).

4. **Type-system / trivial-wiring**
   - Asserts guarantees the compiler, type checker, linter, or runtime already enforces: constant-value mirrors, deleted-export tombstones, trivial pass-through getters with zero branching, or runtime shape checks redundant with static types.
   - *Proof:* cite the static guarantee or trivial production definition.
   - *Action:* `Delete`.

5. **Weak / dead / fault-blind**
   - Asserts only no-exception (`doesNotThrow`), truthiness, non-empty output, or exit code without verifying an observable outcome; exits or short-circuits early (fixture setup, guard skip, mismatched mock, unreachable assertion) before exercising its claimed target branch (**dead**); or fails the **oracle** check below.
   - *Proof:* cite the early-exit line (for **dead** tests) or name one concrete, realistic **mutant** (production fault) that leaves the test green.
   - *Action:* `Fix` (dead or mis-targeted test guarding real behavior), `Tighten` (add the missing observable assertion), or `Delete` (behavior already guarded by a stronger test—cite it).

## Fault-blind oracle check

Apply this check to every non-trivial test you read:

> Introduce one realistic **mutant** in the production branch this test claims to guard (for example: invert a condition, drop a side effect, return a default or stale value, swap arguments, or skip cleanup). Would this test go red?

If the test stays green on a realistic mutant, file it under Bucket 5 (`Weak / dead / fault-blind`) and write down the exact surviving mutant in `Proof`.

## Confidence bar

- **High:** both test body and production code read directly; covering test `file:lines` verified in code (for Bucket 3); no conflict with documented standards; and no unreplaced historical bug-fix guard (verified via git history in step 3).
- **Medium:** grounded in code, but involves seam-granularity judgment, requires a lossless `Merge` or `Tighten` edit, or flags a narrow quirk whose history needs owner sign-off.
- **Low:** borderline redundancy, partial trace across an unread seam, or maintainability judgment call.

## Output shape

Return these four sections for the files you own:

### Findings

```markdown
#### <file>:<start>-<end> — `<test name>`
- **Bucket:** Tautological | Change-detector | Subsumed | Type-system | Weak/dead
- **Action:** Delete | Merge | Tighten | Fix
- **Confidence:** High | Medium | Low
- **Target code:** `<prod-file>:<lines>`
- **Proof:** <concrete code evidence; for Bucket 5, the early-exit line or surviving mutant>
- **Covered by:** `<covering-test-file>:<lines>` (required for Subsumed, Merge, or Bucket 5 Delete; `none` otherwise)
- **History check needed:** yes (<narrow edge case or historical quirk>) | no
```

### Clean files
- `<path>` — <tests> tests, <lines> lines

### Cross-file leads
- `<test-file>:<lines>` exercises `<prod-module / seam>` (check overlap against sibling suites outside this shard)

### Not verified
- <unread files, dynamic/generated tests not statically traceable, or blocked areas>
