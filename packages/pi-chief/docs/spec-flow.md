# Chief: the ticket loop and the spec flow

Worked examples for the chief. `SKILL.md` holds the rules; these show them in order.

## Queues and release

`--after <task>` at `add` is repeatable, or comma-separated: `launch` refuses until each listed task is `MERGED` into its base (`pr`) or `ACCEPTED` (other landings), and `status` shows what a queued task waits for. A released task stays queued until you launch it. A `branch` task starts from the commit of the checkout you launch it in, so `launch` refuses it while an `in-place` task launched in that checkout is neither accepted nor dropped; a `pr` task is cut from the remote and is not held by that rule. A `branch` dependent refused because the main checkout lacks its dependency's merge commit needs that checkout brought up to date, which is the user's: ask them.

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
