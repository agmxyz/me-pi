import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { ME_PI_REPOCTL_GUARD_CHECK } from "./guard-protocol.ts";
import { PS_ENV, PS_START } from "./process.ts";
import { runDirOf } from "./store.ts";
import type { Runner } from "./types.ts";

export const OUTPUT_LIMIT = 64 * 1024 * 1024;

export const REPOCTL_CLI = join(import.meta.dirname, "repoctl-cli.mjs");

const START_RECORDED = `
const { execFile, spawn, spawnSync } = require('node:child_process');
const { closeSync, fsyncSync, openSync, renameSync, writeSync } = require('node:fs');
const [command, args, record, launcher, psStart, psEnv, timeout] = JSON.parse(process.argv[1]);
const ps = args => { const out = spawnSync('ps', args, { env: { ...process.env, ...psEnv }, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL' }); return out.status === 0 ? out.stdout.trim() : ''; };
const fail = message => { console.error(message); process.exit(1); };
const gated = 'read go <&3 || exit 1; exec 3<&-; exec "$@"';
const child = spawn('sh', ['-c', gated, 'sh', command, ...args], { detached: true, stdio: ['ignore', 'inherit', 'inherit', 'pipe'] });
child.on('error', error => fail(error.message));
if (child.pid) {
  const gate = child.stdio[3];
  gate.on('error', () => {});
  const start = ps([...psStart, String(child.pid)]);
  if (!start) fail('the start time of process ' + child.pid + ' could not be read, so ' + command + ' was not started');
  const fd = openSync(record + '.tmp', 'w', 0o600);
  writeSync(fd, JSON.stringify({ pid: child.pid, start }));
  fsyncSync(fd);
  closeSync(fd);
  renameSync(record + '.tmp', record);
  const launching = ps(['-o', 'stat=', '-p', String(launcher)]);
  if (process.ppid !== launcher || !launching || launching.startsWith('Z')) fail('the launching process is gone, so ' + command + ' was not started');
  gate.end('go\\n');
}`;

const RECORDED = `${START_RECORDED}
child.on('exit', code => process.exit(code ?? 1));`;

const SUPERVISED = `${START_RECORDED}
let expired = false, ended = false, status = 1, checking = false, probe;
const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; } };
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
child.on('exit', code => { ended = true; status = code ?? 1; });`;

const ASK_FIRST = `
const { spawn } = require('node:child_process');
const [command, args, timeout, grace] = JSON.parse(process.argv[1]);
let expired = false;
const child = spawn(command, args, { stdio: ['inherit', 'pipe', 'pipe'] });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on('error', error => { clearTimeout(timer); console.error(error.message); process.exitCode = error.code === 'ENOENT' ? 127 : 1; });
const timer = setTimeout(() => {
  expired = true;
  console.error(command + ' was stopped: it did not finish within ' + timeout / 1000 + ' seconds');
  if (!child.kill('SIGTERM')) process.exit(124);
  setTimeout(() => { child.kill('SIGKILL'); process.exit(124); }, grace);
}, timeout);
child.on('exit', () => { if (expired) process.exit(124); });
child.on('close', code => { clearTimeout(timer); process.exitCode ??= code ?? 1; });`;

const STOP_GRACE = 2000;

const scriptArgs = (
	script: string,
	cmd: string,
	args: string[],
	{ record, timeout }: { record?: string; timeout?: number },
) => ["-e", script, JSON.stringify([cmd, args, record, process.pid, PS_START, PS_ENV, timeout])];

export const systemRunner: Runner = {
	classifyCommand(_command, branch) {
		const raw = process.env[ME_PI_REPOCTL_GUARD_CHECK];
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
			const child = spawn(process.execPath, [REPOCTL_CLI, "wrap", dir, task, String(run)], {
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
	now: () => new Date(),
	exec(cmd, args, options) {
		const env = options?.env && { ...process.env, ...options.env };
		if (options?.output !== undefined) {
			const fd = openSync(options.output, "a", 0o600);
			try {
				const result = spawnSync(process.execPath, scriptArgs(SUPERVISED, cmd, args, options), {
					cwd: options.cwd,
					env,
					stdio: ["ignore", fd, fd],
				});
				if (result.error) throw result.error;
				return { code: result.status ?? 1, stdout: "", stderr: "" };
			} finally {
				closeSync(fd);
			}
		}
		const askFirst = options?.askFirst && options.timeout !== undefined;
		const [file, argv] =
			options?.record !== undefined
				? [process.execPath, scriptArgs(RECORDED, cmd, args, { record: options.record })]
				: askFirst
					? [process.execPath, ["-e", ASK_FIRST, JSON.stringify([cmd, args, options.timeout, STOP_GRACE])]]
					: [cmd, args];
		const result = spawnSync(file, argv, {
			cwd: options?.cwd,
			env,
			encoding: "utf8",
			maxBuffer: OUTPUT_LIMIT,
			timeout: askFirst ? options.timeout! + 2 * STOP_GRACE : options?.timeout,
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
