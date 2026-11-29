import assert from "node:assert/strict";
import test from "node:test";
import { githubForge } from "../skills/chief/forge.ts";

const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
const rules = [
	{ type: "deletion", ruleset_source_type: "Repository", ruleset_source: "agmxyz/me-pi", ruleset_id: 26637385 },
	{ type: "pull_request", parameters: { required_approving_review_count: 0 } },
	{
		type: "required_status_checks",
		parameters: {
			strict_required_status_checks_policy: true,
			required_status_checks: [{ context: "check (ubuntu-latest, node 22.19)", integration_id: 15368 }],
		},
	},
];
const pr = {
	baseRefName: "main",
	body: "## Summary",
	files: [{ path: "GLOSSARY.md", additions: 27, deletions: 5, changeType: "MODIFIED" }],
	headRefName: "slice-2-docs",
	headRefOid: "c83742ca279f38150985e1955f84f554ed97dbd9",
	mergeCommit: { oid: "4e050f84a95ca111f8aa7e31c14ac7b345b3ad8b" },
	mergeable: "UNKNOWN",
	state: "MERGED",
	statusCheckRollup: [
		{
			__typename: "CheckRun",
			conclusion: "SUCCESS",
			detailsUrl: "https://github.com/agmxyz/me-pi/actions/runs/46202994502/job/141159205786",
			name: "check (ubuntu-latest, node 22.19)",
			status: "COMPLETED",
		},
	],
};

test("GitHub adapter reads recorded default branch, rules and PR including attempt", () => {
	const exec = (cmd: string, args: string[]) => {
		if (cmd === "git") return { code: 0, stdout: "git@github.com:agmxyz/me-pi.git\n", stderr: "" };
		if (args.includes("repos/agmxyz/me-pi")) return ok({ default_branch: "main" });
		if (args.includes("repos/agmxyz/me-pi/rules/branches/main")) return ok(rules);
		if (args.includes("repos/agmxyz/me-pi/actions/runs/46202994502")) return ok({ id: 46202994502, run_attempt: 1 });
		if (args[0] === "pr") return ok(pr);
		throw new Error(args.join(" "));
	};
	const forge = githubForge(exec);
	assert.equal(forge.defaultBranch("/repo"), "main");
	assert.deepEqual(forge.branchRules("/repo", "main"), {
		prOnly: true,
		checks: ["check (ubuntu-latest, node 22.19)"],
		upToDate: true,
	});
	assert.deepEqual(forge.pullRequest("/repo", 210), {
		state: "MERGED",
		head: pr.headRefOid,
		headBranch: "slice-2-docs",
		base: "main",
		mergeable: "UNKNOWN",
		body: "## Summary",
		files: ["GLOSSARY.md"],
		mergeCommit: pr.mergeCommit.oid,
		checks: [{ name: "check (ubuntu-latest, node 22.19)", status: "COMPLETED", conclusion: "SUCCESS", attempt: 1 }],
	});
});

test("an unrecognised remote is no forge", () => {
	const forge = githubForge(() => ({ code: 0, stdout: "git@gitlab.com:agmxyz/me-pi.git\n", stderr: "" }));
	assert.equal(forge.branchRules("/repo", "main"), null);
});
