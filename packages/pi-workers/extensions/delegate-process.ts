import { spawn } from "node:child_process";
import { writeSync } from "node:fs";

const GROUPS_KEY = Symbol.for("me-pi.delegate.groups");

function liveGroups(): Set<number> {
	const shared = globalThis as any;
	if (!shared[GROUPS_KEY]) {
		const groups = new Set<number>();
		shared[GROUPS_KEY] = groups;
		process.on("exit", () => {
			for (const failure of killLiveGroups()) writeSync(2, `delegate: ${failure}\n`);
		});
	}
	return shared[GROUPS_KEY];
}

export function killLiveGroups(): string[] {
	return [...liveGroups()].flatMap((pid) => killGroup(pid) ?? []);
}

function killGroup(pid: number): string | undefined {
	try {
		process.kill(-pid, "SIGKILL");
	} catch (err: any) {
		if (err?.code !== "ESRCH") return `SIGKILL to worker group ${pid} failed: ${err?.message ?? err}`;
	}
	return undefined;
}

export interface WorkerProcessOptions {
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	cwd: string;
	stdin: string;
	exitGraceMs: number;
	onRecord: (record: Record<string, any>) => void;
	onMalformed: (line: string) => void;
	onStderr: (chunk: string) => void;
	onKillFailure: (message: string) => void;
	onExit: (code: number | null, problem?: string) => void;
}

export interface WorkerProcess {
	pid: number | undefined;
	stop(): boolean;
}

export function startWorkerProcess(opts: WorkerProcessOptions): WorkerProcess {
	const proc = spawn(opts.command, opts.args, {
		cwd: opts.cwd,
		detached: true,
		stdio: ["pipe", "pipe", "pipe"],
		env: opts.env,
	});
	const pid = proc.pid;
	const groups = liveGroups();
	if (pid !== undefined) groups.add(pid);
	let finished = false;
	let stopped = false;
	let buffer = "";
	let exitTimer: NodeJS.Timeout | undefined;
	let stdinProblem: string | undefined;

	const stop = (): boolean => {
		if (finished || stopped || pid === undefined) return false;
		stopped = true;
		const failure = killGroup(pid);
		if (failure) opts.onKillFailure(failure);
		return true;
	};
	const processLine = (line: string) => {
		if (finished) return;
		let record: any;
		try {
			record = JSON.parse(line);
		} catch {
			return opts.onMalformed(line);
		}
		if (!record || typeof record !== "object" || Array.isArray(record)) return opts.onMalformed(line);
		opts.onRecord(record);
	};
	const finish = (code: number | null, problem?: string) => {
		if (finished) return;
		if (buffer.trim()) processLine(buffer);
		finished = true;
		clearTimeout(exitTimer);
		proc.stdout.destroy();
		proc.stderr.destroy();
		if (pid !== undefined) groups.delete(pid);
		opts.onExit(code, [stdinProblem, problem].filter(Boolean).join("; ") || undefined);
	};

	proc.stdout.setEncoding("utf8");
	proc.stderr.setEncoding("utf8");
	proc.stdout.on("data", (chunk: string) => {
		buffer += chunk;
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) if (line.trim()) processLine(line);
	});
	proc.stderr.on("data", (chunk: string) => {
		if (!finished) opts.onStderr(chunk);
	});
	proc.stdin.on("error", (err: NodeJS.ErrnoException) => {
		if (err.code !== "EPIPE") stdinProblem = `could not write the prompt to pi: ${err.message}`;
	});
	proc.stdin.end(opts.stdin);
	proc.on("exit", (code) => {
		if (pid !== undefined) killGroup(pid);
		exitTimer = setTimeout(() => finish(code, "worker exited but its output pipes stayed open"), opts.exitGraceMs);
	});
	proc.on("close", (code) => finish(code));
	proc.on("error", (err) => finish(null, `could not start pi: ${err.message}`));
	return { pid, stop };
}
