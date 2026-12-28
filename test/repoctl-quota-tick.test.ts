import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { processStatus } from "../packages/pi-repoctl/process.ts";
import { systemRunner } from "../packages/pi-repoctl/runner.ts";
import { type Identity, PLAIN_BRANCH, PLAIN_COMMIT } from "../packages/pi-repoctl/types.ts";
import { lookPlain, plainPlaces } from "../packages/pi-repoctl/workspace.ts";
import { main as tickMain, tickWorkspace } from "../scripts/repoctl-quota-tick.ts";
import { TEST_HOME } from "./helpers/test-home.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPOCTL_CLI = join(REPO_ROOT, "packages/pi-repoctl/repoctl-cli.mjs");
const TICK_SCRIPT = join(REPO_ROOT, "scripts/repoctl-quota-tick.ts");

function launchedProcesses(stateDir: string): Identity[] {
	const eventsPath = join(stateDir, "events.jsonl");
	if (!existsSync(eventsPath)) return [];
	const events = readFileSync(eventsPath, "utf8")
		.split("\n")
		.slice(0, -1)
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line));
	const wrappers = new Map<string, Identity>();
	for (const event of events) {
		if (event.type === "wrapper-started" && typeof event.wrapper?.pid === "number")
			wrappers.set(`${event.wrapper.pid}:${event.wrapper.start}`, event.wrapper);
	}
	const processes = new Map<string, Identity>(wrappers);
	for (const event of events) {
		if (
			event.type === "run-started" &&
			typeof event.wrapper?.pid === "number" &&
			wrappers.has(`${event.wrapper.pid}:${event.wrapper.start}`) &&
			typeof event.pi?.pid === "number"
		)
			processes.set(`${event.pi.pid}:${event.pi.start}`, event.pi);
	}
	return [...processes.values()];
}

async function waitForRunsToExit(stateDir: string): Promise<void> {
	const processes = launchedProcesses(stateDir);
	const deadline = Date.now() + 30_000;
	for (;;) {
		const remaining = processes
			.map((process) => ({ pid: process.pid, status: processStatus(systemRunner, process) }))
			.filter(({ status }) => status !== "gone");
		if (remaining.length === 0) return;
		if (Date.now() >= deadline)
			throw new Error(
				`run processes not gone: ${remaining.map(({ pid, status }) => `${pid} is ${status}`).join(", ")}`,
			);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

function makeWorkspace(t: test.TestContext, kind: "git" | "plain") {
	const root = mkdtempSync(join(TEST_HOME, `quota-tick-${kind}-`));
	const workspaceDir = join(root, "workspace");
	const binDir = join(root, "bin");
	mkdirSync(workspaceDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	const workspace = realpathSync(workspaceDir);
	const fakePi = join(binDir, "pi");
	writeFileSync(
		fakePi,
		`${[
			"#!/usr/bin/env node",
			'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "REPORT:\\nResumed after quota cooldown." }] } }));',
			'console.log(JSON.stringify({ type: "agent_settled", aborted: false }));',
		].join("\n")}\n`,
	);
	chmodSync(fakePi, 0o755);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${binDir}:${process.env.PATH ?? ""}`,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	for (const key of Object.keys(env)) {
		if (key.startsWith("GIT_") && key !== "GIT_CONFIG_GLOBAL" && key !== "GIT_CONFIG_NOSYSTEM") delete env[key];
	}
	if (kind === "git") {
		assert.equal(spawnSync("git", ["init", "-q", "-b", "main", workspace], { env }).status, 0);
		assert.equal(spawnSync("git", ["config", "user.name", "Test"], { cwd: workspace, env }).status, 0);
		assert.equal(spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: workspace, env }).status, 0);
		writeFileSync(join(workspace, "README.md"), "hello\n");
		assert.equal(spawnSync("git", ["add", "README.md"], { cwd: workspace, env }).status, 0);
		assert.equal(spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: workspace, env }).status, 0);
	}
	const stateDir = kind === "git" ? join(`${workspace}.worktrees`, ".repoctl") : plainPlaces(workspace).dir;
	t.after(async () => {
		await waitForRunsToExit(stateDir);
		rmSync(root, { recursive: true });
	});
	const runRepoctl = (...args: string[]) =>
		spawnSync(process.execPath, [REPOCTL_CLI, ...args], { cwd: workspace, env, encoding: "utf8" });
	return { root, workspace, stateDir, env, runRepoctl };
}

function seedQuotaTask(
	ws: ReturnType<typeof makeWorkspace>,
	kind: "git" | "plain",
	options: { taskId?: string; resumeAfter: string; holdLiveLease?: boolean },
) {
	const taskId = options.taskId ?? "t1";
	const briefPath = join(ws.root, `${taskId}.md`);
	const landing = "none";
	writeFileSync(
		briefPath,
		`# Brief\n\nGoal: finish task.\n\nDone when: check passes.\n\nLanding: ${landing}\n\nScope: workspace\n`,
	);
	const claimed = ws.runRepoctl("--session", "seed", "claim", "--pid", String(process.pid));
	assert.equal(claimed.status, 0, claimed.stdout + claimed.stderr);
	const added = ws.runRepoctl(
		"--session",
		"seed",
		"--generation",
		"1",
		"add",
		taskId,
		"--brief",
		briefPath,
		"--landing",
		landing,
	);
	assert.equal(added.status, 0, added.stdout + added.stderr);
	const eventsPath = join(ws.stateDir, "events.jsonl");
	const head =
		kind === "git"
			? spawnSync("git", ["rev-parse", "HEAD"], { cwd: ws.workspace, env: ws.env, encoding: "utf8" }).stdout.trim()
			: PLAIN_COMMIT;
	const lookedPlain = kind === "plain" ? lookPlain(ws.workspace) : undefined;
	const checkout =
		kind === "git"
			? { branch: "main", commit: head, tree: "" }
			: typeof lookedPlain === "object" && lookedPlain
				? lookedPlain.at
				: { branch: PLAIN_BRANCH, commit: PLAIN_COMMIT, tree: "" };
	const baseEvents = [
		{
			type: "launch",
			task: taskId,
			workspace: kind,
			run: 1,
			checkout: ws.workspace,
			as: checkout,
			session: `${taskId}-1`,
			launcher: { pid: 999991, pgid: 999991, start: "Mon Jan  1 00:00:00 2024" },
			model: "test/model",
			at: "2026-12-08T00:00:00.000Z",
		},
		{
			type: "run-started",
			task: taskId,
			run: 1,
			wrapper: { pid: 999991, pgid: 999991, start: "Mon Jan  1 00:00:00 2024" },
			pi: { pid: 999992, pgid: 999991, start: "Mon Jan  1 00:00:00 2024" },
			at: "2026-12-08T00:00:01.000Z",
		},
		{
			type: "run-ended",
			task: taskId,
			run: 1,
			exit: 1,
			outcome: "failed",
			reason: "provider",
			detail: "quota exceeded",
			resumeAfter: options.resumeAfter,
			found: checkout,
			at: "2026-12-08T00:00:02.000Z",
		},
	];
	writeFileSync(
		eventsPath,
		`${readFileSync(eventsPath, "utf8") + baseEvents.map((e) => JSON.stringify(e)).join("\n")}\n`,
	);
	if (!options.holdLiveLease) {
		const released = ws.runRepoctl("--session", "seed", "--generation", "1", "release");
		assert.equal(released.status, 0, released.stdout + released.stderr);
	}
}

test("wakes due FAILED(provider) tasks in a Git repository and releases the Repoctl lease", (t) => {
	const ws = makeWorkspace(t, "git");
	seedQuotaTask(ws, "git", { resumeAfter: "2026-12-08T00:05:00.000Z" });

	const outcome = tickWorkspace(ws.workspace, { env: ws.env, now: () => Date.parse("2026-12-08T00:10:00.000Z") });
	assert.equal(outcome.status, "woke");
	assert.deepEqual(outcome.woke, ["t1"]);
	assert.deepEqual(outcome.errors, []);

	const state = JSON.parse(ws.runRepoctl("state").stdout);
	assert.equal(state.lease, undefined);
	assert.equal(state.tasks[0].run, 2);
	assert.equal(state.tasks[0].resumeAfter, undefined);
});

function rewriteEvents(ws: ReturnType<typeof makeWorkspace>, change: (event: any) => any[]) {
	const path = join(ws.stateDir, "events.jsonl");
	const events = readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	writeFileSync(
		path,
		`${events
			.flatMap(change)
			.map((event) => JSON.stringify(event))
			.join("\n")}\n`,
	);
}

test("wakes a task whose run failed after its question was answered, and brings that answer again", (t) => {
	const ws = makeWorkspace(t, "git");
	seedQuotaTask(ws, "git", { resumeAfter: "2026-12-08T00:05:00.000Z" });
	const gone = { pid: 999991, start: "Mon Jan  1 00:00:00 2024" };
	rewriteEvents(ws, (event) => {
		if (event.type !== "run-ended") return [event];
		const { task, found, at } = event;
		return [
			{ type: "run-ended", task, run: 1, exit: 0, outcome: "asked", found, at },
			{
				type: "answer",
				task,
				by: "repoctl",
				words: "use the old flag",
				question: "which flag?",
				source: { kind: "brief", ref: "Goal" },
				model: "test/model",
				session: "t1-1",
				launcher: gone,
				at,
			},
			{ type: "run-started", task, run: 2, wrapper: gone, pi: { ...gone, pid: 999992 }, at },
			{ ...event, run: 2 },
		];
	});

	const outcome = tickWorkspace(ws.workspace, { env: ws.env, now: () => Date.parse("2026-12-08T00:10:00.000Z") });
	assert.deepEqual(outcome, { workspace: ws.workspace, status: "woke", woke: ["t1"], errors: [] });
	assert.equal(JSON.parse(ws.runRepoctl("state").stdout).tasks[0].run, 3);
	assert.match(readFileSync(join(ws.stateDir, "tasks/t1/contract.md"), "utf8"), /use the old flag/);
});

test("leaves a due task whose last run was guarded, names it, and writes nothing", (t) => {
	const ws = makeWorkspace(t, "git");
	seedQuotaTask(ws, "git", { resumeAfter: "2026-12-08T00:05:00.000Z" });
	rewriteEvents(ws, (event) => {
		if (event.type !== "launch") return [event];
		return [
			{ type: "lease-guard", session: "seed", generation: 1, guard: "on", at: event.at },
			{ ...event, guard: "on" },
		];
	});
	const path = join(ws.stateDir, "events.jsonl");
	const before = readFileSync(path, "utf8");

	const now = () => Date.parse("2026-12-08T00:10:00.000Z");
	const outcome = tickWorkspace(ws.workspace, { env: ws.env, now });
	assert.deepEqual(outcome, { workspace: ws.workspace, status: "idle", woke: [], guarded: ["t1"], errors: [] });
	assert.equal(readFileSync(path, "utf8"), before);
	const cli = spawnSync(process.execPath, [TICK_SCRIPT, ws.workspace], { env: ws.env, encoding: "utf8" });
	assert.equal(cli.status, 0);
	assert.match(cli.stdout, /left t1: the last run was guarded, .*open \/repoctl and type \/guard on to resume/);
});

test("wakes the unguarded task and leaves the guarded one when both are due", () => {
	const task = { state: "FAILED(provider)", reason: "provider", resumeAfter: "2026-12-08T00:05:00.000Z" };
	const tasks = [
		{ ...task, id: "open" },
		{ ...task, id: "fenced", guarded: true },
	];
	const rounds: string[][] = [];
	const outcome = tickWorkspace("/workspace", {
		now: () => Date.parse("2026-12-08T00:10:00.000Z"),
		execRepoctl: (args) => {
			if (args[0] === "state") return { code: 0, stdout: JSON.stringify({ tasks }), stderr: "" };
			if (args.includes("round")) rounds.push(args.slice(args.indexOf("round")));
			return { code: 0, stdout: args.includes("claim") ? "session x holds generation 3" : "", stderr: "" };
		},
	});
	assert.deepEqual(rounds, [["round", "open"]]);
	assert.deepEqual([outcome.status, outcome.woke, outcome.guarded], ["woke", ["open"], ["fenced"]]);
});

test("skips a workspace with a live Repoctl lease without taking over", (t) => {
	const ws = makeWorkspace(t, "git");
	seedQuotaTask(ws, "git", { resumeAfter: "2026-12-08T00:05:00.000Z", holdLiveLease: true });
	const before = readFileSync(join(ws.stateDir, "events.jsonl"), "utf8");

	const outcome = tickWorkspace(ws.workspace, { env: ws.env, now: () => Date.parse("2026-12-08T00:10:00.000Z") });
	assert.equal(outcome.status, "skipped-live-lease");
	assert.deepEqual(outcome.woke, []);
	assert.deepEqual(outcome.errors, []);

	const after = readFileSync(join(ws.stateDir, "events.jsonl"), "utf8");
	assert.equal(after, before);
	const state = JSON.parse(ws.runRepoctl("state").stdout);
	assert.equal(state.lease.session, "seed");
	assert.equal(state.lease.generation, 1);
	assert.equal(state.tasks[0].state, "FAILED(provider)");
});

test("does not claim a lease and writes nothing when no quota task is due", (t) => {
	const futureWs = makeWorkspace(t, "git");
	seedQuotaTask(futureWs, "git", { resumeAfter: "2026-12-08T01:00:00.000Z" });
	const before = readFileSync(join(futureWs.stateDir, "events.jsonl"), "utf8");

	const futureOutcome = tickWorkspace(futureWs.workspace, {
		env: futureWs.env,
		now: () => Date.parse("2026-12-08T00:10:00.000Z"),
	});
	assert.equal(futureOutcome.status, "idle");
	assert.equal(readFileSync(join(futureWs.stateDir, "events.jsonl"), "utf8"), before);

	const emptyWs = makeWorkspace(t, "plain");
	const emptyOutcome = tickWorkspace(emptyWs.workspace, {
		env: emptyWs.env,
		now: () => Date.parse("2026-12-08T00:10:00.000Z"),
	});
	assert.equal(emptyOutcome.status, "idle");
	assert.equal(existsSync(emptyWs.stateDir), false);
});

test("always releases the Repoctl lease even when starting a round fails", (t) => {
	const ws = makeWorkspace(t, "git");
	seedQuotaTask(ws, "git", { resumeAfter: "2026-12-08T00:05:00.000Z" });
	const realRun = (args: string[], cwd: string) => {
		if (args.includes("round")) return { code: 1, stdout: "refused: injected round error\n", stderr: "" };
		const res = spawnSync(process.execPath, [REPOCTL_CLI, ...args], { cwd, env: ws.env, encoding: "utf8" });
		return { code: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
	};

	const outcome = tickWorkspace(ws.workspace, {
		env: ws.env,
		now: () => Date.parse("2026-12-08T00:10:00.000Z"),
		execRepoctl: realRun,
	});
	assert.equal(outcome.status, "error");
	assert.equal(outcome.errors.length, 1);
	assert.match(outcome.errors[0], /injected round error/);
	const state = JSON.parse(ws.runRepoctl("state").stdout);
	assert.equal(state.lease, undefined);
});

test("CLI accepts multiple workspaces (Git and plain) and exits 0 when inspected cleanly", (t) => {
	const gitWs = makeWorkspace(t, "git");
	const plainWs = makeWorkspace(t, "plain");
	seedQuotaTask(gitWs, "git", { resumeAfter: "2020-01-01T00:00:00.000Z" });
	seedQuotaTask(plainWs, "plain", { resumeAfter: "2020-01-01T00:00:00.000Z" });

	const cli = spawnSync(process.execPath, [TICK_SCRIPT, gitWs.workspace, plainWs.workspace], {
		env: gitWs.env,
		encoding: "utf8",
	});
	assert.equal(cli.status, 0, cli.stdout + cli.stderr);
	assert.equal(JSON.parse(gitWs.runRepoctl("state").stdout).lease, undefined);
	assert.equal(JSON.parse(gitWs.runRepoctl("state").stdout).tasks[0].run, 2);
	assert.equal(JSON.parse(plainWs.runRepoctl("state").stdout).lease, undefined);
	assert.equal(JSON.parse(plainWs.runRepoctl("state").stdout).tasks[0].run, 2);
	assert.equal(JSON.parse(plainWs.runRepoctl("state").stdout).tasks[0].resumeAfter, undefined);

	const emptyCode = tickMain([], { env: gitWs.env });
	assert.equal(emptyCode, 2);
});

test("reports release failure after idle reconcile and reports partial wakes distinctly", (t) => {
	const ws = makeWorkspace(t, "git");
	seedQuotaTask(ws, "git", { resumeAfter: "2026-12-08T00:05:00.000Z" });
	let stateCalls = 0;
	const releaseFailExec = (args: string[], cwd: string) => {
		if (args[0] === "state") {
			stateCalls++;
			if (stateCalls === 2) return { code: 0, stdout: JSON.stringify({ tasks: [] }), stderr: "" };
		}
		if (args.includes("release")) return { code: 1, stdout: "", stderr: "release refused" };
		const res = spawnSync(process.execPath, [REPOCTL_CLI, ...args], { cwd, env: ws.env, encoding: "utf8" });
		return { code: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
	};
	const releaseFail = tickWorkspace(ws.workspace, {
		env: ws.env,
		now: () => Date.parse("2026-12-08T00:10:00.000Z"),
		execRepoctl: releaseFailExec,
	});
	assert.equal(releaseFail.status, "error");
	assert.match(releaseFail.errors.join("; "), /release failed: release refused/);

	const partialWs = makeWorkspace(t, "git");
	seedQuotaTask(partialWs, "git", { taskId: "t1", resumeAfter: "2026-12-08T00:05:00.000Z" });
	const partialExec = (args: string[], cwd: string) => {
		if (args.includes("release")) return { code: 1, stdout: "", stderr: "release refused" };
		const res = spawnSync(process.execPath, [REPOCTL_CLI, ...args], { cwd, env: partialWs.env, encoding: "utf8" });
		return { code: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
	};
	const partial = tickWorkspace(partialWs.workspace, {
		env: partialWs.env,
		now: () => Date.parse("2026-12-08T00:10:00.000Z"),
		execRepoctl: partialExec,
	});
	assert.equal(partial.status, "partial");
	assert.deepEqual(partial.woke, ["t1"]);
	assert.match(partial.errors.join("; "), /release failed: release refused/);
});
