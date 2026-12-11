import "./helpers/test-home.ts";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const runner = join(import.meta.dirname, "..", "scripts", "test-run.ts");
const fixture = (name: string) => join(import.meta.dirname, "fixtures", "test-run", `${name}.test.ts`);

type Run = { child: ChildProcess; done: Promise<{ code: number | null; output: string }> };

type RunOptions = { testTimeoutMs?: number; deadlineMs?: number; pidFile?: string; detached?: boolean };

function startRun(files: string[], options: RunOptions = {}): Run {
	const child = spawn(process.execPath, [runner, ...files], {
		detached: options.detached ?? false,
		env: {
			...process.env,
			TEST_RUN_TEST_TIMEOUT_MS: String(options.testTimeoutMs ?? 1000),
			TEST_RUN_DEADLINE_MS: String(options.deadlineMs ?? 120_000),
			TEST_RUN_KILL_GRACE_MS: "500",
			TEST_RUN_PID_FILE: options.pidFile ?? "",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		output += chunk;
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		output += chunk;
	});
	const done = new Promise<{ code: number | null; output: string }>((resolve) => {
		child.on("close", (code) => resolve({ code, output }));
	});
	return { child, done };
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

async function waitForPid(pidFile: string): Promise<number> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (existsSync(pidFile)) {
			const text = readFileSync(pidFile, "utf8");
			if (text !== "") return Number(text);
		}
		await sleep(50);
	}
	throw new Error(`no pid in ${pidFile}`);
}

async function waitUntilGone(pid: number): Promise<boolean> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (!isAlive(pid)) return true;
		await sleep(50);
	}
	return false;
}

test("a test that never settles fails at the per-test timeout and is named", { timeout: 30_000 }, async () => {
	const { code, output } = await startRun([fixture("never-settles"), fixture("passes")]).done;
	assert.equal(code, 1);
	assert.match(output, /awaits a promise that never settles/);
	assert.match(output, /test timed out after 1000ms/);
	assert.match(output, /# 2 test files, 1 failed, 0 not run/);
	assert.ok(output.includes(`# failed: ${fixture("never-settles")}\n`));
});

test(
	"a test that blocks the event loop is stopped by the run deadline and fails the run",
	{ timeout: 30_000 },
	async () => {
		const started = Date.now();
		const { code, output } = await startRun([fixture("blocks-event-loop")], { deadlineMs: 5000 }).done;
		assert.equal(code, 1);
		assert.ok(Date.now() - started < 15_000);
		assert.match(output, /test run exceeded 5000 ms; stopping the test run/);
		assert.match(output, new RegExp(`# failed: ${fixture("blocks-event-loop")} \\(stopped by SIG(TERM|KILL)\\)`));
	},
);

test("a test file whose process is killed by a signal counts as failed", { timeout: 30_000 }, async () => {
	const { code, output } = await startRun([fixture("killed-by-signal")]).done;
	assert.equal(code, 1);
	assert.ok(output.includes(`# failed: ${fixture("killed-by-signal")} (stopped by SIGKILL)`));
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
	test(
		`${signal} to the runner stops the run with exit 1 and leaves no test process`,
		{ timeout: 30_000 },
		async () => {
			const pidFile = join(mkdtempSync(join(tmpdir(), "test-run-")), "pid");
			const run = startRun([fixture("waits")], { pidFile, testTimeoutMs: 120_000 });
			const testPid = await waitForPid(pidFile);
			const signalled = Date.now();
			run.child.kill(signal);
			const { code, output } = await run.done;
			assert.ok(Date.now() - signalled < 10_000);
			assert.equal(code, 1);
			assert.match(output, new RegExp(`received ${signal}; stopping the test run`));
			assert.ok(output.includes(`# failed: ${fixture("waits")}`));
			assert.equal(isAlive(testPid), false);
		},
	);
}

test("killing the runner's process group also kills its test processes", { timeout: 30_000 }, async () => {
	const pidFile = join(mkdtempSync(join(tmpdir(), "test-run-")), "pid");
	const run = startRun([fixture("waits")], { pidFile, testTimeoutMs: 120_000, detached: true });
	const testPid = await waitForPid(pidFile);
	process.kill(-(run.child.pid as number), "SIGKILL");
	await run.done;
	assert.ok(await waitUntilGone(testPid));
});
