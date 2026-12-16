import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { main, repoctlFacade } from "../packages/pi-repoctl/cli.ts";
import { routeTyped } from "../packages/pi-repoctl/extensions/repoctl-commands.ts";
import type { Guard } from "../packages/pi-repoctl/extensions/repoctl-guard.ts";
import type { Held, RepoctlSession } from "../packages/pi-repoctl/extensions/repoctl-lease.ts";
import {
	completePrRun,
	fixture,
	LAUNCHER,
	readyToMerge,
	remoteRepo,
	reported,
	start,
	userCommand,
} from "./repoctl-test-helpers.ts";

const KEPT = ["report.md", "stderr.log", "checkout.json", "exit"];

function droppedWithRuns() {
	const r = remoteRepo();
	assert.equal(r.run("add", "t", "--landing", "branch", "--brief", r.brief).code, 0);
	assert.equal(r.run("launch", "t", "--model", "m").code, 0);
	completePrRun(r, 1, "DONE");
	const task = join(r.state, "tasks", "t");
	const run = (n: number) => join(task, "runs", String(n));
	return { ...r, task, run };
}

test(
	"automatic cleanup deletes the task's run streams and keeps its report, contract, stderr and events",
	{
		timeout: 10_000,
	},
	() => {
		const r = droppedWithRuns();
		mkdirSync(r.run(2), { recursive: true });
		writeFileSync(join(r.run(2), "stream.jsonl"), "{}\n");
		assert.equal(existsSync(join(r.task, "contract.md")), true);
		const contract = readFileSync(join(r.task, "contract.md"), "utf8");
		const events = readFileSync(join(r.state, "events.jsonl"), "utf8");
		assert.equal(userCommand(r, "drop", "t").code, 0);
		assert.match(readFileSync(join(r.state, "events.jsonl"), "utf8"), /"type":"auto-cleaned"/);
		assert.equal(existsSync(join(r.run(1), "stream.jsonl")), false);
		assert.equal(existsSync(join(r.run(2), "stream.jsonl")), false);
		for (const name of KEPT) assert.equal(existsSync(join(r.run(1), name)), true, name);
		assert.equal(readFileSync(join(r.task, "contract.md"), "utf8"), contract);
		assert.ok(readFileSync(join(r.state, "events.jsonl"), "utf8").startsWith(events));
	},
);

test("automatic cleanup that is refused leaves the run streams", { timeout: 10_000 }, () => {
	const r = droppedWithRuns();
	writeFileSync(join(`${r.repo}.worktrees`, "t", "notes.txt"), "work\n");
	assert.equal(userCommand(r, "drop", "t").code, 0);
	assert.doesNotMatch(readFileSync(join(r.state, "events.jsonl"), "utf8"), /"type":"auto-cleaned"/);
	assert.equal(existsSync(join(r.run(1), "stream.jsonl")), true);
});

function stream(f: ReturnType<typeof fixture>, task: string, run: number, body: string) {
	const dir = join(f.state, "tasks", task, "runs", String(run));
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "stream.jsonl"), body);
	writeFileSync(join(dir, "report.md"), "DONE\n");
	writeFileSync(join(dir, "stderr.log"), "");
	return join(dir, "stream.jsonl");
}

function finishedAndActive() {
	const f = fixture();
	const added = (task: string, landing = "none") => ({
		task,
		type: "task-added",
		landing,
		...(landing === "pr" && { base: "main", head: task, issues: [] }),
	});
	const reach = (task: string, events: object[], landing = "none") => [
		added(task, landing),
		...events.map((e) => ({ task, ...e })),
	];
	f.seed(
		...reach("acc", [...reported, { type: "accept", found: { branch: "main", commit: "c0", tree: "" } }]),
		...reach("drp", [{ type: "drop" }]),
		...reach(
			"mrg",
			[
				{ ...start, session: "mrg-1", checkout: "/repo/mrg" },
				{ type: "worktree-created", run: 1 },
				...reported.slice(1),
				{ type: "gate", gate: { pr: 42, head: "c0", review: "ok", facts: [], mergeFacts: [] } },
				{ type: "merge-intent", intent: { id: "i", pr: 42, head: "c0", method: "merge" } },
				{ type: "merged", intentId: "i", mergeCommit: "c9" },
			],
			"pr",
		),
		...reach("rep", reported),
		...reach("liv", [
			{
				type: "launch",
				run: 1,
				session: "liv-1",
				model: "m",
				checkout: "/repo",
				as: { branch: "main", commit: "c0", tree: "" },
				launcher: LAUNCHER,
			},
		]),
		added("que"),
	);
	const streams = {
		acc: [stream(f, "acc", 1, "a".repeat(100)), stream(f, "acc", 2, "b".repeat(50))],
		drp: [stream(f, "drp", 1, "c".repeat(7))],
		mrg: [stream(f, "mrg", 1, "g".repeat(9))],
		rep: [stream(f, "rep", 1, "d")],
		liv: [stream(f, "liv", 1, "e")],
		que: [stream(f, "que", 1, "f")],
	};
	return { ...f, streams };
}

test("gc deletes run streams only of finished tasks and reports what it reclaimed", { timeout: 10_000 }, () => {
	const f = finishedAndActive();
	const before = f.log();
	assert.deepEqual(f.runAsUser("gc"), {
		code: 0,
		out: "gc: removed 4 stream.jsonl files, reclaiming 166 bytes, from 3 finished tasks, pruned no stale origin refs",
	});
	for (const path of [...f.streams.acc, ...f.streams.drp, ...f.streams.mrg])
		assert.equal(existsSync(path), false, path);
	for (const path of [...f.streams.rep, ...f.streams.liv, ...f.streams.que])
		assert.equal(existsSync(path), true, path);
	for (const task of ["acc", "drp", "mrg"])
		for (const name of ["report.md", "stderr.log"])
			assert.equal(existsSync(join(f.state, "tasks", task, "runs", "1", name)), true, `${task} ${name}`);
	assert.equal(f.log(), before, "gc records no event");
	assert.deepEqual(f.runAsUser("gc"), {
		code: 0,
		out: "gc: removed 0 stream.jsonl files, reclaiming 0 bytes, from 3 finished tasks, pruned no stale origin refs",
	});
});

test("gc prunes stale origin refs and reports them with the reclaimed streams", { timeout: 10_000 }, () => {
	const r = remoteRepo();
	r.gitIn(r.repo, "update-ref", "refs/remotes/origin/stale", r.gitIn(r.repo, "rev-parse", "HEAD"));
	assert.deepEqual(userCommand(r, "gc"), {
		code: 0,
		out: "gc: removed 0 stream.jsonl files, reclaiming 0 bytes, from 0 finished tasks, pruned 1 stale origin ref: origin/stale",
	});
	assert.notEqual(
		r.runner.exec("git", ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/stale"], { cwd: r.repo }).code,
		0,
	);
});

for (const failure of ["offline", "prune error"] as const) {
	test(`gc does not fail when pruning is ${failure}`, { timeout: 10_000 }, () => {
		const r = remoteRepo();
		const stale = r.gitIn(r.repo, "rev-parse", "HEAD");
		r.gitIn(r.repo, "update-ref", "refs/remotes/origin/stale", stale);
		if (failure === "offline") {
			r.gitIn(r.repo, "remote", "set-url", "origin", join(r.dir, "missing-origin.git"));
		} else {
			const exec = r.runner.exec;
			r.runner.exec = (cmd, args, opts) =>
				cmd === "git" && args[0] === "remote" && args[1] === "prune"
					? { code: 1, stdout: "", stderr: "prune failed" }
					: exec(cmd, args, opts);
		}
		const gc = userCommand(r, "gc");
		assert.equal(gc.code, 0, gc.out);
		assert.match(
			gc.out,
			/^gc: removed 0 stream\.jsonl files, reclaiming 0 bytes, from 0 finished tasks, could not prune stale origin refs: /,
		);
		if (failure === "prune error") assert.match(gc.out, /prune failed$/);
		assert.equal(
			r.runner
				.exec("git", ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/stale"], { cwd: r.repo })
				.stdout.trim(),
			stale,
		);
	});
}

test("gc is the user's: the repoctl and its tool are refused and nothing is deleted", { timeout: 10_000 }, () => {
	const f = finishedAndActive();
	assert.deepEqual(f.run("gc"), {
		code: 1,
		out: "refused: pruning run streams is taken only from the user's own command or dialog; the user types `/repoctl gc`",
	});
	assert.deepEqual(f.runAsUser("gc", "acc"), {
		code: 1,
		out: "refused: gc takes nothing; usage: cli.ts --session <id> --generation <n> gc",
	});
	assert.deepEqual(repoctlFacade(["gc"]), { code: 1, out: "refused: gc is the user's: the user types `/repoctl gc`" });
	for (const path of f.streams.acc) assert.equal(existsSync(path), true, path);
});

function typedSession(answer: { code: number; out: string }) {
	const calls: { argv: string[]; caller?: string }[] = [];
	const sent: string[] = [];
	const notes: { text: string; type: string }[] = [];
	const held = { session: "s", generation: 1, places: { repo: "/repo" } } as unknown as Held;
	const session = {
		pi: { sendMessage: (message: { content: string }) => sent.push(message.content) },
		call: (argv: string[], _cwd: string, caller?: string) => {
			calls.push({ argv, caller });
			return answer;
		},
		held,
		dialogOpen: false,
		drifted: () => [],
	} as unknown as RepoctlSession;
	const ctx = { ui: { notify: (text: string, type: string) => notes.push({ text, type }) } } as never;
	const guard: Guard = { now: () => undefined, record: () => undefined };
	const type = (args: string) => routeTyped(session, guard, args, ctx);
	return { calls, sent, notes, type };
}

test("typed /repoctl gc runs gc as the user and shows its result", { timeout: 10_000 }, async () => {
	const out = "gc: removed 1 stream.jsonl file, reclaiming 9 bytes, from 1 finished task";
	const s = typedSession({ code: 0, out });
	await s.type("gc");
	assert.deepEqual(s.calls, [{ argv: ["--session", "s", "--generation", "1", "gc"], caller: "user" }]);
	assert.deepEqual(s.sent, [`The user typed \`/repoctl gc\`: ${out}`]);
	await s.type("gc extra");
	assert.equal(s.calls.length, 1);
	assert.match(s.notes.at(-1)!.text, /^usage: .*\| gc \|/);
});

test("automatic cleanup of a merged pr task prunes its run streams", { timeout: 10_000 }, () => {
	const r = readyToMerge();
	const run = join(r.state, "tasks", "t", "runs", "1");
	assert.equal(existsSync(join(run, "stream.jsonl")), true);
	r.forge.mergePullRequest = () => {
		r.gitIn(r.repo, "switch", "-c", "spec", "origin/spec");
		r.gitIn(r.repo, "merge", "--squash", r.head);
		r.gitIn(r.repo, "commit", "-q", "--allow-empty", "-m", "squash result");
		r.pr.state = "MERGED";
		r.pr.mergeCommit = r.gitIn(r.repo, "rev-parse", "HEAD");
	};
	assert.equal(r.run("merge", "t").code, 0);
	assert.match(readFileSync(join(r.state, "events.jsonl"), "utf8"), /"type":"auto-cleaned"/);
	assert.equal(existsSync(join(run, "stream.jsonl")), false);
	for (const name of ["report.md", "stderr.log"]) assert.equal(existsSync(join(run, name)), true, name);
});

test(
	"gc follows no symlink out of a task's runs and skips a runs path that is not a directory",
	{
		timeout: 10_000,
	},
	() => {
		const f = finishedAndActive();
		const outside = (name: string) => {
			const dir = join(f.state, "..", name);
			mkdirSync(join(dir, "1"), { recursive: true });
			writeFileSync(join(dir, "stream.jsonl"), "kept");
			writeFileSync(join(dir, "1", "stream.jsonl"), "kept");
			return dir;
		};
		symlinkSync(outside("outside-run"), join(f.state, "tasks", "acc", "runs", "9"));
		const drpRuns = join(f.state, "tasks", "drp", "runs");
		rmSync(drpRuns, { recursive: true });
		writeFileSync(drpRuns, "runs is a file");
		const mrgRuns = join(f.state, "tasks", "mrg", "runs");
		rmSync(mrgRuns, { recursive: true });
		symlinkSync(outside("outside-runs"), mrgRuns);
		assert.deepEqual(f.runAsUser("gc"), {
			code: 0,
			out: "gc: removed 2 stream.jsonl files, reclaiming 150 bytes, from 3 finished tasks, pruned no stale origin refs",
		});
		for (const name of ["outside-run", "outside-runs"])
			for (const path of ["stream.jsonl", "1/stream.jsonl"])
				assert.equal(readFileSync(join(f.state, "..", name, path), "utf8"), "kept", `${name}/${path}`);
		assert.equal(readFileSync(drpRuns, "utf8"), "runs is a file");
	},
);

test("gc from a repoctl whose generation was taken over is refused and deletes nothing", { timeout: 10_000 }, () => {
	const f = finishedAndActive();
	assert.equal(f.run("status").code, 0);
	const takeover = main(["--session", "b", "claim", "--pid", "3", "--takeover", "1"], f.runner, f.repo, "user");
	assert.equal(takeover.code, 0, takeover.out);
	const stale = f.runAsUser("gc");
	assert.equal(stale.code, 1, stale.out);
	assert.match(stale.out, /^refused: .*does not hold the repoctl lease/);
	for (const path of [...f.streams.acc, ...f.streams.drp, ...f.streams.mrg])
		assert.equal(existsSync(path), true, path);
});
