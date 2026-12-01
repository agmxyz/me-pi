import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Sandbox } from "./sandbox.ts";

const execFile = promisify(execFileCb);
const HERE = dirname(new URL(import.meta.url).pathname);
const PI_LIVE = join(HERE, "..", ".agents", "skills", "pi-live-test", "pi-live.sh");

export const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex").slice(0, 16);

export function liveSnapshot(realHome: string): Record<string, string> {
	const agent = join(realHome, ".pi", "agent");
	const read = (f: string) => (existsSync(join(agent, f)) ? sha(readFileSync(join(agent, f))) : "absent");
	const link = (f: string) =>
		existsSync(join(agent, f)) && lstatSync(join(agent, f)).isSymbolicLink()
			? readlinkSync(join(agent, f))
			: "absent";
	return {
		"settings.json": read("settings.json"),
		"delegate.json": read("delegate.json"),
		"AGENTS.md": link("AGENTS.md"),
		skills: existsSync(join(agent, "skills")) ? readdirSync(join(agent, "skills")).sort().join(",") : "absent",
		"auth.json mtime": existsSync(join(agent, "auth.json"))
			? String(statSync(join(agent, "auth.json")).mtimeMs)
			: "absent",
	};
}

export const socketOf = (sandbox: Sandbox) => `/tmp/me-pi-eval-${sha(sandbox.root).slice(0, 12)}.sock`;

export const piLive = (sandbox: Sandbox, ...args: string[]) =>
	execFile("bash", [PI_LIVE, ...args], {
		env: { ...process.env, PI_LIVE_TMUX_SOCKET: socketOf(sandbox) },
		maxBuffer: 16 * 1024 * 1024,
	});

export async function panePid(sandbox: Sandbox, target: string): Promise<number> {
	const session = target.replace(/^tmux:/, "");
	const { stdout } = await execFile("tmux", ["-S", socketOf(sandbox), "display", "-p", "-t", session, "#{pane_pid}"]);
	const pid = Number(stdout.trim());
	if (!Number.isInteger(pid) || pid <= 0) throw new Error(`no pane pid for ${target}: ${stdout.trim()}`);
	return pid;
}

export async function processesWith(marker: string): Promise<number[]> {
	const pattern = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const byArgs = async () => {
		try {
			return (await execFile("pgrep", ["-f", pattern])).stdout.split("\n").filter(Boolean).map(Number);
		} catch (err) {
			if ((err as { code?: number }).code === 1) return [];
			throw err;
		}
	};
	const byCwd = async () => {
		const dir = realpathSync(marker);
		const { stdout } = await execFile("lsof", ["-a", "-d", "cwd", "-F", "pn"], { maxBuffer: 64 * 1024 * 1024 }).catch(
			(err: { code?: number; stdout?: string }) => {
				if (err.code === 1 && typeof err.stdout === "string") return { stdout: err.stdout };
				throw err;
			},
		);
		const pids: number[] = [];
		let pid = 0;
		for (const line of stdout.split("\n")) {
			if (line.startsWith("p")) pid = Number(line.slice(1));
			else if (line.startsWith("n") && inside(line.slice(1), dir)) pids.push(pid);
		}
		return pids;
	};
	const [args, cwd] = await Promise.all([byArgs(), existsSync(marker) ? byCwd() : []]);
	return [...new Set([...args, ...cwd])].filter((p) => p !== process.pid);
}

const inside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

export const code = (err: unknown) => (err as NodeJS.ErrnoException).code;
export const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		if (code(err) === "ESRCH") return false;
		if (code(err) === "EPERM") return true;
		throw err;
	}
};
const signal = (pids: number[], sig: NodeJS.Signals) => {
	for (const pid of pids)
		try {
			process.kill(pid, sig);
		} catch (err) {
			if (code(err) !== "ESRCH" && code(err) !== "EPERM") throw err;
		}
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function sweepProcesses(
	markers: string[],
	pids: number[] = [],
	{ graceMs = 20_000, termMs = 3_000, pollMs = 250 } = {},
): Promise<number> {
	const left = async () => [
		...new Set([...(await Promise.all(markers.map(processesWith))).flat(), ...pids.filter(alive)]),
	];
	const until = async (ms: number) => {
		const end = Date.now() + ms;
		let now = await left();
		while (now.length && Date.now() < end) {
			await sleep(pollMs);
			now = await left();
		}
		return now;
	};
	const stragglers = await until(graceMs);
	if (!stragglers.length) return 0;
	signal(stragglers, "SIGTERM");
	const stubborn = await until(termMs);
	signal(stubborn, "SIGKILL");
	const survivors = await until(termMs);
	if (survivors.length) throw new Error(`processes survived SIGKILL: ${survivors.join(", ")}`);
	return stragglers.length;
}

export function piCommand(pi: string, sandbox: Sandbox, extra: Record<string, string>, sessionDir: string): string[] {
	const env = Object.entries({ ...sandbox.env, ...extra }).map(([k, v]) => `${k}=${v}`);
	return ["env", "-i", ...env, pi, "--session-dir", sessionDir, "--approve"];
}
