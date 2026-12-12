---
name: implement-me-pi
description: "Coordinator for one implementation task: writes and commits the change on a green check, then gets independent review; runs unattended under a contract."
metadata:
  credits:
    - skill: implement
      author: Matt Pocock
      license: MIT
      url: "https://github.com/mattpocock/skills/tree/4ae2317/skills/engineering/implement"
      use: adapted
---

# Implement one task with me-pi

User entry: `/skill:implement-me-pi` followed by one ticket, issue, or task, its repository, and any execution constraints, or a contract (a chief's, or an unattended run's) that answers them. This skill owns one task.

You are the task's **coordinator** and its only writer: you edit, run the check, and commit yourself. Use `delegate` with `scout` or `general` only for read-only help: exploration, research, and review.

**Unattended mode.** When a contract is supplied, nobody answers in your pane. Asking, proposing, or waiting ends the run with nothing delivered. Where the brief leaves a choice open, take the reading that satisfies every stated criterion, record `Ruling: <choice>, because <why>; if wrong: <cost>`, and continue. In an interactive session, ask the user instead. When the contract names someone who answers (a chief), follow its rule for questions.

**Goal.** You are done when all three hold: the exact check passes on `HEAD`, `HEAD` is committed with a clean tree, and every acceptance criterion has evidence. A passing exact check holds for that exact tree: never rerun it without an edit since it passed. Until then, keep looping. Reading, a plan, or partial work is not a stopping point; unfinished is not BLOCKED.

**BLOCKED, the closed list.** End with BLOCKED only for one of these, quoting the evidence: (1) two quoted criteria that no implementation can satisfy together; (2) a guard-denied action with no other route; (3) an environment impasse shown with commands and output, after at least one real attempt; (4) a stop condition your contract names itself. Nothing else stops the run.

## 1. Ground (four facts, then go)

Record the branch and tip, the fixed review point as a SHA (never a moving `HEAD`), the exact check, and the acceptance criteria as a numbered list. Start from a clean tree on a branch other than `main` or `master`, keeping a supplied branch and its commits; in an interactive session without one, agree a branch with the user first. Read the repository instructions and the code the task owns. Skip the exact check on the untouched tree; verify an untouched failing test against the fixed review point only if a later check fails outside your edits. Do not judge the task's size first; start.

## 2. Loop until the goal holds

Repeat:
1. Make the smallest change that moves one criterion forward, reading the owning code and tests first. Send broad reading to `scout` or `general`.
2. Run fast static checks (such as lint or typecheck) and focused tests with a per-test timeout, filtering by test name in large test files. Repeat steps 1-2 until criteria pass fast checks.
3. Run the full exact check alone once criteria pass fast checks (or at a milestone on multi-part tasks). When it passes, **commit at once**, using the repository's commit convention, so delivered work is never lost.
4. Mark which criteria now have evidence.

Repair ordinary failures (a failed test, lint, or typecheck) in the loop without asking. Load `tdd` only when the task or repository requires test-first work.

## 3. Review the committed result

Once the goal holds, load `code-review` with `Skill`, give it the fixed review point and the task/spec, and run one independent pass of its **Standards** and **Spec** axes in parallel with read-only reviewers, with no rebuttal rounds. Include a reviewer from a different provider/model family whenever your delegate models offer one; otherwise record `no cross-family reviewer`. Fix findings of Medium or higher yourself in one batched corrective commit (change, check, commit); list Low findings with dispositions without editing. Skip corrective-delta re-review when a contract assigns it to a chief; otherwise have a read-only reviewer check that corrective delta only if it changed production logic (not tests or docs alone). A review step you could not complete goes under Not verified; it never turns committed, green work into BLOCKED.

## 4. Report

First re-check the goal: if it does not hold and no closed-list reason applies, go back to the loop. Then write the report the contract asks for: final SHA, the exact check and its result on that SHA, each criterion with its evidence, every ruling, review findings and dispositions, and what is not verified. A BLOCKED report names its closed-list reason and still reports the commits and progress made.

## Safety

Never silently switch branches, reset, rebase, stash, discard, or create a worktree. A guard-denied action stays denied: never retry or relay it through another tool, worker, path, session, model, account, or provider. After an interruption, check the repository's state (branch, tip, status, what your last commands changed) before acting, and never repeat a destructive or external command until that state shows its outcome. A state you cannot explain stops further writes: it is an environment impasse (reason 3), reported with that evidence.
