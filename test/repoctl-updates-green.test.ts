import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { main, REPOCTL_COMMANDS, type Runner, repoctlFacade, systemRunner } from "../packages/pi-repoctl/cli.ts";
import { ForgeUnavailable } from "../packages/pi-repoctl/forge.ts";
import { quotaResetAt } from "../packages/pi-repoctl/process.ts";
import {
	BRIEF,
	behindGated,
	completePrRun,
	ended,
	fixture,
	git,
	gitRepo,
	LAUNCHER,
	legacyAttach,
	mergeSha,
	PROVIDER_ERROR,
	prContract,
	ranAs,
	readyToMerge,
	remoteRepo,
	reportedForGate,
	requestMerge,
	resolveMerge,
	SCRIPT,
	SETTLED,
	shown,
	start,
	started,
	taskState,
	userCommand,
} from "./repoctl-test-helpers.ts";

function siblingForUpdate(r: ReturnType<typeof behindGated>, task: string, base = "main") {
	assert.equal(r.run("add", task, "--landing", "pr", "--base", base, "--brief", r.brief).code, 0);
	assert.equal(r.run("launch", task, "--model", "m").code, 0);
	const checkout = join(`${r.repo}.worktrees`, task);
	r.gitIn(checkout, "commit", "-q", "--allow-empty", "-m", `${task} change`);
	const head = r.gitIn(checkout, "rev-parse", "HEAD");
	const runDir = join(r.state, `tasks/${task}/runs/1`);
	appendFileSync(
		join(r.state, "events.jsonl"),
		`${JSON.stringify({ at: "2026-11-27T10:00:00.000Z", task, type: "run-started", run: 1, wrapper: { pid: 1, start: "x" }, pi: { pid: 2, start: "y" } })}\n`,
	);
	writeFileSync(join(runDir, "stream.jsonl"), SETTLED.map((event) => JSON.stringify(event)).join("\n"));
	writeFileSync(join(runDir, "stderr.log"), "");
	writeFileSync(join(runDir, "checkout.json"), JSON.stringify({ branch: task, commit: head, tree: "" }));
	writeFileSync(join(runDir, "report.md"), "DONE\nCI attempts\n");
	writeFileSync(join(runDir, "exit"), "0\n");
	assert.equal(r.run("reconcile").code, 0);
	r.gitIn(checkout, "push", "-q", "origin", task);
	const pr: PullRequest = { ...r.pr, head, headBranch: task, base, body: "", checks: [...r.pr.checks] };
	return pr;
}

test("same-base updates serialize across calls, concurrent contenders and a stopped holder", { timeout: 15000 }, () => {
	const r = behindGated();
	let now = Date.now();
	r.runner.now = () => new Date(now);
	const sibling = siblingForUpdate(r, "u");
	r.forge.findPullRequest = (_repo, head) => (head === "u" ? 43 : 42);
	r.forge.pullRequest = (_repo, number) => (number === 43 ? sibling : r.pr);
	assert.equal(r.run("gate", "u", "--review", "No open findings.").code, 0);
	const update = r.forge.updateBranch!;
	let concurrent = "";
	r.forge.updateBranch = (...args) => {
		concurrent = r.run("merge", "u").out;
		return update(...args);
	};
	assert.equal(r.run("merge", "t").code, 0);
	assert.match(concurrent, /another merge or update in progress/);
	assert.match(r.run("merge", "u").out, /base main is reserved by task t/);
	assert.equal(r.gate().code, 0);
	assert.match(r.run("merge", "u").out, /base main is reserved by task t/);
	assert.equal(r.writes.length, 1);
	now += 60 * 60_000 + 1;
	r.forge.updateBranch = () => assert.fail("an up-to-date sibling does not update");
	assert.match(r.run("merge", "u").out, /use the user approval route/);
});

test("a holder keeps its reservation through regating and releases it after merging", { timeout: 15000 }, () => {
	const r = behindGated();
	const sibling = siblingForUpdate(r, "u");
	r.forge.findPullRequest = (_repo, head) => (head === "u" ? 43 : 42);
	r.forge.pullRequest = (_repo, number) => (number === 43 ? sibling : r.pr);
	assert.equal(r.run("gate", "u", "--review", "No open findings.").code, 0);
	assert.equal(r.run("merge", "t").code, 0);
	assert.equal(r.gate().code, 0);
	assert.match(r.run("merge", "u").out, /reserved by task t/);
	assert.equal(requestMerge(r).code, 0);
	assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
	r.forge.mergePullRequest = () => {
		r.pr.state = "MERGED";
		r.pr.mergeCommit = mergeSha;
	};
	assert.match(r.run("merge", "t").out, /MERGED PR #42/);
	assert.match(r.run("merge", "u").out, /use the user approval route/);
});

test("an unknown update keeps its deadline across a retry, then a sibling takes over", { timeout: 15000 }, () => {
	const r = behindGated();
	let now = Date.now();
	r.runner.now = () => new Date(now);
	const sibling = siblingForUpdate(r, "u");
	r.forge.findPullRequest = (_repo, head) => (head === "u" ? 43 : 42);
	r.forge.pullRequest = (_repo, number) => (number === 43 ? sibling : r.pr);
	assert.equal(r.run("gate", "u", "--review", "No open findings.").code, 0);
	const writes: unknown[][] = [];
	r.forge.updateBranch = (...args) => {
		writes.push(args);
		throw new ForgeUnavailable("timed out");
	};
	assert.match(r.run("merge", "t").out, /update outcome unknown/);
	assert.match(r.run("merge", "u").out, /reserved by task t/);
	now += 30 * 60_000;
	assert.match(r.run("merge", "t").out, /update outcome unknown/);
	assert.deepEqual(writes, [
		[r.repo, 42, r.gatedHead],
		[r.repo, 42, r.gatedHead],
	]);
	now += 30 * 60_000 + 1;
	r.advance("main", "another base change");
	r.forge.updateBranch = (...args) => {
		writes.push(args);
		sibling.head = r.mergeBaseIn("u");
		return undefined;
	};
	const siblingHead = sibling.head;
	const takeover = r.run("merge", "u");
	assert.equal(takeover.code, 0, takeover.out);
	const expectedWrites = [
		[r.repo, 42, r.gatedHead],
		[r.repo, 42, r.gatedHead],
		[r.repo, 43, siblingHead],
	];
	assert.deepEqual(writes, expectedWrites);
	assert.notEqual(sibling.head, siblingHead);
	now += 30 * 60_000;
	assert.match(r.run("merge", "t").out, /base main is reserved by task u/);
	assert.deepEqual(writes, expectedWrites);
});

for (const outcome of ["rejected", "user wait"] as const) {
	test(`an update ${outcome} releases its reservation`, { timeout: 15000 }, () => {
		const r = behindGated();
		const sibling = siblingForUpdate(r, "u");
		r.forge.findPullRequest = (_repo, head) => (head === "u" ? 43 : 42);
		r.forge.pullRequest = (_repo, number) => (number === 43 ? sibling : r.pr);
		assert.equal(r.run("gate", "u", "--review", "No open findings.").code, 0);
		if (outcome === "rejected") r.forge.updateBranch = () => "rejected";
		else writeFileSync(join(r.checkout, "untracked"), "keep this");
		const result = r.run("merge", "t");
		assert.match(result.out, outcome === "rejected" ? /forge refused/ : /ASKED\(user\)/);
		if (outcome === "user wait") {
			const answer = main(
				["--session", "s", "--generation", "1", "answer", "t", "--words", "continue"],
				r.runner,
				r.repo,
				"user",
			);
			assert.equal(answer.code, 0, answer.out);
		}
		assert.match(r.run("merge", "u").out, /use the user approval route/);
	});
}

test("an unknown merge holds the reservation until status records it", { timeout: 15000 }, () => {
	const r = behindGated();
	const sibling = siblingForUpdate(r, "u");
	r.forge.findPullRequest = (_repo, head) => (head === "u" ? 43 : 42);
	r.forge.pullRequest = (_repo, number) => (number === 43 ? sibling : r.pr);
	assert.equal(r.run("gate", "u", "--review", "No open findings.").code, 0);
	assert.equal(r.run("merge", "t").code, 0);
	assert.equal(r.gate().code, 0);
	assert.equal(requestMerge(r).code, 0);
	assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
	r.forge.mergePullRequest = () => {
		throw new ForgeUnavailable("timed out");
	};
	assert.match(r.run("merge", "t").out, /merge outcome unknown/);
	assert.match(r.run("merge", "u").out, /reserved by task t/);
	r.pr.state = "MERGED";
	r.pr.mergeCommit = mergeSha;
	assert.match(r.run("status", "t").out, /MERGED/);
	assert.match(r.run("merge", "u").out, /use the user approval route/);
});

test("an invalid base reservation is refused without a forge write", { timeout: 15000 }, () => {
	const r = behindGated();
	assert.equal(r.run("merge", "t").code, 0);
	assert.equal(r.gate().code, 0);
	const turns = join(r.state, "base-turns");
	const file = readdirSync(turns).find((name) => name.endsWith(".json"));
	assert.ok(file);
	writeFileSync(join(turns, file), "{}");
	assert.match(r.run("merge", "t").out, /base turn for main is invalid/);
	assert.equal(r.writes.length, 1);
});

test("base turns are independent and a failed holder releases its base", { timeout: 15000 }, () => {
	const r = behindGated();
	const sibling = siblingForUpdate(r, "u");
	assert.equal(r.run("base", "spec").code, 0);
	const different = siblingForUpdate(r, "v", "spec");
	r.forge.findPullRequest = (_repo, head) => (head === "u" ? 43 : head === "v" ? 44 : 42);
	r.forge.pullRequest = (_repo, number) => (number === 43 ? sibling : number === 44 ? different : r.pr);
	assert.equal(r.run("gate", "u", "--review", "No open findings.").code, 0);
	assert.equal(r.run("gate", "v", "--review", "No open findings.").code, 0);
	assert.equal(r.run("merge", "t").code, 0);
	assert.match(r.run("merge", "u").out, /reserved by task t/);
	assert.match(r.run("merge", "v").out, /use the user approval route/);
	r.pr.checks = [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE", attempt: 2 }];
	assert.match(r.run("gate", "t", "--review", "No open findings.").out, /failed/i);
	const round = r.run("round", "t", "--message", r.brief);
	assert.equal(round.code, 0, round.out);
	assert.match(r.run("merge", "u").out, /use the user approval route/);
});

test(
	"update: merge brings a behind PR up to date, pinned, records the moved head and fast-forwards the worktree",
	{ timeout: 10000 },
	(t) => {
		const r = behindGated();
		const result = r.run("merge", "t");
		t.diagnostic(result.out);
		assert.equal(result.code, 0, result.out);
		assert.deepEqual(r.writes, [[r.repo, 42, r.gatedHead]]);
		assert.notEqual(r.pr.head, r.gatedHead);
		assert.match(result.out, /^task t: PR #42 was behind base main, which requires it up to date; .* not merged/);
		assert.ok(result.out.includes(`fast-forwarded to ${r.pr.head}`));
		const types = r.events().map((e) => e.type);
		assert.deepEqual(types.slice(-3), ["update-intent", "head-moved", "worktree-fast-forwarded"]);
		assert.equal(r.events().at(-2).update, r.events().at(-3).intent.id);
		assert.equal(r.events().at(-3).intent.head, r.gatedHead);
		assert.equal(taskState(r).state, "REPORTED");
		assert.equal(r.gitIn(r.checkout, "rev-parse", "HEAD"), r.pr.head);
		assert.equal(r.gitIn(r.checkout, "status", "--porcelain"), "");
		const status = r.run("status");
		t.diagnostic(status.out);
		assert.match(status.out, /^t: REPORTED/m);
		assert.equal(r.gate().code, 0);
		assert.equal(r.events().filter((e) => e.type === "update-intent").length, 1);
	},
);

test("update: a base with no up-to-date rule merges a behind PR without an update", { timeout: 10000 }, (t) => {
	const r = behindGated("spec");
	r.forge.updateBranch = () => assert.fail("a base with no rule is never updated for being behind");
	let merged = 0;
	r.forge.mergePullRequest = (_repo, _number, head) => {
		assert.equal(head, r.gatedHead);
		merged++;
		r.pr.state = "MERGED";
		r.pr.mergeCommit = mergeSha;
	};
	const result = r.run("merge", "t");
	t.diagnostic(result.out);
	assert.deepEqual(result, { code: 0, out: `task t: MERGED PR #42 at ${mergeSha}` });
	assert.equal(merged, 1);
	assert.ok(!r.events().some((e) => e.type === "update-intent"));
});

for (const worktree of ["dirty", "at another commit"] as const) {
	test(
		`update: a worktree ${worktree} is left exactly as it is and the task waits on the user`,
		{ timeout: 10000 },
		(t) => {
			const r = behindGated();
			if (worktree === "dirty") writeFileSync(join(r.checkout, "untracked"), "keep this");
			else r.gitIn(r.checkout, "commit", "-q", "--allow-empty", "-m", "local only");
			const before = {
				head: r.gitIn(r.checkout, "rev-parse", "HEAD"),
				branch: r.gitIn(r.checkout, "branch", "--show-current"),
				tree: r.gitIn(r.checkout, "status", "--porcelain"),
			};
			const result = r.run("merge", "t");
			t.diagnostic(result.out);
			assert.equal(result.code, 0, result.out);
			assert.equal(r.writes.length, 1);
			assert.match(result.out, /^task t: PR #42 was behind/);
			assert.match(result.out, /left as it is/);
			assert.match(result.out, /ASKED\(user\)/);
			assert.deepEqual(
				{
					head: r.gitIn(r.checkout, "rev-parse", "HEAD"),
					branch: r.gitIn(r.checkout, "branch", "--show-current"),
					tree: r.gitIn(r.checkout, "status", "--porcelain"),
				},
				before,
			);
			if (worktree === "dirty") assert.equal(readFileSync(join(r.checkout, "untracked"), "utf8"), "keep this");
			assert.equal(taskState(r).state, "ASKED(user)");
			assert.ok(!r.events().some((e) => e.type === "worktree-fast-forwarded"));
			const status = r.run("status");
			t.diagnostic(status.out);
			assert.match(status.out, /^t: ASKED\(user\)/m);
			assert.match(status.out, /left as it is/);
		},
	);
}

test("update: a refused update leaves the task for a round and loses nothing", { timeout: 10000 }, (t) => {
	const r = behindGated();
	r.forge.updateBranch = (...args: unknown[]) => {
		r.writes.push(args);
		return "rejected";
	};
	const result = r.run("merge", "t");
	t.diagnostic(result.out);
	assert.equal(result.code, 1);
	assert.match(result.out, /PR #42 was not updated from [0-9a-f]{40}: the forge refused/);
	assert.match(result.out, /task t is now REPORTED/);
	assert.match(result.out, /round/);
	assert.equal(r.writes.length, 1);
	assert.equal(r.gitIn(r.checkout, "rev-parse", "HEAD"), r.gatedHead);
	assert.equal(r.gitIn(r.checkout, "status", "--porcelain"), "");
	assert.equal(r.remoteTip("t"), r.gatedHead);
	assert.equal(taskState(r).state, "REPORTED");
	const status = r.run("status");
	t.diagnostic(status.out);
	assert.match(status.out, /PR #42 was not updated from [0-9a-f]{40}: the forge refused/);
	const round = r.run("round", "t", "--message", r.brief);
	assert.equal(round.code, 0, round.out);
});

test(
	"update: an approval pinned to the old commit does not unlock a merge of the new head",
	{ timeout: 10000 },
	(t) => {
		const r = behindGated();
		assert.equal(requestMerge(r).code, 0);
		assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
		assert.equal(r.run("merge", "t").code, 0);
		assert.equal(taskState(r).request, undefined);
		assert.equal(r.gate().code, 0);
		assert.match(r.run("status").out, new RegExp(`^t: GATED .*commit ${r.pr.head}`, "m"));
		r.forge.mergePullRequest = () => assert.fail("an approval of the old commit merged the new head");
		const refused = r.run("merge", "t");
		t.diagnostic(refused.out);
		assert.equal(refused.code, 1);
		assert.match(refused.out, /use the user approval route/);
		assert.ok(!r.events().some((e) => e.type === "merge-intent"));
	},
);

test(
	"update: a timed-out update is reconciled by status once, and retried only on the same pin",
	{ timeout: 10000 },
	(t) => {
		const r = behindGated();
		r.forge.updateBranch = (...args: unknown[]) => {
			r.writes.push(args);
			throw new ForgeUnavailable("timed out");
		};
		const first = r.run("merge", "t");
		t.diagnostic(first.out);
		assert.match(first.out, /update outcome unknown; update intent pending/);
		const pending = r.run("status");
		t.diagnostic(pending.out);
		assert.match(pending.out, /update intent pending: PR #42 at /);
		assert.match(r.run("round", "t", "--message", r.brief).out, /pending update/);
		r.forge.updateBranch = (...args: unknown[]) => {
			r.writes.push(args);
			r.mergeBaseIn();
			throw new ForgeUnavailable("timed out");
		};
		assert.match(r.run("merge", "t").out, /update intent pending/);
		assert.deepEqual(r.writes, [
			[r.repo, 42, r.gatedHead],
			[r.repo, 42, r.gatedHead],
		]);
		for (let i = 0; i < 2; i++) {
			const status = r.run("status");
			t.diagnostic(status.out);
			assert.match(status.out, /^t: REPORTED/m);
		}
		assert.equal(r.events().filter((e) => e.type === "update-intent").length, 1);
		assert.equal(r.events().filter((e) => e.type === "head-moved").length, 1);
		assert.equal(r.gitIn(r.checkout, "rev-parse", "HEAD"), r.pr.head);
	},
);

test("update: an adapter that cannot pin an update is refused and nothing is recorded", { timeout: 10000 }, (t) => {
	const r = behindGated();
	delete r.forge.updateBranch;
	const result = r.run("merge", "t");
	t.diagnostic(result.out);
	assert.equal(result.code, 1);
	assert.match(result.out, /cannot update PR #42 pinned to the gated commit/);
	assert.ok(!r.events().some((e) => e.type === "update-intent"));
	assert.equal(taskState(r).state, "GATED");
});

for (const after of ["refused on retry", "closed"] as const) {
	test(
		`update: a pending update whose PR is ${after} at the gated commit is released for a round`,
		{ timeout: 10000 },
		(t) => {
			const r = behindGated();
			r.forge.updateBranch = (...args: unknown[]) => {
				r.writes.push(args);
				throw new ForgeUnavailable("timed out");
			};
			assert.match(r.run("merge", "t").out, /update intent pending/);
			if (after === "closed") r.pr.state = "CLOSED";
			r.forge.updateBranch = (...args: unknown[]) => {
				r.writes.push(args);
				return "rejected";
			};
			const result = r.run("merge", "t");
			t.diagnostic(result.out);
			assert.equal(result.code, 1);
			assert.match(result.out, /task t is now REPORTED/);
			assert.equal(r.writes.length, after === "closed" ? 1 : 2);
			assert.equal(taskState(r).state, "REPORTED");
			assert.equal(r.gitIn(r.checkout, "rev-parse", "HEAD"), r.gatedHead);
			assert.equal(r.run("round", "t", "--message", r.brief).code, 0);
		},
	);
}

test(
	"update: status names the user wait when the worktree was left as it is after a timed-out update",
	{ timeout: 10000 },
	(t) => {
		const r = behindGated();
		r.forge.updateBranch = (...args: unknown[]) => {
			r.writes.push(args);
			r.mergeBaseIn();
			throw new ForgeUnavailable("timed out");
		};
		writeFileSync(join(r.checkout, "untracked"), "keep this");
		assert.match(r.run("merge", "t").out, /update intent pending/);
		const status = r.run("status");
		t.diagnostic(status.out);
		assert.match(status.out, /^t: ASKED\(user\)/m);
		assert.match(status.out, /PR #42: updated to [0-9a-f]{40}; the worktree was left as it is/);
		assert.equal(readFileSync(join(r.checkout, "untracked"), "utf8"), "keep this");
	},
);

test(
	"update: status finishes the fast-forward after a crash between the moved head and the worktree",
	{ timeout: 10000 },
	(t) => {
		const r = behindGated();
		r.forge.updateBranch = (...args: unknown[]) => {
			r.writes.push(args);
			throw new ForgeUnavailable("timed out");
		};
		assert.match(r.run("merge", "t").out, /update intent pending/);
		const intent = r.events().at(-1).intent;
		const newHead = r.mergeBaseIn();
		const moved = { at: "2026-11-29T10:00:00.000Z", task: "t", type: "head-moved", update: intent.id, to: newHead };
		appendFileSync(join(r.state, "events.jsonl"), `${JSON.stringify(moved)}\n`);
		assert.equal(r.gitIn(r.checkout, "rev-parse", "HEAD"), r.gatedHead);
		const status = r.run("status");
		t.diagnostic(status.out);
		assert.match(status.out, /^t: REPORTED/m);
		assert.equal(r.gitIn(r.checkout, "rev-parse", "HEAD"), newHead);
		assert.equal(r.events().filter((e) => e.type === "worktree-fast-forwarded").length, 1);
		r.run("status");
		assert.equal(r.events().filter((e) => e.type === "worktree-fast-forwarded").length, 1);
		assert.equal(r.writes.length, 1);
	},
);

test(
	"update: a legacy attach between the moved head and the fast-forward keeps the fast-forward for status",
	{ timeout: 10000 },
	() => {
		const r = behindGated();
		r.forge.updateBranch = (...args: unknown[]) => {
			r.writes.push(args);
			throw new ForgeUnavailable("timed out");
		};
		assert.match(r.run("merge", "t").out, /update intent pending/);
		const intent = r.events().at(-1).intent;
		const newHead = r.mergeBaseIn();
		const moved = { at: "2026-11-29T10:00:00.000Z", task: "t", type: "head-moved", update: intent.id, to: newHead };
		appendFileSync(join(r.state, "events.jsonl"), `${JSON.stringify(moved)}\n`);
		legacyAttach(r, "t");
		assert.equal(r.gitIn(r.checkout, "rev-parse", "HEAD"), r.gatedHead);
		assert.match(r.run("status").out, /^t: REPORTED/m);
		assert.equal(r.gitIn(r.checkout, "rev-parse", "HEAD"), newHead);
	},
);

const ciCheck = (r: ReturnType<typeof reportedForGate>) => {
	const read = main(["ci"], r.runner, r.repo);
	assert.equal(read.code, 0, read.out);
	return JSON.parse(read.out);
};

test(
	"ci: reads the forge only for a task waiting for CI, and says whether the checks on its PR's head finished",
	{
		timeout: 10000,
	},
	() => {
		const r = behindGated();
		const reads: string[] = [];
		for (const name of Object.keys(r.forge) as (keyof typeof r.forge)[]) {
			const real = r.forge[name] as (...args: unknown[]) => unknown;
			Object.assign(r.forge, {
				[name]: (...args: unknown[]) => {
					reads.push(name);
					return real(...args);
				},
			});
		}
		assert.deepEqual(ciCheck(r), []);
		assert.deepEqual(reads, [], "no task waits for CI: no forge call");
		assert.equal(r.run("merge", "t").code, 0);
		r.pr.checks = [{ name: "ci", status: "IN_PROGRESS", conclusion: null, attempt: 1 }];
		reads.length = 0;
		const events = r.events().length;
		const read = (ci: string, finished: boolean, head = r.pr.head) => [{ task: "t", head, ci, finished }];
		assert.deepEqual(ciCheck(r), read("pending", false));
		assert.deepEqual(reads.sort(), ["branchRules", "pullRequest"]);
		assert.equal(r.events().length, events, "the read records nothing");
		r.pr.checks = [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE", attempt: 1 }];
		assert.deepEqual(ciCheck(r), read("failed", true));
		r.pr.checks = [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS", attempt: 1 }];
		assert.deepEqual(ciCheck(r), read("passed", true));
		const updated = r.pr.head;
		r.pr.head = r.gatedHead;
		assert.deepEqual(ciCheck(r), read("passed", false, r.gatedHead), "CI on the head before the update is not news");
		r.pr.head = updated;
		r.pr.checks = [];
		r.forge.branchRules = () => ({ checks: [], prOnly: true, upToDate: true });
		assert.deepEqual(ciCheck(r), read("not passed", false), "no check has started yet: not finished");
		r.forge.pullRequest = () => {
			throw new ForgeUnavailable("offline");
		};
		assert.deepEqual(ciCheck(r), [{ task: "t", ci: "unavailable", finished: false }]);
		assert.equal(main(["ci", "extra"], r.runner, r.repo).code, 1);
	},
);

function noAdapterRepo(options: { remote?: boolean } = {}) {
	const r = remoteRepo(options);
	const reads: string[] = [];
	r.runner.forge = {
		deliveryCommands: () => null,
		...Object.fromEntries(
			(
				[
					"defaultBranch",
					"branchRules",
					"findPullRequest",
					"pullRequest",
					"mergeMethods",
					"mergePullRequest",
				] as const
			).map((name) => [
				name,
				() => {
					reads.push(name);
					return null;
				},
			]),
		),
	} as unknown as NonNullable<Runner["forge"]>;
	return { ...r, reads };
}

function noAdapterRound(r: ReturnType<typeof remoteRepo>) {
	const message = join(r.dir, "round.md");
	writeFileSync(message, "Merge the merge request.\n");
	return r.run("round", "t", "--message", message);
}

function reportedNoAdapter() {
	const r = noAdapterRepo();
	assert.equal(r.run("add", "t", "--landing", "pr", "--brief", r.brief, "--issue", "228").code, 0);
	const launched = r.run("launch", "t", "--model", "m");
	assert.equal(launched.code, 0, launched.out);
	const worktree = join(realpathSync(`${r.repo}.worktrees`), "t");
	r.gitIn(worktree, "commit", "-q", "--allow-empty", "-m", "work");
	completePrRun(r, 1, "DONE");
	return { ...r, worktree };
}

test("no adapter: add allows the pr landing on an unrecognised forge and is refused with no remote", () => {
	const r = noAdapterRepo();
	assert.equal(r.run("add", "t", "--landing", "pr", "--brief", r.brief).code, 0);
	assert.deepEqual(
		r.events().map(({ at: _at, ...e }) => e),
		[{ type: "task-added", task: "t", landing: "pr", base: "main", head: "t", issues: [], noAdapter: true }],
	);
	assert.deepEqual(r.reads, []);
	assert.match(
		r.run("status").out,
		/^ {2}PR not read: remote origin has no forge adapter; the task is accepted on its report$/m,
	);
	assert.deepEqual(r.reads, []);
	const bare = noAdapterRepo({ remote: false });
	assert.deepEqual(bare.run("add", "t", "--landing", "pr", "--brief", bare.brief), {
		code: 1,
		out: "refused: landing pr needs remote origin, and this repo has none: add the remote, or use the branch landing",
	});
	assert.equal(existsSync(join(bare.state, "tasks", "t")), false);
});

test("no adapter: the contract delivers by that forge's own tool and forbids a merge without the user's words", () => {
	const r = noAdapterRepo();
	assert.equal(r.run("add", "t", "--landing", "pr", "--brief", r.brief, "--issue", "228").code, 0);
	assert.equal(userCommand(r, "approve", "t", "--action", "push", "--target", "t", "--words", "push it").code, 0);
	const launched = r.run("launch", "t", "--model", "m");
	assert.equal(launched.code, 0, launched.out);
	const contract = prContract(r);
	for (const line of [
		"that forge's own tool",
		"the script makes no call to that forge, so this task has no gate and the repoctl accepts it on your report",
		"`git push -u origin t`",
		"`git merge --no-edit FETCH_HEAD`",
		"Never force push, rebase a pushed branch, merge the merge request, push to its base or the default branch, or remove the worktree.",
		"open exactly one merge request from `t` against `main`",
		"Closes #228",
		"up to 3 pipeline fixes per run",
		"Its first line is exactly `DONE`, `BLOCKED` or `RED`.",
		"Do not merge the merge request in this run: a merge needs the user's own words approving it, quoted in the contract of a round that follows a DONE report, and no approval in this contract approves a merge in this run.",
	])
		assert.ok(contract.includes(line), line);
	assert.doesNotMatch(contract, /\bgh |glab|Merge it with/);
	assert.deepEqual(r.reads, []);
});

test("no adapter: a merge line appears only in a round whose contract quotes the user's approval of the merge", () => {
	const r = reportedNoAdapter();
	const words = 'merge !7 now, the "pipeline" is green';
	assert.equal(
		userCommand(r, "approve", "t", "--action", "merge", "--target", "merge request !7", "--words", words).code,
		0,
	);
	const round = noAdapterRound(r);
	assert.equal(round.code, 0, round.out);
	const contract = prContract(r);
	assert.ok(
		contract.includes(
			`- The user approved merging this task's merge request (target "merge request !7"); the user's words: ${JSON.stringify(words)}. Merge it with that forge's own tool, only while its pipeline is green on the exact head commit you reported, never by rebasing or force pushing. Then report the merge request's state and its merge commit, each with the command output that shows it.`,
		),
	);
	assert.ok(contract.includes("Never force push, rebase a pushed branch, push to its base"));
	assert.doesNotMatch(contract, /Do not merge the merge request/);
	completePrRun(r, 2, "DONE");
	appendFileSync(
		join(r.state, "events.jsonl"),
		`${JSON.stringify({ at: "2026-11-29T10:00:00.000Z", task: "t", type: "approval-withdrawn", action: "merge", target: "merge request !7" })}\n`,
	);
	assert.equal(noAdapterRound(r).code, 0);
	assert.doesNotMatch(prContract(r), /Merge it with/);
	assert.ok(prContract(r).includes("no approval in this contract approves a merge in this run"));
	assert.deepEqual(r.reads, []);
});

test("no adapter: gate and merge are refused on such a task, and accept is allowed", () => {
	const r = reportedNoAdapter();
	const refusal = (command: string) => ({
		code: 1,
		out: `refused: task t has no forge adapter for remote origin, so ${command} is not allowed: the repoctl accepts it on its report; allowed commands: round, accept, drop`,
	});
	assert.deepEqual(r.run("gate", "t", "--review", "fine"), refusal("gate"));
	assert.deepEqual(r.run("merge", "t"), refusal("merge"));
	const accepted = r.run("accept", "t");
	assert.match(accepted.out, /^task t: ACCEPTED at commit [0-9a-f]{40}$/);
	assert.deepEqual(r.reads, []);
	assert.equal(r.run("add", "next", "--landing", "branch", "--brief", r.brief, "--after", "t").code, 0);
	assert.equal(r.run("launch", "next", "--model", "m").code, 0);
});

test("no adapter: automatic cleanup does not run, and cleanup stays the user's command", () => {
	const r = reportedNoAdapter();
	assert.equal(r.run("accept", "t").code, 0);
	assert.match(
		r.run("status").out,
		/automatic cleanup: kept: remote origin has no forge adapter, so cleanup is the user's command/,
	);
	assert.equal(existsSync(r.worktree), true);
	const dropped = noAdapterRepo();
	assert.equal(dropped.run("add", "t", "--landing", "pr", "--brief", dropped.brief).code, 0);
	assert.equal(dropped.run("launch", "t", "--model", "m").code, 0);
	const worktree = join(realpathSync(`${dropped.repo}.worktrees`), "t");
	completePrRun(dropped, 1, "BLOCKED");
	assert.equal(userCommand(dropped, "drop", "t").code, 0);
	assert.equal(existsSync(worktree), true);
	assert.equal(dropped.gitIn(dropped.repo, "rev-parse", "--verify", "refs/heads/t").length, 40);
	assert.match(dropped.run("status").out, /automatic cleanup: kept: remote origin has no forge adapter/);
	assert.match(userCommand(dropped, "cleanup", "t").out, /^task t: worktree .* is removed, and branch t is kept$/);
	assert.deepEqual([...r.reads, ...dropped.reads], []);
});

test("no adapter: a merge approved in the dialog without the user's own words adds no merge line", () => {
	const r = reportedNoAdapter();
	assert.equal(
		r.run("request", "t", "--action", "merge", "--target", "merge request !7", "--reason", "green").code,
		0,
	);
	const id = JSON.parse(r.run("state").out).tasks[0].request.id;
	assert.equal(userCommand(r, "resolve", "t", "--id", id, "--choice", "approve").code, 0);
	assert.equal(noAdapterRound(r).code, 0);
	assert.doesNotMatch(prContract(r), /Merge it with/);
	assert.ok(prContract(r).includes("no approval in this contract approves a merge in this run"));
});

test("no adapter: a merge approval recorded before launch adds no merge line to the launch contract", () => {
	const r = noAdapterRepo();
	assert.equal(r.run("add", "t", "--landing", "pr", "--brief", r.brief).code, 0);
	assert.equal(
		userCommand(r, "approve", "t", "--action", "merge", "--target", "merge request !7", "--words", "merge it").code,
		0,
	);
	assert.equal(r.run("launch", "t", "--model", "m").code, 0);
	const contract = prContract(r);
	assert.doesNotMatch(contract, /Merge it with/);
	assert.ok(contract.includes("Do not merge the merge request in this run"));
	assert.ok(
		contract.includes(
			'- action "merge" on target "merge request !7"; the user\'s words: "merge it"; it approves no merge in this run',
		),
	);
});

test("no adapter: an approval in the dialog is listed as approving no merge", () => {
	const r = reportedNoAdapter();
	assert.equal(
		r.run("request", "t", "--action", "merge", "--target", "merge request !7", "--reason", "green").code,
		0,
	);
	const id = JSON.parse(r.run("state").out).tasks[0].request.id;
	assert.equal(userCommand(r, "resolve", "t", "--id", id, "--choice", "approve").code, 0);
	assert.equal(noAdapterRound(r).code, 0);
	assert.ok(
		prContract(r).includes(
			'- action "merge" on target "merge request !7"; the user\'s words: "approved in the dialog"; it approves no merge in this run',
		),
	);
});

test("no adapter: add says the task has no forge adapter, and a request with a command reads no forge", () => {
	const r = noAdapterRepo();
	assert.deepEqual(r.run("add", "t", "--landing", "pr", "--brief", r.brief), {
		code: 0,
		out: "task t: QUEUED; remote origin has no forge adapter, so the script makes no call to that forge for it and the repoctl accepts it on its report",
	});
	const filed = r.run(
		"request",
		"t",
		"--action",
		"push",
		"--target",
		"main",
		"--reason",
		"needed",
		"--command",
		"git push origin main",
	);
	assert.equal(filed.code, 0, filed.out);
	assert.deepEqual(r.reads, []);
});

test("no adapter: a run that follows no DONE report gets no merge line, though the user approved the merge", () => {
	const r = reportedNoAdapter();
	assert.equal(
		userCommand(r, "approve", "t", "--action", "merge", "--target", "merge request !7", "--words", "merge it").code,
		0,
	);
	assert.equal(noAdapterRound(r).code, 0);
	assert.match(prContract(r), /Merge it with/);
	completePrRun(r, 2, "RED");
	assert.match(r.run("status").out, /^t: FAILED\(ci\)/m);
	assert.equal(noAdapterRound(r).code, 0);
	assert.doesNotMatch(prContract(r), /Merge it with/);
	assert.ok(prContract(r).includes('"merge it"; it approves no merge in this run'));
});

const asUser = (r: ReturnType<typeof remoteRepo>, ...args: string[]) =>
	main(["--session", "s", "--generation", "1", ...args], r.runner, r.repo, "user");

const fileGreen = (r: ReturnType<typeof remoteRepo>, tasks: string, words = "merge them when green") =>
	r.run("request", tasks, "--merge-when-green", `--words=${words}`);

function greenOn(r: ReturnType<typeof remoteRepo>, words = "merge t when green") {
	const filed = fileGreen(r, "t", words);
	assert.equal(filed.code, 0, filed.out);
	const resolved = asUser(r, "resolve", "t", `--id=${r.events().at(-1).id}`, "--choice=approve");
	assert.equal(resolved.code, 0, resolved.out);
}

const taskBlock = (status: string, id: string) => {
	const lines = status.split("\n");
	const start = lines.findIndex((line) => line.startsWith(`${id}: `));
	assert.ok(start >= 0, `status lists task ${id}`);
	const end = lines.findIndex((line, i) => i > start && !line.startsWith(" "));
	return lines.slice(start, end === -1 ? undefined : end);
};

const GREEN_IN_FORCE = (words: string) =>
	`  merge when green: approved by the user, with no commit pinned; the user's words: ${JSON.stringify(words)}`;

const voids = (r: ReturnType<typeof remoteRepo>) =>
	r
		.events()
		.filter((e) => e.type === "merge-when-green-voided")
		.map(({ at: _at, ...e }) => e);

test(
	"merge when green: one keypress on one request records the approval on each named task and on no other",
	{ timeout: 5000 },
	(t) => {
		const r = remoteRepo();
		for (const id of ["a", "b", "c"]) assert.equal(r.run("add", id, "--landing", "pr", "--brief", r.brief).code, 0);
		assert.deepEqual(fileGreen(r, "a,b", "merge a and b when green"), {
			code: 0,
			out: "tasks a, b: merge-when-green request filed; no approval was recorded",
		});
		const requests = r.events().filter((e) => e.type === "approval-request");
		assert.equal(requests.length, 1);
		const [request] = requests;
		assert.equal(request.task, "a");
		assert.equal(request.action, "merge when green");
		assert.equal(request.target, "tasks a, b");
		assert.deepEqual(request.green.tasks, [
			{ id: "a", base: "main", head: "a" },
			{ id: "b", base: "main", head: "b" },
		]);
		assert.ok(!r.run("status").out.includes("merge when green: approved"));
		assert.equal(
			main(
				["--session", "s", "--generation", "1", "resolve", "a", `--id=${request.id}`, "--choice=approve"],
				r.runner,
				r.repo,
			).code,
			1,
		);
		const resolved = asUser(r, "resolve", "a", `--id=${request.id}`, "--choice=approve");
		assert.deepEqual(resolved, { code: 0, out: "task a: request approved" });
		const status = r.run("status").out;
		t.diagnostic(status);
		for (const id of ["a", "b"])
			assert.ok(taskBlock(status, id).includes(GREEN_IN_FORCE("merge a and b when green")));
		assert.ok(!taskBlock(status, "c").some((line) => line.includes("merge when green")));
		assert.ok(!status.includes("approved: action"));
		assert.ok(!r.events().some((e) => e.type === "approval"));
		assert.equal(asUser(r, "resolve", "a", `--id=${request.id}`, "--choice=approve").code, 1);
	},
);

test("merge when green: a request names distinct, unfinished pr tasks that exist", { timeout: 5000 }, () => {
	const r = remoteRepo();
	assert.equal(r.run("add", "a", "--landing", "pr", "--brief", r.brief).code, 0);
	assert.equal(r.run("add", "n", "--landing", "none", "--brief", r.brief).code, 0);
	assert.match(fileGreen(r, "a,a").out, /^refused: .*names task a twice/);
	assert.match(fileGreen(r, "a,zzz").out, /^refused: there is no task zzz/);
	assert.match(fileGreen(r, "a,n").out, /^refused: task n has landing none/);
	assert.match(fileGreen(r, "a", "").out, /^refused: /);
	assert.match(r.run("request", "a", "--merge-when-green").out, /^refused: --words is required/);
	assert.ok(!r.events().some((e) => e.type === "approval-request"));
});

test(
	"merge when green: an approval unlocks a protected merge at the gate, pinned to the gated commit, and status lists the merge made without a box",
	{ timeout: 5000 },
	(t) => {
		const r = readyToMerge("main");
		const writes: unknown[][] = [];
		r.forge.mergePullRequest = (...args: unknown[]) => {
			writes.push(args);
			r.pr.state = "MERGED";
			r.pr.mergeCommit = mergeSha;
		};
		assert.match(r.run("merge", "t").out, /use the user approval route/);
		greenOn(r);
		const merged = r.run("merge", "t");
		t.diagnostic(merged.out);
		assert.deepEqual(merged, {
			code: 0,
			out: `task t: MERGED PR #42 at ${mergeSha}, without a box, on the user's merge-when-green approval`,
		});
		assert.deepEqual(writes, [[r.repo, 42, r.head, "squash"]]);
		assert.equal(r.events().find((e) => e.type === "merge-intent").intent.head, r.head);
		const status = r.run("status").out;
		t.diagnostic(status);
		assert.ok(
			taskBlock(status, "t").includes(
				`  merged without a box, on the user's merge-when-green approval; the user's words: "merge t when green"`,
			),
		);
	},
);

test(
	"status --short has nothing to act on for a finished task merged without a box, and reads no PR and its base once",
	{ timeout: 5000 },
	(t) => {
		const r = readyToMerge("main");
		r.forge.mergePullRequest = () => {
			r.pr.state = "MERGED";
			r.pr.mergeCommit = mergeSha;
		};
		greenOn(r);
		assert.equal(r.run("merge", "t").code, 0);
		const full = r.run("status").out;
		t.diagnostic(full);
		assert.ok(taskBlock(full, "t").some((line) => line.includes("merged without a box")));
		Object.assign(r.forge, {
			pullRequest: () => assert.fail("status --short read the PR of a finished task"),
			branchRules: () => assert.fail("status --short read the branch rules of a finished task"),
		});
		const calls: string[] = [];
		const exec = r.runner.exec;
		r.runner.exec = (cmd, args, opts) => {
			calls.push([cmd, ...args].join(" "));
			return exec(cmd, args, opts);
		};
		assert.deepEqual(r.run("status", "--short"), { code: 0, out: "nothing to act on; status --all lists 1 task" });
		assert.equal(calls.filter((call) => call.includes(" rev-list ")).length, 1);
	},
);

test("merge when green: it merges no head the gate did not see", { timeout: 5000 }, () => {
	const r = readyToMerge("main");
	greenOn(r);
	r.forge.mergePullRequest = () => assert.fail("a head the gate did not see was merged");
	r.pr.head = "1".repeat(40);
	const result = r.run("merge", "t");
	assert.equal(result.code, 1);
	assert.match(result.out, /no longer matches the gated base, head branch or commit/);
	assert.ok(!r.events().some((e) => e.type === "merge-intent"));
});

test(
	"merge when green: the task waiting on the user voids it, as an event that replays the same",
	{ timeout: 5000 },
	(t) => {
		const r = readyToMerge("main");
		greenOn(r);
		assert.equal(r.run("round", "t", "--message", r.brief).code, 0);
		completePrRun(r, 2, "BLOCKED");
		assert.deepEqual(voids(r), []);
		assert.equal(r.run("escalate", "t").code, 0);
		assert.deepEqual(voids(r), [{ type: "merge-when-green-voided", task: "t", why: "asked-user" }]);
		const line =
			"  merge when green: voided, the task waited on the user (ASKED(user)); only a new approval from the user restores it";
		const status = r.run("status").out;
		t.diagnostic(status);
		assert.ok(taskBlock(status, "t").includes(line));
		assert.equal(r.run("release").code, 0);
		assert.equal(main(["--session", "again", "claim"], r.runner, r.repo).code, 0);
		const replayed = main(["--session", "again", "--generation", "2", "status"], r.runner, r.repo).out;
		assert.ok(taskBlock(replayed, "t").includes(line));
		assert.equal(voids(r).length, 1);
	},
);

test("merge when green: two failed runs in a row void it", { timeout: 5000 }, (t) => {
	const r = reportedForGate();
	greenOn(r);
	r.pr.checks[0].conclusion = "FAILURE";
	assert.match(r.gate().out, /now FAILED\(ci\)/);
	assert.deepEqual(voids(r), []);
	assert.equal(r.run("round", "t").code, 0);
	completePrRun(r, 2, "DONE");
	assert.match(r.gate().out, /now FAILED\(ci\)/);
	assert.deepEqual(voids(r), [{ type: "merge-when-green-voided", task: "t", why: "failed-twice" }]);
	const status = r.run("status").out;
	t.diagnostic(status);
	assert.ok(
		taskBlock(status, "t").includes(
			"  merge when green: voided, the task failed twice in a row; only a new approval from the user restores it",
		),
	);
});

test("merge when green: the repoctl's hold voids it alone, and a held task needs the box", { timeout: 5000 }, (t) => {
	const r = readyToMerge("main");
	greenOn(r);
	r.forge.mergePullRequest = () => assert.fail("a held task merged without a box");
	const held = r.run("hold", "t", "--reason", "a Medium finding is unresolved");
	assert.deepEqual(held, {
		code: 0,
		out: "task t: held; merge refuses unless the user approves the gated commit in the box",
	});
	assert.deepEqual(voids(r), [
		{
			type: "merge-when-green-voided",
			task: "t",
			why: "hold",
			reason: "a Medium finding is unresolved",
			held: true,
		},
	]);
	assert.match(
		r.run("merge", "t").out,
		/task t is held \("a Medium finding is unresolved"\); use the user approval route/,
	);
	assert.match(r.run("hold", "t", "--reason", "again").out, /^refused: task t is held already/);
	assert.match(r.run("hold", "t").out, /^refused: --reason is required/);
	const status = r.run("status").out;
	t.diagnostic(status);
	assert.ok(
		taskBlock(status, "t").includes(
			'  merge when green: voided, the repoctl called hold: "a Medium finding is unresolved"; only a new approval from the user restores it',
		),
	);
	assert.equal(requestMerge(r).code, 0);
	assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
	r.forge.mergePullRequest = () => {
		r.pr.state = "MERGED";
		r.pr.mergeCommit = mergeSha;
	};
	assert.deepEqual(r.run("merge", "t"), { code: 0, out: `task t: MERGED PR #42 at ${mergeSha}` });
});

test("merge when green: a voided approval is not revived by a later successful run", { timeout: 5000 }, (t) => {
	const r = readyToMerge("main");
	greenOn(r);
	assert.equal(r.run("round", "t", "--message", r.brief).code, 0);
	completePrRun(r, 2, "BLOCKED");
	assert.equal(r.run("escalate", "t").code, 0);
	const answered = asUser(r, "answer", "t", "--words", "go on");
	assert.equal(answered.code, 0, answered.out);
	completePrRun(r, 3, "DONE");
	assert.equal(r.gate().code, 0);
	r.forge.mergePullRequest = () => assert.fail("a voided approval merged after a later run");
	const refused = r.run("merge", "t");
	t.diagnostic(refused.out);
	assert.match(refused.out, /use the user approval route/);
	assert.ok(taskBlock(r.run("status").out, "t").some((line) => line.startsWith("  merge when green: voided")));
	greenOn(r, "merge t when green, again");
	r.forge.mergePullRequest = () => {
		r.pr.state = "MERGED";
		r.pr.mergeCommit = mergeSha;
	};
	assert.equal(r.run("merge", "t").code, 0);
});

test("merge when green: it survives a branch update, while a pinned approval does not", { timeout: 20000 }, (t) => {
	for (const kind of ["pinned", "merge when green"] as const) {
		const r = behindGated();
		if (kind === "pinned") {
			assert.equal(requestMerge(r).code, 0);
			assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
		} else greenOn(r);
		const updated = r.run("merge", "t");
		assert.equal(updated.code, 0, updated.out);
		assert.match(updated.out, /was behind base main/);
		assert.equal(r.gate().code, 0);
		const newHead = r.pr.head;
		assert.notEqual(newHead, r.gatedHead);
		const writes: unknown[][] = [];
		r.forge.mergePullRequest = (...args: unknown[]) => {
			writes.push(args);
			r.pr.state = "MERGED";
			r.pr.mergeCommit = mergeSha;
		};
		const result = r.run("merge", "t");
		t.diagnostic(`${kind}: ${result.out}`);
		if (kind === "pinned") {
			assert.equal(result.code, 1);
			assert.match(result.out, /use the user approval route/);
			assert.deepEqual(writes, []);
		} else {
			assert.equal(result.code, 0, result.out);
			assert.deepEqual(writes, [[r.repo, 42, newHead, "squash"]]);
		}
	}
});

test(
	"status names the commit a merge approval is pinned to, lists it once, and marks one off the gated head void",
	{
		timeout: 20000,
	},
	(t) => {
		const r = behindGated();
		const old = r.gatedHead.slice(0, 7);
		const void_ = (head: string) =>
			`  void: action "merge" on target "PR #42", pinned to commit ${head}; it no longer approves a merge, and merge will not use it`;
		assert.equal(requestMerge(r).code, 0);
		assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
		assert.ok(
			taskBlock(r.run("status").out, "t").includes(
				`  approved: action "merge" on target "PR #42", pinned to commit ${old}`,
			),
		);
		assert.equal(r.run("merge", "t").code, 0);
		assert.equal(r.gate().code, 0);
		const fresh = r.pr.head.slice(0, 7);
		assert.equal(requestMerge(r).code, 0);
		const asked = taskBlock(r.run("status").out, "t");
		t.diagnostic(asked.join("\n"));
		assert.ok(asked.includes(void_(old)));
		assert.ok(!asked.some((line) => line.startsWith("  approved:")));
		assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
		assert.equal(requestMerge(r).code, 0);
		assert.equal(resolveMerge(r, r.events().at(-1).id).code, 0);
		assert.deepEqual(
			taskBlock(r.run("status").out, "t").filter((line) => /approv/.test(line)),
			[void_(old), `  approved: action "merge" on target "PR #42", pinned to commit ${fresh}`],
		);
		r.forge.mergePullRequest = () => {
			r.pr.state = "MERGED";
			r.pr.mergeCommit = mergeSha;
		};
		assert.equal(r.run("merge", "t").code, 0);
		const all = taskBlock(r.run("status", "--all").out, "t").filter((line) => /approv/.test(line));
		t.diagnostic(all.join("\n"));
		assert.deepEqual(all, [void_(old), `  approved: action "merge" on target "PR #42", pinned to commit ${fresh}`]);
	},
);

test("merge when green: the manual approve command cannot create it", { timeout: 5000 }, () => {
	const r = readyToMerge("main");
	r.forge.mergePullRequest = () => assert.fail("a manual approval merged into a protected base");
	for (const action of ["merge when green", "Merge-When-Green", " merge  when_green "]) {
		const manual = asUser(r, "approve", "t", `--action=${action}`, "--target=PR #42", "--words=yes");
		assert.equal(manual.code, 1, manual.out);
		assert.match(manual.out, /^refused: merge when green is approved only in the user's approval box/);
	}
	assert.ok(!r.events().some((e) => e.type === "approval"));
	const asked = r.run("request", "t", "--action=merge when green", "--target=PR #42", "--reason=the user said so");
	assert.match(asked.out, /^refused: a merge-when-green request for task t is the script's/);
	assert.match(r.run("merge", "t").out, /use the user approval route/);
	assert.equal(fileGreen(r, "t").code, 0);
	assert.equal(r.run("resolve", "t", `--id=${r.events().at(-1).id}`, "--choice=approve").code, 1);
	assert.match(r.run("merge", "t").out, /use the user approval route/);
});

test(
	"merge when green: a void drops a pending request naming the task, so a stale keypress restores nothing",
	{ timeout: 5000 },
	() => {
		const r = readyToMerge("main");
		assert.equal(r.run("add", "b", "--landing", "pr", "--brief", r.brief).code, 0);
		greenOn(r);
		assert.equal(fileGreen(r, "b,t").code, 0);
		const stale = r.events().at(-1).id;
		assert.equal(r.run("hold", "t", "--reason", "scope grew").code, 0);
		assert.equal(JSON.parse(main(["state"], r.runner, r.repo).out).tasks[1].request, undefined);
		assert.match(asUser(r, "resolve", "b", `--id=${stale}`, "--choice=approve").out, /no longer pending/);
		assert.ok(taskBlock(r.run("status").out, "t").some((line) => line.startsWith("  merge when green: voided")));
		r.forge.mergePullRequest = () => assert.fail("a stale keypress restored a held approval");
		assert.match(r.run("merge", "t").out, /use the user approval route/);
	},
);

test("merge when green: an approval given while the task waits on the user is void at once", { timeout: 5000 }, () => {
	const r = reportedForGate();
	assert.equal(r.run("round", "t", "--message", r.brief).code, 0);
	completePrRun(r, 2, "BLOCKED");
	assert.equal(r.run("escalate", "t").code, 0);
	greenOn(r);
	assert.deepEqual(voids(r), [{ type: "merge-when-green-voided", task: "t", why: "asked-user" }]);
});

test("merge when green: a gate recorded without a box snapshot cannot use it", { timeout: 5000 }, () => {
	const r = readyToMerge("main");
	greenOn(r);
	const events = readFileSync(join(r.state, "events.jsonl"), "utf8").split("\n");
	const gate = events.findIndex((line) => line.includes('"type":"gate"'));
	const old = JSON.parse(events[gate]);
	delete old.gate.mergeFacts;
	delete old.gate.originPin;
	events[gate] = JSON.stringify(old);
	writeFileSync(join(r.state, "events.jsonl"), events.join("\n"));
	r.forge.mergePullRequest = () => assert.fail("a gate without a snapshot merged into a protected base");
	assert.match(r.run("merge", "t").out, /use the user approval route/);
});

test(
	"merge when green: a timed-out write is recorded once by status as a merge made without a box",
	{ timeout: 5000 },
	(t) => {
		const r = readyToMerge("main");
		greenOn(r);
		r.forge.mergePullRequest = () => {
			r.pr.state = "MERGED";
			r.pr.mergeCommit = mergeSha;
			throw new ForgeUnavailable("timed out");
		};
		assert.match(r.run("merge", "t").out, /outcome unknown; intent pending/);
		assert.equal(r.events().find((e) => e.type === "merge-intent").intent.greenWords, "merge t when green");
		const status = r.run("status").out;
		t.diagnostic(status);
		assert.match(status, /^t: MERGED/m);
		assert.ok(taskBlock(status, "t").some((line) => line.startsWith("  merged without a box")));
		assert.equal(r.events().filter((e) => e.type === "merged").length, 1);
	},
);

test(
	"merge when green: a hold is refused while an intent is pending, so the retry still settles it",
	{ timeout: 5000 },
	() => {
		const r = readyToMerge("main");
		greenOn(r);
		r.forge.mergePullRequest = () => {
			throw new ForgeUnavailable("timed out");
		};
		assert.match(r.run("merge", "t").out, /intent pending/);
		assert.match(r.run("hold", "t", "--reason", "a High finding").out, /^refused: task t has a pending merge intent/);
		r.forge.mergePullRequest = () => {
			r.pr.state = "MERGED";
			r.pr.mergeCommit = mergeSha;
		};
		const retried = r.run("merge", "t");
		assert.equal(retried.code, 0, retried.out);
		assert.equal(r.events().filter((e) => e.type === "merged").length, 1);
	},
);

test(
	"merge when green: an automatic void the log lacks is written by the next command, once",
	{ timeout: 5000 },
	() => {
		const r = reportedForGate();
		greenOn(r);
		assert.equal(r.run("round", "t", "--message", r.brief).code, 0);
		completePrRun(r, 2, "BLOCKED");
		const escalated = { at: "2026-11-29T10:00:00.000Z", task: "t", type: "escalate" };
		appendFileSync(join(r.state, "events.jsonl"), `${JSON.stringify(escalated)}\n`);
		assert.deepEqual(voids(r), []);
		assert.match(r.run("status").out, /merge when green: voided, the task waited on the user/);
		r.run("status");
		assert.deepEqual(voids(r), [{ type: "merge-when-green-voided", task: "t", why: "asked-user" }]);
	},
);

test(
	"merge when green: a manual approval of that action recorded before #224 replays, and merges nothing",
	{ timeout: 5000 },
	() => {
		const r = readyToMerge("main");
		const old = {
			at: "2026-11-29T10:00:00.000Z",
			task: "t",
			type: "approval",
			action: "merge when green",
			target: "PR #42",
			words: "yes",
		};
		appendFileSync(join(r.state, "events.jsonl"), `${JSON.stringify(old)}\n`);
		r.forge.mergePullRequest = () => assert.fail("a manual approval merged into a protected base");
		assert.match(r.run("merge", "t").out, /use the user approval route/);
	},
);

const pendingRequest = (r: ReturnType<typeof remoteRepo>, id: string) =>
	JSON.parse(main(["state"], r.runner, r.repo).out).tasks.find((task: { id: string }) => task.id === id).request;

function pendingBatch() {
	const r = remoteRepo();
	for (const id of ["a", "b", "c"]) assert.equal(r.run("add", id, "--landing", "pr", "--brief", r.brief).code, 0);
	assert.equal(fileGreen(r, "a,b", "merge a and b when green").code, 0);
	return { r, id: r.events().at(-1).id as string };
}

test("pending requests: no request is filed over a pending merge-when-green batch", { timeout: 5000 }, () => {
	const r = readyToMerge("main");
	assert.equal(r.run("add", "b", "--landing", "pr", "--brief", r.brief).code, 0);
	assert.equal(fileGreen(r, "t,b").code, 0);
	const id = r.events().at(-1).id;
	const refused =
		/^refused: task [tb] holds a pending merge-when-green request for tasks t, b; the user answers it in the box first$/;
	assert.match(r.run("request", "t", "--merge", "--reason=ship").out, refused);
	for (const task of ["t", "b"]) {
		assert.match(r.run("request", task, "--action=close", "--target=PR #1", "--reason=done").out, refused);
		assert.match(fileGreen(r, task).out, refused);
	}
	assert.equal(pendingRequest(r, "t").id, id);
	assert.equal(pendingRequest(r, "b"), undefined);
	assert.equal(r.events().filter((e) => e.type === "approval-request").length, 1);
});

test("pending requests: a batch is not filed over a named task's pending request", { timeout: 5000 }, () => {
	const r = remoteRepo();
	for (const id of ["a", "b"]) assert.equal(r.run("add", id, "--landing", "pr", "--brief", r.brief).code, 0);
	assert.equal(r.run("request", "b", "--action=close", "--target=PR #1", "--reason=done").code, 0);
	const id = r.events().at(-1).id;
	assert.equal(
		fileGreen(r, "a,b").out,
		'refused: task b has a pending request: action "close" on target "PR #1"; the user answers it in the box first',
	);
	assert.equal(pendingRequest(r, "b").id, id);
	assert.equal(pendingRequest(r, "a"), undefined);
});

test("pending requests: filing over a single pending request says what it replaced", { timeout: 5000 }, () => {
	const r = remoteRepo();
	assert.equal(r.run("add", "a", "--landing", "pr", "--brief", r.brief).code, 0);
	assert.equal(
		r.run("request", "a", "--action=close", "--target=PR #1", "--reason=done").out.includes("replaced"),
		false,
	);
	assert.deepEqual(r.run("request", "a", "--action=publish", "--target=artifact", "--reason=needed"), {
		code: 0,
		out: 'task a: request filed; no approval was recorded; replaced the pending request: action "close" on target "PR #1"',
	});
});

test("pending requests: status shows a pending batch under every task it names", { timeout: 5000 }, (t) => {
	const { r } = pendingBatch();
	const status = r.run("status").out;
	t.diagnostic(status);
	for (const id of ["a", "b"])
		assert.ok(taskBlock(status, id).includes("  approval requested: merge when green, with tasks a, b"));
	assert.ok(!taskBlock(status, "c").some((line) => line.includes("approval requested")));
	assert.equal(status.match(/approval requested/g)?.length, 2);
});

test("pending requests: a named task finishing leaves the batch pending for the rest", { timeout: 5000 }, (t) => {
	for (const finish of ["a", "b"]) {
		const { r, id } = pendingBatch();
		const rest = finish === "a" ? "b" : "a";
		assert.equal(asUser(r, "drop", finish).code, 0);
		const status = r.run("status").out;
		t.diagnostic(status);
		assert.ok(taskBlock(status, rest).includes(`  approval requested: merge when green, with task ${rest}`));
		const request = pendingRequest(r, rest);
		assert.deepEqual(
			{ id: request.id, target: request.target, tasks: request.green.tasks },
			{ id, target: `task ${rest}`, tasks: [{ id: rest, base: "main", head: rest }] },
		);
		assert.deepEqual(asUser(r, "resolve", rest, `--id=${id}`, "--choice=approve"), {
			code: 0,
			out: `task ${rest}: request approved`,
		});
		assert.ok(taskBlock(r.run("status").out, rest).includes(GREEN_IN_FORCE("merge a and b when green")));
	}
});

test("pending requests: a named task merging leaves the batch pending for the rest", { timeout: 5000 }, (t) => {
	const r = readyToMerge();
	assert.equal(r.run("add", "b", "--landing", "pr", "--brief", r.brief).code, 0);
	assert.equal(fileGreen(r, "t,b").code, 0);
	const id = r.events().at(-1).id;
	r.forge.mergePullRequest = () => {
		r.pr.state = "MERGED";
		r.pr.mergeCommit = mergeSha;
	};
	assert.match(r.run("merge", "t").out, /^task t: MERGED/);
	const status = r.run("status").out;
	t.diagnostic(status);
	assert.ok(taskBlock(status, "b").includes("  approval requested: merge when green, with task b"));
	assert.equal(pendingRequest(r, "b").id, id);
});

test("the state view names the repoctl's state directory beside its notes area", () => {
	const f = fixture();
	const view = JSON.parse(f.raw("state").out);
	assert.equal(view.stateDir, f.state);
	assert.equal(view.notes, join(f.state, "notes"));
});

test("a run wrapper that cannot be spawned leaves the task FAILED(launch) with the spawn error", () => {
	const f = fixture();
	f.add("t");
	const missing = join(f.state, "no-such-checkout");
	f.runner.startWrapper = (dir, task, run) => systemRunner.startWrapper(dir, task, run, missing);
	const launched = f.run("launch", "t", "--model", "m");
	assert.equal(launched.code, 2);
	assert.match(launched.out, /^error: could not start the run wrapper: .*ENOENT/);
	assert.match(
		f.run("status").out,
		/^t: FAILED\(launch\) \(landing none, run 1\)\n {2}could not start the run wrapper: .*ENOENT/,
	);
});

test("a failure of the script run as a process shows its stderr in the failed assertion, without node:sqlite's experimental warning", async () => {
	const g = gitRepo();
	const crashed = await g.raw("wrap", join(g.repo, "no-such-state"), "t", "1");
	const refused = await g.raw("--session", "s", "status");
	assert.equal(crashed.code, 1);
	assert.equal(refused.code, 1);
	assert.throws(
		() =>
			assert.deepEqual(
				[crashed, refused],
				[
					{ code: 1, out: "" },
					{ code: 1, out: "" },
				],
			),
		(error: Error) => {
			assert.match(error.message, /ENOENT[^\n]*no-such-state\/tasks\/t\/run\.lock/);
			assert.match(error.message, /refused: status is the repoctl's/);
			assert.doesNotMatch(error.message, /ExperimentalWarning|--trace-warnings/);
			return true;
		},
	);
});

const tenTasks = () => {
	const failed = ended({ outcome: "failed", reason: "provider", detail: "quota" });
	return [
		...ranAs("asked", "none", { type: "escalate" }).map((e) =>
			e.type === "run-ended" ? { ...e, outcome: "asked" } : e,
		),
		...ranAs("capped", "none").filter((e) => e.type !== "run-ended"),
		{ task: "capped", ...failed },
		{ task: "capped", type: "round", session: "capped-2", launcher: LAUNCHER },
		{ task: "capped", ...started, run: 2 },
		{ task: "capped", ...failed, run: 2 },
		...ranAs("once", "none").filter((e) => e.type !== "run-ended"),
		{ task: "once", ...failed },
		...ranAs("question", "none").map((e) => (e.type === "run-ended" ? { ...e, outcome: "asked" } : e)),
		...ranAs("done", "none"),
		...ranAs("kept", "branch", { type: "drop" }),
		{ type: "task-added", task: "gone", landing: "none" },
		{ type: "drop", task: "gone" },
		{ type: "task-added", task: "orphan", landing: "none", after: ["gone"] },
		{ type: "task-added", task: "first", landing: "none" },
		{ type: "task-added", task: "second", landing: "none", after: ["first"] },
		{ type: "task-added", task: "later", landing: "none", after: ["done"] },
	];
};

test("status --short: ten tasks take at most thirteen lines, grouped by who acts next, each with its next command", async () => {
	const g = gitRepo();
	git(g, "commit", "-q", "--allow-empty", "-m", "first");
	await g.repoctl("status");
	shown(g, ...tenTasks());
	const short = await g.repoctl("status", "--short");
	assert.equal(short.code, 0);
	assert.deepEqual(short.out.split("\n"), [
		"needs the user:",
		"  asked: ASKED(user), run 1 | next: ask: /repoctl answer asked <words>",
		"  capped: FAILED(provider), run 2 | next: ask: /repoctl lift capped",
		"  kept: DROPPED, run 1 | next: ask: /repoctl cleanup kept",
		"  orphan: QUEUED | next: ask: /repoctl drop orphan, or what it waits for instead",
		"needs the repoctl:",
		"  once: FAILED(provider), run 1 | next: round once",
		"  question: ASKED(repoctl), run 1 | next: answer or escalate question",
		"  done: REPORTED, run 1 | next: accept done",
		"  first: QUEUED | next: launch first --model <provider/id>",
		"waiting:",
		"  second: QUEUED | next: launch second after first",
		"  later: QUEUED | next: launch later after done",
	]);
	assert.equal(
		(await g.repoctl("status")).out.split("\n").filter((line) => !line.startsWith("  ")).length,
		10,
		"the default status lists the same ten tasks",
	);
});

test("status --short: each line fits 100 columns for a 16-character task id, with no head sha", async () => {
	const g = gitRepo();
	git(g, "commit", "-q", "--allow-empty", "-m", "first");
	await g.repoctl("status");
	const long = (id: string) => `${id}-${"x".repeat(15 - id.length)}`;
	shown(
		g,
		...tenTasks().map((e: { task?: string; after?: string[] }) => ({
			...e,
			...(e.task && { task: long(e.task) }),
			...(e.after && { after: e.after.map(long) }),
		})),
	);
	const short = await g.repoctl("status", "--short");
	assert.equal(short.code, 0);
	const lines = short.out.split("\n");
	assert.equal(lines.filter((line) => line.startsWith("  ")).length, 10);
	for (const line of lines) {
		assert.ok(line.length <= 100, `${line.length} columns: ${line}`);
		assert.doesNotMatch(line, /head |PR unknown/);
	}
});

test("status --short omits a finished task with nothing to do, and says so when nothing is left", () => {
	const r = readyToMerge("main");
	greenOn(r);
	r.forge.mergePullRequest = () => {
		r.pr.state = "MERGED";
		r.pr.mergeCommit = mergeSha;
	};
	assert.equal(r.run("merge", "t").code, 0);
	assert.match(r.run("status").out, /^t: MERGED/m);
	const calls: string[] = [];
	const exec = r.runner.exec;
	r.runner.exec = (cmd, args, opts) => {
		calls.push([cmd, ...args].join(" "));
		return exec(cmd, args, opts);
	};
	assert.deepEqual(r.run("status", "--short"), { code: 0, out: "nothing to act on; status --all lists 1 task" });
	assert.equal(calls.filter((call) => call.includes(" rev-list ")).length, 1);
	assert.equal(r.run("add", "next", "--landing", "pr", "--brief", r.brief).code, 0);
	r.forge.findPullRequest = (_cwd, head) => (head === "t" ? 42 : null);
	assert.deepEqual(r.run("status", "--short").out.split("\n"), [
		"needs the repoctl:",
		"  next: QUEUED | next: launch next --model <provider/id>",
	]);
});

test("status <task>: one task's block is the block `status --all` prints for it, and an unknown task is refused", async () => {
	const g = gitRepo();
	git(g, "commit", "-q", "--allow-empty", "-m", "first");
	await g.repoctl("status");
	mkdirSync(join(g.repo, ".pi"), { recursive: true });
	writeFileSync(join(g.repo, ".pi", "repoctl.json"), JSON.stringify({ check: "true" }));
	git(g, "add", ".pi/repoctl.json");
	git(g, "commit", "-q", "-m", "config");
	shown(g, ...tenTasks());
	const blocks = new Map<string, string[]>();
	let id = "";
	for (const line of (await g.repoctl("status", "--all")).out.split("\n").slice(1)) {
		if (!line.startsWith("  ")) id = line.slice(0, line.indexOf(":"));
		blocks.set(id, [...(blocks.get(id) ?? []), line]);
	}
	assert.equal(blocks.size, 11);
	for (const [task, block] of blocks)
		assert.deepEqual(await g.repoctl("status", task), { code: 0, out: block.join("\n") });
	assert.deepEqual(await g.repoctl("status", "nope"), {
		code: 1,
		out: "refused: there is no task nope; add it first",
	});
	assert.deepEqual(await g.repoctl("status", "--later"), {
		code: 1,
		out: "refused: status takes nothing, --all, --short or a task; usage: cli.ts status [--all | --short | <task>]",
	});
	assert.equal((await g.repoctl("status", "done", "--all")).code, 1);
});

test("status reads each base's branch rules from the forge once per call", () => {
	const r = remoteRepo();
	const read: string[] = [];
	r.runner.forge!.branchRules = (_cwd, branch) => {
		read.push(branch);
		return null;
	};
	r.advance("spec", "spec");
	for (const id of ["a", "b"]) r.run("add", id, "--landing", "pr", "--brief", r.brief);
	r.run("add", "c", "--landing", "pr", "--brief", r.brief, "--base", "spec");
	read.length = 0;
	assert.equal(r.run("status").code, 0);
	assert.deepEqual(read, ["main", "spec"]);
	read.length = 0;
	assert.equal(r.run("status", "--short").code, 0);
	assert.deepEqual(read, ["main", "spec"]);
});

test("status --short and status <task> on pr tasks: the PR line is a fact, and the task's block equals its block in --all", () => {
	const r = reportedForGate();
	Object.assign(r.forge, { mergeMethods: () => ["merge", "squash", "rebase"] });
	assert.equal(r.gate().code, 0);
	assert.equal(r.run("add", "next", "--landing", "pr", "--brief", r.brief, "--after", "t").code, 0);
	r.forge.findPullRequest = (_cwd, head) => (head === "t" ? 42 : null);
	const short = r.run("status", "--short");
	assert.deepEqual(short.out.split("\n"), [
		"needs the repoctl:",
		"  t: GATED, run 1, merge method squash, PR #42: CI passed | next: request t --merge",
		"waiting:",
		"  next: QUEUED | next: launch next after t",
	]);
	const all = r.run("status", "--all").out.split("\n");
	const first = all.findIndex((line) => line.startsWith("t: "));
	const second = all.findIndex((line) => line.startsWith("next: "));
	assert.deepEqual(r.run("status", "t"), { code: 0, out: all.slice(first, second).join("\n") });
	assert.deepEqual(r.run("status", "next"), { code: 0, out: all.slice(second).join("\n") });
	const pullRequest = r.forge.pullRequest;
	r.forge.pullRequest = () => {
		throw new ForgeUnavailable("down");
	};
	assert.match(r.run("status", "--short").out, /^ {2}t: GATED, run 1, merge method squash \| next: merge t$/m);
	r.pr.mergeable = "CONFLICTING";
	r.forge.pullRequest = pullRequest;
	assert.match(
		r.run("status", "--short").out,
		/^ {2}t: GATED, run 1, merge method squash, PR #42: CI passed; CONFLICTING \| next: request t --merge$/m,
	);
});

test("brief atomically replaces an unlaunched queued brief and refuses missing, invalid, or launched tasks", () => {
	const f = fixture();
	assert.equal(f.run("brief", "ghost", "--brief", f.brief).code, 1);
	f.add("t");
	const path = join(f.state, "tasks/t/brief.md");
	const updated = BRIEF.replace("say hello", "say something new");
	writeFileSync(f.brief, updated);
	const before = f.log();
	assert.deepEqual(f.run("brief", "t", "--brief", f.brief), {
		code: 0,
		out: "task t: brief replaced; still QUEUED",
	});
	assert.equal(readFileSync(path, "utf8"), updated);
	assert.equal(existsSync(`${path}.tmp`), false);
	assert.equal(f.log(), before, "replacing the file adds no lifecycle event");
	writeFileSync(f.brief, "Goal: incomplete.\n");
	assert.equal(f.run("brief", "t", "--brief", f.brief).code, 1);
	assert.equal(readFileSync(path, "utf8"), updated, "validation leaves the old brief intact");
	writeFileSync(f.brief, `${updated}More detail.\n`);
	assert.equal(f.run("launch", "t", "--model", "m").code, 0);
	const refused = f.run("brief", "t", "--brief", f.brief);
	assert.equal(refused.code, 1);
	assert.match(refused.out, /LAUNCHING at run 1: its brief can be replaced only while it is QUEUED/);
	assert.equal(readFileSync(path, "utf8"), updated);
});

test("help works globally and per command without a lease, while bare invocation keeps its usage refusal", () => {
	const f = fixture();
	const commands = [
		"claim",
		"add",
		"brief",
		"status",
		"reconcile",
		"launch",
		"cancel",
		"round",
		"answer",
		"escalate",
		"accept",
		"gate",
		"merge",
		"base",
		"request",
		"hold",
		"resolve",
		"approve",
		"drop",
		"lift",
		"cleanup",
		"release",
		"guard",
		"state",
		"ci",
		"help",
	];
	for (const argv of [["help"], ["--help"], ["-h"]]) {
		const result = f.raw(...argv);
		assert.equal(result.code, 0, argv.join(" "));
		for (const command of commands) assert.match(result.out, new RegExp(`\\b${command}\\b`), command);
	}
	for (const command of commands) {
		for (const argv of [
			["help", command],
			[command, "--help"],
			[command, "-h"],
			["--session", "s", "--generation", "1", command, "--help"],
		]) {
			const result = f.raw(...argv);
			assert.equal(result.code, 0, argv.join(" "));
			assert.match(result.out, new RegExp(`^usage:.*\\b${command}\\b`), argv.join(" "));
		}
	}
	assert.equal(f.raw().code, 1);
	assert.match(f.raw().out, /^usage:.*or cli\.ts ci$/);
	for (const gone of ["withdraw", "attach", "propose", "decline", "decision"]) {
		assert.equal(f.raw("help", gone).code, 1, gone);
		assert.doesNotMatch(f.raw("help").out, new RegExp(`\\b${gone}\\b`), gone);
	}
	assert.equal(f.raw("help", "nonsense").code, 1);
	assert.equal(existsSync(f.state), false, "help reads no repository state");
});

test("repoctlFacade passes the repoctl's own commands through to the script, each of which the script knows", () => {
	const f = fixture();
	const repoctls = [...REPOCTL_COMMANDS.core, ...REPOCTL_COMMANDS.situational];
	assert.equal(new Set(repoctls).size, 15);
	for (const command of repoctls.filter((name) => name !== "help")) {
		assert.equal(repoctlFacade([command, "t"]), undefined, command);
		assert.equal(f.raw("help", command).code, 0, command);
	}
	assert.equal(repoctlFacade(["status", "--short"]), undefined);
	assert.equal(repoctlFacade(["help"])?.code, 0);
});

test("quotaResetAt parses provider reset durations and Retry-After, with a fifteen-minute quota fallback", () => {
	const now = new Date("2026-11-27T10:00:00.000Z");
	const cases: [detail: string, expected: string | undefined][] = [
		["GoUsageLimitError: usage limit reached; resets in 2h 3m", "2026-11-27T12:04:00.000Z"],
		["FreeUsageLimitError: resets in 5m", "2026-11-27T10:06:00.000Z"],
		["usage limit reached; resets in 45s", "2026-11-27T10:01:45.000Z"],
		["quota exceeded\nRetry-After: 120", "2026-11-27T10:03:00.000Z"],
		["Retry-After: Fri, 27 Nov 2026 10:30:00 GMT", "2026-11-27T10:31:00.000Z"],
		["GoUsageLimitError: try again later", "2026-11-27T10:15:00.000Z"],
		["quota exceeded", "2026-11-27T10:15:00.000Z"],
		["quota exceeded; resets in 999999999999999999999h", "2026-11-27T10:15:00.000Z"],
		["quota exceeded\nRetry-After: 999999999999999999999", "2026-11-27T10:15:00.000Z"],
		["400 invalid request", undefined],
	];
	for (const [detail, expected] of cases) assert.equal(quotaResetAt(detail, now), expected, detail);
});

test("a provider quota failure records its cooldown in the event, state, and status, unlike a non-transient provider error", async () => {
	const f = fixture();
	f.add("t");
	f.script({
		stream: [
			{
				type: "message_end",
				message: {
					role: "assistant",
					stopReason: "error",
					errorMessage: "GoUsageLimitError: usage limit reached; resets in 5m",
				},
			},
			{ type: "agent_settled", aborted: false },
		],
	});
	f.run("launch", "t", "--model", "m");
	await f.runWrapper();
	const ended = f.events().at(-1);
	assert.equal(ended.reason, "provider");
	assert.match(ended.resumeAfter, /^2026-11-27T10:\d\d:\d\d\.000Z$/);
	const view = JSON.parse(f.raw("state").out).tasks[0];
	assert.deepEqual(
		{ reason: view.reason, detail: view.detail, resumeAfter: view.resumeAfter },
		{ reason: "provider", detail: ended.detail, resumeAfter: ended.resumeAfter },
	);
	assert.match(f.run("status").out, new RegExp(`provider retry: resume after ${ended.resumeAfter}`));
	const overloaded = fixture();
	overloaded.add("t");
	overloaded.script({ stream: PROVIDER_ERROR });
	overloaded.run("launch", "t", "--model", "m");
	await overloaded.runWrapper();
	assert.equal(overloaded.events().at(-1).resumeAfter, undefined);
	assert.equal(JSON.parse(overloaded.raw("state").out).tasks[0].resumeAfter, undefined);
});

test("quota cooldowns do not consume the two-failure cap and a new round clears the old cooldown", () => {
	const f = fixture();
	f.add("t");
	const quota = (run: number) => ({
		...ended({
			outcome: "failed",
			reason: "provider",
			detail: "quota exceeded",
			resumeAfter: "2026-11-27T12:00:00.000Z",
		}),
		run,
	});
	f.seed(
		...[
			{ ...start, checkout: f.repo },
			started,
			quota(1),
			{ type: "round", session: "t-2", launcher: LAUNCHER },
			{ ...started, run: 2 },
			quota(2),
		].map((event) => ({ task: "t", ...event })),
	);
	const view = JSON.parse(f.raw("state").out).tasks[0];
	assert.equal(view.waitsOnUser, false);
	assert.equal(view.resumeAfter, "2026-11-27T12:00:00.000Z");
	assert.equal(f.run("round", "t").code, 0);
	const next = JSON.parse(f.raw("state").out).tasks[0];
	assert.equal(next.run, 3);
	assert.equal(next.resumeAfter, undefined);
});

test("the Repoctl CLI suppresses Node's type-stripping and SQLite experimental warnings on stderr", () => {
	const g = gitRepo();
	const state = spawnSync(process.execPath, [SCRIPT, "state"], {
		cwd: g.repo,
		env: g.env,
		encoding: "utf8",
		timeout: 10_000,
	});
	assert.ifError(state.error);
	assert.equal(state.status, 0);
	assert.equal(state.stderr, "");
});

test("the repoctl skill and its edge cases document parallel read-only none runs, brief replacement, and help", () => {
	const skill = readFileSync(join(import.meta.dirname, "../packages/pi-repoctl/SKILL.md"), "utf8");
	const edges = readFileSync(join(import.meta.dirname, "../packages/pi-repoctl/docs/edge-cases.md"), "utf8");
	assert.match(edges, /read-only `none` tasks may run in the main checkout in parallel/i);
	assert.doesNotMatch(`${skill}${edges}`, /a `none` or `in-place` task runs there alone/);
	assert.match(skill, /`brief <task> --brief <file>`/);
	assert.match(skill, /`help <command>`/);
});
