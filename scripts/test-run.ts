import { type ChildProcess, spawn } from "node:child_process";
import { availableParallelism } from "node:os";

function boundFromEnv(name: string, fallbackMs: number): number {
	const value = process.env[name];
	if (value === undefined) return fallbackMs;
	const ms = Number(value);
	if (!Number.isInteger(ms) || ms <= 0) throw new Error(`${name} must be a positive integer of milliseconds`);
	return ms;
}

const perTestTimeoutMs = boundFromEnv("TEST_RUN_TEST_TIMEOUT_MS", 60_000);
const runDeadlineMs = boundFromEnv("TEST_RUN_DEADLINE_MS", 10 * 60_000);
const killGraceMs = boundFromEnv("TEST_RUN_KILL_GRACE_MS", 10_000);

const files = process.argv.slice(2);
const queue = [...files];
const running = new Set<ChildProcess>();
const failedFiles: string[] = [];
let stopReason: string | undefined;

function signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid === undefined) return;
	try {
		process.kill(child.pid, signal);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ESRCH" && code !== "EPERM") throw error;
	}
}

function stopAll(reason: string): void {
	if (stopReason !== undefined) return;
	stopReason = reason;
	console.error(`${reason}; stopping the test run`);
	for (const child of running) signalChild(child, "SIGTERM");
	setTimeout(() => {
		for (const child of running) {
			signalChild(child, "SIGKILL");
			child.stdout?.destroy();
			child.stderr?.destroy();
		}
	}, killGraceMs).unref();
}

function runFile(file: string): Promise<void> {
	return new Promise((resolve) => {
		const child = spawn(
			process.execPath,
			[
				"--test",
				"--experimental-test-isolation=none",
				`--test-timeout=${perTestTimeoutMs}`,
				"--test-force-exit",
				"--test-reporter=spec",
				file,
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		running.add(child);
		const output: Buffer[] = [];
		let settled = false;
		const settle = (failure: string | undefined) => {
			if (settled) return;
			settled = true;
			running.delete(child);
			process.stdout.write(`\n# ${file}\n`);
			process.stdout.write(Buffer.concat(output));
			if (failure !== undefined) failedFiles.push(failure);
			resolve();
		};
		child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
		child.on("error", (error) => settle(`${file} (could not run: ${error.message})`));
		child.on("close", (code, signal) => {
			if (signal) settle(`${file} (stopped by ${signal})`);
			else settle(code === 0 ? undefined : file);
		});
	});
}

async function worker(): Promise<void> {
	while (stopReason === undefined && queue.length > 0) {
		await runFile(queue.shift() as string);
	}
}

const deadline = setTimeout(() => stopAll(`test run exceeded ${runDeadlineMs} ms`), runDeadlineMs);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => stopAll(`received ${signal}`));

const concurrency = Math.max(1, availableParallelism() - 1);
await Promise.all(Array.from({ length: concurrency }, () => worker()));
clearTimeout(deadline);

console.log(`\n# ${files.length} test files, ${failedFiles.length} failed, ${queue.length} not run`);
for (const file of failedFiles) console.log(`# failed: ${file}`);
for (const file of queue) console.log(`# not run: ${file}`);
process.exitCode = failedFiles.length > 0 || stopReason !== undefined || files.length === 0 ? 1 : 0;
