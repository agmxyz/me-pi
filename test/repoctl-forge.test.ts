import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	ForgeUnavailable,
	githubForge,
	gitlabForge,
	gitlabProject,
	readBranchRules,
	remoteForge,
} from "../packages/pi-repoctl/forge.ts";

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
	title: "docs(repoctl): slice 2",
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

const planLimitReply = {
	code: 1,
	stdout: "",
	stderr: "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)",
};
const unprotectedReply = { code: 1, stdout: "", stderr: "gh: Branch not protected (HTTP 404)" };

function githubBranchRules(rulesReply: ReturnType<typeof ok>, protectionReply: ReturnType<typeof ok>, branch = "main") {
	const forge = githubForge((cmd, args) => {
		if (cmd === "git")
			return {
				code: 0,
				stdout: args[0] === "remote" ? "origin\n" : "git@github.com:owner/repo.git\n",
				stderr: "",
			};
		if (args[1]?.includes("/rules/branches/")) return rulesReply;
		if (args[1]?.endsWith("/protection")) return protectionReply;
		throw new Error(args.join(" "));
	});
	return readBranchRules(forge, "/repo", branch);
}

test("GitHub Free plan-limit 403 on either branch endpoint reads as no rules or protection", () => {
	const unprotected = { prOnly: false, checks: [], upToDate: false };
	assert.deepEqual(githubBranchRules(planLimitReply, planLimitReply), unprotected);
	assert.deepEqual(githubBranchRules(planLimitReply, unprotectedReply), unprotected);
	assert.deepEqual(githubBranchRules(ok([]), planLimitReply), unprotected);
});

test("GitHub branch endpoints refuse any 403 that is not the plan-limit message", () => {
	for (const reply of [
		{ code: 1, stdout: "", stderr: "gh: Resource not accessible by personal access token (HTTP 403)" },
		{ code: 1, stdout: "", stderr: "gh: Forbidden (HTTP 403)" },
		{
			code: 1,
			stdout: "",
			stderr: "gh: Upgrade to GitHub Pro or make this repository public to enable this feature.",
		},
		{
			code: 1,
			stdout: "",
			stderr: "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 404)",
		},
	]) {
		const rulesFailure = githubBranchRules(reply, unprotectedReply);
		const protectionFailure = githubBranchRules(ok([]), reply);
		assert.ok(rulesFailure instanceof ForgeUnavailable, reply.stderr);
		assert.ok(protectionFailure instanceof ForgeUnavailable, reply.stderr);
	}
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

test("repoctl names a forge only inside forge.ts", () => {
	const pkg = join(import.meta.dirname, "../packages/pi-repoctl");
	const files = readdirSync(pkg, { recursive: true, encoding: "utf8" }).filter(
		(file) => /\.(?:[mc]?ts|mjs)$/.test(file) && file !== "forge.ts",
	);
	assert.ok(files.includes("delivery.ts") && files.includes("cli.ts"));
	for (const file of files)
		assert.doesNotMatch(readFileSync(join(pkg, file), "utf8"), /github|gitlab|\bgh\b|\bglab\b/i, file);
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

const gitlabRemote = "git@gitlab.com:nestersoftware/backend/backend-monorepo.git\n";
const gitlabProjectPath = "projects/nestersoftware%2Fbackend%2Fbackend-monorepo";
const gitlabSettings = {
	default_branch: "main",
	merge_method: "merge",
	squash_option: "default_on",
	only_allow_merge_if_pipeline_succeeds: true,
};
const gitlabMain = {
	id: 157044941,
	name: "main",
	push_access_levels: [{ access_level: 40, access_level_description: "Maintainers" }],
	merge_access_levels: [{ access_level: 40, access_level_description: "Maintainers" }],
	allow_force_push: false,
	inherited: false,
};
const gitlabMr = {
	iid: 495,
	title: "TEC-2969: feat: suggested reconciliation flag, suggestions endpoint and reconcile source",
	state: "opened",
	sha: "4c9517dee5634f8d27480fa5931dd358c49c12eb",
	source_branch: "tec-2969",
	target_branch: "main",
	detailed_merge_status: "conflict",
	merge_commit_sha: null,
	squash_commit_sha: null,
	merged_at: null,
	description: "## Summary",
	source_project_id: 70446885,
	target_project_id: 70446885,
	head_pipeline: { id: 3174765511, sha: "4c9517dee5634f8d27480fa5931dd358c49c12eb", status: "running" },
};
const ndjson = (rows: unknown[]) => ({
	code: 0,
	stdout: rows.map((row) => JSON.stringify(row)).join("\n"),
	stderr: "",
});
const notFound = (message: string) => ({ code: 1, stdout: "", stderr: `glab: ${message} (HTTP 404)` });

function gitlab(routes: Record<string, () => { code: number; stdout: string; stderr: string }>) {
	const calls: string[][] = [];
	const forge = gitlabForge((cmd, args) => {
		calls.push([cmd, ...args]);
		if (cmd === "git") {
			assert.deepEqual(args, ["config", "--get", "remote.origin.url"]);
			return { code: 0, stdout: gitlabRemote, stderr: "" };
		}
		assert.equal(cmd, "glab");
		assert.deepEqual(args.slice(-2), ["--hostname", "gitlab.com"]);
		const path = args.find((arg) => arg.startsWith("projects/"));
		const route = path && routes[path];
		if (!route) throw new Error(args.join(" "));
		return route();
	});
	return { forge, calls };
}

const gitlabRules = (branch: string, protectedBranches: unknown[], found: () => ReturnType<typeof ok>) =>
	gitlab({
		[gitlabProjectPath]: () => ok(gitlabSettings),
		[`${gitlabProjectPath}/protected_branches?per_page=100`]: () => ndjson(protectedBranches),
		[`${gitlabProjectPath}/repository/branches/${branch}`]: found,
	}).forge;

test("GitLab reads protected main as PR-only with the required pipeline", () => {
	const forge = gitlabRules("main", [gitlabMain], () => {
		throw new Error("an explicit protection needs no branch read");
	});
	assert.deepEqual(forge.branchRules("/repo", "main"), { prOnly: true, checks: ["pipeline"], upToDate: false });
	assert.equal(forge.defaultBranch("/repo"), "main");
	assert.equal(
		gitlab({ [gitlabProjectPath]: () => ok({ default_branch: "trunk" }) }).forge.defaultBranch("/repo"),
		"trunk",
	);
	assert.deepEqual(forge.mergeMethods?.("/repo"), ["merge", "squash"]);
});

test("GitLab reads an unprotected existing or missing branch as not PR-only", () => {
	const existing = gitlabRules("tec-2969", [gitlabMain], () => ok({ name: "tec-2969", protected: false }));
	assert.deepEqual(existing.branchRules("/repo", "tec-2969"), {
		prOnly: false,
		checks: ["pipeline"],
		upToDate: false,
	});
	const missing = gitlabRules("spec", [gitlabMain], () => notFound("404 Branch Not Found"));
	assert.equal(missing.branchRules("/repo", "spec")?.prOnly, false);
});

test("GitLab wildcard and inherited protections read as PR-only", () => {
	const wildcard = gitlabRules("release/1.2", [gitlabMain, { name: "release/*" }], () => {
		throw new Error("a matching wildcard needs no branch read");
	});
	assert.equal(wildcard.branchRules("/repo", "release/1.2")?.prOnly, true);
	const inherited = gitlabRules("stable", [], () => ok({ name: "stable", protected: true }));
	assert.equal(inherited.branchRules("/repo", "stable")?.prOnly, true);
});

test("unreadable GitLab branch rules are ForgeUnavailable, never unprotected", () => {
	const failures: [string, () => ReturnType<typeof ok>, () => ReturnType<typeof ok>][] = [
		["forbidden list", () => ({ code: 1, stdout: "", stderr: "glab: 403 Forbidden (HTTP 403)" }), () => ok({})],
		["malformed list", () => ({ code: 0, stdout: "{not json", stderr: "" }), () => ok({})],
		["nameless rule", () => ndjson([{ id: 1 }]), () => ok({})],
		["project 404", () => ndjson([]), () => notFound("404 Project Not Found")],
		["branch without flag", () => ndjson([]), () => ok({ name: "x" })],
	];
	for (const [label, protectedBranches, found] of failures) {
		const { forge } = gitlab({
			[gitlabProjectPath]: () => ok(gitlabSettings),
			[`${gitlabProjectPath}/protected_branches?per_page=100`]: protectedBranches,
			[`${gitlabProjectPath}/repository/branches/x`]: found,
		});
		assert.ok(readBranchRules(forge, "/repo", "x") instanceof ForgeUnavailable, label);
	}
	const { forge } = gitlab({ [gitlabProjectPath]: () => ok({ default_branch: "main" }) });
	assert.ok(readBranchRules(forge, "/repo", "main") instanceof ForgeUnavailable, "settings without merge rules");
});

test("GitLab project merge settings decide up-to-date, checks and merge methods", () => {
	const read = (settings: object) => {
		const { forge } = gitlab({
			[gitlabProjectPath]: () => ok({ ...gitlabSettings, ...settings }),
			[`${gitlabProjectPath}/protected_branches?per_page=100`]: () => ndjson([gitlabMain]),
		});
		return { rules: forge.branchRules("/repo", "main"), methods: forge.mergeMethods?.("/repo") };
	};
	assert.deepEqual(
		read({ merge_method: "ff", squash_option: "never", only_allow_merge_if_pipeline_succeeds: false }),
		{
			rules: { prOnly: true, checks: [], upToDate: true },
			methods: ["rebase"],
		},
	);
	assert.deepEqual(read({ merge_method: "rebase_merge", squash_option: "always" }), {
		rules: { prOnly: true, checks: ["pipeline"], upToDate: true },
		methods: ["squash"],
	});
	assert.equal(read({ merge_method: "something_new" }).methods, null);
});

test("GitLab reads MR states, mergeability and the head pipeline", () => {
	const read = (mr: object) => {
		const { forge } = gitlab({
			[`${gitlabProjectPath}/merge_requests/495`]: () => ok({ ...gitlabMr, ...mr }),
			[`${gitlabProjectPath}/merge_requests/495/diffs?per_page=100`]: () =>
				ndjson([{ new_path: "a.py" }, { new_path: "b.py" }]),
		});
		return forge.pullRequest("/repo", 495);
	};
	assert.deepEqual(read({}), {
		title: gitlabMr.title,
		isCrossRepository: false,
		state: "OPEN",
		head: gitlabMr.sha,
		headBranch: "tec-2969",
		base: "main",
		mergeable: "CONFLICTING",
		body: "## Summary",
		files: ["a.py", "b.py"],
		mergeCommit: null,
		checks: [{ name: "pipeline", status: "RUNNING", conclusion: null, attempt: null }],
	});
	const merged = read({
		state: "merged",
		detailed_merge_status: "not_open",
		merge_commit_sha: "9f0c",
		merged_at: "2026-12-09T00:00:00Z",
		head_pipeline: { ...gitlabMr.head_pipeline, status: "success" },
	});
	assert.deepEqual(
		[merged?.state, merged?.mergeable, merged?.mergeCommit, merged?.mergedAt, merged?.checks[0]],
		[
			"MERGED",
			"NOT_OPEN",
			"9f0c",
			"2026-12-09T00:00:00Z",
			{ name: "pipeline", status: "COMPLETED", conclusion: "SUCCESS", attempt: null },
		],
	);
	assert.equal(read({ state: "merged", squash_commit_sha: "5a1e" })?.mergeCommit, "5a1e");
	assert.equal(read({ state: "closed" })?.state, "CLOSED");
	assert.equal(read({ state: "locked" })?.state, "LOCKED");
	assert.equal(read({ state: "merged" })?.mergeCommit, gitlabMr.sha);
	for (const [status, mergeable] of [
		["mergeable", "MERGEABLE"],
		["need_rebase", "CONFLICTING"],
		["checking", "UNKNOWN"],
		["unchecked", "UNKNOWN"],
		["preparing", "UNKNOWN"],
		["ci_still_running", "UNKNOWN"],
		["draft_status", "DRAFT_STATUS"],
	])
		assert.equal(read({ detailed_merge_status: status })?.mergeable, mergeable, status);
	for (const [status, conclusion] of [
		["failed", "FAILURE"],
		["canceled", "CANCELLED"],
		["skipped", "SKIPPED"],
	])
		assert.deepEqual(read({ head_pipeline: { ...gitlabMr.head_pipeline, status } })?.checks[0], {
			name: "pipeline",
			status: "COMPLETED",
			conclusion,
			attempt: null,
		});
	for (const status of ["manual", "pending", "created"])
		assert.equal(read({ head_pipeline: { ...gitlabMr.head_pipeline, status } })?.checks[0].conclusion, null);
	assert.deepEqual(read({ head_pipeline: { ...gitlabMr.head_pipeline, sha: "0ld", status: "success" } })?.checks, []);
	assert.deepEqual(read({ head_pipeline: null })?.checks, []);
	assert.equal(read({ target_project_id: 1 })?.isCrossRepository, true);
	assert.throws(() => read({ state: "weird" }), ForgeUnavailable);
	assert.throws(() => read({ sha: null }), ForgeUnavailable);
});

test("GitLab finds the same-project MR by source branch and refuses ambiguity", () => {
	const find = (rows: object[], unique = false) => {
		const { forge } = gitlab({
			[`${gitlabProjectPath}/merge_requests?source_branch=tec-2969&state=all&per_page=100`]: () => ndjson(rows),
		});
		return forge.findPullRequest("/repo", "tec-2969", { unique });
	};
	const mr = (iid: number, state: string, source = 1) => ({
		iid,
		state,
		source_project_id: source,
		target_project_id: 1,
	});
	assert.equal(find([mr(495, "opened")]), 495);
	assert.equal(find([mr(400, "closed"), mr(495, "opened"), mr(7, "opened", 2)]), 495);
	assert.equal(find([mr(400, "merged")]), 400);
	assert.equal(find([]), null);
	assert.throws(() => find([mr(1, "opened"), mr(2, "opened")]), ForgeUnavailable);
	assert.throws(() => find([mr(1, "closed"), mr(2, "opened")], true), ForgeUnavailable);
	assert.equal(find([mr(2, "opened"), mr(3, "opened", 2)], true), 2);
	assert.throws(() => find([{ iid: 9, state: "opened" }]), ForgeUnavailable);
});

test("GitLab merges pinned to the head and tells rejection from an uncertain write", () => {
	const merge = (result: ReturnType<typeof ok>, method: "merge" | "squash" = "squash") => {
		const { forge, calls } = gitlab({ [`${gitlabProjectPath}/merge_requests/495/merge`]: () => result });
		return { outcome: forge.mergePullRequest?.("/repo", 495, gitlabMr.sha, method), call: calls.at(-1) };
	};
	const done = merge(ok({ state: "merged" }));
	assert.equal(done.outcome, undefined);
	assert.deepEqual(done.call, [
		"glab",
		"api",
		"--include",
		"--method",
		"PUT",
		`${gitlabProjectPath}/merge_requests/495/merge`,
		"-f",
		`sha=${gitlabMr.sha}`,
		"-F",
		"squash=true",
		"--hostname",
		"gitlab.com",
	]);
	assert.ok(!done.call?.some((arg) => arg.includes("merge_when_pipeline_succeeds")));
	assert.ok(merge(ok({}), "merge").call?.includes("squash=false"));
	for (const status of [405, 406, 409, 422])
		assert.equal(
			merge({ code: 1, stdout: `HTTP/2.0 ${status} Refused\n\n{}`, stderr: `glab: (HTTP ${status})` }).outcome,
			"rejected",
		);
	assert.throws(
		() => merge({ code: 1, stdout: "HTTP/2.0 502 Bad Gateway\n\n", stderr: "glab: (HTTP 502)" }),
		ForgeUnavailable,
	);
	assert.throws(() => merge({ code: 1, stdout: "", stderr: "timeout" }), ForgeUnavailable);
	assert.equal(gitlab({}).forge.updateBranch, undefined);
});

test("GitLab delivery commands and links target the project explicitly", () => {
	const { forge } = gitlab({});
	const commands = forge.deliveryCommands("/repo", "origin", "main", "it's");
	const target = "-R gitlab.com/nestersoftware/backend/backend-monorepo";
	assert.ok(commands);
	for (const command of Object.values(commands)) assert.ok(command.includes(target), command);
	assert.equal(
		commands.open,
		`glab mr create ${target} --source-branch 'it'\\''s' --target-branch main --title "$title" --description-file "$body" --yes`,
	);
	assert.equal(commands.rerun, `glab ci retry "$job" ${target}`);
	assert.match(
		commands.wait,
		/s=\$\(glab mr view "\$pr" .* --jq '"\\\(\.sha\) \\\(\.head_pipeline\.sha\) \\\(\.head_pipeline\.status\)"'\) \|\| \{ echo "cannot read the pipeline"; break; \}; set -- \$s; \[ "\$1" = "\$2" \]/,
	);
	assert.equal(
		forge.pullRequestUrl("/repo", 495),
		"https://gitlab.com/nestersoftware/backend/backend-monorepo/-/merge_requests/495",
	);
});

test("the remote URL picks the forge, and self-hosted GitLab gets none", () => {
	const pick = (url: string) => (cmd: string, args: string[]) => {
		assert.equal(cmd, "git");
		return args[0] === "remote" ? { code: 0, stdout: "origin\n", stderr: "" } : { code: 0, stdout: url, stderr: "" };
	};
	assert.equal(gitlabProject("https://gitlab.com/a/b/c.git"), "a/b/c");
	assert.equal(gitlabProject("ssh://git@gitlab.com/a/b"), "a/b");
	assert.equal(gitlabProject("git@gitlab.example.com:a/b.git"), null);
	assert.equal(
		remoteForge(pick(gitlabRemote), "/repo").pullRequestUrl("/repo", 1),
		"https://gitlab.com/nestersoftware/backend/backend-monorepo/-/merge_requests/1",
	);
	assert.equal(
		remoteForge(pick("git@github.com:agmxyz/me-pi.git"), "/repo").pullRequestUrl("/repo", 1),
		"https://github.com/agmxyz/me-pi/pull/1",
	);
	const selfHosted = remoteForge(pick("git@gitlab.example.com:a/b.git"), "/repo");
	assert.equal(selfHosted.deliveryCommands("/repo", "origin", "main", "x"), null);
	assert.equal(selfHosted.branchRules("/repo", "main"), null);
});
