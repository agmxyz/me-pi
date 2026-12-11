import { type ChildProcess, spawn } from "node:child_process";
import { availableParallelism } from "node:os";

const perTestTimeoutMs = 60_000;
const runDeadlineMs = 10 * 60_000;
const killGraceMs = 10_000;

const files = process.argv.slice(2);
const queue = [...files];
const running = new Set<ChildProcess>();
const failedFiles: string[] = [];
let stopReason: string | undefined;

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
	try {
		process.kill(-(child.pid as number), signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

function stopAll(reason: string): void {
	if (stopReason !== undefined) return;
	stopReason = reason;
	console.error(`${reason}; stopping the test run`);
	for (const child of running) signalGroup(child, "SIGTERM");
	setTimeout(() => {
		for (const child of running) {
			signalGroup(child, "SIGKILL");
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
			{ stdio: ["ignore", "pipe", "pipe"], detached: true },
		);
		running.add(child);
		const output: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
		child.on("close", (code, signal) => {
			running.delete(child);
			process.stdout.write(`\n# ${file}\n`);
			process.stdout.write(Buffer.concat(output));
			if (code !== 0) failedFiles.push(signal ? `${file} (stopped by ${signal})` : file);
			resolve();
		});
	});
}

async function worker(): Promise<void> {
	while (stopReason === undefined && queue.length > 0) {
		await runFile(queue.shift() as string);
	}
}

const deadline = setTimeout(() => stopAll(`test run exceeded ${runDeadlineMs / 60_000} minutes`), runDeadlineMs);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stopAll(`received ${signal}`));

const concurrency = Math.max(1, availableParallelism() - 1);
await Promise.all(Array.from({ length: concurrency }, () => worker()));
clearTimeout(deadline);

console.log(`\n# ${files.length} test files, ${failedFiles.length} failed, ${queue.length} not run`);
for (const file of failedFiles) console.log(`# failed: ${file}`);
for (const file of queue) console.log(`# not run: ${file}`);
process.exitCode = failedFiles.length > 0 || stopReason !== undefined || files.length === 0 ? 1 : 0;
