import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import {
	closingBody,
	contract,
	fallbackDelivery,
	mergeApproved,
	prDelivery,
	type Round,
	reportBefore,
	usableBrief,
} from "./contract.ts";
import type { Forge } from "./forge.ts";
import {
	alreadyAsked,
	changed,
	checkoutChanged,
	commitEvent,
	commitWhileLaunching,
	configRef,
	fetchForTask,
	holdsMerges,
	look,
	NOTHING_REMOVED,
	prepareWorktree,
	remoteDefault,
	repoConfig,
	unfinishedStep,
	worktreePrepared,
} from "./git.ts";
import { GUARD_ON, ME_PI_GUARD, ME_PI_REPOCTL_GUARD_CHECK, ME_PI_UNATTENDED } from "./guard-protocol.ts";
import { formatCancelSnapshot, overdue, plain, snapshotPathOf, stallOf } from "./stall.ts";
import {
	acquire,
	asked,
	type CommandEvent,
	free,
	guard,
	isCheckout,
	label,
	legacyLanding,
	nextSession,
	ordered,
	ownReport,
	refuseUntrusted,
	replay,
	room,
	runDirOf,
	unmade,
	writePrivate,
} from "./store.ts";
import {
	type Checkout,
	CI_FIX_CAP,
	CONFIG_FILE,
	type FailReason,
	Held,
	type Identity,
	LEGACY_LANDING,
	type Looked,
	type Places,
	REMOTE,
	Refusal,
	type Repoctl,
	type RepoctlEvent,
	type Runner,
	type RunResult,
	type StopCause,
	type Task,
	UNFENCED,
	type Unstamped,
} from "./types.ts";

const QUOTA_LIMIT = /GoUsageLimitError|FreeUsageLimitError|usage limit|quota exceeded/i;
const TRANSIENT =
	/\b429\b|rate[ _-]?limit|overloaded|ENOTFOUND|connect timeout|UND_ERR_CONNECT_TIMEOUT|ECONNRESET|ETIMEDOUT/i;
const QUOTA_BUFFER_MS = 60_000;
const QUOTA_FALLBACK_MS = 15 * 60_000;
const BACKOFF_BASE_MS = 60_000;
const PROVIDER_RETRY_CAP = 4;

export function quotaResetAt(
	detail: string,
	now: Date,
	attempt = 0,
	random: () => number = Math.random,
): string | undefined {
	const isoOrFallback = (milliseconds: number) => {
		const at = new Date(milliseconds);
		return Number.isFinite(at.getTime())
			? at.toISOString()
			: new Date(now.getTime() + QUOTA_FALLBACK_MS).toISOString();
	};
	const reset =
		/\bresets?\s+in\s+(?:(\d+)\s*(?:hours?|hrs?|h))?\s*(?:(\d+)\s*(?:minutes?|mins?|m))?\s*(?:(\d+)\s*(?:seconds?|secs?|s))?\b/i.exec(
			detail,
		);
	const retry = /\bretry-after\s*:\s*([^\r\n;]+)/i.exec(detail)?.[1].trim();
	const transient = TRANSIENT.test(detail);
	if (!QUOTA_LIMIT.test(detail) && !transient && reset === null && retry === undefined) return undefined;
	if (reset?.slice(1).some((part) => part !== undefined)) {
		const [hours = "0", minutes = "0", seconds = "0"] = reset.slice(1);
		const duration = (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000;
		return isoOrFallback(now.getTime() + duration + QUOTA_BUFFER_MS);
	}
	if (retry !== undefined) {
		const seconds = /^\d+(?:\.\d+)?$/.test(retry) ? Number(retry) : undefined;
		if (seconds !== undefined) return isoOrFallback(now.getTime() + seconds * 1000 + QUOTA_BUFFER_MS);
		const at = Date.parse(retry);
		if (Number.isFinite(at)) return isoOrFallback(at + QUOTA_BUFFER_MS);
	}
	if (QUOTA_LIMIT.test(detail) || !transient) return new Date(now.getTime() + QUOTA_FALLBACK_MS).toISOString();
	const ceiling = BACKOFF_BASE_MS * 2 ** attempt;
	return new Date(now.getTime() + ceiling / 2 + Math.floor((random() * ceiling) / 2)).toISOString();
}

function runResult(runDir: string, task: Task, now: Date): { exit: number | null } & RunResult {
	const { landing } = task;
	const retries = task.providerRetries ?? 0;
	const exitText = readFileSync(join(runDir, "exit"), "utf8");
	const exit = /^\d{1,3}\n$/.test(exitText) ? Number(exitText) : null;
	const failed = (reason: FailReason, detail: string) => {
		const resumeAfter =
			reason === "provider" && retries < PROVIDER_RETRY_CAP ? quotaResetAt(detail, now, retries) : undefined;
		return { exit, outcome: "failed" as const, reason, detail, ...(resumeAfter && { resumeAfter }) };
	};
	if (exit === null)
		return failed("crash", `the exit evidence is not a status: ${JSON.stringify(exitText.slice(0, 200))}`);
	const missing = ["stream.jsonl", "stderr.log"].find((name) => !existsSync(join(runDir, name)));
	if (missing) return failed("crash", `the run's ${missing} is missing`);
	const stream = readFileSync(join(runDir, "stream.jsonl"), "utf8");
	if (exit !== 0) {
		const stderr = readFileSync(join(runDir, "stderr.log"), "utf8").trim().slice(-2000);
		const signalled = Object.values(constants.signals).includes(exit - 128);
		const how = signalled ? `was ended by signal ${exit - 128}` : `exited with status ${exit}`;
		const what = stream.trim() ? "" : " before it wrote any event";
		return failed("crash", `pi ${how}${what}${stderr ? `: ${stderr}` : ""}`);
	}
	const events: {
		type?: string;
		aborted?: unknown;
		message?: { role?: string; stopReason?: string; errorMessage?: string };
	}[] = [];
	for (const line of stream.split("\n")) {
		if (!line.trim()) continue;
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			event = undefined;
		}
		if (typeof event !== "object" || event === null || Array.isArray(event))
			return failed("crash", `the stream holds a line that is not an event: ${JSON.stringify(line.slice(0, 200))}`);
		events.push(event);
	}
	const last = events.findLast((e) => e.type === "message_end" && e.message?.role === "assistant")?.message;
	if (last?.stopReason === "error" || last?.stopReason === "aborted")
		return failed("provider", `the last reply stopped with ${last.stopReason}: ${last.errorMessage ?? "no message"}`);
	const settled = events.at(-1);
	if (settled?.type !== "agent_settled") return failed("crash", "the stream does not end with agent_settled");
	if (settled.aborted === true) return failed("provider", "the run settled as aborted");
	if (settled.aborted !== false) return failed("crash", "agent_settled does not say whether the run was aborted");
	if (!last) return failed("provider", "the stream holds no assistant message");
	if (typeof last.stopReason !== "string") return failed("crash", "the last reply in the stream has no stop reason");
	if (last.stopReason !== "stop")
		return failed("provider", `the last reply stopped with ${last.stopReason}, not stop`);
	const report = ownReport(runDir);
	if (!report) return failed("no_report", `the run left no report file of its own at ${join(runDir, "report.md")}`);
	const first = readFileSync(report, "utf8").split("\n", 1)[0];
	if (first === "DONE") return { exit, outcome: "reported" };
	if (first === "BLOCKED") return { exit, outcome: "asked" };
	if (landing === "pr" && first === "RED") return failed("ci", "the report says CI did not reach green");
	return failed(
		"no_report",
		`the report's first line is ${landing === "pr" ? "not DONE, BLOCKED or RED" : "neither DONE nor BLOCKED"}: ${JSON.stringify(first.slice(0, 200))}`,
	);
}

function leftBy(runDir: string): Checkout | undefined {
	let found: unknown;
	try {
		found = JSON.parse(readFileSync(join(runDir, "checkout.json"), "utf8"));
	} catch {
		return undefined;
	}
	return isCheckout(found) ? found : undefined;
}

function evidence(dir: string, task: Task, now: () => Date): Unstamped<RepoctlEvent> | undefined {
	const runDir = runDirOf(dir, task.id, task.run);
	if (task.state !== "RUNNING" || !existsSync(join(runDir, "exit"))) return undefined;
	return {
		type: "run-ended",
		task: task.id,
		run: task.run,
		...runResult(runDir, task, now()),
		found: leftBy(runDir),
	};
}

function consume(dir: string, runner: Runner, id: string, run: number): boolean {
	let appended = false;
	commitEvent(dir, runner, UNFENCED, (tasks) => {
		const task = tasks.get(id);
		const event = task?.run === run ? evidence(dir, task, () => runner.now()) : undefined;
		appended = event !== undefined;
		return event;
	});
	return appended;
}

export const PS_ENV = { TZ: "UTC", LC_ALL: "C" };

export const PS_START = ["-o", "lstart=", "-p"];

export function identity(runner: Runner, pid: number): Identity {
	const out = runner.exec("ps", [...PS_START, String(pid)], { env: PS_ENV });
	return { pid, start: out.code === 0 && out.stdout.trim() ? out.stdout.trim() : null };
}

export function processes(runner: Runner): Map<number, { pgid: number; ppid: number; start: string }> | undefined {
	const columns = ["pid=", "pgid=", "ppid=", "stat=", "lstart="].flatMap((column) => ["-o", column]);
	const out = runner.exec("ps", ["-A", ...columns], { env: PS_ENV });
	if (out.code !== 0) return undefined;
	const table = new Map<number, { pgid: number; ppid: number; start: string }>();
	for (const line of out.stdout.split("\n")) {
		const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S.*?)\s*$/.exec(line);
		if (row && !row[4].startsWith("Z"))
			table.set(Number(row[1]), { pgid: Number(row[2]), ppid: Number(row[3]), start: row[5] });
	}
	return table.size > 0 ? table : undefined;
}

type ProcessTable = NonNullable<ReturnType<typeof processes>>;

const NO_SUCH_PID = /^(?:ps: )?(?:process id too large|no such process)\b/i;

export function processStatus(runner: Runner, target: Identity): "live" | "gone" | "unclear" {
	const out = runner.exec("ps", ["-o", "stat=", "-o", "lstart=", "-p", String(target.pid)], { env: PS_ENV });
	if (out.code !== 0) {
		const stderr = out.stderr.trim();
		const missing = out.code === 1 && !out.stdout.trim() && (!stderr || NO_SUCH_PID.test(stderr));
		return missing ? "gone" : "unclear";
	}
	const row = /^\s*(\S+)\s+(\S.*?)\s*$/.exec(out.stdout);
	if (!row) return "unclear";
	if (row[1].startsWith("Z")) return "gone";
	if (target.start === null) return "unclear";
	return row[2] === target.start ? "live" : "gone";
}

export function seenIn(table: ProcessTable, process: Identity): "live" | "gone" | "unclear" {
	const row = table.get(process.pid);
	if (!row) return "gone";
	if (process.start === null) return "unclear";
	return row.start === process.start ? "live" : "gone";
}

type Owner = { is: "live" | "gone" } | { is: "unexplained"; why: string };

function ownerOf(runner: Runner, task: Task): Owner {
	const unexplained = (why: string): Owner => ({ is: "unexplained", why });
	const table = processes(runner);
	if (!table) return unexplained("the process table could not be read");
	const seen = (process: Identity) => seenIn(table, process);
	const unclear = (process: Identity, role: string) =>
		unexplained(`process ${process.pid} may be ${role}: the start time of ${role} was not recorded`);
	const { launcher, wrapper, pi } = task;
	if (!wrapper) {
		if (!launcher) return unexplained("the log names no process for it");
		const launch = seen(launcher);
		return launch === "unclear" ? unclear(launcher, "its launch") : { is: launch };
	}
	const wrapping = seen(wrapper);
	if (wrapping === "live") return { is: "live" };
	if (wrapping === "unclear") return unclear(wrapper, "its wrapper");
	if (pi && seen(pi) === "unclear") return unclear(pi, "its pi");
	const { pids, group } = runProcesses(runner, table, task, new Map());
	if (pids.length === 0) {
		if (!group) return { is: "gone" };
		return unexplained(`its wrapper (pid ${wrapper.pid}) is gone and its process group still has a process`);
	}
	const names = pids.map((pid) => `process ${pid}`).join(", ");
	return unexplained(
		`its wrapper (pid ${wrapper.pid}) is gone and ${names} of the run ${pids.length > 1 ? "are" : "is"} still running`,
	);
}

function runProcesses(
	runner: Runner,
	table: ProcessTable,
	task: Pick<Task, "wrapper" | "pi" | "others">,
	known: Map<number, string>,
) {
	const wrapper = task.wrapper!;
	const holder = table.get(wrapper.pid);
	const ours = !holder || holder.start === wrapper.start;
	for (const process of [wrapper, task.pi, ...(task.others ?? [])])
		if (process && process.start !== null) known.set(process.pid, process.start);
	for (const [pid, start] of known) if (table.get(pid)?.start !== start) known.delete(pid);
	for (let grown = true; grown; ) {
		grown = false;
		const groups = new Set([...known.keys()].map((pid) => table.get(pid)!.pgid));
		if (ours) groups.add(wrapper.pid);
		else groups.delete(wrapper.pid);
		for (const [pid, row] of table) {
			if (known.has(pid) || !(groups.has(row.pgid) || known.has(row.ppid))) continue;
			known.set(pid, row.start);
			grown = true;
		}
	}
	const pids = [...known.keys()];
	const inGroup = (pid: number) => ours && table.get(pid)!.pgid === wrapper.pid;
	const outside = pids.filter((pid) => !inGroup(pid)).map((pid) => ({ pid, start: known.get(pid)! }));
	return { pids, outside, group: ours && (pids.some(inGroup) || runner.groupExists(wrapper.pid)) };
}

function leftOf(runner: Runner, task: Task, known = new Map<number, string>()) {
	const table = processes(runner);
	const { wrapper } = task;
	if (!table || !wrapper) return undefined;
	if (table.has(wrapper.pid) && wrapper.start === null) return undefined;
	return { ...runProcesses(runner, table, task, known), table };
}

function processTreeOf(runner: Runner, table: ProcessTable, pids: number[]): string[] {
	if (pids.length === 0) return [];
	const commands = new Map<number, string>();
	const out = runner.exec("ps", ["-o", "pid=", "-o", "args=", "-p", pids.join(",")], { env: PS_ENV });
	if (out.code === 0) {
		for (const line of out.stdout.split("\n")) {
			const row = /^\s*(\d+)\s+(.*?)\s*$/.exec(line);
			if (row?.[2]) commands.set(Number(row[1]), row[2]);
		}
	}
	const sorted = [...pids].sort((a, b) => a - b);
	const included = new Set(sorted);
	const children = new Map<number, number[]>();
	const roots: number[] = [];
	for (const pid of sorted) {
		const ppid = table.get(pid)?.ppid;
		if (ppid !== undefined && ppid !== pid && included.has(ppid)) {
			const list = children.get(ppid) ?? [];
			list.push(pid);
			children.set(ppid, list);
		} else roots.push(pid);
	}
	const lines: string[] = [];
	const seen = new Set<number>();
	const visit = (pid: number, depth: number) => {
		if (seen.has(pid)) return;
		seen.add(pid);
		const row = table.get(pid);
		const command = commands.get(pid);
		const detail = row ? ` (ppid ${row.ppid}, pgid ${row.pgid})` : "";
		lines.push(`${"  ".repeat(depth)}- pid ${pid}${detail}${command ? `: ${plain(command, 240)}` : ""}`);
		for (const child of children.get(pid) ?? []) visit(child, depth + 1);
	};
	for (const root of roots) visit(root, 0);
	for (const pid of sorted) visit(pid, 0);
	return lines;
}

function refuseWhilePreparing(dir: string, runner: Runner, { id, checkout }: Task): void {
	const unfinished = unfinishedStep(dir, id);
	if (!unfinished || unfinished.leaders.length === 0) return;
	const what = unfinished.step === "setup" ? "`setup` in" : "the creation of";
	const refused = (why: string) =>
		new Refusal(`${what} worktree ${checkout} for task ${id} never completed, and ${why}`);
	const table = processes(runner);
	for (const leader of unfinished.leaders) {
		if (!table || !leader)
			throw refused(
				`whether a process of it is still running cannot be told, because ${table ? `its record in ${join(dir, "tasks", id)} cannot be read` : "the process table could not be read"}; nothing was started`,
			);
		const { pids, group } = runProcesses(runner, table, { wrapper: leader }, new Map());
		if (pids.length === 0 && !group) continue;
		const running = processTreeOf(runner, table, pids);
		throw refused(
			[
				"it is still running; nothing was started or stopped. Try again once these are gone:",
				...(running.length > 0 ? running : [`- a process of group ${leader.pid}`]),
			].join("\n"),
		);
	}
}

function stopping(task: Task, left: ReturnType<typeof leftOf>): string {
	if (!left) return `run ${task.run} is stopping: whether a process of it is left cannot be told`;
	const names = left.pids.map((pid) => `process ${pid}`).join(", ") || "a process of its wrapper's group";
	return `run ${task.run} is stopping: ${names} still running; cancel signals what is left again`;
}

function stop(
	dir: string,
	runner: Runner,
	by: Repoctl | undefined,
	id: string,
	known?: Map<number, string>,
	signal?: "SIGTERM" | "SIGKILL",
) {
	let left: ReturnType<typeof leftOf>;
	let signalled = false;
	const tasks = commitEvent(dir, runner, by, (tasks): Unstamped<RepoctlEvent> | undefined => {
		const task = tasks.get(id)!;
		if (task.state !== "STOPPING") return undefined;
		left = leftOf(runner, task, known);
		if (!left) return undefined;
		if (left.pids.length === 0 && !left.group)
			return {
				type: "stopped",
				task: id,
				...(task.stopCause && task.stopCause !== "cancelled" ? { cause: task.stopCause } : {}),
				...(task.stopDetail ? { detail: task.stopDetail } : {}),
			};
		const named = (p: Identity) => task.others?.some((o) => o.pid === p.pid && o.start === p.start);
		if (!left.outside.every(named)) return { type: "cancel", task: id, others: left.outside };
		if (!signal) return undefined;
		if (left.group) runner.kill(-task.wrapper!.pid, signal);
		for (const process of left.outside) runner.kill(process.pid, signal);
		signalled = true;
		return undefined;
	});
	return { tasks, task: tasks.get(id)!, left, signalled };
}

export function settle(dir: string, runner: Runner, by: Repoctl | undefined) {
	const lines: string[] = [];
	const unexplained = new Map<string, string>();
	const stoppingNow = new Map<string, string>();
	let tasks = commitEvent(dir, runner, by, () => undefined);
	for (const { id, state } of [...tasks.values()]) {
		if (state === "STOPPING") {
			const stopped = stop(dir, runner, by, id);
			tasks = stopped.tasks;
			if (stopped.task.state === "STOPPING") stoppingNow.set(id, stopping(stopped.task, stopped.left));
			else lines.push(`task ${id}: run ${stopped.task.run} stopped`);
			continue;
		}
		if (state !== "LAUNCHING" && state !== "RUNNING") continue;
		tasks = commitEvent(dir, runner, by, (tasks): Unstamped<RepoctlEvent> | undefined => {
			const task = tasks.get(id)!;
			if (task.state !== "LAUNCHING" && task.state !== "RUNNING") return undefined;
			const ended = () => {
				const event = evidence(dir, task, () => runner.now());
				if (event) lines.push(`task ${id}: run ${task.run} ended`);
				return event;
			};
			const event = ended();
			if (event) return event;
			const owner = ownerOf(runner, task);
			if (owner.is === "unexplained") unexplained.set(id, owner.why);
			if (owner.is !== "gone") return undefined;
			const late = ended();
			if (late) return late;
			if (task.state === "RUNNING") {
				lines.push(`task ${id}: run ${task.run} lost`);
				const detail = "the run's wrapper and pi are gone, and the run left no exit evidence";
				return {
					type: "run-ended",
					task: id,
					run: task.run,
					exit: null,
					outcome: "failed",
					reason: "lost",
					detail,
				};
			}
			lines.push(`task ${id}: run ${task.run} never started`);
			const detail = task.wrapper
				? `the run's wrapper (pid ${task.wrapper.pid}) is gone and never confirmed that pi started`
				: `the launch (pid ${task.launcher!.pid}) is gone and recorded no wrapper`;
			return { type: "launch-failed", task: id, run: task.run, detail };
		});
	}
	return { tasks, lines, unexplained, stopping: stoppingNow };
}

export const blocked = (task: Task, why: string) =>
	`run ${task.run} is unexplained: ${why}; round, cleanup and signalling wait until status explains it`;

export function reconcile(dir: string, runner: Runner, by: Repoctl): string {
	const { tasks, lines, unexplained, stopping } = settle(dir, runner, by);
	for (const [id, why] of unexplained) lines.push(`task ${id}: ${blocked(tasks.get(id)!, why)}`);
	for (const [id, what] of stopping) lines.push(`task ${id}: ${what}`);
	return lines.join("\n") || "nothing to reconcile";
}

const STOP_WAIT_MS = 5_000;
const STOP_POLL_MS = 100;
const SIGNAL_LOOKS = 5;

export function cancelRun(dir: string, runner: Runner, by: Repoctl, id: string): string {
	const { run } = request(dir, runner, by, id, "cancel");
	const known = new Map<number, string>();
	commitEvent(dir, runner, by, (tasks) => {
		const task = tasks.get(id)!;
		if (task.run !== run) throw new Refusal(`task ${id} has gone on from run ${run} to run ${task.run}; see status`);
		if (task.state === "RUNNING") {
			if (evidence(dir, task, () => runner.now()))
				throw new Refusal(`run ${task.run} of task ${id} has ended; see status`);
			const owner = ownerOf(runner, task);
			if (owner.is === "unexplained")
				throw new Refusal(`task ${id} is RUNNING: cancel is not allowed; ${blocked(task, owner.why)}`);
			if (owner.is === "gone") throw new Refusal(`run ${task.run} of task ${id} has no process left; see status`);
		}
		const left = leftOf(runner, task, known);
		if (!left) throw new Refusal(`the processes of task ${id} cannot be told; nothing was signalled`);
		const now = runner.now();
		const stall = task.state === "RUNNING" ? stallOf(dir, task, now) : undefined;
		const cause: StopCause =
			task.state === "RUNNING"
				? stall
					? "stalled"
					: overdue(task, now)
						? "overdue"
						: "cancelled"
				: (task.stopCause ?? "cancelled");
		const runDir = runDirOf(dir, task.id, task.run);
		const snapshot = snapshotPathOf(dir, task.id, task.run);
		if (!existsSync(snapshot)) {
			mkdirSync(runDir, { recursive: true, mode: 0o700 });
			writePrivate(
				snapshot,
				formatCancelSnapshot({
					task,
					cause,
					stall,
					now,
					processTree: processTreeOf(runner, left.table, left.pids),
					streamPath: join(runDir, "stream.jsonl"),
				}),
			);
		}
		const detail = cause === "cancelled" ? undefined : `snapshot at ${snapshot}`;
		return {
			type: "cancel",
			task: id,
			...(left.outside.length > 0 ? { others: left.outside } : {}),
			...(cause !== "cancelled" ? { cause } : {}),
			...(detail !== undefined ? { detail } : {}),
		};
	});
	let last = stop(dir, runner, by, id, known);
	for (const signal of ["SIGTERM", "SIGKILL"] as const) {
		if (last.task.state !== "STOPPING") break;
		for (let looks = 0; looks < SIGNAL_LOOKS; looks++) {
			last = stop(dir, runner, by, id, known, signal);
			if (last.signalled || last.task.state !== "STOPPING") break;
		}
		for (const until = runner.now().getTime() + STOP_WAIT_MS; ; runner.sleep(STOP_POLL_MS)) {
			last = stop(dir, runner, by, id, known);
			if (last.task.state !== "STOPPING" || runner.now().getTime() >= until) break;
		}
	}
	if (last.task.state !== "STOPPING") return `task ${id}: ${label(last.task)}`;
	throw new Error(`task ${id} is still STOPPING after SIGTERM and SIGKILL: ${stopping(last.task, last.left)}`);
}

export function request(
	dir: string,
	runner: Runner,
	by: Repoctl | undefined,
	id: string,
	command: CommandEvent | "cap-lifted" | "cleanup",
): Task {
	const { tasks, unexplained } = settle(dir, runner, by);
	const task = tasks.get(id);
	if (!task) throw new Refusal(`there is no task ${id}; add it first`);
	guard(task, command);
	const why = unexplained.get(id);
	if (why) throw new Refusal(`task ${id} is ${label(task)}: ${asked(command)} is not allowed; ${blocked(task, why)}`);
	return task;
}

export function lockCleanup(dir: string, runner: Runner, tasks: Map<string, Task>, task: Task): () => void {
	free(tasks, task, task.checkout);
	const releases: (() => void)[] = [];
	const release = () => {
		for (const unlock of releases.reverse()) unlock();
	};
	try {
		for (const occupant of tasks.values()) {
			if (occupant.checkout !== task.checkout) continue;
			const { id, run, wrapper } = occupant;
			const taskDir = join(dir, "tasks", id);
			mkdirSync(taskDir, { recursive: true, mode: 0o700 });
			try {
				releases.push(acquire(join(taskDir, "run.lock"), 0));
			} catch (error) {
				if (!(error instanceof Held)) throw error;
				throw new Refusal(`a process holds the run lock of task ${id}, as a run of it does; ${NOTHING_REMOVED}`);
			}
			if (!wrapper) continue;
			const left = leftOf(runner, occupant);
			if (!left)
				throw new Refusal(
					`whether a process of run ${run} of task ${id} is left cannot be told; ${NOTHING_REMOVED}`,
				);
			if (left.pids.length > 0 || left.group)
				throw new Refusal(
					`run ${run} of task ${id} is over, and ${left.pids.map((pid) => `process ${pid}`).join(", ") || "a process of its wrapper's group"} of it is still running; ${NOTHING_REMOVED}`,
				);
		}
		return release;
	} catch (error) {
		release();
		throw error;
	}
}

function runEnv(guarded: boolean): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, [ME_PI_UNATTENDED]: "1" };
	delete env[ME_PI_REPOCTL_GUARD_CHECK];
	if (guarded) env[ME_PI_GUARD] = GUARD_ON;
	else delete env[ME_PI_GUARD];
	return env;
}

async function startPi(
	taskDir: string,
	runDir: string,
	task: { session: string; model: string; checkout: string; guarded: boolean },
) {
	const files: number[] = [];
	const env = runEnv(task.guarded);
	try {
		files.push(openSync(join(taskDir, "contract.md"), "r"));
		files.push(openSync(join(runDir, "stream.jsonl"), "w", 0o600));
		files.push(openSync(join(runDir, "stderr.log"), "w", 0o600));
		const pi = spawn("pi", ["-p", "--mode", "json", "--session-id", task.session, "--model", task.model], {
			cwd: task.checkout,
			env,
			stdio: [files[0], files[1], files[2]],
		});
		const exit = new Promise<number>((resolve) => {
			pi.once("close", (code, signal) => resolve(code ?? 128 + constants.signals[signal!]));
		});
		await new Promise<void>((resolve, reject) => {
			pi.once("error", reject);
			pi.once("spawn", resolve);
		});
		return { pi, exit };
	} finally {
		for (const file of files) closeSync(file);
	}
}

export function startRun(
	{ kind, repo, dir }: Pick<Places, "kind" | "repo" | "dir">,
	runner: Runner,
	forge: Forge,
	by: Repoctl,
	id: string,
	type: "launch" | "round" | "answer",
	reserve: (run: {
		task: Task;
		tasks: Map<string, Task>;
		session: string;
		launcher: Identity;
		brief: string;
		found?: Checkout;
	}) => Unstamped<RepoctlEvent>,
): string {
	const launcher = identity(runner, process.pid);
	let brief = "";
	let afterReport = false;
	let lost: Round["lost"];
	let moved: string | undefined;
	let unsent = "";
	const pr = replay(dir).tasks.get(id)?.pr;
	if (pr && kind === "git")
		fetchForTask(runner, repo, id, pr.base, `its ${CONFIG_FILE} cannot be read and no run was started`);
	const config = repoConfig(runner, { kind, repo }, configRef({ pr }));
	const closing = pr ? closingBody(pr, () => remoteDefault(runner, repo)) : [];
	const { settings } = config;
	const task = commitEvent(dir, runner, by, (tasks, lease, _attached, trusted) => {
		const before = tasks.get(id)!;
		guard(before, type);
		if (before.landing === LEGACY_LANDING) throw new Refusal(legacyLanding(before));
		brief = usableBrief(dir, id);
		if (type === "launch") ordered(tasks, before);
		refuseUntrusted(trusted, config);
		room(tasks, before, before.checkout, settings.maxParallel);
		if (unmade(before)) refuseWhilePreparing(dir, runner, before);
		let now: Looked | undefined;
		if (before.run > 0 && !(unmade(before) && before.state === "FAILED")) {
			free(tasks, before, before.checkout);
			now = look(runner, before.checkout!);
			moved = changed(before, now);
		}
		if (before.broken) lost = { ended: before.broken };
		afterReport = type === "round" && before.state === "REPORTED";
		const found = now === undefined || typeof now === "string" ? undefined : now.at;
		const event = reserve({ task: before, tasks, session: nextSession(before), launcher, brief, found });
		if (event.type === "launch") holdsMerges(runner, repo, tasks, before, event.as.commit);
		if (moved === undefined) return lease?.guarded ? { ...event, guard: GUARD_ON } : event;
		if (event.type === "round" && event.message !== undefined)
			unsent = "; the round's message was not kept, so send it again in a later round";
		if (alreadyAsked(before.finding, before.detail, moved, found)) return undefined;
		return checkoutChanged(id, moved, now!);
	}).get(id)!;
	if (moved !== undefined)
		throw new Refusal(`task ${id} is now ASKED(user), and no run was started: ${moved}${unsent}`);
	let pid: number | undefined;
	try {
		const delivery =
			task.pr && !task.noAdapter
				? prDelivery(task, forge.deliveryCommands(repo, REMOTE, task.pr.base, task.pr.head), closing, CI_FIX_CAP)
				: undefined;
		if (unmade(task)) prepareWorktree(dir, runner, repo, by, task, settings.setup);
		commitWhileLaunching(dir, runner, by, task, (now) => {
			const taskDir = join(dir, "tasks", id);
			const runDir = runDirOf(dir, id, task.run);
			mkdirSync(runDir, { recursive: true, mode: 0o700 });
			const scratch = join(taskDir, "scratch");
			mkdirSync(scratch, { recursive: true, mode: 0o700 });
			if (lost) lost.report = reportBefore(dir, id, task.run);
			const round = task.run > 1 ? { brought: task.brought, lost } : undefined;
			const prepared = worktreePrepared(dir, id);
			const merging = now.noAdapter && afterReport ? mergeApproved(now) : undefined;
			const lines = now.noAdapter ? fallbackDelivery(now, closing, CI_FIX_CAP, merging) : delivery;
			writePrivate(
				join(taskDir, "contract.md"),
				contract(now, brief, join(runDir, "report.md"), scratch, prepared, lines, settings, round, merging),
			);
			pid = runner.startWrapper(dir, id, task.run, task.checkout!);
			return { type: "wrapper-started", task: id, run: task.run, wrapper: identity(runner, pid) };
		});
	} catch (error) {
		const detail = (error as Error).message;
		commitEvent(dir, runner, UNFENCED, (tasks) => {
			const now = tasks.get(id)!;
			if (now.state !== "LAUNCHING" || now.run !== task.run || pid !== undefined) return undefined;
			return { type: "launch-failed", task: id, run: task.run, detail };
		});
		throw error;
	}
	return `task ${id}: LAUNCHING run ${task.run}${task.guarded ? ", guarded" : ""} (wrapper pid ${pid})`;
}

export async function wrap(argv: string[], runner: Runner): Promise<void> {
	const [dir, id, runArg] = argv;
	const run = Number(runArg);
	const taskDir = join(dir, "tasks", id);
	const runDir = runDirOf(dir, id, run);
	const release = acquire(join(taskDir, "run.lock"), 0);
	try {
		const wrapper = identity(runner, process.pid);
		const task = commitEvent(dir, runner, UNFENCED, (tasks) => {
			const task = tasks.get(id);
			if (task?.state !== "LAUNCHING" || task.run !== run || !task.session || !task.model || !task.checkout)
				throw new Error(`task ${id} is not launching run ${run}; nothing started`);
			const known = task.wrapper?.pid === wrapper.pid && task.wrapper.start === wrapper.start;
			return known ? undefined : { type: "wrapper-started", task: id, run, wrapper };
		}).get(id)!;
		const { session, model, checkout, guarded } = task as Required<Task>;
		let started: Awaited<ReturnType<typeof startPi>>;
		try {
			for (const name of ["report.md", "exit", "checkout.json"])
				if (lstatSync(join(runDir, name), { throwIfNoEntry: false }))
					throw new Error(`${join(runDir, name)} exists before the run started`);
			started = await startPi(taskDir, runDir, { session, model, checkout, guarded });
		} catch (error) {
			const detail = (error as Error).message;
			commitEvent(dir, runner, UNFENCED, () => ({ type: "launch-failed", task: id, run, detail }));
			throw error;
		}
		const { pi, exit } = started;
		try {
			const identities = { wrapper, pi: identity(runner, pi.pid!) };
			commitEvent(dir, runner, UNFENCED, () => ({ type: "run-started", task: id, run, ...identities }));
		} catch (error) {
			pi.kill("SIGKILL");
			await exit;
			throw error;
		}
		const status = await exit;
		const report = ownReport(runDir);
		if (report) chmodSync(report, 0o600);
		const now = look(runner, checkout);
		if (typeof now !== "string") writePrivate(join(runDir, "checkout.json"), JSON.stringify(now.at));
		writePrivate(join(runDir, "exit.tmp"), `${status}\n`);
		renameSync(join(runDir, "exit.tmp"), join(runDir, "exit"));
		consume(dir, runner, id, run);
	} finally {
		release();
	}
}
