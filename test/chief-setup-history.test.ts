import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "chief-setup-history-test-")));
process.env.HOME = ROOT;
process.env.TMPDIR = ROOT;
process.env.PI_CODING_AGENT_DIR = join(ROOT, "agent");
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }));

const { systemRunner } = await import("../packages/pi-chief/runner.ts");
const { adviseMethods, classifyHistory, readHistory, setupReport } = await import("../packages/pi-chief/setup.ts");
type Commit = Parameters<typeof classifyHistory>[0][number];
type Facts = Parameters<typeof setupReport>[0];

const squashed = (n: number): Commit => ({ parents: 1, subject: `feat: thing (#${n})`, body: "", side: [] });
const merged = (n: number, side: Commit["side"] = [{ subject: "wip", body: "" }]): Commit => ({
	parents: 2,
	subject: `Merge pull request #${n} from o/b${n}`,
	body: "",
	side,
});
const direct: Commit = { parents: 1, subject: "chore: direct push", body: "", side: [] };
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

function facts(history: Facts["history"], over: Partial<Facts> = {}): Facts {
	return {
		path: "/x/config.json",
		stamp: undefined,
		config: { present: false },
		forge: "TestForge",
		defaultBranch: "main",
		allowed: ["merge", "squash", "rebase"],
		unchecked: [],
		envFiles: [],
		history,
		...over,
	};
}

const read = (commits: Commit[]) =>
	({ read: true, ref: "origin/main", commits: commits.length, ...classifyHistory(commits) }) as const;

const historyLine = (f: Facts) =>
	setupReport(f)
		.text.split("\n")
		.find((line) => line.startsWith("history: "));

test("squash-only history recommends squash for task PRs and nothing for spec PRs", () => {
	const commits = [...range(1, 12).map(squashed), direct];
	assert.deepEqual(classifyHistory(commits), { squash: 12, merge: 0, specs: [] });
	const f = facts(read(commits));
	assert.deepEqual(adviseMethods(f), { taskMergeMethod: { method: "squash", why: "12 of 12 PRs" } });
	assert.equal(
		historyLine(f),
		"history: taskMergeMethod squash (12 of 12 PRs); specMergeMethod no clear evidence (no spec PR merge found); read from the last 13 first-parent commits of origin/main; rebase cannot be told from direct pushes",
	);
	assert.equal(setupReport(f).level, "warning", "the defaulted methods still warn");
});

test("a GitLab squash or merge commit counts by its merge request reference", () => {
	const mr = (n: number) => `\n\nSee merge request group/repo!${n}`;
	assert.deepEqual(
		classifyHistory([
			{ parents: 1, subject: "feat: a", body: mr(1), side: [] },
			{ parents: 2, subject: "Merge branch 'b' into 'main'", body: mr(2), side: [{ subject: "wip", body: "" }] },
		]),
		{ squash: 1, merge: 1, specs: [] },
	);
});

test("merge-only history recommends merge for task PRs, and a configured squash that disagrees is a warning", () => {
	const commits = range(1, 10).map((n) => merged(n));
	assert.deepEqual(classifyHistory(commits), { squash: 0, merge: 10, specs: [] });
	const f = facts(read(commits));
	assert.deepEqual(adviseMethods(f).taskMergeMethod, { method: "merge", why: "10 of 10 PRs" });
	const settings = { taskMergeMethod: "squash", specMergeMethod: "merge", defaultedMergeMethods: [] };
	const report = setupReport({ ...f, config: { present: true, settings } as Facts["config"] });
	assert.match(
		report.text,
		/\ntaskMergeMethod: squash \(set in config\.json\): allowed by the forge; history recommends merge \(10 of 10 PRs\)\n/,
	);
	assert.equal(report.level, "warning", "a disagreement with history is never an error");
	assert.deepEqual(adviseMethods({ ...f, allowed: ["squash"] }), {}, "a method the forge refuses is not recommended");
	const refused = setupReport({ ...f, allowed: ["merge"] });
	assert.match(refused.text, /\ntaskMergeMethod: squash .*: NOT allowed by the forge, .*; history recommends merge /);
	assert.equal(refused.level, "error", "a method the forge refuses stays an error");
});

test("mixed history below 80% agreement recommends nothing", () => {
	const commits = [...range(1, 7).map(squashed), ...range(8, 3).map((n) => merged(n))];
	const f = facts(read(commits));
	assert.deepEqual(adviseMethods(f), {});
	assert.match(historyLine(f)!, /^history: taskMergeMethod no clear evidence \(7 squash, 3 merge of 10 task PRs\);/);
	assert.match(historyLine(f)!, /; rebase cannot be told from direct pushes$/);
});

test("too few task PRs recommend nothing", () => {
	const f = facts(read([...range(1, 9).map(squashed), direct, direct]));
	assert.deepEqual(adviseMethods(f), {});
	assert.match(historyLine(f)!, /^history: taskMergeMethod no clear evidence \(9 task PRs found, 10 needed\);/);
});

test("a merge whose side holds squashed PRs is a spec merge, and recommends merge for specMergeMethod", () => {
	const spec = merged(50, [
		{ subject: "fix: b (#41)", body: "" },
		{ subject: "feat: a (#40)", body: "" },
	]);
	const commits = [...range(1, 10).map(squashed), spec];
	assert.deepEqual(classifyHistory(commits), { squash: 10, merge: 0, specs: ["#50"] });
	const f = facts(read(commits));
	assert.deepEqual(adviseMethods(f), {
		taskMergeMethod: { method: "squash", why: "10 of 10 PRs" },
		specMergeMethod: { method: "merge", why: "1 spec PR: #50" },
	});
	assert.match(historyLine(f)!, /; specMergeMethod merge \(1 spec PR: #50\);/);
	assert.deepEqual(adviseMethods({ ...f, allowed: ["squash"] }), {
		taskMergeMethod: { method: "squash", why: "10 of 10 PRs" },
	});
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

test("an unknown default branch or a missing origin ref is not read and recommends nothing", () => {
	const repo = join(ROOT, "empty");
	mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first (#1)");
	const unknown = readHistory(systemRunner, repo, undefined);
	assert.deepEqual(unknown, { read: false, why: "the default branch is unknown" });
	const missing = readHistory(systemRunner, repo, "main");
	assert.deepEqual(missing, { read: false, why: "origin/main is missing" });
	const failing = {
		...systemRunner,
		exec: (cmd: string, args: string[], options?: object) =>
			args[0] === "log"
				? { code: 128, stdout: "", stderr: "fatal: bad object\nmore" }
				: systemRunner.exec(cmd, args, options),
	};
	const timedOut = readHistory(
		{ ...systemRunner, exec: () => ({ code: 124, stdout: "", stderr: "spawnSync git ETIMEDOUT" }) },
		repo,
		"main",
	);
	assert.deepEqual(timedOut, { read: false, why: "git rev-parse failed with exit 124: spawnSync git ETIMEDOUT" });
	git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
	const failed = readHistory(failing, repo, "main");
	assert.deepEqual(failed, { read: false, why: "git log failed with exit 128: fatal: bad object" });
	for (const history of [unknown, missing, timedOut, failed]) {
		assert.deepEqual(adviseMethods(facts(history)), {});
		assert.equal(historyLine(facts(history)), `history: not read (${history.read ? "" : history.why})`);
	}
});

test("readHistory classifies a fixture repo's origin/<default branch> by first parent", () => {
	const repo = join(ROOT, "fixture");
	mkdirSync(repo);
	const g = (...args: string[]) => git(repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args);
	g("init", "-q", "-b", "main");
	g("commit", "-q", "--allow-empty", "-m", "root");
	for (const n of range(1, 10)) g("commit", "-q", "--allow-empty", "-m", `feat: task ${n} (#${n})`);
	g("checkout", "-q", "-b", "spec");
	g("commit", "-q", "--allow-empty", "-m", "feat: spec part (#20)");
	g("commit", "-q", "--allow-empty", "-m", "feat: spec part (#21)");
	g("checkout", "-q", "main");
	g("merge", "-q", "--no-ff", "spec", "-m", "Merge pull request #22 from o/spec");
	g("checkout", "-q", "-b", "local");
	g("commit", "-q", "--allow-empty", "-m", "wip (#30)");
	g("checkout", "-q", "main");
	g("merge", "-q", "--no-ff", "local", "-m", "Merge branch 'local'");
	const long = `${"x".repeat(5000)}\x1e\x1f\n\nSee merge request group/repo!7`;
	g("commit", "-q", "--allow-empty", "-m", "feat: from GitLab", "-m", long);
	g("update-ref", "refs/remotes/origin/main", "HEAD");
	const history = readHistory(systemRunner, repo, "main");
	assert.deepEqual(
		history,
		{ read: true, ref: "origin/main", commits: 14, squash: 11, merge: 0, specs: ["#22"] },
		"a long GitLab body is read by its tail, and a merge that names no PR counts as nothing",
	);
	assert.equal(
		historyLine(facts(history)),
		"history: taskMergeMethod squash (11 of 11 PRs); specMergeMethod merge (1 spec PR: #22); read from the last 14 first-parent commits of origin/main; rebase cannot be told from direct pushes",
	);
});

test("a two-parent merge titled with the PR title counts as a merge, or as a spec merge when its side holds squashed PRs", () => {
	assert.deepEqual(
		classifyHistory([
			{ parents: 2, subject: "feat: x (#5)", body: "", side: [{ subject: "wip", body: "" }] },
			{ parents: 2, subject: "feat: spec (#9)", body: "", side: [{ subject: "feat: part (#8)", body: "" }] },
		]),
		{ squash: 0, merge: 1, specs: ["#9"] },
	);
	const repo = join(ROOT, "titled");
	mkdirSync(repo);
	const g = (...args: string[]) => git(repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args);
	g("init", "-q", "-b", "main");
	g("config", "log.showSignature", "true");
	g("commit", "-q", "--allow-empty", "-m", "root");
	for (const n of range(1, 10)) {
		g("checkout", "-q", "-b", `b${n}`);
		g("commit", "-q", "--allow-empty", "-m", `wip ${n}`);
		g("checkout", "-q", "main");
		g("merge", "-q", "--no-ff", `b${n}`, "-m", `feat: x ${n} (#${n})`);
	}
	g("checkout", "-q", "-b", "spec");
	g("commit", "-q", "--allow-empty", "-m", "feat: part (#20)");
	g("checkout", "-q", "main");
	g("merge", "-q", "--no-ff", "spec", "-m", "feat: spec (#21)");
	g("update-ref", "refs/remotes/origin/main", "HEAD");
	const history = readHistory(systemRunner, repo, "main");
	assert.deepEqual(history, { read: true, ref: "origin/main", commits: 12, squash: 0, merge: 10, specs: ["#21"] });
	assert.deepEqual(adviseMethods(facts(history)), {
		taskMergeMethod: { method: "merge", why: "10 of 10 PRs" },
		specMergeMethod: { method: "merge", why: "1 spec PR: #21" },
	});
});
