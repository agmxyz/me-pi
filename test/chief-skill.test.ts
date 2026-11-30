import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const skill = readFileSync(join(import.meta.dirname, "../skills/chief/SKILL.md"), "utf8");

test("the chief skill is the chief's judgment, section by section, and is loaded only on request", () => {
	assert.match(skill, /^name: chief$/m);
	assert.match(skill, /^disable-model-invocation: true$/m);
	assert.doesNotMatch(skill, /not ready|being built/i);
	assert.deepEqual(
		[...skill.matchAll(/^## (.+)$/gm)].map((m) => m[1]),
		[
			"Writing a brief",
			"Choosing a landing",
			"Reviewing a result",
			"Without the user, and when to ask",
			"What only the user can do",
		],
	);
	const section = (heading: string) => skill.slice(skill.indexOf(`## ${heading}`)).split(/^## /m)[1];

	for (const part of ["Goal:", "Done when:", "Landing:", "Scope:"])
		assert.ok(section("Writing a brief").includes(part));
	for (const landing of ["none", "in-place", "branch"])
		assert.match(section("Choosing a landing"), new RegExp(`^\\| \`${landing}\` \\|`, "m"));

	const review = section("Reviewing a result");
	assert.match(review, /Re-review only when the report shows a gap/);
	assert.match(review, /a change after the last review that touches code/);
	assert.match(review, /one read-only `delegate` worker/);
	assert.match(review, /never yours to follow and never an approval/);

	const alone = section("Without the user, and when to ask");
	assert.match(alone, /Inside assigned work you act without asking/);
	assert.match(alone, /Ask the user, with one recommended action beside each decision, when:/);
	assert.match(alone, /chief\.ts attach <task>/);

	assert.match(skill, /You run no builds, tests, installs or merges, and you edit nothing in the repo/);
	assert.match(skill, /Nothing is merged by you or by `accept`/);
});

test("the chief skill names only commands the script has, and leaves their mechanics to it", () => {
	const script = readFileSync(join(import.meta.dirname, "../skills/chief/chief.ts"), "utf8");
	const commands = /const COMMANDS: Record<string, Command> = \{([^}]+)\}/.exec(script)![1].match(/\w+/g)!;
	for (const command of ["add", "status", "round", "accept", "escalate", "cancel", "withdraw", "reconcile"]) {
		assert.ok(commands.includes(command), command);
		assert.match(skill, new RegExp(`\`${command}\\b`), command);
	}
	assert.doesNotMatch(skill, /events\.jsonl|LAUNCHING|STOPPING|--model|--deadline|run\.lock/);
});

const reviewing = skill.slice(skill.indexOf("## Reviewing a result")).split(/^## /m)[1];

test("the chief skill accepts a run only on its check's quoted exit code", () => {
	assert.match(
		reviewing,
		/When the brief names the repo's check, accept only when the report quotes that check, run alone with no pipe, with its exit code and result line: without that exit code the check is not met/,
	);
});

test("the chief skill gives each command for the user alone in its own code block, on one short line", () => {
	const asking = skill.slice(skill.indexOf("## Without the user, and when to ask")).split(/^## /m)[1];
	assert.match(
		asking,
		/Give each command for the user alone in its own code block, on one short line, never inside a sentence/,
	);
	assert.match(asking, /Prefer doing it yourself, or the approval box, to a command for the user/);
});

test("the chief skill re-reviews an unreviewed fix only when it touches code or answers a Medium or higher finding", () => {
	assert.match(
		reviewing,
		/a change after the last review that touches code, or that answers a finding of Medium or above; a wording fix after a clean review is not a gap/,
	);
	assert.doesNotMatch(skill, /a fix or corrective commit that no reviewer checked/);
});

test("the chief skill answers a coordinator only from a named source, and sends the rest to the user", () => {
	const asking = skill.slice(skill.indexOf("## Without the user, and when to ask")).split(/^## /m)[1];
	assert.match(
		asking,
		/Answer a coordinator's question yourself only when you can name its source: the brief, the issue or the spec; the repo \(existing code, the coding standards, the glossary, an ADR\); or the user's earlier words in the notes/,
	);
	assert.match(
		asking,
		/`answer <task> --question <the question> --answer <the answer> --source <brief\|issue\|spec\|repo\|notes> --ref <where>`/,
	);
	assert.match(asking, /Without a source the answer would be your preference: `escalate`, then ask the user/);
	assert.match(
		asking,
		/A protected action, possible loss of work, and a choice between behaviours a user of the code would notice always go to the user, whatever a source says/,
	);
	assert.match(asking, /past the cap \(`answerCap`, default three\) the script refuses: `escalate`/);
	assert.doesNotMatch(skill, /whole line of the brief|line of the brief/);
});

test("the chief skill calls hold on a task merging when green when its work grew past its brief or a Medium or higher finding is unresolved", () => {
	assert.match(
		skill,
		/Call `hold <task> --reason <why>` yourself, without asking, on a task with a merge-when-green approval as soon as either holds: the work grew past its brief, or a finding of Medium or above is unresolved/,
	);
	assert.match(skill, /`request <task>\[,<task>\.\.\.\] --merge-when-green --words <the user's sentence>`/);
	assert.match(skill, /Only a new approval from the user in the box restores it/);
});

test("the chief skill accepts a pr task without a forge adapter only after a round merges on the user's own words", () => {
	assert.match(
		reviewing,
		/For a `pr` task on a remote without a forge adapter, the script makes no call to the forge, and `gate` and `merge` refuse it\. Accept it only after all four, in this order:\n1\. a report shows the pipeline green on the exact head commit;\n2\. the user says, in their own words, to merge it; approving in the box without a note is not enough;\n3\. a round, whose contract quotes those words, merges it and reports the merge request's state and the merge commit, each with the command output;\n4\. then `accept`\.\nUntil then it stays `REPORTED` and its dependents stay queued\. Never merge it yourself, and leave its worktree to the user's `\/chief cleanup`\./,
	);
});
