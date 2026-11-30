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
			"Taking in work",
			"Choosing a landing",
			"Writing a brief",
			"Launching",
			"Reviewing a result",
			"Gate and merge",
			"The ticket loop",
			"The spec flow",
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
	assert.doesNotMatch(skill, /events\.jsonl|LAUNCHING|STOPPING|--deadline|run\.lock/);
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

test("the chief skill answers a guard block itself only by not running the command, from a named source, and leaves running it to the user", () => {
	const asking = skill.slice(skill.indexOf("## Without the user, and when to ask")).split(/^## /m)[1];
	assert.match(
		asking,
		/Answer a guard block yourself only when a named source decides the question and the answer is to not run the command at all; running a blocked command, by this or another route, is the user's\./,
	);
	assert.match(
		asking,
		/^- a run reports `BLOCKED` on a command `guard` blocked that only running it would settle: quote the command and guard's reason\. An approval does not lift it\./m,
	);
	assert.match(asking, /never route around the block yourself;/);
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

const part = (heading: string) => {
	const at = skill.indexOf(`## ${heading}\n`);
	assert.ok(at >= 0, `the skill has a section ${heading}`);
	return skill.slice(at).split(/^## /m)[1];
};

const usage = (() => {
	const script = readFileSync(join(import.meta.dirname, "../skills/chief/chief.ts"), "utf8");
	return [
		...script.matchAll(
			/"(?:usage: chief\.ts )?((?:add|launch|round|gate|merge|request|hold|base|answer|accept) [^"\n]*<[^"\n]*)"/g,
		),
	].map((m) => m[1]);
})();

const flagsOf = (line: string) => [...line.matchAll(/(?<![\w-])--[a-z-]+/g)].map((m) => m[0]);

test("the chief skill: the chief chooses the landing, pr for any change and none for knowledge, and the user is not asked", () => {
	const landing = part("Choosing a landing");
	assert.match(landing, /You choose the landing; the user is not asked to pick\./);
	assert.match(landing, /^\| `pr` \| any change, in a repo with an `origin` remote/m);
	assert.match(landing, /^\| `none` \| the result is knowledge/m);
	assert.match(landing, /^\| `branch` \| a change in a repo without a forge, or work meant to stay local/m);
	assert.match(landing, /^\| `in-place` \| a change in a repo without a forge, or work meant to stay local/m);
	assert.doesNotMatch(skill, /Prefer `branch` when unsure/);
});

test("the chief skill: intake takes a ready-for-agent or named issue, a stated change without one, and never an unlabelled unnamed issue", () => {
	const intake = part("Taking in work");
	assert.match(
		intake,
		/An issue labelled `ready-for-agent`, or an issue the user names \("do #123"\), becomes a task: read it with `gh issue view <n>`, write the brief from it, and give `--issue <n>` at `add`/,
	);
	assert.match(intake, /A change the user states directly needs no issue/);
	assert.match(intake, /An unlabelled issue the user did not name is never picked up\./);
	assert.match(intake, /The pull request's closing line is the only write to the tracker/);
});

test("the chief skill: the chief acts alone on what loses no work and touches no protected base, and lists what still needs the user", () => {
	const alone = part("Without the user, and when to ask");
	assert.match(
		alone,
		/Inside assigned work you act without asking, on anything that loses no work and does not merge into a protected base:/,
	);
	for (const act of ["`gate`", "`merge` into an unprotected base", "`hold` a task's merge when green", "`accept`"])
		assert.ok(alone.includes(act), act);
	const user = part("What only the user can do");
	assert.match(user, /Approving a protected action \(a merge into a protected base included\), dropping a task/);
	assert.match(user, /for a gated merge, `request <task> --merge --reason <reason>`/);
});

test("the chief skill: the spec flow is a worked example from spec branch to the user's merge of the final pull request", () => {
	const flow = part("The spec flow");
	const steps = [
		/`base spec-300` pushes the spec branch/,
		/`add 303-errors --landing pr --base spec-300 --issue 303 --after 301-parser --brief <notes>\/303-errors\.md`/,
		/Launch the frontier at once/,
		/then `merge` it yourself: the spec branch is unprotected/,
		/`add 300-final --landing pr --head spec-300 --issue 300 --issue 301 --issue 302 --issue 303 --after 301-parser,302-lexer,303-errors/,
		/`Closes` line for the spec and every ticket/,
		/That merge is the user's: once they approve it in the box, `merge 300-final`/,
	];
	let at = 0;
	for (const step of steps) {
		const found = step.exec(flow.slice(at));
		assert.ok(found, `${step} after the step before it`);
		at += found.index + found[0].length;
	}
});

test("the chief skill: the ticket loop is a worked example from issue to the user's merge", () => {
	const loop = part("The ticket loop");
	const steps = [
		/`gh issue view 301`/,
		/`add 302-errors --landing pr --issue 302 --after 301-parser --brief <notes>\/302-errors\.md`/,
		/`launch 301-parser --model <provider\/id>`/,
		/`gate 301-parser --review "<your judgment>"`/,
		/`request 301-parser --merge --reason "<why it is ready>"`/,
		/`merge 301-parser`/,
		/`launch 302-errors --model <provider\/id>`/,
	];
	let at = 0;
	for (const step of steps) {
		const found = step.exec(loop.slice(at));
		assert.ok(found, `${step} after the step before it`);
		at += found.index + found[0].length;
	}
	assert.match(loop, /`request 301-parser,302-errors --merge-when-green --words "merge both when green"`/);
});

test("the chief skill: every command in the worked examples is one the script has, with flags its usage takes", () => {
	const examples = `${part("The ticket loop")}${part("The spec flow")}`;
	const commands = [...examples.matchAll(/`((?:add|launch|gate|merge|request|base|hold|round|accept) [^`]+)`/g)].map(
		(m) => m[1],
	);
	assert.ok(commands.length >= 12, `${commands.length} commands`);
	assert.ok(usage.includes("base <name>"), usage.join(" | "));
	for (const command of commands) {
		const name = command.split(" ")[0];
		const forms = usage.filter((line) => line.startsWith(`${name} `));
		assert.ok(forms.length, `${name} has a usage line`);
		const fits = forms.some((form) => flagsOf(command).every((flag) => flagsOf(form).includes(flag)));
		assert.ok(fits, `${command} uses flags of ${forms.join(" | ")}`);
	}
	for (const add of commands.filter((command) => command.startsWith("add ")))
		for (const flag of ["--landing", "--brief"]) assert.ok(add.includes(flag), `${add} gives ${flag}`);
	for (const launch of commands.filter((command) => command.startsWith("launch ")))
		assert.ok(launch.includes("--model"), launch);
});

test("the chief skill: gate and merge cover review at the gate, conflicts as a round, when to file a merge request and when to hold", () => {
	const merging = part("Gate and merge");
	assert.match(
		merging,
		/gated with `gate <task> --review <line>`, where the line is your one-line judgment of the review/,
	);
	assert.match(
		merging,
		/Merge a gated task only through `merge <task>`; never call the forge's merge command yourself/,
	);
	assert.match(
		merging,
		/\*\*Unprotected base\*\* \(not the default branch, and the forge reports it not PR-only, such as a spec branch made with `base`\): call `merge <task>` yourself/,
	);
	assert.match(
		merging,
		/for pending checks or `PR mergeable: UNKNOWN` \(the forge is still computing it\), wait and gate again; for a PR that is not open, read `status`/,
	);
	assert.match(
		merging,
		/\*\*Protected base\*\* \(the default branch, a PR-only branch, a branch whose rules cannot be read\): unless `status` shows a merge-when-green approval in force or requested for the task, file `request <task> --merge --reason <reason>` as soon as the task is gated/,
	);
	assert.match(
		merging,
		/\*\*Conflict\.\*\* If the forge refuses the update, or the PR conflicts with its base, start a round whose message has the coordinator merge `origin\/<base>` in, resolve the conflict, run the check and push, never rebasing or forcing; re-review that fix before you gate it/,
	);
	assert.match(merging, /Call `hold <task> --reason <why>` yourself, without asking/);
});

test("the chief skill: the line that gave PR delivery to batch-chief is gone, and the mutual refusal is still described", () => {
	assert.doesNotMatch(skill, /PR delivery is `batch-chief`'s/);
	assert.doesNotMatch(skill, /delivery belongs to `?batch-chief/i);
	assert.match(
		skill,
		/The chief and `batch-chief` never supervise one repo together: each refuses while the other has unfinished work there\./,
	);
});

test("the chief skill carries the user's standing defaults: launch the frontier up to the cap, the coordinator's review is the review, briefs state mechanisms, coordinators rule and go on", () => {
	assert.match(
		part("Launching"),
		/Launch every task that waits for nothing at once, up to the cap \(`liveCap`, default four; `launch` refuses past it\), and write the next briefs while those runs are live/,
	);
	assert.match(part("Reviewing a result"), /the coordinator's own review is the review/);
	const brief = part("Writing a brief");
	assert.match(brief, /State a limit as its mechanism and the risk accepted, with the source you took it from/);
	assert.match(
		brief,
		/Read its rulings at review: one that chooses between behaviours a user of the code would notice goes to the user\./,
	);
	assert.doesNotMatch(brief, /a decision you did not write down is a question for the user/);
	assert.match(
		brief,
		/Tell the coordinator to decide the smallest reading of a design question the brief leaves open, record it as a ruling in its report and go on, and to stop only for possible loss of work or an action that is the user's/,
	);
});

const page = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");

test("the extensions guide's chief section describes PR delivery as built, and the skill it points to", () => {
	const guide = page("docs/extensions.md");
	const chief = guide.slice(guide.indexOf("## `chief`"));
	assert.doesNotMatch(chief, /the chief can gate it and merge it into an unprotected base\./);
	assert.match(
		chief,
		/a `pr` coordinator opens one PR and gets it green; the chief gates it, merges it itself into an unprotected base such as a spec branch, and into a protected base only on the user's keypress in the box or their merge when green, brings a PR that is behind up to date, and the script removes a merged task's worktree and local branch when nothing can be lost/,
	);
	assert.match(
		chief,
		/the chief chooses each task's landing itself, `pr` for any change, takes in `ready-for-agent` issues and issues the user names, and follows two worked examples, the ticket loop and the spec flow/,
	);
	assert.match(
		chief,
		/is woken when a run ends or passes its deadline by a message to read `status` that says only the user approves a protected action and names the two requests, `request <task> --merge --reason <reason>` for a gated merge and `request <task> --action <action> --target <target> --reason <reason>` for any other/,
	);
});

test("the slice-1 pages keep their rules and point to the slice-2 sections that replaced them", () => {
	const notes = (text: string) => [...text.matchAll(/^\*\*2026-11-30:\*\* .+$/gm)].map((m) => m[0]);
	const pointsTo = (text: string, link: string, rule: RegExp) =>
		assert.ok(
			notes(text).some((note) => note.includes(`(${link})`) && rule.test(note)),
			`no dated note on ${rule} pointing to ${link}`,
		);

	const slice1 = page("docs/chief/slice-1.md");
	assert.match(slice1, /ASKED\(chief\) --answer \(a line of the brief, once per task\)--> LAUNCHING/);
	assert.match(
		slice1,
		/The text must be a whole line of the task's brief, and the log takes one such answer per task\./,
	);
	assert.match(
		slice1,
		/`\/chief approve <task>` opens three dialogs, for the action, the target and the user's words/,
	);
	assert.match(slice1, /Woken when a run ends, by a message that says only to read `status`\./);
	assert.match(slice1, /`🐙 chief · <counts>`, every task by state as the last look saw it/);
	pointsTo(slice1, "slice-2.md#live-checks-and-answers", /whole line of the brief, once per task/);
	pointsTo(slice1, "slice-2.md#requests-and-approvals", /replaced the approve dialog as the only way to approve/);
	pointsTo(slice1, "slice-2.md#requests-and-approvals", /answered approval wakes the chief/);
	pointsTo(slice1, "slice-2.md#ordering-intake-and-status", /replaced the footer's counts of every task by state/);

	const machines = page("docs/chief/state-machines.md");
	assert.match(machines, /ASKED\(chief\) --answer \(brief line, once\)--> RUNNING/);
	assert.match(machines, /Wakes carry no information; the chief reads `status`\./);
	pointsTo(machines, "slice-2.md#live-checks-and-answers", /whole line of the brief, once per task/);
	pointsTo(machines, "slice-2.md#requests-and-approvals", /answered approval wakes the chief/);

	const adr = page("docs/adr/0015-chief-task-lifecycle.md");
	assert.match(adr, /the chief may answer it once and only with a whole line of the brief/);
	pointsTo(adr, "../chief/slice-2.md#live-checks-and-answers", /whole line of the brief, once per task/);
});

test("ADR 0047 records the answer rule the acceptance run confirmed, with the user's one widening, and ADR 0015 points to it", () => {
	const adr = page("docs/adr/0047-chief-answers-from-a-named-source.md");
	assert.match(adr, /^# The chief answers a coordinator only from a named source/);
	assert.match(adr, /recorded with its source/);
	assert.match(adr, /`answerCap`, default three/);
	assert.match(
		adr,
		/the chief may answer a guard block itself only when the answer is to not run the command at all and a named source decides the question; any wish to run a blocked command, by this or another route, still goes to the user/,
	);
	assert.match(adr, /One answer in the whole run/);
	assert.match(adr, /confirmed on one case/);
	assert.match(adr, /"Fine: write that case into the rule"/);

	const lifecycle = page("docs/adr/0015-chief-task-lifecycle.md");
	assert.match(
		lifecycle,
		/^\*\*2026-11-30:\*\* [^\n]*\(#230\)[^\n]*\[ADR 0047\]\(0047-chief-answers-from-a-named-source\.md\)/m,
	);
	for (const path of ["docs/chief/slice-1.md", "docs/chief/state-machines.md"])
		assert.match(
			page(path),
			/^\*\*2026-11-30:\*\* The acceptance run \(#230\) settled that rule in \[ADR 0047\]\(\.\.\/adr\/0047-chief-answers-from-a-named-source\.md\)\.$/m,
			path,
		);
});

test("the spec page's status section says finished includes merged and that the footer and widget count from the state view", () => {
	const spec = page("docs/chief/slice-2.md");
	const section = spec.slice(
		spec.indexOf("## Ordering, intake and status"),
		spec.indexOf("## Live checks and answers"),
	);
	assert.match(section, /As built \(#214\): finished means `ACCEPTED` or `DROPPED`/);
	assert.match(section, /\*\*2026-11-30:\*\* [^\n]*finished means `ACCEPTED`, `DROPPED` or `MERGED`/);
	assert.match(section, /\*\*2026-11-30:\*\* [^\n]*`finished` and `waitsOnUser`[^\n]*footer[^\n]*widget/);
});

test("the spec page's on-trial and proposed markers say what was built", () => {
	const spec = page("docs/chief/slice-2.md");
	assert.doesNotMatch(spec, /\*\*\(proposed\)\*\*/);
	assert.match(spec, /As built \(#224\): any `ASKED\(user\)` voids merge-when-green, this update path's included/);
	assert.match(
		spec,
		/As built \(#229\), in the chief skill: a directly named unlabelled issue is also taken; an unlabelled issue not named by the user is not picked up/,
	);
	assert.match(spec, /Not built: a question reaching the chief mid-run is logged with the ticket number as its gap/);
	assert.doesNotMatch(spec, /\*\*On trial\*\* until the acceptance run/);
	assert.match(
		spec,
		/\*\*2026-11-30:\*\* Settled by \[ADR 0047\]\(\.\.\/adr\/0047-chief-answers-from-a-named-source\.md\) after the acceptance run \(#230\), with one widening: the chief may answer a guard block itself only when the answer is to not run the command at all and a named source decides the question; any wish to run a blocked command still goes to the user\. Built by #227 and carried into the chief skill by #229/,
	);
	assert.match(
		spec,
		/a new ADR records it \(0009 is now the chief lease ADR\)\. \*\*2026-11-30:\*\* Done: the user ruled on the run's one answer, and ADR 0047 records the rule\./,
	);
	assert.match(
		spec,
		/dropping a task\. \*\*2026-11-30:\*\* Since \[ADR 0047\]\([^)]+\) the chief may answer a guard block itself only when a named source decides it and the answer is to not run the command; running a blocked command stays the user's\./,
	);
	assert.match(spec, /Not built: a fixed coordinator model/);
	assert.match(spec, /Planned as #231, not built:/);
});

test("the spec page records the acceptance run (#230): each criterion, the two facts, the CI attempts, the #209 checks and the open gaps", () => {
	const spec = page("docs/chief/slice-2.md");
	const between = (from: string, to: string) => spec.slice(spec.indexOf(from), spec.indexOf(to));

	const acceptance = between("## Acceptance and retirement", "Planned as #231");
	assert.match(acceptance, /\*\*2026-11-30:\*\* The acceptance run \(#230\)/);
	const criteria = [...acceptance.matchAll(/^\d+\. \*\*(.+?)\*\*/gm)];
	assert.deepEqual(
		criteria.map((m) => m[1]),
		[
			"Part 1, green PR and gate, one keypress per merge:",
			"Part 1, one merged when green with no box:",
			"Part 1, a PR behind is updated and gated again by the script:",
			"Part 1, worktrees and local branches gone without a command:",
			"Part 2, the chief merges each ticket PR when green without asking:",
			"Part 2, the dependent launches only after its dependency is merged:",
			"Part 2, the final PR carries the closing lines and merges by one keypress:",
			"One chief restart mid-way:",
			"Install through a linked dependency directory:",
			"A branch update with suggest updating branches off:",
			"Every #209 item by its named check:",
			"CI attempts and the fix cap:",
			"The chief's answers:",
		],
	);
	assert.match(acceptance, /Not shown by the run: /);

	const evidence = between("## Evidence and open", "## #209 acceptance map");
	assert.match(
		evidence,
		/\*\*2026-11-30:\*\* [^\n]*`npm install`[^\n]*"Removing non-directory"[^\n]*`npm ci`[^\n]*emptied/,
	);
	assert.match(
		evidence,
		/\*\*2026-11-30:\*\* [^\n]*`allow_update_branch: false`[^\n]*`update-branch`[^\n]*PR #291 succeeded/,
	);
	assert.match(evidence, /\*\*2026-11-30:\*\* [^\n]*15 attempts on 14 head commits[^\n]*keep `ciFixCap` at three/);
	const gaps = evidence.slice(evidence.indexOf("Gaps the acceptance run found"));
	assert.equal([...gaps.matchAll(/^- Open: /gm)].length, 7);

	const map = spec.slice(spec.indexOf("## #209 acceptance map"));
	assert.match(
		map,
		/^\| #209 item and named check \| Decisions covering it \| Checked in the acceptance run \(2026-11-30\) \|$/m,
	);
	assert.equal([...map.matchAll(/^\| \d\. .+\| .+\| .+\|$/gm)].length, 7);
});
