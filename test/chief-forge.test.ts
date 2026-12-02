import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { githubForge } from "../packages/pi-chief/forge.ts";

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
	title: "docs(chief): slice 2",
	isCrossRepository: false,
	body: "## Summary",
	files: [{ path: "GLOSSARY.md", additions: 27, deletions: 5, changeType: "MODIFIED" }],
	headRefName: "slice-2-docs",
	headRefOid: "c83742ca279f38150985e1955f84f554ed97dbd9",
	mergeCommit: { oid: "4e050f84a95ca111f8aa7e31c14ac7b345b3ad8b" },
	mergedAt: "2026-11-29T00:00:00Z",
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
		if (cmd === "git" && args[0] === "remote") return { code: 0, stdout: "origin\n", stderr: "" };
		if (cmd === "git") return { code: 0, stdout: "git@github.com:agmxyz/me-pi.git\n", stderr: "" };
		if (args[0] === "api") assert.deepEqual(args.slice(-2), ["--hostname", "github.com"]);
		if (args.includes("repos/agmxyz/me-pi")) return ok({ default_branch: "main" });
		if (args.includes("repos/agmxyz/me-pi/rules/branches/main")) return ok(rules);
		if (args.includes("repos/agmxyz/me-pi/branches/main/protection"))
			return { code: 1, stdout: "", stderr: "gh: Branch not protected (HTTP 404)" };
		if (args.includes("repos/agmxyz/me-pi/actions/jobs/141159205786"))
			return ok({ id: 141159205786, run_attempt: 2 });
		if (args.includes(`repos/agmxyz/me-pi/commits/${pr.headRefOid}/check-runs?per_page=100`)) {
			assert.deepEqual(args.slice(0, 3), ["api", "--paginate", "--slurp"]);
			return ok([
				{ total_count: 101, check_runs: [] },
				{
					total_count: 101,
					check_runs: [
						{
							name: pr.statusCheckRollup[0].name,
							details_url: pr.statusCheckRollup[0].detailsUrl,
							status: "completed",
							conclusion: "success",
							app: { id: 15368 },
						},
					],
				},
			]);
		}
		if (args[0] === "pr") {
			assert.equal(args[args.indexOf("--repo") + 1], "github.com/agmxyz/me-pi");
			return ok(pr);
		}
		throw new Error(args.join(" "));
	};
	const forge = githubForge(exec);
	assert.equal(forge.defaultBranch("/repo"), "main");
	assert.deepEqual(forge.branchRules("/repo", "main"), {
		prOnly: true,
		checks: ["check (ubuntu-latest, node 22.19)"],
		checkSources: [{ name: "check (ubuntu-latest, node 22.19)", appId: 15368 }],
		upToDate: true,
	});
	assert.deepEqual(forge.pullRequest("/repo", 210, { sources: true }), {
		state: "MERGED",
		title: pr.title,
		isCrossRepository: false,
		head: pr.headRefOid,
		headBranch: "slice-2-docs",
		base: "main",
		mergeable: "UNKNOWN",
		body: "## Summary",
		files: ["GLOSSARY.md"],
		mergeCommit: pr.mergeCommit.oid,
		mergedAt: pr.mergedAt,
		checks: [
			{
				name: "check (ubuntu-latest, node 22.19)",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				attempt: 2,
				appId: 15368,
			},
		],
	});
});

test("an unrecognised remote is no forge", () => {
	const forge = githubForge((_cmd, args) => ({
		code: 0,
		stdout: args[0] === "remote" ? "origin\n" : "git@gitlab.com:agmxyz/me-pi.git\n",
		stderr: "",
	}));
	assert.equal(forge.branchRules("/repo", "main"), null);
});

test("classic branch protection contributes PR and required checks", () => {
	const forge = githubForge((cmd, args) => {
		if (cmd === "git" && args[0] === "remote") return { code: 0, stdout: "origin\n", stderr: "" };
		if (cmd === "git") return { code: 0, stdout: "https://github.com/agmxyz/me-pi.git", stderr: "" };
		if (args[1].includes("/rules/")) return ok([]);
		return ok({
			url: "https://api.github.com/repos/agmxyz/me-pi/branches/main/protection",
			required_pull_request_reviews: {},
			required_status_checks: { strict: true, contexts: ["ci"] },
		});
	});
	assert.deepEqual(forge.branchRules("/repo", "main"), { prOnly: true, checks: ["ci"], upToDate: true });
});

test("commit status contexts are retained as checks", () => {
	const forge = githubForge((cmd, args) =>
		cmd === "git"
			? { code: 0, stdout: args[0] === "remote" ? "origin\n" : "git@github.com:agmxyz/me-pi.git", stderr: "" }
			: ok({
					...pr,
					statusCheckRollup: [{ __typename: "StatusContext", context: "external-ci", state: "SUCCESS" }],
				}),
	);
	assert.deepEqual(forge.pullRequest("/repo", 210)?.checks, [
		{ name: "external-ci", status: "COMPLETED", conclusion: "SUCCESS", attempt: null },
	]);
});

test("a GitHub remote named upstream is recognised", () => {
	const forge = githubForge((cmd, args) => {
		if (cmd === "git" && args[0] === "remote") return { code: 0, stdout: "origin\nupstream\n", stderr: "" };
		if (cmd === "git" && args.at(-1) === "remote.origin.url") return { code: 1, stdout: "", stderr: "" };
		if (cmd === "git") return { code: 0, stdout: "https://github.com/agmxyz/me-pi.git", stderr: "" };
		return ok({ default_branch: "main" });
	});
	assert.equal(forge.defaultBranch("/repo"), "main");
});

test("an unpublished branch has no classic protection", () => {
	const forge = githubForge((cmd, args) => {
		if (cmd === "git")
			return { code: 0, stdout: args[0] === "remote" ? "origin" : "git@github.com:agmxyz/me-pi.git", stderr: "" };
		if (args[1].includes("/rules/")) return ok([]);
		return { code: 1, stdout: "", stderr: "gh: Branch not found (HTTP 404)" };
	});
	assert.deepEqual(forge.branchRules("/repo", "new-branch"), { prOnly: false, checks: [], upToDate: false });
});

test("an expected status context is pending", () => {
	const forge = githubForge((cmd, args) =>
		cmd === "git"
			? { code: 0, stdout: args[0] === "remote" ? "origin" : "git@github.com:agmxyz/me-pi.git", stderr: "" }
			: ok({ ...pr, statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "EXPECTED" }] }),
	);
	assert.deepEqual(forge.pullRequest("/repo", 210)?.checks[0], {
		name: "ci",
		status: "PENDING",
		conclusion: null,
		attempt: null,
	});
});

test("a GitHub HTTPS remote with username is recognised", () => {
	const forge = githubForge((cmd, args) =>
		cmd === "git"
			? {
					code: 0,
					stdout: args[0] === "remote" ? "origin" : "https://mario@github.com/agmxyz/me-pi.git",
					stderr: "",
				}
			: ok({ default_branch: "main" }),
	);
	assert.equal(forge.defaultBranch("/repo"), "main");
});

test("a GitHub HTTPS remote with user information is recognised", () => {
	const forge = githubForge((cmd, args) =>
		cmd === "git"
			? {
					code: 0,
					stdout: args[0] === "remote" ? "origin" : "https://user:placeholder@github.com/agmxyz/me-pi.git",
					stderr: "",
				}
			: ok({ default_branch: "main" }),
	);
	assert.equal(forge.defaultBranch("/repo"), "main");
});

test("a timed-out remote URL lookup refuses rather than counting as no forge", () => {
	const forge = githubForge((_cmd, args) =>
		args[0] === "remote" ? { code: 0, stdout: "origin", stderr: "" } : { code: 124, stdout: "", stderr: "ETIMEDOUT" },
	);
	assert.throws(() => forge.branchRules("/repo", "main"), /ETIMEDOUT/);
});

test("GitHub delivery commands quote branch arguments and address a single failed job", () => {
	const forge = githubForge((cmd, args) => {
		assert.deepEqual([cmd, ...args], ["git", "config", "--get", "remote.origin.url"]);
		return { code: 0, stdout: "https://github.com/agmxyz/me-pi.git\n", stderr: "" };
	});
	const commands = forge.deliveryCommands("/repo", "origin", "spec/base", "topic/it's-$literal");
	assert.ok(commands);
	assert.equal(
		commands.open,
		`gh pr create --repo agmxyz/me-pi --base spec/base --head 'topic/it'\\''s-$literal' --title "$title" --body-file "$body"`,
	);
	assert.equal(commands.head, 'gh pr view "$pr" --repo agmxyz/me-pi --json headRefOid --jq .headRefOid');
	assert.equal(commands.checks, 'gh pr checks "$pr" --repo agmxyz/me-pi --json name,state,startedAt');
	assert.equal(commands.wait, 'gh pr checks "$pr" --repo agmxyz/me-pi --watch --interval 10');
	assert.match(commands.runs, /--commit "\$head"/);
	assert.equal(commands.rerun, 'gh run rerun "$run" --repo agmxyz/me-pi --job "$job"');
});

test("GitHub delivery commands are unavailable for a non-GitHub task remote", () => {
	const forge = githubForge(() => ({ code: 0, stdout: "https://example.org/team/repo.git\n", stderr: "" }));
	assert.equal(forge.deliveryCommands("/repo", "origin", "main", "t"), null);
});

test("GitHub finds the same-repo PR by head even if retargeted and refuses ambiguous open PRs", () => {
	let ambiguous = false;
	const forge = githubForge((cmd, args) => {
		if (cmd === "git") return { code: 0, stdout: "git@github.com:agmxyz/me-pi.git\n", stderr: "" };
		assert.deepEqual(args, [
			"pr",
			"list",
			"--repo",
			"github.com/agmxyz/me-pi",
			"--head",
			"task",
			"--state",
			"all",
			"--limit",
			"100",
			"--json",
			"number,state,isCrossRepository",
		]);
		return ok([
			{ number: 9, state: "OPEN", isCrossRepository: true },
			{ number: 8, state: "CLOSED", isCrossRepository: false },
			{ number: 7, state: "OPEN", isCrossRepository: false },
			...(ambiguous ? [{ number: 6, state: "OPEN", isCrossRepository: false }] : []),
		]);
	});
	assert.equal(forge.findPullRequest("/repo", "task"), 7);
	assert.throws(() => forge.findPullRequest("/repo", "task", { unique: true }), /multiple pull requests/);
	ambiguous = true;
	assert.throws(() => forge.findPullRequest("/repo", "task"), /multiple open pull requests/);
});

test("the GitHub adapter preserves known PR facts when attempt or check source lookups fail", () => {
	const forge = githubForge((cmd, args) => {
		if (cmd === "git")
			return {
				code: 0,
				stdout: args[0] === "remote" ? "origin\n" : "git@github.com:agmxyz/me-pi.git\n",
				stderr: "",
			};
		if (args[0] === "pr") return ok(pr);
		return { code: 1, stdout: "", stderr: "offline" };
	});
	const result = forge.pullRequest("/repo", 210, { sources: true });
	assert.equal(result?.head, pr.headRefOid);
	assert.equal(result.checkSourcesUnknown, true);
	assert.equal(result.checks[0].attempt, null);
});

test("GitHub builds a direct head-pinned merge without a subject or body", () => {
	const forge = githubForge((cmd, args) => {
		if (cmd === "git") return { code: 0, stdout: "https://github.com/owner/repo.git\n", stderr: "" };
		assert.deepEqual(args, [
			"api",
			"--hostname",
			"github.com",
			"--include",
			"--method",
			"PUT",
			"repos/owner/repo/pulls/42/merge",
			"-f",
			"sha=abc",
			"-f",
			"merge_method=squash",
		]);
		return ok(null);
	});
	forge.mergePullRequest!("/repo", 42, "abc", "squash");
});

test("GitHub reports repository merge methods and linear-history restrictions", () => {
	const forge = githubForge((cmd, args) => {
		if (cmd === "git") return { code: 0, stdout: "https://github.com/owner/repo.git\n", stderr: "" };
		if (args[1].includes("/rules/")) return ok([{ type: "required_linear_history" }]);
		if (args[1].endsWith("/protection")) return { code: 1, stdout: "", stderr: "Branch not protected" };
		return ok({ allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: false });
	});
	assert.deepEqual(forge.mergeMethods!("/repo"), ["merge", "squash"]);
	assert.deepEqual(forge.branchRules("/repo", "spec")?.mergeMethods, ["squash", "rebase"]);
});

test("malformed PR JSON is a forge read failure", () => {
	const forge = githubForge((cmd) => ({
		code: 0,
		stdout: cmd === "git" ? "git@github.com:owner/repo.git" : "{",
		stderr: "",
	}));
	assert.throws(() => forge.pullRequest("/repo", 42), { message: "gh returned malformed JSON" });
});

test("GitHub distinguishes HTTP merge rejection from an uncertain write", () => {
	let reply = { code: 1, stdout: "HTTP/2.0 405 Method Not Allowed\r\n", stderr: "not mergeable" };
	const forge = githubForge((cmd) =>
		cmd === "git" ? { code: 0, stdout: "git@github.com:owner/repo.git", stderr: "" } : reply,
	);
	assert.equal(forge.mergePullRequest!("/repo", 42, "abc", "squash"), "rejected");
	reply = { code: 124, stdout: "", stderr: "timed out" };
	assert.throws(() => forge.mergePullRequest!("/repo", 42, "abc", "squash"), { message: "timed out" });
});

test("a required merge queue is a PR-only base", () => {
	const forge = githubForge((cmd, args) => {
		if (cmd === "git") return { code: 0, stdout: "git@github.com:owner/repo.git", stderr: "" };
		if (args[1].includes("/rules/")) return ok([{ type: "merge_queue" }]);
		return { code: 1, stdout: "", stderr: "Branch not protected" };
	});
	assert.equal(forge.branchRules("/repo", "spec")?.prOnly, true);
});

test("empty JSON objects are not evidence of an unprotected base or readable PR", () => {
	const forge = githubForge((cmd, args) => {
		if (cmd === "git") return { code: 0, stdout: "git@github.com:owner/repo.git", stderr: "" };
		return ok(args[1]?.includes("/rules/") ? [] : {});
	});
	assert.throws(() => forge.branchRules("/repo", "spec"), { message: "gh returned invalid branch protection" });
	assert.throws(() => forge.pullRequest("/repo", 42), { message: "gh returned invalid pull request evidence" });
});

test("GitHub brings a branch up to date by merging its base in, pinned to the expected head", () => {
	const calls: string[][] = [];
	let reply = { code: 0, stdout: "HTTP/2.0 202 Accepted\r\n", stderr: "" };
	const forge = githubForge((cmd, args) => {
		if (cmd === "git") return { code: 0, stdout: "https://github.com/owner/repo.git\n", stderr: "" };
		calls.push(args);
		return reply;
	});
	assert.equal(forge.updateBranch!("/repo", 42, "abc"), undefined);
	assert.deepEqual(calls, [
		[
			"api",
			"--hostname",
			"github.com",
			"--include",
			"--method",
			"PUT",
			"repos/owner/repo/pulls/42/update-branch",
			"-f",
			"expected_head_sha=abc",
		],
	]);
	reply = { code: 1, stdout: "HTTP/2.0 422 Unprocessable Entity\r\n", stderr: "merge conflict" };
	assert.equal(forge.updateBranch!("/repo", 42, "abc"), "rejected");
	reply = { code: 124, stdout: "", stderr: "timed out" };
	assert.throws(() => forge.updateBranch!("/repo", 42, "abc"), { message: "timed out" });
});

test("chief names GitHub only through the githubForge adapter", () => {
	const pkg = join(import.meta.dirname, "../packages/pi-chief");
	const files = readdirSync(pkg, { recursive: true, encoding: "utf8" }).filter(
		(file) => /\.(?:[mc]?ts|mjs)$/.test(file) && file !== "forge.ts",
	);
	assert.ok(files.includes("delivery.ts") && files.includes("chief.ts"));
	const lines = files.flatMap((file) =>
		readFileSync(join(pkg, file), "utf8")
			.split("\n")
			.filter((line) => /github/i.test(line))
			.map((line) => ({ file, line })),
	);
	assert.ok(lines.length > 0);
	for (const { file, line } of lines) assert.doesNotMatch(line.replaceAll("githubForge", ""), /github/i, file);
});

test("GitHub links a pull request on the forge's remote and none for another host", () => {
	const urls: Record<string, string> = {
		"remote.origin.url": "git@github.com:agmxyz/me-pi.git\n",
		"remote.upstream.url": "https://gitlab.com/team/repo.git\n",
	};
	const exec = (cmd: string, args: string[]) => {
		assert.deepEqual([cmd, ...args.slice(0, 2)], ["git", "config", "--get"]);
		return { code: 0, stdout: urls[args[2]], stderr: "" };
	};
	assert.equal(githubForge(exec).pullRequestUrl("/repo", 42), "https://github.com/agmxyz/me-pi/pull/42");
	assert.equal(githubForge(exec, "upstream").pullRequestUrl("/repo", 42), null);
});

test("GitHub finds a pull request on the forge's remote", () => {
	const forge = githubForge((cmd, args) => {
		if (cmd === "git") {
			assert.deepEqual(args, ["config", "--get", "remote.upstream.url"]);
			return { code: 0, stdout: "git@github.com:owner/repo.git\n", stderr: "" };
		}
		assert.equal(args[3], "github.com/owner/repo");
		return ok([{ number: 5, state: "OPEN", isCrossRepository: false }]);
	}, "upstream");
	assert.equal(forge.findPullRequest("/repo", "task"), 5);
});
