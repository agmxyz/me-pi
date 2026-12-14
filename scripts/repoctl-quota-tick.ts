#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPOCTL_CLI = fileURLToPath(new URL("../packages/pi-repoctl/repoctl-cli.mjs", import.meta.url));
const DEFAULT_WAKE_NOTE = "Quota cooldown elapsed; resume from the last checkpoint.\n";

interface StateLease {
	session: string;
	generation: number;
	pid: number;
	process: "live" | "gone" | "unclear";
}

interface StateTask {
	id: string;
	state: string;
	reason?: string;
	resumeAfter?: string;
}

interface StateSnapshot {
	lease?: StateLease;
	tasks: StateTask[];
}

export interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface TickOptions {
	repoctlCli?: string;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	wakeNote?: string;
	execRepoctl?: (args: string[], cwd: string) => ExecResult;
}

export interface WorkspaceTickOutcome {
	workspace: string;
	status: "idle" | "skipped-live-lease" | "skipped-unclear-lease" | "woke" | "partial" | "error";
	woke: string[];
	errors: string[];
}

function defaultExecRepoctl(repoctlCli: string, env: NodeJS.ProcessEnv) {
	return (args: string[], cwd: string): ExecResult => {
		const res = spawnSync(process.execPath, [repoctlCli, ...args], {
			cwd,
			env,
			encoding: "utf8",
		});
		if (res.error) return { code: 2, stdout: "", stderr: res.error.message };
		return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
	};
}

function combinedOutput(res: ExecResult): string {
	return `${res.stdout}${res.stderr}`.trim();
}

function failureMessage(res: ExecResult): string {
	return combinedOutput(res) || `exit ${res.code}`;
}

function isDueQuotaTask(task: StateTask, nowMs: number): boolean {
	if (task.state !== "FAILED(provider)" || task.reason !== "provider") return false;
	if (typeof task.resumeAfter !== "string") return false;
	const dueAt = Date.parse(task.resumeAfter);
	return Number.isFinite(dueAt) && dueAt <= nowMs;
}

function readState(execRepoctl: (args: string[], cwd: string) => ExecResult, workspace: string): StateSnapshot {
	const res = execRepoctl(["state"], workspace);
	if (res.code !== 0) throw new Error(`state failed: ${failureMessage(res)}`);
	return JSON.parse(res.stdout) as StateSnapshot;
}

export function tickWorkspace(workspacePath: string, options: TickOptions = {}): WorkspaceTickOutcome {
	const workspace = resolve(workspacePath);
	const repoctlCli = options.repoctlCli ?? DEFAULT_REPOCTL_CLI;
	const env = options.env ?? process.env;
	const now = options.now ?? Date.now;
	const wakeNote = options.wakeNote ?? DEFAULT_WAKE_NOTE;
	const execRepoctl = options.execRepoctl ?? defaultExecRepoctl(repoctlCli, env);

	let initialState: StateSnapshot;
	try {
		initialState = readState(execRepoctl, workspace);
	} catch (error) {
		return { workspace, status: "error", woke: [], errors: [(error as Error).message] };
	}

	if (initialState.lease && initialState.lease.process !== "gone") {
		return {
			workspace,
			status: initialState.lease.process === "live" ? "skipped-live-lease" : "skipped-unclear-lease",
			woke: [],
			errors: [],
		};
	}

	const initialDue = initialState.tasks.filter((task) => isDueQuotaTask(task, now()));
	if (initialDue.length === 0) {
		return { workspace, status: "idle", woke: [], errors: [] };
	}

	const session = `quota-tick-${process.pid}-${randomUUID().slice(0, 8)}`;
	const claimed = execRepoctl(["--session", session, "claim", "--pid", String(process.pid)], workspace);
	const claimOut = combinedOutput(claimed);
	if (claimed.code !== 0) {
		if (claimed.code === 1 && /the repoctl lease is held/i.test(claimOut)) {
			return { workspace, status: "skipped-live-lease", woke: [], errors: [] };
		}
		return { workspace, status: "error", woke: [], errors: [`claim failed: ${failureMessage(claimed)}`] };
	}

	const match = /holds generation (\d+)/.exec(claimOut);
	if (!match) {
		return { workspace, status: "error", woke: [], errors: [`unexpected claim output: ${claimOut}`] };
	}
	const generation = match[1];
	const callerArgs = ["--session", session, "--generation", generation];
	const woke: string[] = [];
	const errors: string[] = [];
	let noteDir: string | undefined;

	try {
		const reconciled = execRepoctl([...callerArgs, "reconcile"], workspace);
		if (reconciled.code !== 0) {
			errors.push(`reconcile failed: ${failureMessage(reconciled)}`);
		} else {
			const refreshed = readState(execRepoctl, workspace);
			const dueTasks = refreshed.tasks.filter((task) => isDueQuotaTask(task, now()));
			if (dueTasks.length > 0) {
				noteDir = mkdtempSync(join(tmpdir(), "repoctl-quota-tick-"));
				const notePath = join(noteDir, "wake.md");
				writeFileSync(notePath, wakeNote, { mode: 0o600 });

				for (const task of dueTasks) {
					const res = execRepoctl([...callerArgs, "round", task.id, "--message", notePath], workspace);
					if (res.code === 0) woke.push(task.id);
					else errors.push(`round ${task.id} failed: ${failureMessage(res)}`);
				}
			}
		}
	} catch (error) {
		errors.push((error as Error).message);
	} finally {
		if (noteDir) rmSync(noteDir, { recursive: true, force: true });
		const released = execRepoctl([...callerArgs, "release"], workspace);
		if (released.code !== 0) {
			errors.push(`release failed: ${failureMessage(released)}`);
		}
	}

	if (errors.length > 0) return { workspace, status: woke.length > 0 ? "partial" : "error", woke, errors };
	return { workspace, status: woke.length > 0 ? "woke" : "idle", woke, errors };
}

export function main(argv: string[], options: TickOptions = {}): number {
	if (argv.includes("--help") || argv.includes("-h")) {
		process.stdout.write("usage: repoctl-quota-tick.ts <workspace> [<workspace> ...]\n");
		return 0;
	}
	const workspaces = argv.filter((arg) => arg.trim().length > 0);
	if (workspaces.length === 0) {
		process.stderr.write("usage: repoctl-quota-tick.ts <workspace> [<workspace> ...]\n");
		return 2;
	}
	let exitCode = 0;
	for (const workspace of workspaces) {
		const outcome = tickWorkspace(workspace, options);
		if (outcome.status === "woke") {
			process.stdout.write(`${outcome.workspace}: woke ${outcome.woke.join(", ")}\n`);
		} else if (outcome.status === "partial") {
			exitCode = 1;
			process.stdout.write(`${outcome.workspace}: woke ${outcome.woke.join(", ")}\n`);
			process.stderr.write(`${outcome.workspace}: partial: ${outcome.errors.join("; ")}\n`);
		} else if (outcome.status === "error") {
			exitCode = 1;
			process.stderr.write(`${outcome.workspace}: ${outcome.errors.join("; ")}\n`);
		}
	}
	return exitCode;
}

if (import.meta.main) {
	process.exitCode = main(process.argv.slice(2));
}
