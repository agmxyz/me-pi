---
name: delete-comment
description: Delete code comments in me-pi and lower the comment ratchet. Classifies each comment, deletes it, files an issue for each hack it excused, and moves each decision into an ADR.
disable-model-invocation: true
---

# Delete comments

The user names a scope (files, a directory, or "all"); with none, take the files with the highest counts in `comment-baseline.json` until about 400 comments are in the batch; when the baseline is empty, the scope is the shell scripts and workflows. Work in a branch. The ratchet (`scripts/comment-ratchet.ts`, run by `npm run check`) owns the list of linted files and the comment parser. Shell scripts and workflows are outside it: list their `#` comments yourself when the scope names them, and keep action version pins (`# v7.0.1`) and the `release.yml` header that `AGENTS.md` points to.

## 1. Inventory

`node scripts/comment-ratchet.ts list > "$TMPDIR/comments.json"` prints every comment as `{file, line, endLine, start, end, text}`. Filter it to the scope, give each entry an `id`, and split it into groups of at most 350 comments, keeping one file in one group.

**Done:** every comment in scope sits in exactly one group file.

## 2. Classify

Start one `general` worker per group with `output: true`, at most four at a time. Each brief names [`CLASSIFY.md`](CLASSIFY.md) by absolute path, the group file, and the checkout. Workers return `classification.json`, `issues.json` and `adrs/*.md`.

Merge the results and check them yourself: every id appears once, every `excuse` names an issue in `issues.json`, every `decision` names an existing ADR file. Send a group back with the missing ids when a check fails. Read every `unsure` entry and every `stale` entry's evidence and settle its category.

**Done:** every comment in scope has one of the four categories, and the three checks pass.

## 3. Record, then delete

Record before deleting, so no excuse or decision is lost:

1. **Excuses:** merge issues that describe one hack across groups, show the user the titles, then create each with `gh issue create` on `agmxyz/me-pi`, labelled `needs-triage` (create the label when it is missing). The body states the problem, the fix, and the files; it quotes the deleted comment.
2. **Decisions:** merge ADRs on one topic across groups and with the existing `docs/adr/` files, then write each as `docs/adr/NNNN-<slug>.md` with the next free number. An ADR states the decision in its title, the reason in one paragraph, and the rules the comments carried, naming functions and files rather than line numbers.
3. **Delete:** write the `file:line` of every classified comment as a JSON array in `$TMPDIR` and run `node scripts/comment-ratchet.ts delete < "$TMPDIR/delete.json"`, then `npm run fix`.

A deletion that breaks the build or a test names a comment the tools read (a directive, or text a test asserts on): restore that one comment and report it.

**Done:** `git diff` on the scoped files removes comment lines only, and each deleted excuse and decision is findable in an issue or an ADR.

## 4. Lower the ratchet

Run `npm run comments:update`, then `npm run check --prefix extensions`.

**Done:** the check passes and `comment-baseline.json` changed only downward.

## 5. Report

Give the counts per category, the issues created, the ADRs written, the comments and comment-only lines left (`node scripts/comment-ratchet.ts stats`), and every comment you restored.
