# me-pi delegation

me-pi coordinates bounded specialist work while retaining responsibility for decisions, acceptance, and integration.

## Language

**Repoctl**:
The deterministic task and pull-request delivery state machine for a repo and the one interactive session driving it; it splits work into tasks, launches one executor per task, watches them, holds the user's approvals, and merges task pull requests without editing the repo itself.
_Avoid_: Supervisor, chief of staff, manager, Chief

**Executor**:
The single-task Pi session that owns one task end to end: either a headless session launched by the repoctl or a standalone interactive session; it writes, checks, commits, and delivers the task itself, optionally invoking read-only workers for exploration, research, or review.
_Avoid_: Coordinator, lead who delegates the writing, implementer

**Worker**:
An optional, bounded, read-only helper (`@agmxyz/pi-workers`) that an executor or repoctl starts for exploration, research, or review; it never writes to the task's checkout.
_Avoid_: Subagent that edits, implement worker, executor

**Caller**:
Whoever starts an executor (the user or a repoctl); it sizes the task to fit one executor and notices an executor that is stuck or looping.

**Failure provenance**:
Evidence from the owner of an operation identifying why it stopped or was refused and what is known about its effects. A worker's explanation alone is not authoritative provenance.

**Review closure**:
The disposition of findings and affected coverage that establishes whether delivered work satisfies its required review obligations.

**Task**:
One piece of work the repoctl assigns to one executor, with a brief, a landing, and a recorded outcome.
_Avoid_: Row, ticket (a ticket is one possible origin of a task), job

**Task lifecycle**:
The states every task moves through from queued to accepted, merged or dropped, whatever its landing.
_Avoid_: Core mode, batch core

**Run**:
One uninterrupted stretch of an executor working on a task, ending in a report, a question, or a failure.
_Avoid_: Turn, attempt (a retry is a new run)

**Round**:
A further run the repoctl starts on a task that has already reported, asked, or failed: a fix, a review, an update, an answer, or a retry.

**Landing**:
The per-task policy, fixed when the task starts, for how accepted work finishes: nothing to integrate, a branch kept for a later local merge, or a pull request, and, for a pull request, its base.
_Avoid_: Finish mode, task mode, batch mode, PR mode

**PR delivery**:
The landing in which an executor takes a pull request to green and the repoctl gates and merges it: into an unprotected base without asking, into a protected base (the default branch, a PR-only branch, or one matching `protect`) only after the user's approval or with trusted opt-in `autoMerge`, and never without the user's approval while it is held or changes a path matching `protect` (`.pi/repoctl.json` always); on a remote with no forge adapter, the task ends by accept instead.
_Avoid_: Batch mode, PR mode

**Repoctl lease**:
The record that one session is the repoctl of a repo; a second session can become repoctl only when the holder is gone or the user confirms a takeover.
_Avoid_: Chief lock (a lease can be taken over, and one left by a session that ended is reclaimed)

**Base**:
The branch a task's pull request targets, fixed when the task starts.
_Avoid_: Target branch

**Spec branch**:
A base other than `main` that collects the pull requests of one spec's tasks before a single pull request takes it to `main`.
_Avoid_: Integration branch, feature branch

**Gate**:
The check on one exact commit of a pull request that it is clean, mergeable and green, plus the repoctl's judgment of its review.
_Avoid_: Accept (a task the repoctl gates is never accepted)

**Request**:
The repoctl's recorded proposal that the user approve a protected action on a target, for one task or several; it approves nothing.
_Avoid_: Approval

**Landed**:
The accepted work of a task with a branch landing is on the main checkout's current branch.
_Avoid_: Merged for a task with no pull request, done

**Forge**:
The service that hosts the repo's pull requests and CI.
_Avoid_: GitHub when any forge is meant

**Brief**:
What the repoctl gives an executor to define a task: the goal, a "done when" check, the landing, and the files or area in scope.
_Avoid_: Prompt, ticket

**Choice**:
What the user picks or types in reply to options a model puts to them in the TUI; it goes back to that model only and is never a repoctl approval, answer, drop, lift or cleanup.
_Avoid_: Answer (the repoctl's reply to an executor), approval, question (an executor's)

**Accept**:
The repoctl's recorded judgment that a task's report and result satisfy its brief; a pull-request task on a remote with a forge adapter is gated and merged, never accepted.
_Avoid_: Approve (approval is the user's), close
