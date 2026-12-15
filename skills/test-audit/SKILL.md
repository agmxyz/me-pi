---
name: test-audit
description: Read-only audit of a test suite for tautological, change-detector, subsumed, trivial, or fault-blind tests, ranked with code evidence.
disable-model-invocation: true
---

# Test audit

User entry: `/skill:test-audit` with an optional scope (paths, packages, or suites; defaults to the full test suite). One question: **which tests cost maintenance without catching realistic faults, and which ones are dead or fault-blind?**

This audit is read-only: inspect code and git history, and output the report. Modify test files or create tracker tickets only after the user approves a cut list.

[`RUBRIC.md`](RUBRIC.md) beside this file holds the classification buckets, fault-blind oracle check, confidence bar, and per-finding block shape. Read it once for an inline audit; for sharded runs, pass its path to each worker so the rubric stays in one place.

## 1. Pin and scope

Record `git rev-parse HEAD` and branch as the review SHA. If the working tree is dirty, note the modified files in the report so every `file:lines` citation states whether it reflects `HEAD` or the working tree.

Locate the repository's documented test rules and invariants: coding standards, contribution guides, ADRs, or `AGENTS.md`/`CLAUDE.md` sections that mandate specific test coverage (for example: security bypass tables, invariant sweeps, isolation fixtures, or contract matrices). Record their paths—or note their absence under `Not verified`—so **mandated** tests are preserved during classification.

Inventory every test file in scope with its line count and test-case count. Choose the execution mode from the inventory:

- **Inline** (small suite, roughly ≤ 6 files or ≤ 2,000 test lines): read [`RUBRIC.md`](RUBRIC.md) and audit every file in step 2 directly.
- **Sharded** (larger suite): partition the test files into balanced read-only shards (similar line and test counts per shard, keeping files that test the same production module in one shard). Dispatch one read-only worker per shard in parallel using your environment's subagent or delegation tool, passing: repo path, review SHA, documented standards/invariants paths, the path to [`RUBRIC.md`](RUBRIC.md), and the shard's exact test-file list.

**Ready:** review SHA, documented standards/invariants (or their absence), full test-file inventory (lines and test counts), and inline decision or shard assignments are recorded.

## 2. Read and classify

Apply [`RUBRIC.md`](RUBRIC.md) exhaustively to every inventoried test file. Read every test body alongside its owning production code and **seam**; classify from code, never from test titles or file names.

Collect from every shard (or the inline pass) the four sections defined in [`RUBRIC.md`](RUBRIC.md): grounded finding blocks, clean files, cross-file overlap leads, and any unread or blocked areas.

Re-dispatch or read inline any file missing from the shard outputs before moving on.

**Ready:** every inventoried test file appears with grounded findings, in the clean-files list, or explicitly under `Not verified`.

## 3. Reconcile across files and verify history

Merge shard outputs and run these four checks before ranking:

1. **Cross-file reconciliation:** compare overlapping tests across files (such as unit, integration, and end-to-end suites) and build the cross-file overlap matrix. Mark pairs **complementary** (keep both) when each catches faults at its seam that the other misses; mark the weaker test **subsumed** only after reading both bodies and confirming the stronger test exercises the same branch, invariant, and failure mode.
2. **Covering-test verification:** for every `Subsumed` or `Merge` candidate, open the cited covering test `file:lines` and confirm it asserts the same outcome on the same path. Drop or reclassify any candidate whose cited cover misses an edge case or failure mode.
3. **Git history regression check:** run `git log -S` or `git log -L` on every narrow, quirky, edge-case, or historical candidate before rating it High-confidence `Delete`. When history shows a bug-fix or incident regression guard, keep it, propose a lossless `Merge` into a stronger seam test, or downgrade confidence to Medium or Low with the commit SHA cited. If history is unavailable (shallow clone or non-git tree), cap those candidates at Medium and record the limit under `Not verified`.
4. **Mandated-test check:** confirm every proposed `Delete` satisfies the documented standards and invariants from step 1; keep mandated tests out of `Delete`, turning any **dead**, **fault-blind**, **tautological**, or **change-detector** mandated test into `Fix` or `Tighten`.

**Ready:** every cross-file overlap is classified in the matrix, every `Subsumed`/`Merge` cover is verified in code, every narrow or historical candidate has its `git log` check recorded (or is capped with the reason), and every mandated invariant is respected.

## 4. Rank and report

Place each finding once: put Buckets 1–4 into **Tier 1**, **Tier 2**, or **Tier 3** by confidence, and put all Bucket 5 findings into **Dead, broken, or fault-blind tests** (tagged with confidence) so broken safety nets stand out from deletions. Estimate savings in the summary from `Delete` and `Merge` items only. Output one structured report:

```markdown
# Test audit: <repo> at <SHA> (<date>)

## Executive summary
- Scope: <N> files · <T> tests · <L> lines (standards checked: <paths or "none found">)
- Findings by bucket: Tautological <n> · Change-detector <n> · Subsumed <n> · Type-system <n> · Weak/dead/fault-blind <n>
- Estimated savings (Delete/Merge): Tier 1 ~<t1> tests / ~<l1> lines · Tier 2 ~<t2> tests / ~<l2> lines · Tier 3 ~<t3> tests / ~<l3> lines

## Tier 1 — High confidence
<Buckets 1–4 findings rated High with verified code proof, covering test, and history check>

## Tier 2 — Medium confidence
<Buckets 1–4 findings rated Medium — seam judgment, lossless merges, or historical context needing sign-off>

## Tier 3 — Low confidence
<Buckets 1–4 borderline leads kept visible for owner judgment>

## Dead, broken, or fault-blind tests
<Bucket 5 findings ordered High → Low: early-exit/dead tests, assertionless checks, and tests surviving a concrete mutant, with Fix/Tighten/Delete action>

## Clean files
- `<path>` — <tests> tests, <lines> lines

## Cross-file overlap matrix
| Module / seam | Files | Disposition | Basis |
|---|---|---|---|

## Not verified
- <unread files, test runner not executed, shallow git history, missing standards>
```

Conclude by stating the two next options clearly: once the user approves a cut list (by tier or item IDs), apply the approved cuts directly, or split them into **file-disjoint**, parallelizable tickets in the repository's issue tracker.

**Ready:** the report includes all eight sections, every inventoried file is accounted for, and the working tree is untouched.

## 5. Act on approval

Proceed only after the user approves specific cuts or tiers and chooses a path:

- **Apply directly:** edit only the approved items, run the repository's test and check suite to confirm green, and report exact tests and lines removed, merged, tightened, or fixed (plus any failure exposed).
- **Split into tickets:** partition approved items into **file-disjoint**, parallelizable tickets (each test file owned by at most one ticket so workers run concurrently without merge conflicts; a `Merge` owns both the removed test's file and the covering test's file, pulling any other approved findings in those files into the same ticket). Give each ticket its exact `file:lines`, bucket, action, code proof or covering test, and verification command; publish to the repository's issue tracker when requested.

**Ready:** approved cuts are applied and verified green, or file-disjoint tickets are drafted or published as requested.
