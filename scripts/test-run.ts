import { type ChildProcess, spawn } from "node:child_process";
import { availableParallelism } from "node:os";

const perTestTimeoutMs = 60_000;
const runDeadlineMs = 10 * 60_000;
const killGraceMs = 10_000;

const files = process.argv.slice(2);
const running = new Set<ChildProcess>();
const failedFiles: string[] = [];
let deadlineHit = false;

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

async function worker(queue: string[]): Promise<void> {
	for (let file = queue.shift(); file !== undefined && !deadlineHit; file = queue.shift()) {
		await runFile(file);
	}
}

const deadline = setTimeout(() => {
	deadlineHit = true;
	console.error(`test run exceeded ${runDeadlineMs / 60_000} minutes; stopping it`);
	for (const child of running) child.kill("SIGTERM");
	setTimeout(() => {
		for (const child of running) child.kill("SIGKILL");
	}, killGraceMs).unref();
}, runDeadlineMs);

const queue = [...files];
const concurrency = Math.max(1, availableParallelism() - 1);
await Promise.all(Array.from({ length: concurrency }, () => worker(queue)));
clearTimeout(deadline);

console.log(`\n# ${files.length} test files, ${failedFiles.length} failed`);
for (const file of failedFiles) console.log(`# failed: ${file}`);
process.exitCode = failedFiles.length > 0 || deadlineHit || files.length === 0 ? 1 : 0;
