import { spawn } from "node:child_process";

const perTestTimeoutMs = 60_000;
const runDeadlineMs = 10 * 60_000;
const killGraceMs = 10_000;

const runner = spawn(
	process.execPath,
	["--test", `--test-timeout=${perTestTimeoutMs}`, "--test-force-exit", ...process.argv.slice(2)],
	{ stdio: "inherit" },
);

let deadlineHit = false;
const deadline = setTimeout(() => {
	deadlineHit = true;
	console.error(`test run exceeded ${runDeadlineMs / 60_000} minutes; stopping it`);
	runner.kill("SIGTERM");
	setTimeout(() => runner.kill("SIGKILL"), killGraceMs).unref();
}, runDeadlineMs);

runner.on("exit", (code) => {
	clearTimeout(deadline);
	process.exitCode = deadlineHit ? 1 : (code ?? 1);
});
