import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { main } from "../packages/pi-repoctl/cli.ts";
import { githubForge, gitlabForge } from "../packages/pi-repoctl/forge.ts";
import { parseConfig, protectedBy } from "../packages/pi-repoctl/store.ts";
import { behindGated, mergeSha, readyToMerge, requestMerge, resolveMerge } from "./repoctl-test-helpers.ts";

type Ready = ReturnType<typeof readyToMerge>;

const asUser = (r: Ready, ...args: string[]) =>
	main(["--session", "s", "--generation", "1", ...args], r.runner, r.repo, "user");

function commitConfig(r: Ready, base: string, config: object) {
	const other = join(r.dir, "other");
	r.gitIn(other, "fetch", "-q", "origin");
	r.gitIn(other, "checkout", "-q", "-B", base, `origin/${base}`);
	mkdirSync(join(other, ".pi"), { recursive: true });
	writeFileSync(join(other, ".pi/repoctl.json"), `${JSON.stringify(config)}\n`);
	r.gitIn(other, "add", ".pi/repoctl.json");
	r.gitIn(other, "commit", "-q", "-m", "repoctl config");
	r.gitIn(other, "push", "-q", "origin", base);
}

function trust(r: Ready) {
	r.gitIn(r.repo, "fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main");
	const text = `${r.gitIn(r.repo, "show", "origin/main:.pi/repoctl.json")}\n`;
	const hash = createHash("sha256").update(text).digest("hex");
	const trusted = asUser(r, "trust", "t", `--sha256=${hash}`);
	assert.equal(trusted.code, 0, trusted.out);
}

function merging(r: Ready) {
	const writes: unknown[][] = [];
	r.forge.mergePullRequest = (...args: unknown[]) => {
		writes.push(args);
		r.pr.state = "MERGED";
		r.pr.mergeCommit = mergeSha;
		return undefined;
	};
	return writes;
}

function statusOf(r: Ready) {
	return r.run("status", "t").out;
}

test("protect globs match base names and paths, and .pi/repoctl.json is always protected", () => {
	assert.ok(protectedBy([], ".pi/repoctl.json"));
	assert.ok(!protectedBy([], "src/a.ts"));
	assert.ok(protectedBy(["migrations/**"], "migrations/2026/a.sql"));
	assert.ok(protectedBy(["**/*.sql"], "a.sql"));
	assert.ok(protectedBy(["**/*.sql"], "db/a.sql"));
	assert.ok(!protectedBy(["*.md"], "docs/a.md"));
	assert.ok(protectedBy(["release/*"], "release/1.0"));
	assert.ok(!protectedBy(["release/*"], "release/1/x"));
	assert.ok(!protectedBy(["a.b"], "aXb"));
});

for (const [name, paths, config] of [
	["a path matching protect", ["migrations/001.sql", "src/a.ts"], { protect: ["migrations/**"] }],
	["the implicitly protected .pi/repoctl.json", [".pi/repoctl.json"], {}],
] as const) {
	test(`an unprotected spec PR touching ${name} needs the user's approval`, { timeout: 10000 }, (t) => {
		const r = readyToMerge("spec");
		if (Object.keys(config).length) commitConfig(r, "spec", config);
		const writes = merging(r);
		r.pr.paths = [...paths];
		const refused = r.run("merge", "t");
		t.diagnostic(refused.out);
		assert.equal(refused.code, 1);
		assert.match(refused.out, new RegExp(`changes protected path ${paths[0].replace(".", "\\.")}`));
		assert.match(refused.out, /use the user approval route: request t --merge/);
		assert.match(statusOf(r), /merge refused: PR #42 changes protected path/);
		assert.match(r.run("status", "--short").out, /next: request t --merge$/m);
		assert.deepEqual(writes, []);
		assert.equal(requestMerge(r).code, 0);
		assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
		assert.equal(r.run("merge", "t").code, 0);
		assert.equal(writes.length, 1);
	});
}

test("unreadable changed paths count as touching a protected path", { timeout: 10000 }, (t) => {
	const r = readyToMerge("spec");
	const writes = merging(r);
	delete r.pr.paths;
	const refused = r.run("merge", "t");
	t.diagnostic(refused.out);
	assert.match(refused.out, /changed paths of PR #42 could not be read.*request t --merge/);
	assert.deepEqual(writes, []);
});

test("a base listed in protect is a protected base", { timeout: 10000 }, (t) => {
	const r = readyToMerge("spec");
	commitConfig(r, "spec", { protect: ["sp*"] });
	const writes = merging(r);
	const refused = r.run("merge", "t");
	t.diagnostic(refused.out);
	assert.match(refused.out, /base spec is protected or its protection is unknown; use the user approval route/);
	assert.deepEqual(writes, []);
});

test("a hold blocks the merge into an unprotected base until the user approves it", { timeout: 10000 }, (t) => {
	const r = readyToMerge("spec");
	const writes = merging(r);
	assert.deepEqual(r.run("hold", "t", "--reason", "scope grew"), {
		code: 0,
		out: "task t: held; merge refuses unless the user approves the gated commit in the box",
	});
	const refused = r.run("merge", "t");
	t.diagnostic(refused.out);
	assert.match(refused.out, /task t is held \("scope grew"\); use the user approval route: request t --merge/);
	assert.match(statusOf(r), /^ {2}held: "scope grew"$/m);
	assert.match(statusOf(r), /merge refused: task t is held/);
	assert.deepEqual(writes, []);
	assert.equal(requestMerge(r).code, 0);
	assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
	assert.doesNotMatch(statusOf(r), /merge refused/);
	assert.equal(r.run("merge", "t").code, 0);
	assert.equal(writes.length, 1);
});

test(
	"a protected default base needs approval when autoMerge is absent or false, whatever protect lists",
	{
		timeout: 10000,
	},
	(t) => {
		for (const config of [{ autoMerge: false, protect: ["migrations/**"] }]) {
			const r = readyToMerge("main");
			if (Object.keys(config).length) commitConfig(r, "main", config);
			const writes = merging(r);
			const refused = r.run("merge", "t");
			t.diagnostic(refused.out);
			assert.match(refused.out, /base main is protected or its protection is unknown; use the user approval route/);
			assert.deepEqual(writes, []);
		}
	},
);

test("trusted autoMerge: true merges into the protected default base without a box", { timeout: 10000 }, (t) => {
	const r = readyToMerge("main");
	commitConfig(r, "main", { autoMerge: true });
	const writes = merging(r);
	const untrusted = r.run("merge", "t");
	t.diagnostic(untrusted.out);
	assert.match(untrusted.out, /base main is protected/);
	assert.deepEqual(writes, []);
	trust(r);
	const merged = r.run("merge", "t");
	t.diagnostic(merged.out);
	assert.deepEqual(merged, {
		code: 0,
		out: `task t: MERGED PR #42 at ${mergeSha}, without a box, on autoMerge in the trusted .pi/repoctl.json`,
	});
	assert.deepEqual(writes, [[r.repo, 42, r.head, "squash"]]);
	const intent = r.events().find((e) => e.type === "merge-intent").intent;
	assert.match(intent.autoMerge, /^[0-9a-f]{64}$/);
	assert.match(r.run("status", "--all").out, /merged without a box, on autoMerge in the trusted \.pi\/repoctl\.json/);
});

test("a hold drops a merge request filed before it, so its box cannot lift the hold", { timeout: 10000 }, () => {
	const r = readyToMerge("spec");
	const writes = merging(r);
	r.pr.paths = [".pi/repoctl.json"];
	assert.equal(requestMerge(r).code, 0);
	const filed = r.events().at(-1).id;
	assert.equal(r.run("hold", "t", "--reason", "a High finding").code, 0);
	assert.match(resolveMerge(r, filed).out, /no longer pending|no pending request/);
	assert.match(r.run("merge", "t").out, /task t is held/);
	assert.deepEqual(writes, []);
});

test(
	"an unreadable PR is a forge read failure, not a protected path, and status still says merge",
	{
		timeout: 10000,
	},
	(t) => {
		const r = readyToMerge("spec");
		merging(r);
		r.forge.pullRequest = () => null;
		const refused = r.run("merge", "t");
		t.diagnostic(refused.out);
		assert.match(refused.out, /PR #42 could not be read; see status/);
		assert.match(r.run("status", "--short").out, /next: merge t$/m);
	},
);

for (const [name, block] of [
	["hold", (r: Ready) => assert.equal(r.run("hold", "t", "--reason", "a High finding").code, 0)],
	[
		"a path matching protect",
		(r: Ready) => {
			r.pr.paths = ["migrations/1.sql"];
		},
	],
] as const) {
	test(`trusted autoMerge: true is blocked by ${name}`, { timeout: 10000 }, (t) => {
		const r = readyToMerge("main");
		commitConfig(r, "main", { autoMerge: true, protect: ["migrations/**"] });
		trust(r);
		const writes = merging(r);
		block(r);
		const refused = r.run("merge", "t");
		t.diagnostic(refused.out);
		assert.equal(refused.code, 1);
		assert.match(refused.out, /use the user approval route: request t --merge/);
		assert.deepEqual(writes, []);
	});
}

test(
	"autoMerge is read from the base at merge time: a changed config needs trusting again",
	{ timeout: 10000 },
	(t) => {
		const r = readyToMerge("main");
		commitConfig(r, "main", { autoMerge: true });
		trust(r);
		commitConfig(r, "main", { autoMerge: true, notes: ["changed"] });
		const writes = merging(r);
		const refused = r.run("merge", "t");
		t.diagnostic(refused.out);
		assert.match(refused.out, /base main is protected/);
		assert.deepEqual(writes, []);
	},
);

test("an unreadable base config means no autoMerge and an unknown protect list", { timeout: 10000 }, (t) => {
	const r = readyToMerge("spec");
	const other = join(r.dir, "other");
	r.gitIn(other, "fetch", "-q", "origin");
	r.gitIn(other, "checkout", "-q", "-B", "spec", "origin/spec");
	mkdirSync(join(other, ".pi"), { recursive: true });
	writeFileSync(join(other, ".pi/repoctl.json"), "{ not json");
	r.gitIn(other, "add", ".pi/repoctl.json");
	r.gitIn(other, "commit", "-q", "-m", "broken config");
	r.gitIn(other, "push", "-q", "origin", "spec");
	const writes = merging(r);
	const refused = r.run("merge", "t");
	t.diagnostic(refused.out);
	assert.match(refused.out, /\.pi\/repoctl\.json of base spec could not be read.*request t --merge/);
	assert.deepEqual(writes, []);
});

test("GitHub reads changed paths, old names included, only while the head stays put", () => {
	let head = "h1";
	const forge = githubForge((cmd, args) => {
		if (cmd === "git" && args[0] === "remote") return { code: 0, stdout: "origin\n", stderr: "" };
		if (cmd === "git") return { code: 0, stdout: "git@github.com:owner/repo.git\n", stderr: "" };
		const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
		const json = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
		if (path.includes("/files")) {
			const files = [[{ filename: "b.ts", previous_filename: "migrations/a.sql" }, { filename: "c.ts" }]];
			return json(files);
		}
		if (path === "repos/owner/repo/pulls/42") return json({ head: { sha: head } });
		return json({
			state: "OPEN",
			headRefOid: "h1",
			headRefName: "t",
			baseRefName: "spec",
			mergeable: "MERGEABLE",
			title: "x",
			isCrossRepository: false,
			body: "",
			files: [{ path: "b.ts" }],
			mergeCommit: null,
			mergedAt: null,
			statusCheckRollup: [],
		});
	});
	assert.deepEqual(forge.pullRequest("/repo", 42, { paths: true })?.paths, ["b.ts", "migrations/a.sql", "c.ts"]);
	assert.equal(forge.pullRequest("/repo", 42)?.paths, undefined);
	head = "h2";
	assert.equal(forge.pullRequest("/repo", 42, { paths: true })?.paths, undefined);
});

test(
	"a hold logged before #464 replays as a green void only, and a box approved after it still merges",
	{ timeout: 10000 },
	() => {
		const r = readyToMerge("main");
		const writes = merging(r);
		const filed = r.run("request", "t", "--merge-when-green", "--words=merge t when green");
		assert.equal(filed.code, 0, filed.out);
		assert.equal(asUser(r, "resolve", "t", `--id=${r.events().at(-1).id}`, "--choice=approve").code, 0);
		assert.equal(requestMerge(r).code, 0);
		const pending = r.events().at(-1).id;
		const legacy = { at: "2026-11-27T10:00:00.000Z", task: "t", type: "merge-when-green-voided", why: "hold" };
		appendFileSync(join(r.state, "events.jsonl"), `${JSON.stringify({ ...legacy, reason: "old" })}\n`);
		const status = r.run("status", "t").out;
		assert.doesNotMatch(status, /held:/);
		assert.match(status, /merge when green: voided, the repoctl called hold: "old"/);
		assert.equal(resolveMerge(r, pending).code, 0);
		assert.equal(r.run("merge", "t").code, 0);
		assert.equal(writes.length, 1);
	},
);

test("a held task keeps its refusal in status while its PR cannot be read", { timeout: 10000 }, () => {
	const r = readyToMerge("spec");
	assert.equal(r.run("hold", "t", "--reason", "scope grew").code, 0);
	r.forge.pullRequest = () => null;
	assert.match(r.run("status", "--short").out, /next: request t --merge$/m);
});

test("protect glob: mid-pattern **/ and regex metacharacters match literally", () => {
	assert.ok(protectedBy(["src/**/gen/*.ts"], "src/gen/a.ts"));
	assert.ok(protectedBy(["src/**/gen/*.ts"], "src/a/b/gen/a.ts"));
	assert.ok(!protectedBy(["src/**/gen/*.ts"], "src/agen/a.ts"));
	assert.ok(protectedBy(["a+b/(x)/[y]/$z^.md"], "a+b/(x)/[y]/$z^.md"));
	assert.ok(!protectedBy(["a+b"], "aab"));
	assert.ok(!protectedBy(["(x)"], "x"));
	assert.ok(!protectedBy(["[ab]"], "a"));
	assert.ok(!protectedBy(["a|b"], "a"));
	assert.ok(protectedBy(["{a}"], "{a}"));
});

test("protect refuses directory patterns and names the ** form", { timeout: 10000 }, () => {
	for (const [pattern, fix] of [
		["migrations/", "migrations/**"],
		["/migrations/**", "migrations/**"],
		["/migrations", "migrations/**"],
		["./migrations", "migrations/**"],
		["**/", "**"],
	]) {
		assert.throws(() => parseConfig(JSON.stringify({ protect: [pattern] })), {
			message: new RegExp(
				`protect pattern "${pattern.replace(/[*/]/g, "\\$&")}" names a directory.*write "${fix.replace(/[*/]/g, "\\$&")}"`,
			),
		});
	}
	assert.deepEqual(parseConfig(JSON.stringify({ protect: ["migrations/**", "release"] })).protect, [
		"migrations/**",
		"release",
	]);
	const r = readyToMerge("spec");
	const other = join(r.dir, "other");
	r.gitIn(other, "fetch", "-q", "origin");
	r.gitIn(other, "checkout", "-q", "-B", "spec", "origin/spec");
	mkdirSync(join(other, "migrations"), { recursive: true });
	writeFileSync(join(other, "migrations/1.sql"), "x\n");
	r.gitIn(other, "add", "migrations/1.sql");
	r.gitIn(other, "commit", "-q", "-m", "migrations");
	r.gitIn(other, "push", "-q", "origin", "spec");
	commitConfig(r, "spec", { protect: ["migrations"] });
	const writes = merging(r);
	const refused = r.run("merge", "t");
	assert.match(
		refused.out,
		/protect pattern "migrations" names a directory.*write "migrations\/\*\*".*request t --merge/,
	);
	assert.deepEqual(writes, []);
});

test("protect refuses a directory whose name has brackets, which are literal in a pattern", { timeout: 10000 }, () => {
	const r = readyToMerge("spec");
	const other = join(r.dir, "other");
	r.gitIn(other, "fetch", "-q", "origin");
	r.gitIn(other, "checkout", "-q", "-B", "spec", "origin/spec");
	mkdirSync(join(other, "app/[id]"), { recursive: true });
	writeFileSync(join(other, "app/[id]/page.tsx"), "x\n");
	r.gitIn(other, "add", "app");
	r.gitIn(other, "commit", "-q", "-m", "route");
	r.gitIn(other, "push", "-q", "origin", "spec");
	commitConfig(r, "spec", { protect: ["app/[id]"] });
	const writes = merging(r);
	assert.match(r.run("merge", "t").out, /protect pattern "app\/\[id\]" names a directory.*write "app\/\[id\]\/\*\*"/);
	assert.deepEqual(writes, []);
});

test("a protect directory check that git cannot list makes the base config unreadable", { timeout: 10000 }, () => {
	const r = readyToMerge("spec");
	commitConfig(r, "spec", { protect: ["migrations"] });
	const writes = merging(r);
	const exec = r.runner.exec;
	const listed: string[][] = [];
	r.runner.exec = (cmd, args, options) => {
		if (cmd === "git" && args.includes("ls-tree")) {
			listed.push(args);
			return { code: 128, stdout: "", stderr: "ls-tree broke" };
		}
		return exec(cmd, args, options);
	};
	const refused = r.run("merge", "t");
	r.runner.exec = exec;
	assert.match(refused.out, /could not be read, so its protect list is unknown: .*ls-tree broke/);
	assert.ok(listed.length > 0 && listed.every((args) => args[0] === "--literal-pathspecs"));
	assert.deepEqual(writes, []);
});

test(
	"a hold is lifted only by an approval pinned to the gated commit: a moved head needs a new approval",
	{
		timeout: 15000,
	},
	(t) => {
		const r = behindGated("spec");
		r.forge.branchRules = () => ({ prOnly: false, checks: [], upToDate: true });
		assert.equal(r.run("hold", "t", "--reason", "scope grew").code, 0);
		assert.equal(requestMerge(r).code, 0);
		assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
		const updated = r.run("merge", "t");
		t.diagnostic(updated.out);
		assert.equal(r.writes.length, 1);
		assert.equal(r.gate().code, 0);
		r.forge.mergePullRequest = () => assert.fail("a hold was lifted by an approval of an earlier commit");
		const refused = r.run("merge", "t");
		t.diagnostic(refused.out);
		assert.match(refused.out, /task t is held \("scope grew"\); use the user approval route/);
		assert.match(r.run("status", "t").out, /^ {2}held: "scope grew"$/m);
	},
);

test(
	"a merge-when-green approval never lifts a hold, and a held task refuses a new green request",
	{
		timeout: 10000,
	},
	() => {
		const r = readyToMerge("spec");
		const writes = merging(r);
		const filed = r.run("request", "t", "--merge-when-green", "--words=merge t when green");
		assert.equal(filed.code, 0, filed.out);
		const pending = r.events().at(-1).id;
		assert.equal(r.run("hold", "t", "--reason", "scope grew").code, 0);
		assert.notEqual(asUser(r, "resolve", "t", `--id=${pending}`, "--choice=approve").code, 0);
		const again = r.run("request", "t", "--merge-when-green", "--words=merge t when green");
		assert.match(again.out, /^refused: task t is held \("scope grew"\): merge when green never lifts a hold/);
		assert.match(r.run("merge", "t").out, /task t is held/);
		assert.deepEqual(writes, []);
	},
);

test("a green approval recorded after a hold does not lift it", { timeout: 10000 }, () => {
	const r = readyToMerge("main");
	const writes = merging(r);
	assert.equal(r.run("hold", "t", "--reason", "scope grew").code, 0);
	const green = {
		at: "2026-11-27T10:00:00.000Z",
		task: "t",
		type: "approval-request",
		id: "g1",
		action: "merge when green",
		target: "task t",
		reason: "merge t when green",
		green: { tasks: [{ id: "t", base: "main", head: "t" }], words: "merge t when green" },
	};
	const resolved = {
		at: "2026-11-27T10:00:01.000Z",
		task: "t",
		type: "request-resolved",
		id: "g1",
		choice: "approve",
		action: "merge when green",
		target: "task t",
		words: "merge t when green",
	};
	appendFileSync(join(r.state, "events.jsonl"), `${JSON.stringify(green)}\n${JSON.stringify(resolved)}\n`);
	assert.match(r.run("status", "t").out, /merge when green: approved by the user/);
	assert.match(r.run("merge", "t").out, /task t is held \("scope grew"\)/);
	assert.deepEqual(writes, []);
});

const gitlabRemote = "git@gitlab.com:group/project.git\n";
const gitlabMr = "projects/group%2Fproject/merge_requests/7";

function gitlabPaths(routes: Record<string, unknown>) {
	const json = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
	const ndjson = (rows: unknown[]) => ({
		code: 0,
		stdout: rows.map((row) => JSON.stringify(row)).join("\n"),
		stderr: "",
	});
	const forge = gitlabForge((cmd, args) => {
		if (cmd === "git") return { code: 0, stdout: gitlabRemote, stderr: "" };
		const path = args.find((arg) => arg.startsWith("projects/")) ?? "";
		if (path === gitlabMr)
			return json({
				title: "x",
				state: "opened",
				sha: "h1",
				source_branch: "t",
				target_branch: "spec",
				detailed_merge_status: "mergeable",
				source_project_id: 1,
				target_project_id: 1,
			});
		if (path === `${gitlabMr}/diffs?per_page=100`)
			return ndjson([{ new_path: "b.ts", old_path: "migrations/a.sql" }]);
		if (!(path in routes)) return { code: 1, stdout: "", stderr: `glab: ${path} (HTTP 404)` };
		const value = routes[path];
		return Array.isArray(value) ? ndjson(value) : json(value);
	});
	return forge.pullRequest("/repo", 7, { paths: true })?.paths;
}

const versions = { [`${gitlabMr}/versions?per_page=100`]: [{ id: 3 }, { id: 9 }, { id: 5 }] };
const renamed = [
	{ new_path: "b.ts", old_path: "migrations/a.sql" },
	{ new_path: "c.ts", old_path: "c.ts" },
];

test("GitLab keeps changed paths, rename sources included, only from the latest collected version at the head", () => {
	assert.deepEqual(
		gitlabPaths({
			...versions,
			[`${gitlabMr}/versions/9`]: { head_commit_sha: "h1", state: "collected", diffs: renamed },
		}),
		["b.ts", "migrations/a.sql", "c.ts"],
	);
	assert.equal(
		gitlabPaths({
			...versions,
			[`${gitlabMr}/versions/9`]: { head_commit_sha: "h0", state: "collected", diffs: renamed },
		}),
		undefined,
	);
	assert.equal(
		gitlabPaths({
			...versions,
			[`${gitlabMr}/versions/9`]: { head_commit_sha: "h1", state: "overflow", diffs: renamed },
		}),
		undefined,
	);
	assert.equal(
		gitlabPaths({
			...versions,
			[`${gitlabMr}/versions/9`]: { head_commit_sha: "h1", state: "collected", diffs: [{ new_path: "b.ts" }] },
		}),
		undefined,
	);
	assert.equal(gitlabPaths({ [`${gitlabMr}/versions?per_page=100`]: [] }), undefined);
	assert.equal(gitlabPaths({}), undefined);
});

function githubPaths(pages: unknown[][]) {
	return githubForge((cmd, args) => {
		if (cmd === "git" && args[0] === "remote") return { code: 0, stdout: "origin\n", stderr: "" };
		if (cmd === "git") return { code: 0, stdout: "git@github.com:owner/repo.git\n", stderr: "" };
		const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
		const json = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
		if (path.includes("/files")) return json(pages);
		if (path === "repos/owner/repo/pulls/42") return json({ head: { sha: "h1" } });
		return json({
			state: "OPEN",
			headRefOid: "h1",
			headRefName: "t",
			baseRefName: "spec",
			mergeable: "MERGEABLE",
			title: "x",
			isCrossRepository: false,
			body: "",
			files: [],
			mergeCommit: null,
			mergedAt: null,
			statusCheckRollup: [],
		});
	}).pullRequest("/repo", 42, { paths: true })?.paths;
}

test("GitHub joins every page of changed paths and drops them at the 3000-file cap", () => {
	const page = (from: number, count: number) =>
		Array.from({ length: count }, (_, i) => ({ filename: `f${from + i}.ts` }));
	const two = githubPaths([page(0, 100), page(100, 50)]);
	assert.equal(two?.length, 150);
	assert.equal(two?.at(-1), "f149.ts");
	assert.equal(githubPaths(Array.from({ length: 30 }, (_, i) => page(i * 100, 100))), undefined);
	assert.equal(githubPaths([page(0, 100), page(100, 99)])?.length, 199);
});

test(
	"a bare protect name that is a directory is accepted beside its ** form, so it can also protect a base",
	{
		timeout: 10000,
	},
	() => {
		const r = readyToMerge("spec");
		const other = join(r.dir, "other");
		r.gitIn(other, "fetch", "-q", "origin");
		r.gitIn(other, "checkout", "-q", "-B", "spec", "origin/spec");
		mkdirSync(join(other, "spec"), { recursive: true });
		writeFileSync(join(other, "spec/1.md"), "x\n");
		r.gitIn(other, "add", "spec/1.md");
		r.gitIn(other, "commit", "-q", "-m", "a spec directory");
		r.gitIn(other, "push", "-q", "origin", "spec");
		commitConfig(r, "spec", { protect: ["spec", "spec/**"] });
		const writes = merging(r);
		const refused = r.run("merge", "t");
		assert.match(refused.out, /base spec is protected/);
		assert.deepEqual(writes, []);
	},
);

test("the repoctl can hold again after the user approved, revoking that approval", { timeout: 10000 }, () => {
	const r = readyToMerge("spec");
	const writes = merging(r);
	assert.equal(r.run("hold", "t", "--reason", "scope grew").code, 0);
	assert.equal(requestMerge(r).code, 0);
	assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
	assert.equal(r.run("hold", "t", "--reason", "a new Medium finding").code, 0);
	const refused = r.run("merge", "t");
	assert.match(refused.out, /task t is held \("a new Medium finding"\)/);
	assert.match(r.run("hold", "t", "--reason", "again").out, /^refused: task t is held already/);
	assert.deepEqual(writes, []);
});
