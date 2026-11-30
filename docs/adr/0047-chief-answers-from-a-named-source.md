# The chief answers a coordinator only from a named source, and answers a guard block only by not running the command

Slice 2 replaced the chief's answer rule (a whole line of the brief, once per task, [ADR 0015](0015-chief-task-lifecycle.md)) with a rule on trial until the acceptance run (#230): the chief answers a coordinator's question only from a named source, each answer recorded with its source, up to a cap per task, and sends the rest to the user. #227 built it and #229 carried it into the chief skill. The acceptance run on 2026-11-30 confirmed it, with one widening the user chose that day: the chief may answer a guard block itself only when the answer is to not run the command at all and a named source decides the question; any wish to run a blocked command, by this or another route, still goes to the user.

One answer in the whole run, so the rule was confirmed on one case. Task `233-wait-helper`, run 1, reported `BLOCKED`: guard had blocked a bash call that built a scratch repository and timed `chief.ts status` (guard's reason: "git runs a command (GIT_CONFIG_GLOBAL): unattended session, no one can approve"). The coordinator tried no other route and asked whether to allow the measurement or rule without it. The chief answered from the brief (its line "the total deadline per wait is not shorter than today's"): do not measure; choose a deadline whose bound can be stated without the measurement. The skill then said a guard block goes to the user. The user's judgment (2026-11-30, in a form): "Fine: write that case into the rule".

## Rules

- The chief answers only from a named source: the brief, the issue, the spec, the repo (existing code, coding standards, glossary, an ADR) or the user's earlier words in notes. Preference, uncertainty, user-visible behaviour changes, wider scope, protected actions and possible loss go to the user.
- Each answer is recorded with its source (`answer <task> --question --answer --source <brief|issue|spec|repo|notes> --ref <where>`) and the chief's model, and shown in `status` and in the merge box. The script checks that the source is named and that a file it names exists, never that it supports the answer.
- The cap is `answerCap`, default three per task, a guess; an answer past it is refused and the chief escalates.
- A guard block is the chief's to answer only when a named source decides the question and the answer is to not run the command at all. Running a blocked command, by this or another route, is the user's, and the chief never routes around it ([ADR 0016](0016-chief-contract-and-approvals.md): an approval does not lift a guard block).

## Consequences

- A source can be stretched and the script cannot check it; a small question without precedent reaches the user.
- The run showed no guard block the user had to rule on, so the rule's other side, a wish to run a blocked command, was not exercised.
