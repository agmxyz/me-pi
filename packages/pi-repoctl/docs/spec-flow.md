# Repoctl: the ticket loop and the spec flow

Worked examples for the repoctl. `SKILL.md` holds the rules; these show them in order.

## Queues and release

`--after <task>` at `add` is repeatable, or comma-separated: `launch` refuses until each listed task is `MERGED` into its base (`pr`) or `ACCEPTED` (other landings), and `status` shows what a queued task waits for. A released task stays queued until you launch it. A `branch` task starts from the commit of the checkout you launch it in; a `pr` task is cut from the remote. A `branch` dependent refused because the main checkout lacks its dependency's merge commit needs that checkout brought up to date, which is the user's: ask them.

## The ticket loop

The user says "do #301 and #302"; both issues change one area, so #302 waits for #301.

1. `gh issue view 301` and `gh issue view 302`; write `301-parser.md` and `302-errors.md` under the notes area.
2. `add 301-parser --landing pr --issue 301 --brief <notes>/301-parser.md`, then `add 302-errors --landing pr --issue 302 --after 301-parser --brief <notes>/302-errors.md`. The base is the remote's default branch.
3. `launch 301-parser --model <provider/id>`; `status` shows `302-errors` waiting for it.
4. On the wake, `status` shows `301-parser: REPORTED`. Review the report, then `gate 301-parser --review "<your judgment>"`.
5. Follow `status` and the protected-base route: `request 301-parser --merge --reason "<why it is ready>"` when refused, then `merge 301-parser` after approval. Handle an update as in `edge-cases.md`.
6. Once it is `MERGED`, `launch 302-errors --model <provider/id>` and go on from step 4.

Had the user said "merge both when green", step 5 is `request 301-parser,302-errors --merge-when-green --words "merge both when green"` once, before or after launch, and each task goes from its gate straight to `merge`.

## The spec flow

The user hands you spec #300 with tickets #301, #302 and #303; #303 is blocked by #301.

1. `base spec-300` pushes the spec branch from the default branch.
2. One task per ticket, its base the spec branch and its `--after` the ticket's "Blocked by" links: `add 301-parser --landing pr --base spec-300 --issue 301 --brief <notes>/301-parser.md`, the same for `302-lexer`, and `add 303-errors --landing pr --base spec-300 --issue 303 --after 301-parser --brief <notes>/303-errors.md`.
3. Launch the frontier at once: `launch 301-parser --model <provider/id>` and `launch 302-lexer --model <provider/id>`.
4. Review and `gate` each as it reports, then `merge` it yourself: a spec branch made with `base` is neither the default branch nor PR-only, so it is an unprotected base. `303-errors` launches once `301-parser` is `MERGED`.
5. A final task on the spec branch itself, its base the remote's default branch: `add 300-final --landing pr --head spec-300 --issue 300 --issue 301 --issue 302 --issue 303 --after 301-parser,302-lexer,303-errors --brief <notes>/300-final.md`, whose brief has the executor review the whole branch against the spec, fix what it finds there, and open the pull request to the default branch; its contract has the body end with a `Closes` line for the spec and every ticket, and the gate checks them.
6. Launch, review and `gate 300-final --review "<your judgment>"`, then `merge 300-final`, which refuses the protected base: file `request 300-final --merge --reason "<why it is ready>"`. That merge is the user's: once they approve it in the box, `merge 300-final`.

## Writing briefs

`SKILL.md` holds the brief fields and rules; these are the details behind them.

- **Merged dependency seams.** When a task builds on an earlier merged task, name the seam it relies on as `Seams from merged #<issue>` in the brief — the types, commands, tests or docs it should reuse — rather than restating the earlier task. If a seam changed while the task waited, replace the brief with `brief <task>` after reading the dependency's report and diff.
- **Per-verb eligibility/state tables.** For a task that adds or changes commands, tool verbs, or state transitions, require a per-verb eligibility/state table in the brief with one row per verb: the verb, the states or conditions it is eligible in, and its outcome or refusal. Implementation and review both check the table, so a missing or extra verb shows up as a gap.
- **Docs-deferral overrides.** When documentation is deliberately deferred to a later task, say so explicitly in the brief as a docs-deferral override: which docs or details are deferred and where they are tracked. Without that override, updating the docs the change affects stays in scope.
- **Fail-closed security and filtering.** For security or filtering tasks, require an allowlist or a fail-closed parser/AST — recognize known-safe input or reject any construct the parser does not understand — rather than a denylist or substring check. Before implementation, require an upfront construct-class test matrix that names each construct class (for example quoting, wrappers, pipes, command substitution, shell `-c`) and its expected allow or refuse outcome; each class then has a test.
- **Decisions and rulings.** Add a line for each decision you can foresee; state a limit as its mechanism and the risk accepted, with the source you took it from. Tell the executor to decide the smallest reading of a design question the brief leaves open, record it as a ruling and go on, and to stop only for possible loss of work or an action that is the user's. Read its rulings at review: one that chooses between behaviours a user of the code would notice goes to the user.
- **Done when.** A check someone else can run or read: an exact command and its expected result, or the facts a report must contain. "Works" and "is clean" are not checks. When you cannot state one, ask the user before adding the task.

## Review, re-review, and holds

The executor's own Standards and Spec review is the review for a landing with commits: it fixes findings of Medium and above and has the fix re-checked. Re-review only when the report shows a gap:

- a commit after the reviewed one that touches code or answers a finding of Medium or above, or no reviewed commit named; a wording fix after a clean review is not a gap;
- a review step under Not verified (other than `no cross-family reviewer`), or no review findings reported;
- a finding of Medium or above left unfixed without a ruling;
- a large or risky diff: security, data or lifecycle code, or a public-contract change.

To re-review, write the diff from the task's base to its reported commit to a notes file and give its path, with the brief, to one read-only `delegate` worker (`general`), or a separate `none`-landing review task, for severity-ranked findings; read the findings, not the diff.

Before issuing a hold, run external reviewers in parallel so the hold rests on independent findings rather than one pass. A hold round is a patch round issued after a hold on that task. After two hold rounds on the same subsystem, stop issuing narrow patch rounds and pause for a design rethink with the user (or a rewritten brief) instead of a third patch round.
