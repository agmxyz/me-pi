---
name: implement-me-pi
description: "Implement one task or issue—interactive or under an unattended contract—with verified commits and independent review."
metadata:
  credits:
    - skill: implement
      author: Matt Pocock
      license: MIT
      url: "https://github.com/mattpocock/skills/tree/4ae2317/skills/engineering/implement"
      use: adapted
---

# Implement one task

User entry: `/skill:implement-me-pi` <one task or contract>. You are the **coordinator** and only writer: you edit, run the check, and commit yourself; delegate to `scout` or `general` only for read-only help (exploration, research, review).

**Unattended mode.** Under a contract, nobody answers. Asking, proposing, or waiting ends the run with nothing delivered: unless the contract names a repoctl's rule for questions, take the reading that satisfies every stated criterion, record `Ruling: <choice>, because <why>; if wrong: <cost>`, and continue. Interactive: ask the user when ambiguity changes behavior.

**Goal.** Done when all three hold: the contract's required local check passes on `HEAD`, `HEAD` is committed with a clean tree, and every acceptance criterion has evidence. Never rerun a passing required local check on an unchanged tree.

**BLOCKED, the closed list.** End with BLOCKED only for one of these, quoting evidence: (1) two quoted criteria that no implementation can satisfy together; (2) a guard-denied action with no other route; (3) an environment impasse shown with commands and output, after at least one real attempt; (4) a stop condition your contract names itself. Nothing else stops the run; reading, plans, or partial work are not stops—unfinished is not BLOCKED.

## 1. Ground (four facts, then go)

Record branch and tip, fixed review point as a SHA (never a moving `HEAD`), the contract's required local check, and numbered acceptance criteria. Start from a clean tree on a branch other than `main` or `master`, keeping a supplied branch and its commits (interactive without one: agree a branch first). Skip the required local check on the untouched tree; test against the fixed review point only if a later check fails outside your edits. Start immediately regardless of task size.

## 2. Loop until the goal holds

1. Read the owning code, tests, and repo conventions (delegate broad reading); make the smallest change moving one criterion forward—extend an existing behavioral test over adding a narrow or prose-matching one, and skip tests that duplicate coverage or mirror implementation. Verify a new behavioral test fails against the bug or missing behavior it guards before the fix, then passes with it. Load `tdd` only when the task or repository requires test-first work.
2. Run fast static checks (lint, typecheck) and name-filtered focused tests with a per-test timeout, repairing failures without asking until fast checks pass.
3. Run the contract's required local check alone once fast checks pass (or at milestones on multi-part tasks); on green, **commit at once** per repo conventions and record criterion evidence.

## 3. Review the committed result

Once the goal holds, load `code-review` with `Skill` for the fixed review point and task/spec, running one parallel read-only pass of **Standards** and **Spec** with no rebuttal rounds. Use another provider/model family for a reviewer when available; else record `no cross-family reviewer`. Fix findings of Medium or higher yourself in one batched corrective commit (edit, run the contract's required local check, commit); list Low findings with dispositions without editing. When CI is the full gate, do not rerun the full suite locally after review fixes. Skip corrective-delta re-review when a contract assigns it to a repoctl; otherwise re-review that delta once, read-only, only if it changed production logic (not tests or docs alone). Any uncompleted review step goes under Not verified—it never turns committed, green work into BLOCKED. If a worker or reviewer fails with a `403` or permanent model-access/catalog error, do not retry it and do not switch to another model or provider without the user's consent: record the uncompleted review step under `Not verified` and finish.

## 4. Report

First re-check the goal: return to step 2 unless it holds or a closed-list reason applies. Then report (per any contract format): final SHA, the contract's required local check and result on that SHA, per-criterion evidence, rulings, review findings/dispositions, and Not verified—plus, if BLOCKED, its closed-list reason and committed progress.

## Safety

Never silently switch branches, reset, rebase, stash, discard, or create a worktree. A guard-denied action stays denied: never retry or relay it through another tool, worker, path, session, model, account, or provider. After an interruption, check the repository's state (branch, tip, status, last command effects) before acting, and never repeat a destructive or external command until that state shows its outcome. A state you cannot explain stops further writes: it is an environment impasse (reason 3), reported with that evidence. Never pipe test or check commands to `tail`/`head` (or similar) without `set -o pipefail`: a failing test run would otherwise exit `0` silently.
