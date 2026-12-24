---
name: docs-audit
description: Check a repo's docs against its code, then cut or fix the lines you approve.
disable-model-invocation: true
---

# Docs audit

User entry: `/skill:docs-audit`, optionally with doc paths, `since <commit>`, or `all`. With no argument it covers what changed since the last audit.

Code settles **what happens**. ADRs, the glossary, closed issues, and the user settle **what was intended**. A doc line earns its place by telling its reader something they cannot get from the code, its `--help`, or its error messages: why, safety limits, workflows, gotchas, cross-file contracts. Prefer cutting a line to correcting it.

Steps 1 to 3 change nothing. Leave `.env*` and credential files unopened throughout.

## 1. Scope and price

Record `git rev-parse HEAD` as the audit SHA. Find the start commit: `since <commit>`, else `git rev-parse -q --verify refs/docs-audit/last`. With neither, and no paths or `all`, ask the user for a start commit or doc paths.

Audited docs are READMEs, guides, and **agent text** (`AGENTS.md`, `CLAUDE.md`, skills, prompts, tool descriptions). ADRs and changelogs are dated records: use them as evidence of intent.

- **Since a commit:** read `git diff <start> <audit SHA>`. Check claims the diff added to docs, and claims in any doc about code the diff changed. Find those docs by searching for the changed paths, commands, flags, config keys, and names, including removed ones, then by the docs' headings for areas described in other words.
- **Paths or `all`:** check every claim in those docs.

Estimate the reading: bytes of the docs, plus the code that owns their claims, divided by 4 gives tokens. Up to about 100k, read inline and continue. Above that, tell the user the doc count, the token estimate, and the number of workers, offer a narrower scope, and wait for a go-ahead.

**Ready:** audit SHA, doc list, and estimate are recorded, with a go-ahead if one was needed.

## 2. Check the claims

Read the code that owns each claim. When the claim concerns deletion, data loss, approvals, permissions, secrets, network access, or money, read the owning files whole and follow the path to the effect.

Above the inline limit, run one round of parallel read-only workers, keeping docs about the same code together. Give each worker the repo path, audit SHA, its docs, the scope rule from step 1, and this step. Each returns its findings, with doc and code locations quoted, and every file it read only in part.

Findings come in four kinds:

- **False:** the code does something else, or the line uses a term the repo's glossary rules out. Cut the line, or fix it if the reader needs it. Search every doc for the same claim.
- **Redundant:** it restates the code, or repeats a rule another doc owns. Keep one home and cut the rest.
- **Missing:** without it a reader could lose data or money, weaken safety, or trust a wrong result, and neither the code's messages nor its help says so. Leave other gaps out.
- **Intent conflict:** code and documented intent disagree. This is a question for the user.

Before questioning a behaviour, search the ADRs, closed issues, and `git log -S` for a decision behind it; drop the question if one explains it.

Then open both the doc line and the code line of every finding yourself, including workers' findings. Mark a finding verified only after reading both.

**Ready:** every doc in scope is checked, or listed as not checked with the reason.

## 3. Report and stop

```markdown
# Docs audit: <repo>, <start or scope> to <audit SHA>
1. <kind> · <doc:line, every copy> · says <quote>; <code:line> does <fact> · cut | replace with "<exact text>"
## Agent text
<same shape; editing these changes agent behaviour; name any evals the repo asks for>
## Questions
<intent conflicts: both sides, with locations>
## Not checked
<docs, files read in part, unverified findings>
Net doc lines if all approved: <n>
```

Number findings once across the report and take any total from that numbering. The net should be zero or below; if a safety line pushes it above, say so. Stop here until the user picks items. With no findings and no questions, go to step 6.

## 4. Edit

Apply only the approved items, using the approved text. Put agent text in its own commit.

## 5. Check the diff

Give the diff and repo path, without your findings, to one fresh read-only worker with two questions: is every added or reworded sentence true in the code, and did any cut remove the only copy of a warning, reason, or step? With no worker tool, do this yourself and report the check as not independent.

Open the code behind each problem it raises. Cut a false sentence or restore a lost one; check any new wording against the code again. Run the repo's own docs checks.

**Ready:** every added or reworded sentence has a code location that supports it.

## 6. Mark the audit

Once the user has answered every finding and question, and the run covered everything since the previous mark (or there was none), run `git update-ref refs/docs-audit/last <audit SHA>`. Leave the mark alone after a run limited to paths, or one with docs in scope left unchecked. The mark lives only in this clone and adds no file.

Finish with the items applied, net doc lines, the diff check's result, what was not checked, and whether the mark moved.
