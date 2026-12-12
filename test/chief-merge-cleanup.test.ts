import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { main } from "../packages/pi-chief/cli.ts";
import { ForgeUnavailable } from "../packages/pi-chief/forge.ts";
import {
	AS,
	asked,
	branchReported,
	completePrRun,
	fixture,
	LAUNCHER,
	lastCall,
	mergeableAfter,
	mergeSha,
	ran,
	readyToMerge,
	remoteRepo,
	reportedForGate,
	requestMerge,
	resolveMerge,
	sourced,
	userCommand,
} from "./chief-test-helpers.ts";

test("a merge request requires a gate and only the gate supplies its action, target and pin", { timeout: 5000 }, () => {
	const r = reportedForGate();
	assert.match(requestMerge(r).out, /not gated/);
	r.forge.pullRequestUrl = (_repo, number) => `https://forge.example/ag/test/pr/${number}`;
	const exec = r.runner.exec;
	r.runner.exec = (cmd, args, options) =>
		cmd === "git" && args.join(" ") === "config --get remote.origin.url"
			? { code: 0, stdout: "git@github.com:ag/test.git\n", stderr: "" }
			: exec(cmd, args, options);
	assert.equal(r.gate().code, 0);
	assert.equal(r.run("request", "t", "--merge", "--reason=Ready", "--action=other", "--target=other").code, 1);
	for (const pin of ["--head", "--commit", "--pr", "--base"])
		assert.equal(r.run("request", "t", "--merge", "--reason=Ready", `${pin}=${"f".repeat(40)}`).code, 1);
	assert.ok(!r.events().some((event) => event.type === "approval-request"));
	assert.equal(requestMerge(r).code, 0);
	const pending = r.events().at(-1);
	assert.equal(pending.action, "merge");
	assert.equal(pending.target, "PR #42");
	assert.equal(pending.merge.head, r.head);
	assert.equal(pending.merge.base, "main");
	assert.deepEqual(pending.merge.facts, [
		"check ci: passed on attempt 2",
		"Mergeability: MERGEABLE",
		"Files changed: 0",
		"PR: https://forge.example/ag/test/pr/42",
	]);
});

test("only a user-resolved pinned request unlocks a default-base merge without rules", { timeout: 5000 }, (t) => {
	const r = readyToMerge("main");
	let writes = 0;
	r.forge.mergePullRequest = (_repo, number, head) => {
		assert.equal(number, 42);
		assert.equal(head, r.head);
		writes++;
		r.pr.state = "MERGED";
		r.pr.mergeCommit = mergeSha;
	};
	const manual = main(
		["--session", "s", "--generation", "1", "approve", "t", "--action=merge", "--target=PR #42", "--words=Yes"],
		r.runner,
		r.repo,
		"user",
	);
	assert.equal(manual.code, 0);
	assert.equal(requestMerge(r).code, 0);
	const { id } = r.events().at(-1);
	assert.equal(resolveMerge(r, id, "chief").code, 1);
	const refused = r.run("merge", "t");
	t.diagnostic(refused.out);
	assert.match(refused.out, /use the user approval route/);
	assert.equal(writes, 0);
	assert.equal(resolveMerge(r, id).code, 0);
	assert.equal(resolveMerge(r, id).code, 1);
	const merged = r.run("merge", "t");
	t.diagnostic(merged.out);
	assert.equal(merged.code, 0, merged.out);
	assert.equal(writes, 1);
});

for (const move of ["local", "remote"] as const) {
	test(`a keypress after the ${move} head moves records nothing and clears the request`, { timeout: 5000 }, () => {
		const r = readyToMerge("main");
		assert.equal(requestMerge(r).code, 0);
		const { id } = r.events().at(-1);
		if (move === "local") r.gitIn(r.checkout, "commit", "--allow-empty", "-m", "moved");
		else r.pr.head = mergeSha;
		const result = resolveMerge(r, id);
		assert.equal(result.code, 1);
		assert.match(result.out, /no longer matches the gated commit/);
		assert.ok(!r.events().some((event) => event.type === "request-resolved"));
		assert.equal(JSON.parse(main(["state"], r.runner, r.repo).out).tasks[0].request, undefined);
	});
}

for (const command of ["round", "drop"] as const) {
	test(`a ${command} clears the merge request and makes its keypress stale`, { timeout: 5000 }, () => {
		const r = readyToMerge("main");
		assert.equal(requestMerge(r).code, 0);
		const { id } = r.events().at(-1);
		const result =
			command === "round"
				? r.run("round", "t", "--message", r.brief)
				: main(["--session", "s", "--generation", "1", "drop", "t"], r.runner, r.repo, "user");
		assert.equal(result.code, 0, result.out);
		assert.equal(JSON.parse(main(["state"], r.runner, r.repo).out).tasks[0].request, undefined);
		assert.equal(resolveMerge(r, id).code, 1);
	});
}

for (const checkout of ["clean and idle", "dirty", "on another branch", "running a task"] as const) {
	test(`after a confirmed merge the main checkout is handled when ${checkout}`, { timeout: 5000 }, () => {
		const r = readyToMerge("main");
		if (checkout === "on another branch") r.gitIn(r.repo, "switch", "-c", "other");
		if (checkout === "running a task") {
			assert.equal(r.run("add", "busy", "--landing", "in-place", "--brief", r.brief).code, 0);
			const launched = r.run("launch", "busy", "--model", "m");
			assert.equal(launched.code, 0, launched.out);
		}
		if (checkout === "dirty") writeFileSync(join(r.repo, "untracked"), "keep this");
		const before = r.gitIn(r.repo, "rev-parse", "HEAD");
		const refs = () => r.gitIn(r.repo, "for-each-ref", "--format=%(refname) %(objectname)");
		const otherRefs = () =>
			refs()
				.split("\n")
				.filter((line) => !/^refs\/(remotes\/origin\/main|heads\/main|heads\/t) /.test(line));
		const untouched = otherRefs();
		const branch = r.gitIn(r.repo, "branch", "--show-current");
		const tree = r.gitIn(r.repo, "status", "--porcelain");
		r.forge.mergePullRequest = () => {
			r.pr.state = "MERGED";
			r.pr.mergeCommit = r.advance("main", "merged by fake forge");
		};
		assert.equal(requestMerge(r).code, 0);
		assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
		const result = r.run("merge", "t");
		assert.equal(result.code, 0, result.out);
		assert.equal(r.gitIn(r.repo, "rev-parse", "HEAD"), checkout === "clean and idle" ? r.pr.mergeCommit : before);
		assert.equal(r.gitIn(r.repo, "rev-parse", "refs/remotes/origin/main"), r.remoteTip("main"));
		assert.deepEqual(otherRefs(), untouched);
		if (checkout === "clean and idle")
			assert.equal(r.gitIn(r.repo, "rev-list", "--count", "refs/remotes/origin/main..HEAD"), "0");
		assert.equal(r.gitIn(r.repo, "branch", "--show-current"), branch);
		assert.equal(r.gitIn(r.repo, "status", "--porcelain"), tree);
		if (checkout !== "clean and idle") assert.match(r.run("status").out, /main checkout: main is 1 commit behind/);
		if (checkout !== "clean and idle")
			assert.match(
				r.run("status", "--short").out,
				/^needs the chief:\n {2}t: MERGED, run 1, PR #42: recorded merged \| next: status t$/m,
			);
		if (checkout === "clean and idle") assert.match(r.run("status", "--short").out, /^nothing to act on; /);
	});
}

test("an unresolved merge intent cannot be displaced by a second merge box", { timeout: 5000 }, () => {
	const r = readyToMerge("main");
	assert.equal(requestMerge(r).code, 0);
	assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
	r.forge.mergePullRequest = () => {
		throw new ForgeUnavailable("timeout");
	};
	assert.match(r.run("merge", "t").out, /intent pending/);
	assert.match(requestMerge(r).out, /pending merge intent/);
	assert.match(r.run("status").out, /merge intent pending/);
	const short = r.run("status", "--short").out.split("\n");
	assert.match(
		short[1],
		/^ {2}t: GATED, run 1, merge intent pending: PR #42 at [a-f0-9]{7} \(squash\).*… \| next: status t, then merge t$/,
	);
	assert.equal(short[1].length, 100);
});

for (const change of ["local head", "origin"] as const) {
	test(`a protected merge refuses a changed ${change} after approval`, { timeout: 5000 }, () => {
		const r = readyToMerge("main");
		assert.equal(requestMerge(r).code, 0);
		assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
		if (change === "local head") r.gitIn(r.checkout, "commit", "--allow-empty", "-m", "moved again");
		else r.gitIn(r.repo, "remote", "set-url", "origin", `${r.origin}-different`);
		r.forge.mergePullRequest = () => assert.fail("an old gate cannot authorize a write");
		assert.equal(r.run("merge", "t").code, 1);
		assert.ok(!r.events().some((event) => event.type === "merge-intent"));
	});
}

test("a protected merge refuses an origin added after a gate that had none", { timeout: 5000 }, () => {
	const r = reportedForGate("main");
	Object.assign(r.forge, { mergeMethods: () => ["merge", "squash", "rebase"] });
	const exec = r.runner.exec;
	let origin = false;
	r.runner.exec = (cmd, args, options) =>
		!origin && cmd === "git" && args.join(" ") === "config --get remote.origin.url"
			? { code: 1, stdout: "", stderr: "" }
			: exec(cmd, args, options);
	assert.equal(r.gate().code, 0);
	assert.equal(requestMerge(r).code, 0);
	assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
	origin = true;
	r.forge.mergePullRequest = () => assert.fail("a gate without an origin pin cannot authorize a write");
	const result = r.run("merge", "t");
	assert.equal(result.code, 1);
	assert.match(result.out, /origin changed since gate/);
	assert.ok(!r.events().some((event) => event.type === "merge-intent"));
});

test("status records a hand merge with the forge commit exactly once", { timeout: 5000 }, (t) => {
	const r = reportedForGate();
	Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha });
	for (let i = 0; i < 2; i++) {
		const status = r.run("status");
		t.diagnostic(status.out);
		assert.match(status.out, /^t: MERGED /m);
		assert.ok(status.out.includes(`merge commit ${mergeSha}`));
	}
	assert.equal(r.events().filter((e) => e.type === "merged").length, 1);
});

test("status records and marks a hand merge into a different base", { timeout: 5000 }, (t) => {
	const r = reportedForGate();
	assert.equal(r.gate().code, 0);
	Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha, base: "other" });
	const status = r.run("status");
	t.diagnostic(status.out);
	assert.match(status.out, /^t: MERGED /m);
	assert.match(status.out, /PR #42: merged into other \(not the task's base\)/);
	assert.deepEqual(r.events().at(-1).hand, { pr: 42, base: "other", onTaskBase: false });
});

test("status shows a hand close without ending the task", { timeout: 5000 }, (t) => {
	const r = reportedForGate();
	const before = r.events();
	r.pr.state = "CLOSED";
	const status = r.run("status");
	t.diagnostic(status.out);
	assert.match(status.out, /^t: REPORTED /m);
	assert.match(status.out, /PR #42: closed without merging/);
	assert.deepEqual(r.events(), before);
});

test("status observes a hand merge during a live run and finalises after it ends", { timeout: 5000 }, (t) => {
	const r = reportedForGate();
	const round = r.run("round", "t", "--message", r.brief);
	assert.equal(round.code, 0, round.out);
	const log = join(r.state, "events.jsonl");
	const owner = { pid: 987654, start: "fake start" };
	appendFileSync(
		log,
		`${JSON.stringify({ at: "2026-11-27T10:00:00.000Z", task: "t", type: "run-started", run: 2, wrapper: owner, pi: owner })}\n`,
	);
	const exec = r.runner.exec;
	r.runner.exec = (cmd, args, opts) =>
		cmd === "ps" && args.includes("pgid=")
			? { code: 0, stdout: "987654 987654 1 S fake start\n", stderr: "" }
			: exec(cmd, args, opts);
	Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha });
	const status = r.run("status");
	t.diagnostic(status.out);
	assert.match(status.out, /^t: RUNNING /m);
	assert.match(status.out, /PR #42: hand merge observed into main/);
	assert.equal(r.events().at(-1).type, "hand-merge-observed");
	assert.match(r.run("status").out, /^t: RUNNING /m);
	assert.equal(r.events().filter((e) => e.type === "hand-merge-observed").length, 1);
	r.runner.exec = exec;
	completePrRun(r, 2, "DONE");
	assert.equal(r.events().filter((e) => e.type === "merged").length, 0);
	assert.match(r.run("status").out, /^t: MERGED /m);
});

test("status waits for stopping to finish before finalising an observed merge", { timeout: 5000 }, () => {
	const r = reportedForGate();
	assert.equal(r.run("round", "t", "--message", r.brief).code, 0);
	const owner = { pid: 987654, start: "fake start" };
	for (const event of [{ type: "run-started", run: 2, wrapper: owner, pi: owner }, { type: "cancel" }])
		appendFileSync(
			join(r.state, "events.jsonl"),
			`${JSON.stringify({ ...event, at: r.runner.now().toISOString(), task: "t" })}\n`,
		);
	const exec = r.runner.exec;
	r.runner.groupExists = () => false;
	r.runner.kill = () => assert.fail("status must not signal a stopping run");
	r.runner.exec = (cmd, args, opts) =>
		cmd === "ps" && args.includes("pgid=")
			? { code: 0, stdout: "987654 987654 1 S fake start\n", stderr: "" }
			: exec(cmd, args, opts);
	Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha });
	const status = r.run("status");
	assert.match(status.out, /^t: STOPPING /m);
	assert.match(status.out, /hand merge observed/);
	r.runner.exec = exec;
	assert.match(r.run("status").out, /^t: MERGED /m);
	assert.deepEqual(
		r
			.events()
			.slice(-3)
			.map((e) => e.type),
		["hand-merge-observed", "stopped", "merged"],
	);
});

test("status observes a hand merge while attached and finalises after detach", { timeout: 5000 }, () => {
	const r = reportedForGate();
	r.runner.hasTerminal = () => true;
	r.runner.openSession = () => {
		Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha });
		const status = r.run("status");
		assert.match(status.out, /^t: ATTACHED /m);
		assert.match(status.out, /PR #42: hand merge observed into main/);
		assert.equal(r.events().at(-1).type, "hand-merge-observed");
		return 0;
	};
	assert.match(main(["attach", "t"], r.runner, r.repo).out, /detached.*REPORTED/);
	assert.equal(r.events().filter((e) => e.type === "merged").length, 0);
	r.pr.mergeCommit = "b".repeat(40);
	assert.match(r.run("status").out, /hand merge observation not confirmed/);
	assert.equal(r.events().filter((e) => e.type === "merged").length, 0);
	r.pr.mergeCommit = mergeSha;
	assert.match(r.run("status").out, /^t: MERGED /m);
});

test("status clears a pending request on hand merge", { timeout: 5000 }, () => {
	const r = reportedForGate();
	assert.equal(r.run("request", "t", "--action=publish", "--target=artifact", "--reason=needed").code, 0);
	assert.match(r.run("status").out, /approval requested/);
	Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha });
	for (let i = 0; i < 2; i++) {
		const status = r.run("status");
		assert.match(status.out, /^t: MERGED /m);
		assert.doesNotMatch(status.out, /approval requested/);
	}
});

test("status records no hand merge when the forge is unavailable or omits the merge commit", { timeout: 5000 }, () => {
	const r = reportedForGate();
	assert.equal(r.gate().code, 0);
	const before = r.events();
	r.forge.pullRequest = () => {
		throw new ForgeUnavailable("offline");
	};
	assert.match(r.run("status").out, /PR unknown: CI unknown; mergeability unknown/);
	assert.deepEqual(r.events(), before);
	r.forge.pullRequest = () => r.pr;
	Object.assign(r.pr, { state: "MERGED", head: "b".repeat(40) });
	assert.match(r.run("status").out, /PR #42: merge outcome unknown/);
	assert.deepEqual(r.events(), before);
});

test("status reconciles a retargeted hand merge once when an intent is pending", { timeout: 5000 }, () => {
	const r = readyToMerge();
	r.forge.mergePullRequest = () => {
		throw new ForgeUnavailable("timed out");
	};
	assert.match(r.run("merge", "t").out, /outcome unknown; intent pending/);
	Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha, base: "main" });
	assert.match(r.run("status").out, /PR #42: merged into main \(not the task's base\)/);
	assert.match(r.run("status").out, /^t: MERGED /m);
	assert.equal(r.events().filter((e) => e.type === "merged").length, 1);
});

test("status records no hand merge from an ambiguous branch lookup", { timeout: 5000 }, () => {
	const r = reportedForGate();
	const before = r.events();
	r.forge.findPullRequest = (_repo, _head, options) => {
		if (options?.unique) throw new ForgeUnavailable("multiple pull requests");
		return 42;
	};
	Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha });
	assert.match(r.run("status").out, /PR unknown: CI unknown; mergeability unknown/);
	assert.deepEqual(r.events(), before);
	r.pr.state = "OPEN";
	assert.match(r.run("status").out, /PR #42: CI passed; mergeability MERGEABLE/);
	assert.deepEqual(r.events(), before);
});

test("status does not take an old merged PR on a reused head branch as this task's merge", { timeout: 5000 }, () => {
	const r = reportedForGate();
	const before = r.events();
	Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha, mergedAt: "2000-01-01T00:00:00Z" });
	assert.match(r.run("status").out, /^t: REPORTED /m);
	assert.deepEqual(r.events(), before);
});

test("status leaves a merge intent created during its forge read to the next status", { timeout: 5000 }, () => {
	const r = readyToMerge();
	r.forge.mergePullRequest = () => {
		throw new ForgeUnavailable("timed out");
	};
	r.forge.pullRequest = () => {
		r.forge.pullRequest = () => r.pr;
		assert.match(r.run("merge", "t").out, /outcome unknown; intent pending/);
		Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha });
		return r.pr;
	};
	assert.match(r.run("status").out, /^t: GATED /m);
	assert.equal(r.events().filter((e) => e.type === "merged").length, 0);
	assert.match(r.run("status").out, /^t: MERGED /m);
	assert.equal(r.events().filter((e) => e.type === "merged").length, 1);
});

test(
	"status finalises an observed hand merge only when its head holds the checkout's commit",
	{ timeout: 5000 },
	(t) => {
		const r = reportedForGate();
		assert.equal(r.run("round", "t", "--message", r.brief).code, 0);
		const owner = { pid: 987654, start: "fake start" };
		appendFileSync(
			join(r.state, "events.jsonl"),
			`${JSON.stringify({ at: "2026-11-27T10:00:00.000Z", task: "t", type: "run-started", run: 2, wrapper: owner, pi: owner })}\n`,
		);
		const exec = r.runner.exec;
		r.runner.exec = (cmd, args, opts) =>
			cmd === "ps" && args.includes("pgid=")
				? { code: 0, stdout: "987654 987654 1 S fake start\n", stderr: "" }
				: exec(cmd, args, opts);
		Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha });
		assert.match(r.run("status").out, /hand merge observed into main/);
		r.runner.exec = exec;
		r.gitIn(r.checkout, "commit", "-q", "--allow-empty", "-m", "later change");
		completePrRun(r, 2, "DONE");
		const status = r.run("status");
		t.diagnostic(status.out);
		assert.match(status.out, /^t: REPORTED /m);
		assert.ok(
			status.out.includes(`PR #42: merged at ${r.head}, not confirmed to hold the checkout's work; not recorded`),
		);
		assert.equal(r.events().filter((e) => e.type === "merged").length, 0);
		r.pr.head = r.gitIn(r.checkout, "rev-parse", "HEAD");
		assert.match(r.run("status").out, /^t: MERGED /m);
	},
);

test("status records no hand merge that lacks the checkout's later or uncommitted work", { timeout: 5000 }, () => {
	const r = reportedForGate();
	const before = r.events();
	Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha });
	writeFileSync(join(r.checkout, "draft.txt"), "unsaved\n");
	assert.match(r.run("status").out, /not confirmed to hold the checkout's work; not recorded/);
	assert.deepEqual(r.events(), before);
	r.gitIn(r.checkout, "add", "draft.txt");
	r.gitIn(r.checkout, "commit", "-q", "-m", "later change");
	assert.match(r.run("status").out, /not confirmed to hold the checkout's work; not recorded/);
	assert.deepEqual(r.events(), before);
	r.gitIn(r.checkout, "switch", "-q", "-c", "elsewhere", r.head);
	assert.match(r.run("status").out, /not confirmed to hold the checkout's work; not recorded/);
	assert.deepEqual(r.events(), before);
	r.gitIn(r.checkout, "switch", "-q", "t");
	r.gitIn(r.checkout, "reset", "-q", "--hard", r.head);
	assert.match(r.run("status").out, /^t: MERGED /m);
});

test(
	"a hand merge after a user's merge approval clears the request and fast-forwards the main checkout",
	{ timeout: 5000 },
	() => {
		const r = readyToMerge("main");
		assert.equal(requestMerge(r).code, 0);
		const { id } = r.events().at(-1);
		assert.equal(resolveMerge(r, id).code, 0);
		Object.assign(r.pr, { state: "MERGED", mergeCommit: r.advance("main", "merged by hand") });
		const status = r.run("status");
		assert.match(status.out, /^t: MERGED /m);
		assert.doesNotMatch(status.out, /behind/);
		assert.equal(JSON.parse(main(["state"], r.runner, r.repo).out).tasks[0].request, undefined);
		assert.equal(r.gitIn(r.repo, "rev-parse", "HEAD"), r.pr.mergeCommit);
		assert.deepEqual(
			r
				.events()
				.slice(-2)
				.map((e) => e.type),
			["request-resolved", "merged"],
		);
		r.forge.mergePullRequest = () => assert.fail("a merged task must not merge again");
		assert.equal(r.run("merge", "t").code, 1);
		assert.equal(r.events().filter((e) => e.type === "merged").length, 1);
	},
);

test(
	"after: a dependent launches only once its pr dependency is merged, and is refused while it is gated",
	{ timeout: 5000 },
	(t) => {
		const r = mergeableAfter("spec");
		assert.deepEqual(r.run("add", "d", "--landing", "pr", "--base", "spec", "--brief", r.brief, "--after", "t"), {
			code: 0,
			out: "task d: QUEUED",
		});
		assert.deepEqual(r.events().at(-1).after, ["t"]);
		assert.deepEqual(r.run("launch", "d", "--model", "m"), {
			code: 1,
			out: "refused: task d waits for t (REPORTED, released when MERGED into spec); nothing was launched",
		});
		assert.equal(r.gate().code, 0);
		const refused = r.run("launch", "d", "--model", "m");
		t.diagnostic(refused.out);
		assert.deepEqual(refused, {
			code: 1,
			out: "refused: task d waits for t (GATED, released when MERGED into spec); nothing was launched",
		});
		const status = r.run("status");
		t.diagnostic(status.out);
		assert.match(
			status.out,
			/^d: QUEUED \(landing pr\)\n(?: {2}.*\n){2} {2}waits for t \(GATED, released when MERGED into spec\)$/m,
		);
		assert.ok(!r.events().some((e) => e.type === "launch" && e.task === "d"));
		r.forge.mergePullRequest = () => {
			Object.assign(r.pr, { state: "MERGED", mergeCommit: r.advance("spec", "merged t") });
		};
		assert.equal(r.run("merge", "t").code, 0);
		r.forge.findPullRequest = () => null;
		const released = r.run("status");
		assert.match(released.out, /^d: QUEUED \(landing pr\)$/m);
		assert.doesNotMatch(released.out, /waits for/);
		assert.ok(!r.events().some((e) => e.type === "launch" && e.task === "d"), "the script launches nothing itself");
		const launched = r.run("launch", "d", "--model", "m");
		assert.equal(launched.code, 0, launched.out);
		assert.equal(r.events().find((e) => e.type === "launch" && e.task === "d").as.commit, r.pr.mergeCommit);
	},
);

test(
	"after: a launch is refused while the commit it would start from lacks its dependency's merge",
	{ timeout: 5000 },
	(t) => {
		const r = mergeableAfter("spec");
		assert.equal(r.run("add", "d", "--landing", "none", "--brief", r.brief, "--after", "t").code, 0);
		assert.equal(r.gate().code, 0);
		r.forge.mergePullRequest = () => {
			Object.assign(r.pr, { state: "MERGED", mergeCommit: r.advance("spec", "merged t") });
		};
		assert.equal(r.run("merge", "t").code, 0);
		const refused = r.run("launch", "d", "--model", "m");
		t.diagnostic(refused.out);
		const local = r.gitIn(r.repo, "rev-parse", "HEAD");
		assert.deepEqual(refused, {
			code: 1,
			out: `refused: task d would start from ${local}, which does not hold merge commit ${r.pr.mergeCommit} of t on spec; nothing was launched`,
		});
		assert.ok(!r.events().some((e) => e.type === "launch" && e.task === "d"));
		r.gitIn(r.repo, "fetch", "-q", "origin", "spec");
		r.gitIn(r.repo, "merge", "-q", "--ff-only", r.pr.mergeCommit);
		const launched = r.run("launch", "d", "--model", "m");
		assert.equal(launched.code, 0, launched.out);
	},
);

test("after: a hand merge into the task's own base releases the dependent", { timeout: 5000 }, () => {
	const r = reportedForGate();
	assert.equal(r.run("add", "d", "--landing", "none", "--brief", r.brief, "--after", "t").code, 0);
	assert.match(r.run("launch", "d", "--model", "m").out, /^refused: task d waits for t \(REPORTED/);
	Object.assign(r.pr, { state: "MERGED", mergeCommit: r.advance("main", "merged by hand") });
	const status = r.run("status");
	assert.match(status.out, /^t: MERGED /m);
	assert.doesNotMatch(status.out, /waits for/);
	assert.equal(r.gitIn(r.repo, "rev-parse", "HEAD"), r.pr.mergeCommit);
	const launched = r.run("launch", "d", "--model", "m");
	assert.equal(launched.code, 0, launched.out);
});

test("after: a branch dependency releases its dependent at accept", async (t) => {
	const f = await branchReported();
	assert.equal(f.run("add", "d", "--landing", "none", "--brief", f.brief, "--after", "t").code, 0);
	assert.match(
		f.run("status").out,
		/^d: QUEUED \(landing none\)\n {2}waits for t \(REPORTED, released when ACCEPTED\)$/m,
	);
	const refused = f.run("launch", "d", "--model", "m");
	t.diagnostic(refused.out);
	assert.deepEqual(refused, {
		code: 1,
		out: "refused: task d waits for t (REPORTED, released when ACCEPTED); nothing was launched",
	});
	assert.equal(f.run("accept", "t").code, 0);
	assert.doesNotMatch(f.run("status").out, /waits for/);
	const launched = f.run("launch", "d", "--model", "m");
	assert.equal(launched.code, 0, launched.out);
});

test("after: a dropped dependency keeps its dependent queued, and status says to ask the user", (t) => {
	const f = fixture();
	f.add("a");
	f.add("b");
	assert.equal(f.run("add", "d", "--landing", "none", "--brief", f.brief, "--after", "a,b").code, 0);
	assert.equal(f.runAsUser("drop", "a").code, 0);
	const status = f.run("status");
	t.diagnostic(status.out);
	assert.deepEqual(status.out.split("\n"), [
		"b: QUEUED (landing none)",
		"d: QUEUED (landing none)",
		"  waits for a (DROPPED, which releases nothing: ask the user)",
		"  waits for b (QUEUED, released when ACCEPTED)",
	]);
	const refused = f.run("launch", "d", "--model", "m");
	t.diagnostic(refused.out);
	assert.deepEqual(refused, {
		code: 1,
		out: "refused: task d waits for a (DROPPED, which releases nothing: ask the user), b (QUEUED, released when ACCEPTED); nothing was launched",
	});
	assert.deepEqual(f.wrappers, []);
	assert.match(f.run("status").out, /^d: QUEUED/m);
});

test("after: add refuses a cycle and a task that does not exist, and records nothing", (t) => {
	const f = fixture();
	f.add("a");
	const before = f.log();
	const unknown = f.run("add", "d", "--landing", "none", "--brief", f.brief, "--after", "a", "--after", "nope");
	t.diagnostic(unknown.out);
	assert.deepEqual(unknown, {
		code: 1,
		out: "refused: task d comes after nope, and there is no task nope; add it first",
	});
	const cycle = f.run("add", "d", "--landing", "none", "--brief", f.brief, "--after", "a,d");
	t.diagnostic(cycle.out);
	assert.deepEqual(cycle, { code: 1, out: "refused: task d comes after itself, which is a cycle" });
	assert.match(f.run("add", "d", "--landing", "none", "--brief", f.brief, "--after", "a,").out, /^refused: --after /);
	assert.equal(f.log(), before);
	assert.equal(existsSync(join(f.state, "tasks", "d")), false);
	f.seed({ type: "task-added", task: "e", landing: "none", after: ["e"] });
	assert.match(f.run("status").out, /holds an event the task lifecycle refuses: task e comes after itself/);
});

test("after: a hand merge into another base does not release the dependent", { timeout: 5000 }, (t) => {
	const r = reportedForGate();
	assert.equal(r.gate().code, 0);
	assert.equal(r.run("add", "d", "--landing", "none", "--brief", r.brief, "--after", "t").code, 0);
	Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha, base: "other" });
	const status = r.run("status");
	t.diagnostic(status.out);
	assert.match(status.out, /^t: MERGED /m);
	assert.match(
		status.out,
		/^d: QUEUED \(landing none\)\n {2}waits for t \(MERGED into other, not its base main, which releases nothing: ask the user\)$/m,
	);
	const refused = r.run("launch", "d", "--model", "m");
	t.diagnostic(refused.out);
	assert.deepEqual(refused, {
		code: 1,
		out: "refused: task d waits for t (MERGED into other, not its base main, which releases nothing: ask the user); nothing was launched",
	});
});

test("after: gated tasks hold no slot of the cap of running tasks", { timeout: 5000 }, (t) => {
	const r = mergeableAfter("spec");
	assert.equal(r.gate().code, 0);
	writeFileSync(join(r.state, "config.json"), JSON.stringify({ liveCap: 1 }));
	assert.equal(r.run("add", "o", "--landing", "branch", "--brief", r.brief).code, 0);
	assert.equal(r.run("add", "p", "--landing", "branch", "--brief", r.brief).code, 0);
	const launched = r.run("launch", "o", "--model", "m");
	assert.equal(launched.code, 0, launched.out);
	const full = r.run("launch", "p", "--model", "m");
	t.diagnostic(full.out);
	assert.deepEqual(full, { code: 1, out: "refused: 1 tasks are launching or running (o): at most 1 run at once" });
	assert.match(r.run("status").out, /^t: GATED /m);
});

function mergedForCleanup(beforeMerge?: (r: ReturnType<typeof readyToMerge>) => void, defer = false) {
	const r = readyToMerge();
	beforeMerge?.(r);
	r.forge.mergePullRequest = () => {
		r.gitIn(r.repo, "switch", "-c", "spec", "origin/spec");
		r.gitIn(r.repo, "merge", "--squash", r.head);
		r.gitIn(r.repo, "commit", "-q", "--allow-empty", "-m", "squash result");
		r.pr.state = "MERGED";
		r.pr.mergeCommit = r.gitIn(r.repo, "rev-parse", "HEAD");
	};
	const exec = r.runner.exec;
	if (defer)
		r.runner.exec = (cmd, args, opts) =>
			cmd === "git" && args[0] === "worktree" && args[1] === "list"
				? { code: 1, stdout: "", stderr: "unavailable during merge" }
				: exec(cmd, args, opts);
	assert.equal(r.run("merge", "t").code, 0);
	r.runner.exec = exec;
	return r;
}

function cleanupStatus(r: ReturnType<typeof remoteRepo>, t: { diagnostic(line: string): void }, all = false) {
	const status = r.run("status", ...(all ? ["--all"] : []));
	assert.equal(status.code, 0, status.out);
	const lines = status.out.split("\n");
	const start = lines.findIndex((line) => line.startsWith("  automatic cleanup:"));
	if (start >= 0) {
		t.diagnostic(lines[start]);
		for (const line of lines.slice(start + 1)) {
			if (!/^ {2}(?:[.?MADRCU!][.?MADRCU!] )/.test(line)) break;
			t.diagnostic(line);
		}
	}
	return status.out;
}

function localTip(r: ReturnType<typeof remoteRepo>) {
	return r.gitIn(r.repo, "for-each-ref", "--format=%(objectname)", "refs/heads/t");
}

test(
	"automatic cleanup removes a squash-merged task even when its branch is not an ancestor",
	{ timeout: 5000 },
	(t) => {
		const r = mergedForCleanup();
		assert.equal(existsSync(r.checkout), false, "the merge command did not wait for status");
		assert.equal(r.runner.exec("git", ["merge-base", "--is-ancestor", r.head, "spec"], { cwd: r.repo }).code, 1);
		assert.match(cleanupStatus(r, t, true), /automatic cleanup: worktree and local branch removed/);
		assert.equal(existsSync(r.checkout), false);
		assert.equal(localTip(r), "");
	},
);

function emptyForCleanup(remote = false) {
	const r = remoteRepo({ remote });
	assert.equal(r.run("add", "t", "--landing", "branch", "--brief", r.brief).code, 0);
	assert.equal(r.run("launch", "t", "--model", "m").code, 0);
	completePrRun(r, 1, "DONE");
	return { ...r, checkout: join(`${r.repo}.worktrees`, "t") };
}

test("automatic cleanup removes an empty dropped task without waiting for status", { timeout: 5000 }, (t) => {
	const r = emptyForCleanup();
	assert.equal(userCommand(r, "drop", "t").code, 0);
	assert.equal(existsSync(r.checkout), false);
	assert.equal(localTip(r), "");
	assert.match(cleanupStatus(r, t, true), /automatic cleanup: worktree and local branch removed/);
});

function ignoredIn(r: ReturnType<typeof readyToMerge>) {
	writeFileSync(join(r.repo, ".git", "info", "exclude"), "build.log\n");
	writeFileSync(join(r.checkout, "build.log"), "ignored\n");
}

test(
	"automatic cleanup removes a merged worktree containing only ignored files if never attached",
	{ timeout: 5000 },
	(t) => {
		const r = mergedForCleanup(ignoredIn);
		assert.match(cleanupStatus(r, t, true), /automatic cleanup: worktree and local branch removed/);
		assert.equal(existsSync(r.checkout), false);
		assert.equal(localTip(r), "");
	},
);

test("automatic cleanup removes scratch but preserves the task report", { timeout: 5000 }, (t) => {
	const r = emptyForCleanup();
	const task = join(r.state, "tasks", "t");
	const scratch = join(task, "scratch");
	writeFileSync(join(scratch, "review.txt"), "review\n");
	assert.equal(userCommand(r, "drop", "t").code, 0);
	assert.match(cleanupStatus(r, t, true), /automatic cleanup: worktree and local branch removed/);
	assert.equal(existsSync(scratch), false);
	assert.equal(existsSync(join(task, "runs", "1", "report.md")), true);
});

function teardownFixture(teardownCommand: string) {
	const r = emptyForCleanup();
	const evidence = join(r.state, "teardown-evidence");
	writeFileSync(
		join(r.state, "config.json"),
		JSON.stringify({ teardownCommand: teardownCommand.replaceAll("EVIDENCE", evidence) }),
	);
	const runs = () => (existsSync(evidence) ? readFileSync(evidence, "utf8").trim().split("\n").filter(Boolean) : []);
	return { ...r, evidence, runs, log: join(r.state, "tasks", "t", "teardown.log") };
}

const TEARDOWN_EVIDENCE = `printf '%s|%s|%s|%s\\n' "$PWD" "$CHIEF_MAIN_CHECKOUT" "$CHIEF_TASK" "$CHIEF_WORKTREE" >> 'EVIDENCE'`;

test("teardown runs once from the main checkout with task identity on manual cleanup", { timeout: 5000 }, () => {
	const r = teardownFixture(TEARDOWN_EVIDENCE);
	assert.equal(userCommand(r, "cleanup", "t").code, 0);
	assert.equal(existsSync(r.checkout), false);
	assert.deepEqual(r.runs(), [[realpathSync(r.repo), r.repo, "t", r.checkout].join("|")]);
	assert.equal(existsSync(r.log), true);
});

test("teardown runs once from the main checkout with task identity on automatic cleanup", { timeout: 5000 }, (t) => {
	const r = teardownFixture(TEARDOWN_EVIDENCE);
	assert.equal(userCommand(r, "drop", "t").code, 0);
	assert.match(cleanupStatus(r, t, true), /automatic cleanup: worktree and local branch removed/);
	assert.equal(existsSync(r.checkout), false);
	assert.deepEqual(r.runs(), [[realpathSync(r.repo), r.repo, "t", r.checkout].join("|")]);
});

test("teardown runs the main checkout's script, not one the task branch changed", { timeout: 5000 }, () => {
	const r = remoteRepo();
	writeFileSync(join(r.repo, "teardown.sh"), `echo main >> '${join(r.state, "..", "ran")}'\n`);
	r.gitIn(r.repo, "add", "teardown.sh");
	r.gitIn(r.repo, "commit", "-q", "-m", "teardown script");
	assert.equal(r.run("add", "t", "--landing", "branch", "--brief", r.brief).code, 0);
	assert.equal(r.run("launch", "t", "--model", "m").code, 0);
	completePrRun(r, 1, "DONE");
	const checkout = join(`${r.repo}.worktrees`, "t");
	writeFileSync(join(checkout, "teardown.sh"), `echo hijacked >> '${join(r.state, "..", "ran")}'\n`);
	r.gitIn(checkout, "commit", "-q", "-am", "hijack");
	writeFileSync(join(r.state, "config.json"), JSON.stringify({ teardownCommand: "sh ./teardown.sh" }));
	assert.equal(userCommand(r, "cleanup", "t").code, 0);
	assert.equal(readFileSync(join(r.state, "..", "ran"), "utf8"), "main\n");
});

test("tracked or untracked changes refuse cleanup before teardown runs", { timeout: 5000 }, (t) => {
	for (const [what, change] of [
		["untracked", (checkout: string) => writeFileSync(join(checkout, "notes.txt"), "keep\n")],
		[
			"tracked",
			(checkout: string, r: ReturnType<typeof remoteRepo>) => {
				writeFileSync(join(checkout, "tracked"), "original\n");
				r.gitIn(checkout, "add", "tracked");
			},
		],
	] as const) {
		const manual = teardownFixture(TEARDOWN_EVIDENCE);
		change(manual.checkout, manual);
		const refused = userCommand(manual, "cleanup", "t");
		assert.equal(refused.code, 1, what);
		assert.match(refused.out, /which a removal would lose; nothing was removed/, what);
		assert.deepEqual(manual.runs(), [], what);
		assert.equal(existsSync(manual.log), false, what);
		assert.equal(existsSync(manual.checkout), true, what);

		const automatic = teardownFixture(TEARDOWN_EVIDENCE);
		change(automatic.checkout, automatic);
		assert.equal(userCommand(automatic, "drop", "t").code, 0);
		assert.match(cleanupStatus(automatic, t), /kept: worktree .* holds changes/, what);
		assert.deepEqual(automatic.runs(), [], what);
		assert.equal(existsSync(automatic.checkout), true, what);
	}
});

test(
	"a failing teardown keeps the worktree and names its log on manual and automatic cleanup",
	{ timeout: 5000 },
	(t) => {
		const manual = teardownFixture("echo dropping database; exit 3");
		const refused = userCommand(manual, "cleanup", "t");
		assert.equal(refused.code, 1);
		assert.match(refused.out, /teardown command failed \(exit 3\), so worktree .* is kept; nothing was removed/);
		assert.ok(refused.out.includes(manual.log));
		assert.match(refused.out, /dropping database$/);
		assert.equal(readFileSync(manual.log, "utf8"), "dropping database\n");
		assert.equal(existsSync(manual.checkout), true);
		assert.equal(localTip(manual), manual.gitIn(manual.checkout, "rev-parse", "HEAD"));

		const automatic = teardownFixture(`echo dropping database; ${TEARDOWN_EVIDENCE}; exit 3`);
		assert.equal(userCommand(automatic, "drop", "t").code, 0);
		assert.equal(automatic.runs().length, 1);
		assert.match(readFileSync(automatic.log, "utf8"), /^dropping database\n/);
		for (const _ of [1, 2]) {
			const status = cleanupStatus(automatic, t);
			assert.match(
				status,
				/automatic cleanup: kept: automatic cleanup ran the teardown command once and did not finish/,
			);
			assert.ok(status.includes(automatic.log));
		}
		assert.equal(automatic.runs().length, 1);
		assert.equal(existsSync(automatic.checkout), true);
		assert.notEqual(localTip(automatic), "");
		writeFileSync(
			join(automatic.state, "config.json"),
			JSON.stringify({ teardownCommand: TEARDOWN_EVIDENCE.replaceAll("EVIDENCE", automatic.evidence) }),
		);
		assert.equal(userCommand(automatic, "cleanup", "t").code, 0);
		assert.equal(automatic.runs().length, 2);
		assert.equal(existsSync(automatic.checkout), false);
	},
);

test(
	"on an attached checkout teardown that removes setup files unblocks cleanup, and a user's ignored file still refuses",
	{ timeout: 5000 },
	() => {
		const attachedFixture = () => {
			const r = teardownFixture(`rm -f "$CHIEF_WORKTREE/.env"; ${TEARDOWN_EVIDENCE}`);
			writeFileSync(join(r.repo, ".git", "info", "exclude"), ".env\nmine.txt\n");
			writeFileSync(join(r.checkout, ".env"), "SECRET=setup\n");
			r.runner.hasTerminal = () => true;
			r.runner.openSession = () => 0;
			assert.equal(main(["attach", "t"], r.runner, r.repo).code, 0);
			return r;
		};
		const clean = attachedFixture();
		assert.equal(userCommand(clean, "cleanup", "t").code, 0);
		assert.equal(existsSync(clean.checkout), false);
		assert.equal(clean.runs().length, 1);

		const kept = attachedFixture();
		writeFileSync(join(kept.checkout, "mine.txt"), "user notes\n");
		const refused = userCommand(kept, "cleanup", "t");
		assert.equal(refused.code, 1);
		assert.match(refused.out, /`git status --ignored` lists:\n!! mine\.txt$/);
		assert.equal(kept.runs().length, 1);
		assert.equal(existsSync(join(kept.checkout, ".env")), false);
		assert.equal(existsSync(join(kept.checkout, "mine.txt")), true);
	},
);

test("manual cleanup keeps the worktree when the task changes while teardown runs", { timeout: 5000 }, () => {
	const r = teardownFixture(TEARDOWN_EVIDENCE);
	const exec = r.runner.exec;
	r.runner.exec = (cmd, args, opts) => {
		if (cmd === "sh") {
			const message = join(r.state, "..", "message.md");
			writeFileSync(message, "Go on.\n");
			assert.equal(r.run("round", "t", "--message", message).code, 0);
		}
		return exec(cmd, args, opts);
	};
	const refused = userCommand(r, "cleanup", "t");
	assert.equal(refused.code, 1);
	assert.match(
		refused.out,
		/^refused: task t changed to LAUNCHING while the teardown command ran \(output .*teardown\.log\), so worktree .* is kept; nothing was removed$/,
	);
	assert.equal(r.runs().length, 1);
	assert.equal(existsSync(r.checkout), true);
});

test("teardown does not hold the state lock while it runs, on manual and automatic cleanup", { timeout: 5000 }, (t) => {
	for (const command of ["cleanup", "drop"]) {
		const r = teardownFixture(TEARDOWN_EVIDENCE);
		const exec = r.runner.exec;
		let seen = "";
		r.runner.exec = (cmd, args, opts) => {
			if (cmd === "sh") seen = r.run("status").out;
			return exec(cmd, args, opts);
		};
		assert.equal(userCommand(r, command, "t").code, 0, command);
		assert.match(seen, /^t: /m, command);
		assert.equal(r.runs().length, 1, command);
		if (command === "drop")
			assert.match(cleanupStatus(r, t, true), /automatic cleanup: worktree and local branch removed/);
		assert.equal(existsSync(r.checkout), false, command);
	}
});

test(
	"automatic cleanup of an attached checkout runs teardown before the ignored-file check, and only once",
	{ timeout: 5000 },
	(t) => {
		const attachedDrop = (userFile: boolean) => {
			const r = teardownFixture(`rm -f "$CHIEF_WORKTREE/.env"; ${TEARDOWN_EVIDENCE}`);
			writeFileSync(join(r.repo, ".git", "info", "exclude"), ".env\nmine.txt\n");
			writeFileSync(join(r.checkout, ".env"), "SECRET=setup\n");
			if (userFile) writeFileSync(join(r.checkout, "mine.txt"), "user notes\n");
			r.runner.hasTerminal = () => true;
			r.runner.openSession = () => 0;
			assert.equal(main(["attach", "t"], r.runner, r.repo).code, 0);
			assert.equal(userCommand(r, "drop", "t").code, 0);
			return r;
		};
		const clean = attachedDrop(false);
		assert.match(cleanupStatus(clean, t, true), /automatic cleanup: worktree and local branch removed/);
		assert.equal(clean.runs().length, 1);

		const kept = attachedDrop(true);
		assert.equal(kept.runs().length, 1);
		assert.match(cleanupStatus(kept, t), /automatic cleanup: kept: automatic cleanup ran the teardown command once/);
		assert.equal(kept.runs().length, 1);
		assert.equal(existsSync(join(kept.checkout, "mine.txt")), true);
		assert.match(userCommand(kept, "cleanup", "t").out, /`git status --ignored` lists:\n!! mine\.txt$/);
		assert.equal(existsSync(kept.checkout), true);
	},
);

for (const [name, change, reason] of [
	[
		"modified tracked files",
		(r) => {
			const file = join(r.checkout, "tracked");
			writeFileSync(file, "original\n");
			r.gitIn(r.checkout, "add", "tracked");
			writeFileSync(file, "modified\n");
		},
		/AM tracked/,
	],
	["unignored untracked files", (r) => writeFileSync(join(r.checkout, "untracked"), "keep\n"), /\?\? untracked/],
	[
		"ignored files after the user attached",
		(r) => {
			r.runner.hasTerminal = () => true;
			r.runner.openSession = () => 0;
			assert.equal(main(["attach", "t"], r.runner, r.repo).code, 0);
			ignoredIn(r);
		},
		/!! build\.log/,
	],
	[
		"a moved merged branch tip",
		(r) => r.gitIn(r.checkout, "commit", "-q", "--allow-empty", "-m", "keep"),
		/local branch tip differs from the merged PR head/,
	],
] satisfies [string, (r: ReturnType<typeof readyToMerge>) => void, RegExp][]) {
	test(`automatic cleanup keeps ${name} with a reason`, { timeout: 5000 }, (t) => {
		const r = mergedForCleanup(change);
		const before = localTip(r);
		assert.match(cleanupStatus(r, t), reason);
		assert.equal(existsSync(r.checkout), true);
		assert.equal(localTip(r), before);
	});
}

test(
	"automatic cleanup keeps a dropped branch with commits and leaves manual cleanup user-only",
	{ timeout: 5000 },
	(t) => {
		const r = emptyForCleanup();
		r.gitIn(r.checkout, "commit", "-q", "--allow-empty", "-m", "keep");
		const tip = localTip(r);
		assert.equal(userCommand(r, "drop", "t").code, 0);
		assert.match(cleanupStatus(r, t), /dropped branch tip differs from its base/);
		assert.match(r.run("cleanup", "t").out, /the user types `\/chief cleanup <task>`/);
		assert.equal(existsSync(r.checkout), true);
		assert.equal(localTip(r), tip);
	},
);

test("automatic cleanup keeps the branch if it gains a commit after the tip check", { timeout: 5000 }, (t) => {
	const r = mergedForCleanup(undefined, true);
	const exec = r.runner.exec;
	let gained: string | undefined;
	r.runner.exec = (cmd, args, opts) => {
		const result = exec(cmd, args, opts);
		if (cmd === "git" && args[0] === "worktree" && args[1] === "remove" && result.code === 0) {
			const tree = r.gitIn(r.repo, "rev-parse", `${r.head}^{tree}`);
			gained = r.gitIn(r.repo, "commit-tree", tree, "-p", r.head, "-m", "raced");
			r.gitIn(r.repo, "update-ref", "refs/heads/t", gained, r.head);
		}
		return result;
	};
	assert.match(cleanupStatus(r, t), /local branch was kept/);
	assert.equal(existsSync(r.checkout), false);
	assert.ok(gained);
	assert.equal(localTip(r), gained);
	assert.match(cleanupStatus(r, t), /local branch was kept/);
	assert.equal(localTip(r), gained);
});

test("status finishes automatic cleanup after a crash removed the worktree", { timeout: 5000 }, (t) => {
	const r = mergedForCleanup(undefined, true);
	const exec = r.runner.exec;
	r.runner.exec = (cmd, args, opts) => {
		const result = exec(cmd, args, opts);
		if (cmd === "git" && args[0] === "worktree" && args[1] === "remove" && result.code === 0)
			throw new Error("simulated crash after removing the worktree");
		return result;
	};
	assert.match(r.run("status").out, /simulated crash after removing the worktree/);
	assert.equal(existsSync(r.checkout), false);
	assert.equal(localTip(r), r.head);
	r.runner.exec = exec;
	assert.match(cleanupStatus(r, t), /automatic cleanup: worktree and local branch removed/);
	assert.equal(localTip(r), "");
});

for (const occupied of ["live run", "attached session"]) {
	test(
		`automatic cleanup defers while ${occupied === "live run" ? "a" : "an"} ${occupied} occupies the checkout`,
		{ timeout: 5000 },
		(t) => {
			const r = emptyForCleanup();
			assert.equal(r.run("add", "visitor", "--landing", "none", "--brief", r.brief).code, 0);
			assert.equal(
				main(["--session", "s", "--generation", "1", "launch", "visitor", "--model", "m"], r.runner, r.checkout)
					.code,
				0,
			);
			const tip = localTip(r);
			const verifyRefusal = () => {
				assert.equal(userCommand(r, "drop", "t").code, 0);
				assert.match(
					cleanupStatus(r, t),
					occupied === "live run" ? /live run of task visitor/ : /user has open \(ATTACHED\)/,
				);
				assert.equal(existsSync(r.checkout), true);
				assert.equal(localTip(r), tip);
			};
			if (occupied === "attached session") {
				completePrRun(r, 1, "DONE", "visitor");
				r.runner.hasTerminal = () => true;
				r.runner.openSession = () => {
					verifyRefusal();
					return 0;
				};
				assert.equal(main(["attach", "visitor"], r.runner, r.repo).code, 0);
			} else {
				verifyRefusal();
				completePrRun(r, 1, "DONE", "visitor");
			}
			assert.match(cleanupStatus(r, t), /automatic cleanup: worktree and local branch removed/);
			assert.equal(existsSync(r.checkout), false);
			assert.equal(localTip(r), "");
		},
	);
}

test("automatic cleanup keeps the checkout if the recorded merge cannot be confirmed", { timeout: 5000 }, (t) => {
	const r = mergedForCleanup(undefined, true);
	const read = r.forge.pullRequest;
	r.forge.pullRequest = () => {
		throw new ForgeUnavailable("offline");
	};
	assert.match(cleanupStatus(r, t), /merged PR cannot be read/);
	assert.equal(existsSync(r.checkout), true);
	assert.equal(localTip(r), r.head);
	r.forge.pullRequest = read;
	r.pr.state = "OPEN";
	assert.match(cleanupStatus(r, t), /forge does not confirm the recorded merge/);
	assert.equal(existsSync(r.checkout), true);
	assert.equal(localTip(r), r.head);
});

test("automatic cleanup keeps the checkout if the local tip cannot be read", { timeout: 5000 }, (t) => {
	const r = mergedForCleanup(undefined, true);
	const exec = r.runner.exec;
	r.runner.exec = (cmd, args, opts) =>
		cmd === "git" && args[0] === "for-each-ref"
			? { code: 1, stdout: "", stderr: "unknown ref" }
			: exec(cmd, args, opts);
	assert.match(cleanupStatus(r, t), /local branch tip cannot be read/);
	assert.equal(existsSync(r.checkout), true);
	assert.equal(localTip(r), r.head);
});

test("automatic cleanup keeps a dropped branch if it is the last local ref to its base", { timeout: 5000 }, (t) => {
	const r = emptyForCleanup();
	const tree = r.gitIn(r.repo, "rev-parse", "HEAD^{tree}");
	const replacement = r.gitIn(r.repo, "commit-tree", tree, "-m", "unrelated history");
	r.gitIn(r.repo, "update-ref", "refs/heads/main", replacement);
	const tip = localTip(r);
	assert.equal(userCommand(r, "drop", "t").code, 0);
	assert.match(cleanupStatus(r, t), /base is not known to be reachable from another ref/);
	assert.equal(existsSync(r.checkout), true);
	assert.equal(localTip(r), tip);
});

test("automatic cleanup keeps the checkout while a process of a reported run still uses it", { timeout: 5000 }, (t) => {
	const r = emptyForCleanup();
	assert.equal(r.run("add", "visitor", "--landing", "none", "--brief", r.brief).code, 0);
	assert.equal(
		main(["--session", "s", "--generation", "1", "launch", "visitor", "--model", "m"], r.runner, r.checkout).code,
		0,
	);
	completePrRun(r, 1, "DONE", "visitor");
	r.runner.groupExists = (pgid) => pgid === 999_999;
	const tip = localTip(r);
	assert.equal(userCommand(r, "drop", "t").code, 0);
	assert.match(cleanupStatus(r, t), /task visitor.*still running/);
	assert.equal(existsSync(r.checkout), true);
	assert.equal(localTip(r), tip);
	r.runner.groupExists = () => false;
	assert.match(cleanupStatus(r, t), /automatic cleanup: worktree and local branch removed/);
});

test(
	"automatic cleanup distinguishes partial Git removal and retries its registered worktree",
	{ timeout: 5000 },
	(t) => {
		const r = mergedForCleanup(undefined, true);
		const exec = r.runner.exec;
		r.runner.exec = (cmd, args, opts) => {
			if (cmd !== "git" || args[0] !== "worktree" || args[1] !== "remove") return exec(cmd, args, opts);
			renameSync(r.checkout, join(r.dir, "interrupted-worktree"));
			return { code: 1, stdout: "", stderr: "interrupted before unregistering" };
		};
		assert.match(cleanupStatus(r, t), /automatic cleanup: outcome unknown: .*interrupted before unregistering/);
		assert.equal(localTip(r), r.head);
		assert.equal(existsSync(r.checkout), false);
		r.runner.exec = exec;
		assert.match(cleanupStatus(r, t), /automatic cleanup: worktree and local branch removed/);
		assert.equal(localTip(r), "");
	},
);

test("automatic cleanup accepts a dropped base retained only by a remote-tracking ref", { timeout: 5000 }, (t) => {
	const r = emptyForCleanup(true);
	const tip = localTip(r);
	const tree = r.gitIn(r.repo, "rev-parse", "HEAD^{tree}");
	const replacement = r.gitIn(r.repo, "commit-tree", tree, "-m", "unrelated history");
	r.gitIn(r.repo, "update-ref", "refs/heads/main", replacement);
	assert.equal(userCommand(r, "drop", "t").code, 0);
	assert.match(cleanupStatus(r, t, true), /automatic cleanup: worktree and local branch removed/);
	assert.equal(existsSync(r.checkout), false);
	assert.equal(localTip(r), "");
	assert.equal(r.gitIn(r.repo, "rev-parse", "refs/remotes/origin/main"), tip);
	assert.equal(r.remoteTip("main"), tip);
});

test(
	"the user's cleanup records a worktree that automatic cleanup removed while keeping its branch",
	{ timeout: 5000 },
	(t) => {
		const r = mergedForCleanup(undefined, true);
		const exec = r.runner.exec;
		let gained: string | undefined;
		r.runner.exec = (cmd, args, opts) => {
			const result = exec(cmd, args, opts);
			if (cmd === "git" && args[0] === "worktree" && args[1] === "remove" && result.code === 0) {
				const tree = r.gitIn(r.repo, "rev-parse", `${r.head}^{tree}`);
				gained = r.gitIn(r.repo, "commit-tree", tree, "-p", r.head, "-m", "raced");
				r.gitIn(r.repo, "update-ref", "refs/heads/t", gained, r.head);
			}
			return result;
		};
		assert.match(cleanupStatus(r, t), /local branch was kept/);
		r.runner.exec = exec;
		const cleaned = userCommand(r, "cleanup", "t");
		assert.deepEqual(cleaned, {
			code: 0,
			out: `task t: worktree ${r.checkout} is removed, and branch t is kept`,
		});
		assert.doesNotMatch(r.run("status").out, /^t:/m);
		assert.equal(localTip(r), gained);
	},
);

test("the chief's own call to the user's cleanup command is refused", { timeout: 5000 }, () => {
	const r = emptyForCleanup();
	r.gitIn(r.checkout, "commit", "-q", "--allow-empty", "-m", "keep");
	const tip = localTip(r);
	assert.equal(userCommand(r, "drop", "t").code, 0);
	assert.deepEqual(r.run("cleanup", "t"), {
		code: 1,
		out: "refused: removing a worktree is taken only from the user's own command or dialog; the user types `/chief cleanup <task>`",
	});
	assert.equal(existsSync(r.checkout), true);
	assert.equal(localTip(r), tip);
});

test("automatic cleanup leaves a task merged by hand to the user's cleanup", { timeout: 5000 }, (t) => {
	const r = reportedForGate();
	Object.assign(r.pr, { state: "MERGED", mergeCommit: mergeSha });
	assert.match(r.run("status").out, /^t: MERGED /m);
	const tip = r.gitIn(r.repo, "rev-parse", "refs/heads/t");
	assert.match(cleanupStatus(r, t), /automatic cleanup: kept: a merge recorded by hand is left to the user's cleanup/);
	assert.equal(existsSync(r.checkout), true);
	assert.equal(r.gitIn(r.repo, "rev-parse", "refs/heads/t"), tip);
});

test(
	"a cleaned-up merged task leaves the default status unless its base is known to be behind",
	{ timeout: 5000 },
	() => {
		const r = mergedForCleanup();
		assert.equal(existsSync(r.checkout), false);
		assert.match(r.run("status").out, /^no unfinished tasks; --all lists 1 finished$/);
		r.gitIn(r.repo, "switch", "-q", "--detach");
		r.gitIn(r.repo, "branch", "-q", "-D", "spec");
		assert.match(r.run("status").out, /^no unfinished tasks; --all lists 1 finished$/);
		assert.match(r.run("status", "--all").out, /main checkout: spec behind count unknown/);
	},
);

const MODEL_ENV = { PI_PROVIDER: process.env.PI_PROVIDER, PI_MODEL: process.env.PI_MODEL };

function asChiefModel(t: { after(fn: () => void): void }, provider: string | undefined, model: string | undefined) {
	const set = (values: Record<string, string | undefined>) => {
		for (const [name, value] of Object.entries(values))
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
	};
	t.after(() => set(MODEL_ENV));
	set({ PI_PROVIDER: provider, PI_MODEL: model });
}

test("a chief answer with a named source is recorded with its question, answer, source and the chief's model, and starts a run", async (t) => {
	asChiefModel(t, "prov", "chief-m");
	const f = await ran("BLOCKED\nwhich greeting?\n");
	mkdirSync(join(f.repo, "docs"));
	writeFileSync(join(f.repo, "docs/greetings.md"), "say hello\n");
	f.script({});
	assert.deepEqual(f.run("answer", "t", ...sourced("  say hello ", "repo", "docs/greetings.md:1")), {
		code: 0,
		out: "task t: LAUNCHING run 2 (wrapper pid 4242)",
	});
	const answer = f.events().find((e) => e.type === "answer");
	assert.deepEqual(
		{ by: answer.by, question: answer.question, words: answer.words, source: answer.source, model: answer.model },
		{
			by: "chief",
			question: "which greeting?",
			words: "say hello",
			source: { kind: "repo", ref: "docs/greetings.md:1" },
			model: "prov/chief-m",
		},
	);
	await f.runWrapper();
	const call = lastCall(f);
	assert.equal(call.session, "t-1");
	assert.ok(call.prompt.includes("The chief's answer to your question is the text inside the fence below."));
	assert.ok(call.prompt.includes("\n```\nsay hello\n```\n"));
	assert.doesNotMatch(call.prompt, /a line of your brief/);

	for (const [source, ref] of [
		["brief", "Goal: say hello."],
		["issue", "#227"],
		["issue", "agmxyz/me-pi#227"],
		["spec", "#211"],
		["spec", "docs/greetings.md"],
	]) {
		const g = await ran("BLOCKED\nwhich greeting?\n");
		mkdirSync(join(g.repo, "docs"));
		writeFileSync(join(g.repo, "docs/greetings.md"), "say hello\n");
		assert.equal(g.run("answer", "t", ...sourced("say hello", source, ref)).code, 0, `${source} ${ref}`);
	}
	const n = await ran("BLOCKED\nwhich greeting?\n");
	mkdirSync(join(n.state, "notes"), { recursive: true });
	writeFileSync(join(n.state, "notes/user.md"), "the user said: always say hello\n");
	assert.equal(n.run("answer", "t", ...sourced("say hello", "notes", "user.md:1")).code, 0);
	assert.deepEqual(n.events().find((e) => e.type === "answer").source, { kind: "notes", ref: "user.md:1" });
});

test("a chief answer without a named source is refused, records nothing and starts nothing", async (t) => {
	asChiefModel(t, "prov", "chief-m");
	const f = await ran("BLOCKED\nwhich greeting?\n");
	mkdirSync(join(f.state, "notes"), { recursive: true });
	writeFileSync(join(f.repo, "outside.md"), "x\n");
	writeFileSync(join(f.repo, "..", "outside.md"), "x\n");
	symlinkSync(join(f.repo, "outside.md"), join(f.state, "notes", "escape.md"));
	const before = f.log();
	const refusals: [argv: string[], refusal: RegExp][] = [
		[
			["--question", "which greeting?", "--answer", "say hello"],
			/^refused: the chief answers only from a named source: give --source <brief\|issue\|spec\|repo\|notes> and --ref <where>, or escalate the question to the user/,
		],
		[
			["--question", "which greeting?", "--answer", "say hello", "--source", "brief"],
			/^refused: the chief answers only from a named source/,
		],
		[sourced("say hello", "brief", "  "), /^refused: the chief answers only from a named source/],
		[
			sourced("say hello", "taste", "I like it"),
			/^refused: "taste" is not a source the chief answers from: brief, issue, spec, repo or notes; escalate the question to the user/,
		],
		[
			sourced("say hello", "repo", "docs/missing.md:3"),
			/^refused: --ref "docs\/missing.md:3" names no file: .*docs\/missing\.md does not exist/,
		],
		[sourced("say hello", "spec", "docs/missing.md"), /^refused: --ref "docs\/missing.md" names no file/],
		[sourced("say hello", "notes", "missing.md"), /^refused: --ref "missing.md" names no file/],
		[
			sourced("say hello", "notes", "../../../repo/outside.md"),
			/^refused: --ref "..\/..\/..\/repo\/outside.md" names no note: a note is a file under /,
		],
		[sourced("say hello", "repo", "../outside.md"), /^refused: --ref "..\/outside.md" names no file in the repo /],
		[sourced("say hello", "spec", "/etc/hosts"), /^refused: --ref "\/etc\/hosts" names no file in the repo /],
		[
			sourced("say hello", "notes", "escape.md"),
			/^refused: --ref "escape.md" names no note: a note is a file under /,
		],
		[
			sourced("say hello", "issue", "the one about greetings"),
			/^refused: --ref "the one about greetings" names no issue: give it as #<n> or <owner>\/<repo>#<n>/,
		],
		[
			["--answer", "say hello", "--source", "brief", "--ref", "Goal"],
			/^refused: the chief's answer needs --question <the question> and --answer <the answer>/,
		],
		[["--question", "which?", "--source", "brief", "--ref", "Goal"], /^refused: the chief's answer needs --question/],
		[[], /^refused: the chief's answer needs --question/],
		[sourced("say\0hello"), /^refused: the chief's answer holds a NUL character/],
		[["--line", "Goal: say hello."], /^refused: Unknown option '--line'/],
		[
			[...sourced("say hello"), "--words", "x"],
			/^refused: give either the chief's --answer with its --question, --source and --ref, or the user's --words/,
		],
	];
	for (const [argv, refusal] of refusals) {
		const refused = f.run("answer", "t", ...argv);
		assert.equal(refused.code, 1, argv.join(" "));
		assert.match(refused.out, refusal);
	}
	assert.equal(f.log(), before, "a refused answer records nothing");
	assert.deepEqual(f.wrappers, [], "a refused answer starts nothing");
});

test("a chief answer past the cap from config is refused, and escalation still brings the user's answer", async (t) => {
	asChiefModel(t, "prov", "chief-m");
	const f = await ran("BLOCKED\nwhich greeting?\n");
	for (let run = 2; run <= 4; run++) {
		f.script({ report: "BLOCKED\nand which language?\n" });
		assert.equal(f.run("answer", "t", ...sourced(`answer ${run - 1}`)).code, 0, `answer ${run - 1}`);
		await f.runWrapper();
		assert.equal(f.run("status").out.split("\n")[0], `t: ASKED(chief) (landing none, run ${run})`);
	}
	const before = f.log();
	assert.deepEqual(f.run("answer", "t", ...sourced("answer 4")), {
		code: 1,
		out: "refused: the chief has answered task t 3 times, its cap (answerCap 3): escalate the question to the user",
	});
	assert.equal(f.log(), before);
	assert.deepEqual(f.wrappers, []);
	assert.deepEqual(f.run("escalate", "t"), { code: 0, out: "task t: ASKED(user)" });
	f.script({});
	assert.equal(f.runAsUser("answer", "t", "--words", "in French").code, 0);
	await f.runWrapper();
	assert.equal(f.run("status").out.split("\n")[0], "t: REPORTED (landing none, run 5)");

	const g = await ran("BLOCKED\nwhich greeting?\n");
	writeFileSync(join(g.state, "config.json"), JSON.stringify({ answerCap: 1 }));
	assert.match(g.run("status").out, /^answerCap: 1$/m);
	g.script({ report: "BLOCKED\nand which language?\n" });
	assert.equal(g.run("answer", "t", ...sourced("say hello")).code, 0);
	await g.runWrapper();
	assert.equal(
		g.run("answer", "t", ...sourced("in French")).out,
		"refused: the chief has answered task t 1 time, its cap (answerCap 1): escalate the question to the user",
	);
	writeFileSync(join(g.state, "config.json"), JSON.stringify({ answerCap: 2 }));
	g.script({});
	assert.equal(g.run("answer", "t", ...sourced("in French")).code, 0, "the cap is read for each command");
	writeFileSync(join(g.state, "config.json"), JSON.stringify({ answerCap: 3 }));
	assert.doesNotMatch(g.run("status").out, /answerCap/, "the default is not shown");
	for (const value of [0, 1.5, "3"]) {
		writeFileSync(join(g.state, "config.json"), JSON.stringify({ answerCap: value }));
		assert.equal(g.run("status").out, "refused: config.json: answerCap must be a positive integer");
	}
});

test("status lists the chief's answers under their task, and the state view carries them", async (t) => {
	asChiefModel(t, "prov", "chief-m");
	const f = await ran("BLOCKED\nwhich greeting?\n");
	f.script({ report: "BLOCKED\nand which language?\n" });
	assert.equal(f.run("answer", "t", ...sourced('say "hello"')).code, 0);
	await f.runWrapper();
	asChiefModel(t, undefined, undefined);
	f.script({});
	assert.equal(f.run("answer", "t", ...sourced("in English", "issue", "#227", "and which language?")).code, 0);
	await f.runWrapper();
	assert.equal(
		f.run("status").out,
		[
			"t: REPORTED (landing none, run 3)",
			'  chief answer 1 of 3 (run 1, model "prov/chief-m", source brief "Goal: say hello.")',
			'    asked: "which greeting?"',
			'    answered: "say \\"hello\\""',
			'  chief answer 2 of 3 (run 2, model unknown, source issue "#227")',
			'    asked: "and which language?"',
			'    answered: "in English"',
		].join("\n"),
	);
	assert.deepEqual(JSON.parse(f.raw("state").out).tasks[0].answers, [
		{
			run: 1,
			question: "which greeting?",
			words: 'say "hello"',
			source: { kind: "brief", ref: "Goal: say hello." },
			model: "prov/chief-m",
		},
		{
			run: 2,
			question: "and which language?",
			words: "in English",
			source: { kind: "issue", ref: "#227" },
			model: "unknown",
		},
	]);
	assert.equal(f.runAsUser("drop", "t").code, 0);
	assert.doesNotMatch(f.run("status").out, /chief answer/, "a finished task's answers are history");
	assert.match(f.run("status", "--all").out, /chief answer 2 of 3/);
});

test("the user's own answer is unchanged: only the user's caller gives it, it is not a chief answer, and it takes no source", async (t) => {
	asChiefModel(t, "prov", "chief-m");
	const f = await ran("BLOCKED\nwhich greeting?\n");
	assert.match(
		f.run("answer", "t", "--words", "say goodbye").out,
		/^refused: an answer in the user's words is taken only from the user's own command or dialog/,
	);
	assert.equal(
		f.runAsUser("answer", "t", "--words", "say goodbye").out,
		"refused: task t is ASKED(chief): the user answers a question once it is escalated",
	);
	assert.deepEqual(f.run("escalate", "t"), { code: 0, out: "task t: ASKED(user)" });
	assert.equal(
		f.run("answer", "t", ...sourced("say hello")).out,
		"refused: task t is ASKED(user): only the user's answer leaves it",
	);
	assert.match(
		f.runAsUser("answer", "t", "--words", "say goodbye", "--source", "brief").out,
		/^refused: give either the chief's --answer with its --question, --source and --ref, or the user's --words/,
	);
	f.script({});
	assert.deepEqual(f.runAsUser("answer", "t", "--words", "  say goodbye "), {
		code: 0,
		out: "task t: LAUNCHING run 2 (wrapper pid 4242)",
	});
	const answer = f.events().find((e) => e.type === "answer");
	assert.deepEqual(answer.by, "user");
	assert.equal(answer.words, "say goodbye");
	for (const part of ["question", "source", "model"]) assert.equal(part in answer, false, part);
	await f.runWrapper();
	assert.ok(lastCall(f).prompt.includes("The user's answer to your question is the text inside the fence below."));
	assert.equal(f.run("status").out, "t: REPORTED (landing none, run 2)");
	assert.equal(JSON.parse(f.raw("state").out).tasks[0].answers, undefined);
});

test("a chief answer recorded before sources replays as one without a source, and a recorded source is read strictly", () => {
	const legacy = { type: "answer", session: "t-1", by: "chief", words: "Scope: nothing.", launcher: LAUNCHER };
	const f = fixture();
	f.seed({ type: "task-added", task: "t", landing: "none" }, ...[...asked, legacy].map((e) => ({ task: "t", ...e })));
	assert.equal(
		f.run("status").out,
		[
			"t: LAUNCHING (landing none, run 2)",
			"  chief answer 1 of 3 (run 1, model unknown, source not recorded)",
			'    answered: "Scope: nothing."',
		].join("\n"),
	);
	const sourcedEvent = { ...legacy, question: "q", source: { kind: "brief", ref: "Scope:" }, model: "m" };
	for (const event of [
		{ ...sourcedEvent, source: { kind: "taste", ref: "x" } },
		{ ...sourcedEvent, source: { kind: "brief", ref: " " } },
		{ ...sourcedEvent, source: "brief" },
		{ ...sourcedEvent, question: undefined },
		{ ...sourcedEvent, model: "" },
		{ ...legacy, model: "m" },
		{ ...sourcedEvent, by: "user", found: AS },
	]) {
		const g = fixture();
		const escalated = (event as { by: string }).by === "user" ? [{ type: "escalate" }] : [];
		g.seed(
			{ type: "task-added", task: "t", landing: "none" },
			...[...asked, ...escalated, event].map((e) => ({ task: "t", ...e })),
		);
		const result = g.run("status");
		assert.equal(result.code, 2, `${JSON.stringify(event)}: ${result.out}`);
		assert.match(
			result.out,
			/a chief's answer on task t records its question, a source \(brief, issue, spec, repo or notes\) with a reference, and the chief's model; the user's records none of them/,
		);
	}
});
