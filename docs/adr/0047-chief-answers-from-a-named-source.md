# The chief answers a coordinator only from a named source, and answers a guard block only by not running the command

The chief answers a coordinator's question only from a named source, each answer recorded with its source, up to a cap per task, and sends the rest to the user. This replaces the earlier rule of [ADR 0015](0015-chief-task-lifecycle.md): one answer per task, a whole line of the brief. The acceptance run on 2026-11-30 confirmed it, with one widening the user chose that day: the chief may answer a guard block itself only when the answer is to not run the command at all and a named source decides the question; any wish to run a blocked command, by this or another route, still goes to the user.

One answer in the whole run, so the rule was confirmed on one case. Task `233-wait-helper`, run 1, reported `BLOCKED`: guard had blocked a bash call that built a scratch repository and timed `chief.ts status` (guard's reason: "git runs a command (GIT_CONFIG_GLOBAL): unattended session, no one can approve"). The coordinator tried no other route and asked whether to allow the measurement or rule without it. The chief answered from the brief (its line "the total deadline per wait is not shorter than today's"): do not measure; choose a deadline whose bound can be stated without the measurement. The skill then said a guard block goes to the user. The user's judgment (2026-11-30, in a form): "Fine: write that case into the rule".

## Consequences

- A source can be stretched: the script checks that a source is named, never that it supports the answer. A small question without precedent reaches the user.
- The cap of three answers per task is a guess.
- The run showed no guard block the user had to rule on, so the rule's other side, a wish to run a blocked command, was not exercised.
