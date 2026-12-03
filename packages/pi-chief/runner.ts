import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { ME_PI_CHIEF_GUARD_CHECK } from "./guard-protocol.ts";
import { runDirOf } from "./store.ts";
import type { Runner } from "./types.ts";

export const CHIEF_CLI = join(import.meta.dirname, "chief-cli.mjs");

export const systemRunner: Runner = {
	classifyCommand(_command, branch) {
		const raw = process.env[ME_PI_CHIEF_GUARD_CHECK];
		if (!raw) return;
		try {
			const check: unknown = JSON.parse(raw);
			if (
				check &&
				typeof check === "object" &&
				"branch" in check &&
				check.branch === branch &&
				"risk" in check &&
				typeof check.risk === "string" &&
				check.risk
			)
				return check.risk;
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
		}
	},
	startWrapper(dir, task, run, checkout) {
		const log = openSync(join(runDirOf(dir, task, run), "wrapper.log"), "a", 0o600);
		try {
			const child = spawn(process.execPath, [CHIEF_CLI, "wrap", dir, task, String(run)], {
				cwd: checkout,
				detached: true,
				stdio: ["ignore", log, log],
			});
			child.on("error", () => {});
			if (!child.pid) {
				const spawnError = spawnSync(process.execPath, ["--version"], { cwd: checkout, stdio: "ignore" }).error;
				const cause = spawnError ? `: ${spawnError.message}` : "";
				throw new Error(`could not start the run wrapper${cause}`);
			}
			child.unref();
			return child.pid;
		} finally {
			closeSync(log);
		}
	},
	groupExists(pgid) {
		try {
			process.kill(-pgid, 0);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
			throw error;
		}
	},
	kill(pid, signal) {
		try {
			process.kill(pid, signal);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	},
	sleep(ms) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
	},
	hasTerminal: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
	openSession(session, checkout) {
		const pi = spawnSync("pi", ["--session", session], { cwd: checkout, stdio: "inherit" });
		if (pi.error) throw new Error(`pi could not be started in ${checkout}: ${pi.error.message}`);
		return pi.status ?? 128 + constants.signals[pi.signal!];
	},
	now: () => new Date(),
	exec(cmd, args, options) {
		const env = options?.env && { ...process.env, ...options.env };
		if (options?.output !== undefined) {
			const fd = openSync(options.output, "a", 0o600);
			try {
				const supervisor = `
const { spawn, execFile } = require('node:child_process');
const [command, args, timeout] = JSON.parse(process.argv[1]);
const child = spawn(command, args, { detached: true, stdio: ['ignore', 1, 2] });
let expired = false, ended = false, status = 1, checking = false, probe;
const kill = () => { if (!child.pid) return; try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; } };
const finish = code => { clearTimeout(timer); clearInterval(poll); probe?.kill('SIGKILL'); process.exit(code); };
const timer = setTimeout(() => { expired = true; kill(); setTimeout(() => finish(124), 2000); }, timeout);
const poll = setInterval(() => {
  if (!ended || checking) return;
  checking = true;
  probe = execFile('ps', ['-A', '-o', 'pgid=', '-o', 'stat='], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' }, (error, rows) => {
    checking = false;
    if (error) { console.error(error.message); kill(); finish(expired ? 124 : 1); return; }
    const live = rows.split('\\n').some(row => { const [group, state] = row.trim().split(/\\s+/); return Number(group) === child.pid && state && !state.startsWith('Z'); });
    if (!live) finish(expired ? 124 : status);
  });
}, 25);
child.on('error', error => { console.error(error.message); ended = true; });
child.on('close', code => { ended = true; status = code ?? 1; });`;
				const result = spawnSync(
					process.execPath,
					["-e", supervisor, JSON.stringify([cmd, args, options.timeout])],
					{
						cwd: options.cwd,
						env,
						stdio: ["ignore", fd, fd],
					},
				);
				if (result.error) throw result.error;
				return { code: result.status ?? 1, stdout: "", stderr: "" };
			} finally {
				closeSync(fd);
			}
		}
		const result = spawnSync(cmd, args, {
			cwd: options?.cwd,
			env,
			encoding: "utf8",
			timeout: options?.timeout,
			killSignal: "SIGKILL",
		});
		if (result.error) {
			const errorCode = (result.error as NodeJS.ErrnoException).code;
			return {
				code: errorCode === "ENOENT" ? 127 : errorCode === "ETIMEDOUT" ? 124 : 1,
				stdout: "",
				stderr: result.error.message,
			};
		}
		return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
	},
};
