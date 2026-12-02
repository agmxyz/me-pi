import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
} from "node:fs";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	closingBody,
	contract,
	DIALOG_WORDS,
	fallbackDelivery,
	isMerge,
	mergeApproved,
	prDelivery,
	type Round,
	reportBefore,
	usableBrief,
} from "./contract.ts";
import { type BranchRules, type Forge, ForgeUnavailable, githubForge, type PullRequest } from "./forge.ts";
import {
	alreadyAsked,
	behindBase,
	behindCount,
	branchName,
	changed,
	checkoutChanged,
	checkoutMerged,
	cleanupTip,
	cleanupWorktrees,
	commit,
	detached,
	fastForwardMain,
	fastForwardTask,
	fetchCut,
	holdsMerges,
	landedLine,
	look,
	NOTHING_REMOVED,
	onRemote,
	originMoved,
	originPin,
	originUrl,
	places,
	prepareWorktree,
	remoteDefault,
	remoteGit,
	removableCheckout,
	removeWorktree,
	stateDir,
	topOf,
	withRemote,
	worktreePrepared,
} from "./git.ts";
import { GUARD_OFF, ME_PI_CHIEF_GUARD_CHECK, ME_PI_GUARD, ME_PI_UNATTENDED } from "./guard-protocol.ts";
import {
	acquire,
	asked,
	type CommandEvent,
	carriable,
	comesAfter,
	config,
	finished,
	free,
	GUARD_STATES,
	gatedOn,
	greenInForce,
	greenRequestHolder,
	guard,
	heldBack,
	isCheckout,
	isDeadline,
	isSession,
	label,
	leaseLabel,
	MERGE_DEFAULTS,
	mergedElsewhere,
	namesTasks,
	needsCommit,
	nextSession,
	noSession,
	noWorktree,
	ordered,
	ownReport,
	refuseOverBatch,
	releasesBaseTurn,
	replay,
	reviewLine,
	room,
	runDirOf,
	SOURCE_LIST,
	UNCHECKED,
	unmade,
	usableMergeApproval,
	waitLine,
	writePrivate,
} from "./store.ts";
import {
	ANSWER_CAP,
	type AnswerSource,
	type ApprovalRequest,
	type Caller,
	type Checkout,
	type Chief,
	type ChiefAnswer,
	type ChiefEvent,
	CI_FIX_CAP,
	type CiRead,
	DEFER_HAND_MERGE,
	FAILURE_CAP,
	type FailReason,
	FINISHED,
	GREEN_ACTION,
	GREEN_ACTION_NAME,
	type GreenVoid,
	type HandMerge,
	Held,
	IDLE,
	type Identity,
	LANDINGS,
	type Landing,
	type Lease,
	LIVE,
	LIVE_CAP,
	type Looked,
	ownWorktree,
	type Places,
	type PrFields,
	REMOTE,
	Refusal,
	type Result,
	type Runner,
	type RunResult,
	SOURCE_KINDS,
	type StateView,
	type Task,
	UNBORN,
	UNFENCED,
	UncertainRemoval,
	type Unstamped,
} from "./types.ts";

export { runDirOf };
export type { Caller, CiRead, Result, Runner, StateView };

export const CHIEF_CLI = join(import.meta.dirname, "chief-cli.mjs");

const replacedLine = (pending: ApprovalRequest | undefined) =>
	pending
		? `; replaced the pending request: action ${JSON.stringify(pending.action)} on target ${JSON.stringify(pending.target)}`
		: "";

const isGreenAction = (action: unknown) =>
	typeof action === "string" &&
	action
		.toLowerCase()
		.replace(/[\s_-]+/g, " ")
		.trim() === GREEN_ACTION;

const GREEN_WHY: Record<GreenVoid, string> = {
	"asked-user": "the task waited on the user (ASKED(user))",
	"failed-twice": "the task failed twice in a row",
	hold: "the chief called hold",
};

function greenLine(task: Task): string {
	const { words, voided, lapsed } = task.green!;
	const why = voided ?? (lapsed && { why: lapsed, reason: undefined });
	if (!why)
		return `  merge when green: approved by the user, with no commit pinned; the user's words: ${JSON.stringify(words)}`;
	const reason = why.reason === undefined ? "" : `: ${JSON.stringify(why.reason)}`;
	return `  merge when green: voided, ${GREEN_WHY[why.why]}${reason}; only a new approval from the user restores it`;
}

const CALLER = "--session <id> --generation <n>";

const isCount = (text: string) => /^[1-9]\d*$/.test(text);

function runResult(runDir: string, landing: Landing): { exit: number | null } & RunResult {
	const exitText = readFileSync(join(runDir, "exit"), "utf8");
	const exit = /^\d{1,3}\n$/.test(exitText) ? Number(exitText) : null;
	const failed = (reason: FailReason, detail: string) => ({ exit, outcome: "failed" as const, reason, detail });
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

function evidence(dir: string, task: Task): Unstamped<ChiefEvent> | undefined {
	const runDir = runDirOf(dir, task.id, task.run);
	if (task.state !== "RUNNING" || !existsSync(join(runDir, "exit"))) return undefined;
	return {
		type: "run-ended",
		task: task.id,
		run: task.run,
		...runResult(runDir, task.landing),
		found: leftBy(runDir),
	};
}

function consume(dir: string, runner: Runner, id: string, run: number): boolean {
	let appended = false;
	commit(dir, runner, UNFENCED, (tasks) => {
		const task = tasks.get(id);
		const event = task?.run === run ? evidence(dir, task) : undefined;
		appended = event !== undefined;
		return event;
	});
	return appended;
}

const PS_ENV = { TZ: "UTC", LC_ALL: "C" };

function identity(runner: Runner, pid: number): Identity {
	const out = runner.exec("ps", ["-o", "lstart=", "-p", String(pid)], { env: PS_ENV });
	return { pid, start: out.code === 0 && out.stdout.trim() ? out.stdout.trim() : null };
}

function processes(runner: Runner): Map<number, { pgid: number; ppid: number; start: string }> | undefined {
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

function seenIn(table: ProcessTable, process: Identity): "live" | "gone" | "unclear" {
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

type ProcessTable = NonNullable<ReturnType<typeof processes>>;

function attacherOf(runner: Runner, task: Task): Owner {
	const { holder, group } = task.attached!;
	const table = processes(runner);
	if (!table) return { is: "unexplained", why: "the process table could not be read" };
	if (seenIn(table, holder) === "live") return { is: "live" };
	const left = [...table].filter(([, row]) => row.pgid === group).map(([pid]) => `process ${pid}`);
	if (left.length === 0 && !runner.groupExists(group)) return { is: "gone" };
	return {
		is: "unexplained",
		why: `the attach that opened it (pid ${holder.pid}) is gone, and ${left.join(", ") || "a process"} of its process group ${group} is still running: Pi may still be open`,
	};
}

function runProcesses(runner: Runner, table: ProcessTable, task: Task, known: Map<number, string>) {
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
	return runProcesses(runner, table, task, known);
}

function stopping(task: Task, left: ReturnType<typeof leftOf>): string {
	if (!left) return `run ${task.run} is stopping: whether a process of it is left cannot be told`;
	const names = left.pids.map((pid) => `process ${pid}`).join(", ") || "a process of its wrapper's group";
	return `run ${task.run} is stopping: ${names} still running; cancel signals what is left again`;
}

function stop(
	dir: string,
	runner: Runner,
	by: Chief | undefined,
	id: string,
	known?: Map<number, string>,
	signal?: "SIGTERM" | "SIGKILL",
) {
	let left: ReturnType<typeof leftOf>;
	let signalled = false;
	const tasks = commit(dir, runner, by, (tasks): Unstamped<ChiefEvent> | undefined => {
		const task = tasks.get(id)!;
		if (task.state !== "STOPPING") return undefined;
		left = leftOf(runner, task, known);
		if (!left) return undefined;
		if (left.pids.length === 0 && !left.group) return { type: "stopped", task: id };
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

function settle(
	dir: string,
	runner: Runner,
	by: Chief | undefined,
	only?: (task: Task, tasks: Map<string, Task>) => boolean,
) {
	const lines: string[] = [];
	const unexplained = new Map<string, string>();
	const stoppingNow = new Map<string, string>();
	const open = new Map<string, string>();
	let tasks = commit(dir, runner, by, () => undefined);
	const first = tasks;
	for (const { id, state } of [...tasks.values()].filter((task) => !only || only(task, first))) {
		if (state === "ATTACHED") {
			tasks = commit(dir, runner, by, (tasks) => {
				const task = tasks.get(id)!;
				if (task.state !== "ATTACHED") return undefined;
				const attacher = attacherOf(runner, task);
				if (attacher.is === "unexplained") open.set(id, attacher.why);
				if (attacher.is !== "gone") return undefined;
				lines.push(`task ${id}: detached; the attach that opened its session is gone`);
				return detached(runner, task);
			});
			continue;
		}
		if (state === "STOPPING") {
			const stopped = stop(dir, runner, by, id);
			tasks = stopped.tasks;
			if (stopped.task.state === "STOPPING") stoppingNow.set(id, stopping(stopped.task, stopped.left));
			else lines.push(`task ${id}: run ${stopped.task.run} stopped`);
			continue;
		}
		if (state !== "LAUNCHING" && state !== "RUNNING") continue;
		tasks = commit(dir, runner, by, (tasks): Unstamped<ChiefEvent> | undefined => {
			const task = tasks.get(id)!;
			if (task.state !== "LAUNCHING" && task.state !== "RUNNING") return undefined;
			const ended = () => {
				const event = evidence(dir, task);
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
	return { tasks, lines, unexplained, stopping: stoppingNow, open };
}

function userOnly(caller: Caller, what: string, otherwise: string): void {
	if (caller !== "user")
		throw new Refusal(`${what} is taken only from the user's own command or dialog; ${otherwise}`);
}

function claim(argv: string[], runner: Runner, cwd: string, caller: Caller, session: string): string {
	const usage = "--session <id> claim [--pid <pid>] [--takeover <generation>]";
	let given: { pid?: string; takeover?: string };
	try {
		const options = { pid: { type: "string" as const }, takeover: { type: "string" as const } };
		given = parseArgs({ args: argv, strict: true, allowPositionals: false, options }).values;
		if (given.pid !== undefined && !isCount(given.pid)) throw new Error("--pid must be a process id");
		if (given.takeover !== undefined && !isCount(given.takeover))
			throw new Error("--takeover names the generation of the holder the user confirmed");
	} catch (error) {
		throw new Refusal(`${(error as Error).message}; usage: chief.ts ${usage}`);
	}
	if (given.takeover !== undefined)
		userOnly(caller, "a takeover of the chief lease", "the user types `/chief` and confirms it");
	const at = places(runner, cwd);
	const holder = identity(runner, given.pid === undefined ? process.pid : Number(given.pid));
	if (holder.start === null)
		throw new Refusal(
			`process ${holder.pid} is not seen running: the chief lease is held by a session's running process`,
		);
	let generation = 0;
	let over: Lease | undefined;
	commit(at.dir, runner, UNFENCED, (_tasks, lease) => {
		if (given.takeover !== undefined && !(lease?.held && lease.generation === Number(given.takeover)))
			throw new Refusal(
				`the takeover was confirmed for generation ${given.takeover} of the chief lease, which is no longer held: ${leaseLabel(lease)}`,
			);
		if (lease?.held) {
			const table = processes(runner);
			const is = table ? seenIn(table, lease.holder) : "unclear";
			if (is !== "gone") {
				if (given.takeover === undefined)
					throw new Refusal(
						`the chief lease is held: ${leaseLabel(lease)}, and its process ${is === "live" ? "is running" : "cannot be told to be gone"}; only the user can confirm a takeover`,
					);
				over = lease;
			}
		}
		generation = (lease?.generation ?? 0) + 1;
		return { type: "lease-claimed", session, generation, holder, ...(over ? { takeover: true as const } : {}) };
	});
	const from = over ? `, taken over from session ${over.session} (generation ${over.generation})` : "";
	return `chief lease: session ${session} holds generation ${generation}${from}`;
}

function release(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	if (argv.length > 0)
		throw new Refusal("release takes nothing; usage: chief.ts --session <id> --generation <n> release");
	commit(stateDir(runner, cwd), runner, by, () => ({ type: "lease-released", ...by }));
	return "chief lease: free";
}

function guardState(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	const want = GUARD_STATES.find((known) => known === argv[0]);
	if (!want || argv.length !== 1) throw new Refusal(`usage: chief.ts ${CALLER} guard <${GUARD_STATES.join("|")}>`);
	userOnly(
		caller,
		"the guard state of the chief's session",
		"it is read from guard in that session: the user types `/guard on` or `/guard off` there",
	);
	commit(stateDir(runner, cwd), runner, by, (_tasks, lease) =>
		lease!.unguarded === (want === GUARD_OFF) ? undefined : { type: "lease-guard", ...by, guard: want },
	);
	return want === GUARD_OFF
		? "chief lease: guard off; a run started from now is unguarded, and a run that is live stays guarded if it started so"
		: "chief lease: guard on; a run started from now is guarded, and a run that is live stays unguarded if it started so";
}

function parse(
	argv: string[],
	options: Record<string, "string">,
	usage: string,
	optional: string[] = [],
	repeated: string[] = [],
) {
	try {
		const names = [...Object.keys(options), ...optional];
		const parsed = parseArgs({
			args: argv,
			allowPositionals: true,
			strict: true,
			options: Object.fromEntries([
				...names.map((name) => [name, { type: "string" as const }]),
				...repeated.map((name) => [name, { type: "string" as const, multiple: true }]),
			]) as Record<string, { type: "string"; multiple?: boolean }>,
		});
		const values = parsed.values as Record<string, string | undefined>;
		if (parsed.positionals.length !== 1) throw new Error("expected one task");
		for (const name of Object.keys(options)) if (!values[name]) throw new Error(`--${name} is required`);
		return {
			task: parsed.positionals[0],
			values: values as Record<string, string>,
			given: values,
			lists: parsed.values as Record<string, string[] | undefined>,
		};
	} catch (error) {
		throw new Refusal(`${(error as Error).message}; usage: chief.ts ${usage}`);
	}
}

function branchRules(runner: Runner, cwd: string, branch: string): ReturnType<Forge["branchRules"]> | ForgeUnavailable {
	try {
		return forgeOf(runner).branchRules(cwd, branch);
	} catch (error) {
		if (error instanceof ForgeUnavailable) return error;
		throw error;
	}
}

function checkInPlace(runner: Runner, cwd: string, branch: string): void {
	const rules = branchRules(runner, cwd, branch);
	if (rules instanceof ForgeUnavailable)
		throw new Refusal(
			`cannot read branch rules for ${branch}: ${rules.message}; the token may lack permission to read branch protection`,
		);
	if (rules?.prOnly) throw new Refusal(`branch ${branch} requires a PR; use the pr landing`);
}

function prTask(
	runner: Runner,
	cwd: string,
	task: string,
	given: Record<string, string | undefined>,
	issues: string[],
) {
	const bad = issues.find((issue) => !isCount(issue));
	if (bad !== undefined) throw new Refusal(`--issue ${JSON.stringify(bad)} must be an issue number`);
	withRemote(runner, cwd);
	const fallback = remoteDefault(runner, cwd);
	const base = given.base ?? fallback;
	const head = given.head ?? task;
	branchName(runner, cwd, base, "base ");
	branchName(runner, cwd, head, "head branch ");
	if (head === base) throw new Refusal(`head branch ${head} is the task's base: a PR needs a branch of its own`);
	if (head === fallback)
		throw new Refusal(
			`head branch ${head} is the default branch of remote ${REMOTE}: a PR needs a branch of its own`,
		);
	if (!onRemote(runner, cwd, base))
		throw new Refusal(
			`base ${base} is not a branch on remote ${REMOTE}; create a spec branch with \`base <name>\` first`,
		);
	const noAdapter = forgeOf(runner).deliveryCommands(cwd, REMOTE, base, head) === null;
	return { base, head, issues: issues.map(Number), ...(noAdapter && { noAdapter: true as const }) };
}

function base(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	if (argv.length !== 1 || argv[0].startsWith("-")) throw new Refusal("usage: chief.ts base <name>");
	const [name] = argv;
	const { repo, dir } = places(runner, cwd);
	commit(dir, runner, by, () => undefined);
	branchName(runner, repo, name, "");
	withRemote(runner, repo);
	const from = remoteDefault(runner, repo);
	if (name === from || onRemote(runner, repo, name))
		throw new Refusal(`branch ${name} exists on remote ${REMOTE}; nothing was pushed`);
	remoteGit(runner, repo, ["fetch", "--quiet", REMOTE, `+refs/heads/${from}:refs/remotes/${REMOTE}/${from}`]);
	const tip = remoteGit(runner, repo, ["rev-parse", "--verify", `refs/remotes/${REMOTE}/${from}^{commit}`]).trim();
	const absent = `--force-with-lease=refs/heads/${name}:`;
	remoteGit(runner, repo, ["push", "--quiet", "--no-follow-tags", absent, REMOTE, `${tip}:refs/heads/${name}`]);
	return `branch ${name} is on remote ${REMOTE} at ${tip}, made from ${from}`;
}

function add(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task, values, given, lists } = parse(
		argv,
		{ landing: "string", brief: "string" },
		"add <task> --landing <landing> --brief <file> [--deadline <minutes>] [--base <branch>] [--head <branch>] [--issue <n>]... [--after <task>[,<task>]]...",
		["deadline", "base", "head"],
		["issue", "after"],
	);
	const after = [...new Set((lists.after ?? []).flatMap((list) => list.split(",")))];
	const badAfter = after.find((name) => !/^[a-z0-9][a-z0-9-]*$/.test(name));
	if (badAfter !== undefined) throw new Refusal(`--after ${JSON.stringify(badAfter)} must name a task id`);
	const deadline =
		given.deadline === undefined ? undefined : /^\d+$/.test(given.deadline) ? Number(given.deadline) : Number.NaN;
	if (deadline !== undefined && !isDeadline(deadline))
		throw new Refusal(`--deadline ${JSON.stringify(given.deadline)} must be a whole number of minutes above 0`);
	if (!/^[a-z0-9][a-z0-9-]*$/.test(task))
		throw new Refusal(`task id ${JSON.stringify(task)} must match [a-z0-9][a-z0-9-]*`);
	const landing = LANDINGS.find((known) => known === values.landing);
	if (!landing) throw new Refusal(`landing ${values.landing} is not built; built landings: ${LANDINGS.join(", ")}`);
	const prOnly = ["base", "head", "issue"].find((name) => given[name] !== undefined);
	if (landing !== "pr" && prOnly) throw new Refusal(`--${prOnly} is taken only with --landing pr`);
	const pr = landing === "pr" ? prTask(runner, cwd, task, given, lists.issue ?? []) : undefined;
	if (landing === "in-place") {
		const now = look(runner, cwd);
		if (typeof now === "string") throw new Refusal(`checkout ${cwd} cannot be read: ${now}`);
		checkInPlace(runner, cwd, now.at.branch);
	}
	if (!existsSync(values.brief)) throw new Refusal(`there is no brief at ${values.brief}`);
	const brief = readFileSync(values.brief, "utf8");
	const dir = stateDir(runner, cwd);
	commit(dir, runner, by, (tasks) => {
		if (!tasks.has(task)) {
			comesAfter(tasks, task, after);
			mkdirSync(join(dir, "tasks", task), { recursive: true, mode: 0o700 });
			writePrivate(join(dir, "tasks", task, "brief.md"), brief);
		}
		return {
			type: "task-added",
			task,
			landing,
			...pr,
			...(deadline === undefined ? {} : { deadline }),
			...(after.length ? { after } : {}),
		};
	});
	return `task ${task}: QUEUED${pr?.noAdapter ? `; remote ${REMOTE} has no forge adapter, so the script makes no call to that forge for it and the chief accepts it on its report` : ""}`;
}

const forgeOf = (runner: Runner): Forge => runner.forge ?? githubForge(runner.exec.bind(runner), REMOTE);

function start(
	{ repo, dir }: Pick<Places, "repo" | "dir">,
	runner: Runner,
	by: Chief,
	id: string,
	type: "launch" | "round" | "answer",
	reserve: (run: {
		task: Task;
		tasks: Map<string, Task>;
		session: string;
		launcher: Identity;
		brief: string;
		found?: Checkout;
	}) => Unstamped<ChiefEvent>,
): string {
	const launcher = identity(runner, process.pid);
	let brief = "";
	let afterReport = false;
	let lost: Round["lost"];
	let moved: string | undefined;
	const task = commit(dir, runner, by, (tasks, lease) => {
		brief = usableBrief(dir, id);
		const before = tasks.get(id)!;
		guard(before, type);
		if (type === "launch") ordered(tasks, before);
		room(tasks, before, before.checkout, config(dir).liveCap);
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
		if (moved === undefined) return lease?.unguarded ? { ...event, guard: GUARD_OFF } : event;
		if (alreadyAsked(before.finding, before.detail, moved, found)) return undefined;
		return checkoutChanged(id, moved, now!);
	}).get(id)!;
	if (moved !== undefined) throw new Refusal(`task ${id} is now ASKED(user), and no run was started: ${moved}`);
	let pid: number | undefined;
	try {
		const { ciFixCap: cap, contractNotes } = config(dir);
		const defaultBranch = () => remoteDefault(runner, repo);
		const delivery =
			task.pr && !task.noAdapter
				? prDelivery(
						task,
						forgeOf(runner).deliveryCommands(repo, REMOTE, task.pr.base, task.pr.head),
						cap,
						defaultBranch,
					)
				: undefined;
		const closing = task.noAdapter ? closingBody(task.pr!, defaultBranch) : [];
		if (unmade(task)) prepareWorktree(dir, runner, repo, by, task);
		commit(dir, runner, by, (tasks) => {
			const now = tasks.get(id)!;
			if (now.state !== "LAUNCHING" || now.run !== task.run)
				throw new Error(`task ${id} is no longer launching run ${task.run}; nothing was started`);
			const taskDir = join(dir, "tasks", id);
			const runDir = runDirOf(dir, id, task.run);
			mkdirSync(runDir, { recursive: true, mode: 0o700 });
			const scratch = join(taskDir, "scratch");
			mkdirSync(scratch, { recursive: true, mode: 0o700 });
			if (lost) lost.report = reportBefore(dir, id, task.run);
			const round = task.run > 1 ? { brought: task.brought, lost } : undefined;
			const prepared = worktreePrepared(dir, id);
			const merging = now.noAdapter && afterReport ? mergeApproved(now) : undefined;
			const lines = now.noAdapter ? fallbackDelivery(now, closing, cap, merging) : delivery;
			writePrivate(
				join(taskDir, "contract.md"),
				contract(now, brief, join(runDir, "report.md"), scratch, prepared, lines, contractNotes, round, merging),
			);
			pid = runner.startWrapper(dir, id, task.run, task.checkout!);
			return { type: "wrapper-started", task: id, run: task.run, wrapper: identity(runner, pid) };
		});
	} catch (error) {
		const detail = (error as Error).message;
		commit(dir, runner, UNFENCED, (tasks) => {
			const now = tasks.get(id)!;
			if (now.state !== "LAUNCHING" || now.run !== task.run || pid !== undefined) return undefined;
			return { type: "launch-failed", task: id, run: task.run, detail };
		});
		throw error;
	}
	return `task ${id}: LAUNCHING run ${task.run}${task.unguarded ? ", unguarded" : ""} (wrapper pid ${pid})`;
}

function launch(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id, values } = parse(argv, { model: "string" }, "launch <task> --model <provider/id>");
	const at = places(runner, cwd);
	const top = runner.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
	if (top.code !== 0) throw new Refusal(`${cwd} has no working tree: ${top.stderr.trim()}`);
	const here = topOf(top);
	const requested = request(at.dir, runner, by, id, "launch");
	ordered(replay(at.dir).tasks, requested);
	let checkedBranch: string | undefined;
	if (requested.landing === "in-place") {
		const before = look(runner, here);
		if (typeof before === "string") throw new Refusal(`checkout ${here} cannot be read: ${before}`);
		checkedBranch = before.at.branch;
		checkInPlace(runner, here, checkedBranch);
	}
	const cut = requested.pr && fetchCut(runner, at.repo, requested.pr);
	return start(at, runner, by, id, "launch", ({ task, tasks, session, launcher }) => {
		const now = look(runner, here);
		if (typeof now === "string") throw new Refusal(`checkout ${here} cannot be read: ${now}`);
		if (task.landing === "in-place" && now.at.branch !== checkedBranch)
			throw new Refusal(
				`branch changed from ${checkedBranch} to ${now.at.branch} after the forge check; no run started`,
			);
		const reserved = { type: "launch" as const, task: id, run: task.run + 1, session, model: values.model, launcher };
		if (!ownWorktree(task.landing)) return { ...reserved, checkout: here, as: now.at };
		const checkout = join(realpathSync(at.worktrees), id);
		const branch = task.pr?.head ?? id;
		const refused = (why: string) =>
			new Refusal(
				`task ${id} has landing ${task.landing}, which is given a new worktree and branch, and ${why}; nothing was touched`,
			);
		if (!cut && now.at.commit === UNBORN) throw refused(`${here} has no commit to make them from`);
		const pending = cut ? undefined : unacceptedInPlace(tasks, here);
		if (pending)
			throw refused(
				`${here}, the checkout it would be made from, has in-place task ${pending.id} (${label(pending)}), not yet accepted or dropped, whose commits it would take as its base`,
			);
		if (lstatSync(checkout, { throwIfNoEntry: false })) throw refused(`${checkout} exists already`);
		if (runner.exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: at.repo }).code === 0)
			throw refused(`branch ${branch} exists already`);
		return { ...reserved, checkout, as: { branch, commit: cut || now.at.commit, tree: "" } };
	});
}

const unacceptedInPlace = (tasks: Map<string, Task>, checkout: string) =>
	[...tasks.values()].find(
		(other) =>
			other.landing === "in-place" &&
			other.run > 0 &&
			other.checkout === checkout &&
			!FINISHED.includes(other.state),
	);

function round(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id, given } = parse(argv, {}, "round <task> [--message <file>]", ["message"]);
	const at = places(runner, cwd);
	request(at.dir, runner, by, id, "round");
	let message: string | undefined;
	if (given.message !== undefined) {
		if (!existsSync(given.message)) throw new Refusal(`there is no message at ${given.message}`);
		message = readFileSync(given.message, "utf8");
		if (!message.trim()) throw new Refusal(`the message at ${given.message} says nothing`);
		carriable(message, `the message at ${given.message}`);
	}
	return start(at, runner, by, id, "round", ({ task, session, launcher }) => {
		if ((task.state === "REPORTED" || task.state === "GATED") && message === undefined)
			throw new Refusal(
				`task ${id} is ${task.state}: a round on it needs --message <file> saying what the run is to do`,
			);
		return { type: "round", task: id, session, launcher, ...(message === undefined ? {} : { message }) };
	});
}

function answer(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	const usage = `answer <task> --question <the question> --answer <the answer> --source <${SOURCE_KINDS.join("|")}> --ref <where> | --words <the user's answer>`;
	const { task: id, given } = parse(argv, {}, usage, ["question", "answer", "source", "ref", "words"]);
	const { words } = given;
	const at = places(runner, cwd);
	request(at.dir, runner, by, id, "answer");
	const chiefParts = [given.question, given.answer, given.source, given.ref];
	if (words !== undefined && chiefParts.some((part) => part !== undefined))
		throw new Refusal(
			`give either the chief's --answer with its --question, --source and --ref, or the user's --words; usage: chief.ts ${usage}`,
		);
	if (words !== undefined) {
		userOnly(
			caller,
			"an answer in the user's words",
			"the user types `/chief answer <task> <words>`, and the chief answers from a named source with --source and --ref, or escalates",
		);
		const text = words.trim();
		carriable(text, "the user's answer");
		return start(at, runner, by, id, "answer", ({ session, launcher, found }) => ({
			type: "answer",
			task: id,
			session,
			by: "user",
			words: text,
			found,
			launcher,
		}));
	}
	const question = given.question?.trim();
	const text = given.answer?.trim();
	if (!question || !text)
		throw new Refusal(
			`the chief's answer needs --question <the question> and --answer <the answer>; usage: chief.ts ${usage}`,
		);
	carriable(question, "the chief's question");
	carriable(text, "the chief's answer");
	const source = namedSource(given.source, given.ref?.trim(), at);
	const model =
		process.env.PI_PROVIDER && process.env.PI_MODEL
			? `${process.env.PI_PROVIDER}/${process.env.PI_MODEL}`
			: "unknown";
	const cap = config(at.dir).answerCap;
	return start(at, runner, by, id, "answer", ({ task, session, launcher }) => {
		const count = task.answers.length;
		if (task.state === "ASKED(chief)" && count >= cap)
			throw new Refusal(
				`the chief has answered task ${id} ${count} ${count === 1 ? "time" : "times"}, its cap (answerCap ${cap}): escalate the question to the user`,
			);
		return { type: "answer", task: id, session, by: "chief", words: text, question, source, model, launcher };
	});
}

function namedSource(kind: string | undefined, ref: string | undefined, at: Places): AnswerSource {
	if (kind === undefined || !ref)
		throw new Refusal(
			`the chief answers only from a named source: give --source <${SOURCE_KINDS.join("|")}> and --ref <where>, or escalate the question to the user`,
		);
	const known = SOURCE_KINDS.find((candidate) => candidate === kind);
	if (!known)
		throw new Refusal(
			`${JSON.stringify(kind)} is not a source the chief answers from: ${SOURCE_LIST}; escalate the question to the user`,
		);
	carriable(ref, "the source's reference");
	const issue = /^(?:[\w.-]+\/[\w.-]+)?#\d+$/.test(ref);
	const file = (root: string, what: string) => {
		const top = realpathSync(root);
		const path = resolve(top, ref.replace(/:\d+(?:-\d+)?$/, ""));
		if (!existsSync(path)) throw new Refusal(`--ref ${JSON.stringify(ref)} names no file: ${path} does not exist`);
		if (!realpathSync(path).startsWith(`${top}/`)) throw new Refusal(`--ref ${JSON.stringify(ref)} names no ${what}`);
	};
	if (known === "issue" && !issue)
		throw new Refusal(`--ref ${JSON.stringify(ref)} names no issue: give it as #<n> or <owner>/<repo>#<n>`);
	if (known === "repo" || (known === "spec" && !issue)) file(at.repo, `file in the repo ${at.repo}`);
	if (known === "notes") {
		const notes = join(at.dir, "notes");
		if (!existsSync(notes))
			throw new Refusal(`--ref ${JSON.stringify(ref)} names no note: there is no notes area ${notes}`);
		file(notes, `note: a note is a file under ${notes}`);
	}
	return { kind: known, ref };
}

function escalate(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id } = parse(argv, {}, "escalate <task>");
	const dir = stateDir(runner, cwd);
	request(dir, runner, by, id, "escalate");
	commit(dir, runner, by, () => ({ type: "escalate", task: id }));
	return `task ${id}: ASKED(user)`;
}

const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
const PUSH_VALUE_OPTIONS = new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"]);

const WRAPPERS = new Set(["sudo", "env", "command", "exec", "time", "nohup", "nice", "xargs"]);

function shellCommands(command: string): string[][] {
	const commands: string[][] = [[]];
	let word: string | undefined;
	let quote: string | undefined;
	let escaped = false;
	let comment = false;
	const outer: { quote: string | undefined; closer: string; depth: number }[] = [];
	const end = () => {
		if (word !== undefined) commands.at(-1)!.push(word);
		word = undefined;
	};
	const split = () => {
		end();
		commands.push([]);
	};
	const chars = [...command];
	for (let i = 0; i < chars.length; i++) {
		const char = chars[i];
		if (comment) {
			if (char === "\n") {
				comment = false;
				split();
			}
		} else if (escaped) {
			word = (word ?? "") + char;
			escaped = false;
		} else if (char === "\\" && quote !== "'") escaped = true;
		else if (
			(char === "`" && quote === undefined && outer.at(-1)?.closer === "`") ||
			(char === ")" && quote === undefined && outer.at(-1)?.closer === ")" && outer.at(-1)!.depth === 0)
		) {
			quote = outer.pop()!.quote;
			split();
		} else if (quote !== "'" && (char === "`" || (char === "$" && chars[i + 1] === "("))) {
			if (char === "$") i++;
			outer.push({ quote, closer: char === "$" ? ")" : "`", depth: 0 });
			quote = undefined;
			split();
		} else if (quote) {
			if (char === quote) quote = undefined;
			else word += char;
		} else if (char === '"' || char === "'") {
			quote = char;
			word ??= "";
		} else if (char === "#" && word === undefined) comment = true;
		else if (/[;&|\n()]/.test(char)) {
			const frame = outer.at(-1);
			if (frame?.closer === ")") frame.depth += char === "(" ? 1 : char === ")" ? -1 : 0;
			split();
		} else if (/\s/.test(char)) end();
		else word = (word ?? "") + char;
	}
	end();
	return commands.map((words) =>
		words.filter((w, i) => !/^\d*[<>]/.test(w) && !/^\d*[<>]+$/.test(words[i - 1] ?? "")),
	);
}

function pushTargets(command: string, current: string | undefined): string[] {
	return shellCommands(command).flatMap((words) => {
		let at = 0;
		while (
			at < words.length &&
			(/^[A-Za-z_]\w*=/.test(words[at]) ||
				WRAPPERS.has(words[at]) ||
				(at > 0 && WRAPPERS.has(words[at - 1]) && words[at].startsWith("-")))
		)
			at++;
		if (words[at] !== "git" && !words[at]?.endsWith("/git")) return [];
		for (at++; words[at]?.startsWith("-"); at++) if (GIT_VALUE_OPTIONS.has(words[at])) at++;
		if (words[at] !== "push") return [];
		const rest = words.slice(at + 1);
		const positional = rest.filter((word, i) => !word.startsWith("-") && !PUSH_VALUE_OPTIONS.has(rest[i - 1]));
		const refspecs = rest.some((word) => word === "--repo" || word.startsWith("--repo="))
			? positional
			: positional.slice(1);
		if (!refspecs.length) return current ? [current] : [];
		return refspecs.map((refspec) => {
			const target = (refspec.split(":").pop() ?? "").replace(/^\+/, "").replace(/^refs\/heads\//, "");
			return target === "HEAD" ? (current ?? "") : target;
		});
	});
}

function pushWarnings(runner: Runner, repo: string, command: string, current: string | undefined): string[] {
	const warnings: string[] = [];
	for (const branch of new Set(pushTargets(command, current).filter(Boolean))) {
		const rules = branchRules(runner, repo, branch);
		if (rules instanceof ForgeUnavailable)
			warnings.push(
				`the forge's rules for branch ${branch} could not be read (${rules.message}): whether a direct push to it is allowed is not known`,
			);
		else if (rules?.prOnly)
			throw new Refusal(
				`branch ${branch} requires a PR, so a direct push to it is refused before the user is asked; the route is the pr landing`,
			);
	}
	return warnings;
}

function fileMergeRequest(argv: string[], runner: Runner, cwd: string, by: Chief): string {
	const { task: id, values } = parse(argv, { reason: "string" }, "request <task> --merge --reason <reason>");
	carriable(values.reason, "the request's reason");
	const dir = stateDir(runner, cwd);
	settle(dir, runner, by);
	let replaced: ApprovalRequest | undefined;
	commit(dir, runner, by, (tasks) => {
		const task = tasks.get(id);
		if (task?.state !== "GATED" || !task.gated || !task.pr) throw new Refusal(`task ${id} is not gated`);
		if (task.mergeIntent) throw new Refusal(`task ${id} has a pending merge intent; see status`);
		refuseOverBatch(tasks, id);
		replaced = task.request;
		const { pr, head, review, mergeFacts } = task.gated;
		if (!mergeFacts) throw new Refusal(`task ${id} was gated without merge box evidence; round and gate again`);
		return {
			type: "approval-request",
			task: id,
			id: randomUUID(),
			action: "merge",
			target: `PR #${pr}`,
			reason: boxLine(values.reason.trim()),
			merge: { pr, head, base: task.pr.base, review: boxLine(review), facts: mergeFacts },
		};
	});
	return `task ${id}: merge request filed; no approval was recorded${replacedLine(replaced)}`;
}

function fileGreenRequest(argv: string[], runner: Runner, cwd: string, by: Chief): string {
	const { task: list, values } = parse(
		argv,
		{ words: "string" },
		"request <task>[,<task>...] --merge-when-green --words <the user's sentence>",
	);
	carriable(values.words, "the user's words");
	const words = values.words.trim();
	if (!words) throw new Refusal("the user's words cannot be empty");
	const ids = list.split(",").map((id) => id.trim());
	if (ids.some((id) => !id)) throw new Refusal(`the request names an empty task in ${JSON.stringify(list)}`);
	const twice = ids.find((id, i) => ids.indexOf(id) !== i);
	if (twice !== undefined) throw new Refusal(`the request names task ${twice} twice`);
	const dir = stateDir(runner, cwd);
	settle(dir, runner, by);
	commit(dir, runner, by, (tasks) => {
		const named = ids.map((id) => {
			const task = tasks.get(id);
			if (!task) throw new Refusal(`there is no task ${id}; add it first`);
			if (!task.pr)
				throw new Refusal(`task ${id} has landing ${task.landing}: merge when green is only for pr tasks`);
			if (FINISHED.includes(task.state)) throw new Refusal(`task ${id} is ${task.state}`);
			refuseOverBatch(tasks, id);
			if (task.request)
				throw new Refusal(
					`task ${id} has a pending request: action ${JSON.stringify(task.request.action)} on target ${JSON.stringify(task.request.target)}; the user answers it in the box first`,
				);
			return { id, base: task.pr.base, head: task.pr.head };
		});
		return {
			type: "approval-request",
			task: ids[0],
			id: randomUUID(),
			action: GREEN_ACTION,
			target: namesTasks(ids),
			reason: words,
			green: { tasks: named, words },
		};
	});
	return `${namesTasks(ids)}: merge-when-green request filed; no approval was recorded`;
}

function hold(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id, values } = parse(argv, { reason: "string" }, "hold <task> --reason <why>");
	carriable(values.reason, "the hold's reason");
	const reason = values.reason.trim();
	if (!reason) throw new Refusal("the hold's reason cannot be empty");
	const dir = stateDir(runner, cwd);
	settle(dir, runner, by);
	commit(dir, runner, by, (tasks) => {
		const task = tasks.get(id);
		if (!task) throw new Refusal(`there is no task ${id}; add it first`);
		if (!greenInForce(task))
			throw new Refusal(`task ${id} has no merge-when-green approval in force; there is nothing to hold`);
		return { type: "merge-when-green-voided", task: id, why: "hold", reason };
	});
	return `task ${id}: merge when green is voided; a merge into a protected base needs the user's box again`;
}

function commandRequest(argv: string[]) {
	const parts = { action: "string", target: "string", reason: "string" } as const;
	const { task, values, given } = parse(
		argv,
		parts,
		"request <task> --action <action> --target <target> --reason <reason> [--command <the exact command>]",
		["command"],
	);
	for (const part of Object.keys(parts)) carriable(values[part], `the request's ${part}`);
	if (isGreenAction(values.action))
		throw new Refusal(`a merge-when-green request for task ${task} is the script's, filed with --merge-when-green`);
	const command = given.command?.trim();
	if (given.command !== undefined && !command) throw new Refusal("the request's command cannot be empty");
	if (command !== undefined) carriable(command, "the request's command");
	return { task, values, command };
}

export function guardRequest(argv: string[]): { task: string; command: string } | undefined {
	const [verb, ...args] = argv;
	if (verb !== "request" || args.includes("--merge") || args.includes("--merge-when-green")) return;
	try {
		const { task, command } = commandRequest(args);
		if (command !== undefined) return { task, command };
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
	}
}

function fileRequest(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const merge = argv.indexOf("--merge");
	if (merge !== -1) return fileMergeRequest(argv.toSpliced(merge, 1), runner, cwd, by);
	const green = argv.indexOf("--merge-when-green");
	if (green !== -1) return fileGreenRequest(argv.toSpliced(green, 1), runner, cwd, by);
	const { task, values, command } = commandRequest(argv);
	const { repo, dir } = places(runner, cwd);
	settle(dir, runner, by);
	const known = replay(dir).tasks.get(task);
	if (!known) throw new Refusal(`there is no task ${task}; add it first`);
	const branch = known.branch;
	const forgeWarnings = command === undefined || known.noAdapter ? [] : pushWarnings(runner, repo, command, branch);
	let replaced: ApprovalRequest | undefined;
	commit(dir, runner, by, (tasks, lease) => {
		refuseOverBatch(tasks, task);
		replaced = tasks.get(task)?.request;
		const base = {
			type: "approval-request" as const,
			task,
			id: randomUUID(),
			action: values.action.trim(),
			target: values.target.trim(),
			reason: values.reason.trim(),
		};
		if (command === undefined) return { ...base, unchecked: UNCHECKED };
		if (tasks.get(task)?.branch !== branch)
			throw new Refusal(`task ${task} changed branch while its request was checked; file it again`);
		const risk = lease?.unguarded ? undefined : runner.classifyCommand?.(command, branch ?? "");
		const warnings = [
			...(risk
				? [
						`guard would block this command in the task's next run (${risk}): that run needs guard off in the chief's session (/guard off)`,
					]
				: []),
			...forgeWarnings,
		];
		return { ...base, command, ...(warnings.length && { warnings }) };
	});
	return `task ${task}: request filed; no approval was recorded${replacedLine(replaced)}`;
}

function resolveRequest(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	userOnly(caller, "resolving a request", "the user chooses in the approval box");
	const { task, values } = parse(
		argv,
		{ id: "string", choice: "string" },
		"resolve <task> --id <id> --choice <approve|deny> [--words <note>]",
		["words"],
	);
	if (values.choice !== "approve" && values.choice !== "deny") throw new Refusal("the choice is approve or deny");
	const choice = values.choice;
	const note = values.words?.trim();
	if (note !== undefined) carriable(note, "the approval's words");
	if (choice === "approve" && note === "") throw new Refusal("an approval note cannot be empty");
	const { repo, dir } = places(runner, cwd);
	const initial = replay(dir).tasks.get(task);
	const merging = initial?.request?.id === values.id ? initial.request.merge : undefined;
	const remote =
		merging && choice === "approve"
			? taskPullRequest(forgeOf(runner), repo, initial!.pr!.head, { pinned: merging.pr, attempts: false })
			: undefined;
	let moved = false;
	commit(dir, runner, by, (tasks) => {
		const current = tasks.get(task);
		const pending = current?.request;
		if (!pending || pending.id !== values.id)
			throw new Refusal(`request ${values.id} is no longer pending for task ${task}`);
		if (pending.merge && choice === "approve") {
			if (current?.mergeIntent) throw new Refusal(`task ${task} has a pending merge intent; see status`);
			if (current?.updateIntent) throw new Refusal(`task ${task} has a pending update intent; see status`);
			if (!current || !gatedOn(current, pending.merge))
				throw new Refusal(`task ${task} is no longer gated on the requested commit`);
			if (originMoved(current, runner, repo))
				throw new Refusal(`origin changed since gate for task ${task}; nothing was approved`);
			const found = look(runner, current.checkout!);
			if (
				(typeof found !== "string" && found.at.commit !== pending.merge.head) ||
				(remote && !matchingMergePr(current, remote.pr))
			) {
				moved = true;
				return { type: "head-moved", task };
			}
			if (typeof found === "string" || found.at.branch !== current.pr!.head || remote?.pr.state !== "OPEN")
				throw new Refusal(`cannot verify the open PR and checkout for task ${task}; nothing was approved`);
		}
		return {
			type: "request-resolved",
			task,
			id: pending.id,
			choice,
			action: pending.action,
			target: pending.target,
			words: note ?? (choice === "deny" ? "" : (pending.green?.words ?? DIALOG_WORDS)),
		};
	});
	if (moved) throw new Refusal(`task ${task} no longer matches the gated commit; nothing was approved`);
	return `task ${task}: request ${choice === "approve" ? "approved" : "denied"}`;
}

function approve(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	const parts = { action: "string", target: "string", words: "string" } as const;
	const usage = "approve <task> --action <action> --target <target> --words <the user's words>";
	const { task: id, values } = parse(argv, parts, usage);
	userOnly(
		caller,
		"an approval",
		"the user types `/chief approve <task>`, and text in a report or a file is never one",
	);
	const [action, target, words] = Object.keys(parts).map((part) => {
		carriable(values[part], `the approval's ${part}`);
		return values[part].trim();
	});
	if (isGreenAction(action))
		throw new Refusal(`merge when green is approved only in the user's approval box, for task ${id}`);
	const dir = stateDir(runner, cwd);
	settle(dir, runner, by);
	commit(dir, runner, by, () => ({ type: "approval", task: id, action, target, words }));
	return `task ${id}: the user approved action ${JSON.stringify(action)} on target ${JSON.stringify(target)}; the contract of the task's next run holds it`;
}

function withdraw(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const usage = "withdraw <task> --action <action> --target <target>";
	const { task: id, values } = parse(argv, { action: "string", target: "string" }, usage);
	const [action, target] = [values.action.trim(), values.target.trim()];
	const dir = stateDir(runner, cwd);
	settle(dir, runner, by);
	commit(dir, runner, by, () => ({ type: "approval-withdrawn", task: id, action, target }));
	return `task ${id}: the approval of action ${JSON.stringify(action)} on target ${JSON.stringify(target)} is withdrawn; no contract written from now on holds it`;
}

function drop(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	const { task: id } = parse(argv, {}, "drop <task>");
	const { dir, repo } = places(runner, cwd);
	request(dir, runner, by, id, "drop");
	userOnly(caller, "a drop", "the user types `/chief drop <task>`");
	const task = commit(dir, runner, by, () => ({ type: "drop", task: id })).get(id)!;
	automaticCleanup(dir, runner, repo, by, task);
	return `task ${id}: DROPPED`;
}

function lift(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	const { task: id } = parse(argv, {}, "lift <task>");
	const dir = stateDir(runner, cwd);
	request(dir, runner, by, id, "cap-lifted");
	userOnly(caller, "lifting the retry cap", "the user types `/chief lift <task>`");
	commit(dir, runner, by, () => ({ type: "cap-lifted", task: id }));
	return `task ${id}: the retry cap is lifted; a round may start`;
}

function lockCleanup(dir: string, runner: Runner, tasks: Map<string, Task>, task: Task): () => void {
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

function cleanup(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	if (argv.length === 1 && argv[0].startsWith("-"))
		throw new Refusal(`task id ${JSON.stringify(argv[0])} must match [a-z0-9][a-z0-9-]*`);
	const { task: id } = parse(argv, {}, "cleanup <task>");
	const { repo, dir } = places(runner, cwd);
	request(dir, runner, by, id, "cleanup");
	userOnly(caller, "removing a worktree", "the user types `/chief cleanup <task>`");
	const task = commit(dir, runner, by, (tasks, _lease, attachedCheckouts) => {
		const task = tasks.get(id)!;
		guard(task, "cleanup");
		if (task.worktree !== "made") throw new Refusal(noWorktree(task));
		const { checkout, branch } = task as Required<Task>;
		const release = lockCleanup(dir, runner, tasks, task);
		try {
			const gone =
				task.autoCleanup === "started" &&
				!lstatSync(checkout, { throwIfNoEntry: false }) &&
				!cleanupWorktrees(runner, repo).some((entry) => entry[0] === `worktree ${checkout}`);
			if (!gone) {
				const now = removableCheckout(runner, checkout, branch, attachedCheckouts);
				removeWorktree(runner, repo, checkout, now.at);
			}
		} finally {
			release();
		}
		return { type: "cleanup", task: id };
	}).get(id)!;
	const moved = task.state === "ASKED(user)" ? "; the task is now ASKED(user)" : "";
	return `task ${id}: worktree ${task.checkout} is removed, and branch ${task.branch} is kept${moved}`;
}

function readForge<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch (error) {
		if (!(error instanceof ForgeUnavailable)) throw error;
		return undefined;
	}
}

const boxLine = (text: string) => (text.length <= 160 ? text : `${text.slice(0, 157)}...`);

function taskPullRequest(
	forge: Forge,
	repo: string,
	head: string,
	options: { pinned?: number; sources?: boolean; attempts?: boolean; unique?: boolean },
) {
	const { pinned, unique, ...reads } = options;
	const number = pinned ?? readForge(() => forge.findPullRequest(repo, head, { unique }));
	const pr = number != null ? readForge(() => forge.pullRequest(repo, number, reads)) : undefined;
	return number != null && pr ? { number, pr } : undefined;
}

type Check = PullRequest["checks"][number];

function checkResult(check: Check): "passed" | "failed" | "pending" | "not passed" {
	if (check.status !== "COMPLETED" || check.conclusion === null) return "pending";
	if (check.conclusion === "SUCCESS") return "passed";
	if (["NEUTRAL", "SKIPPED"].includes(check.conclusion)) return "not passed";
	return "failed";
}

function assessCi(checks: Check[], rules: BranchRules | null | undefined) {
	const requirements = (rules?.checks ?? []).flatMap<{ name: string; appId?: number }>((name) => {
		const pinned = rules?.checkSources?.filter((source) => source.name === name);
		return pinned?.length ? pinned : [{ name }];
	});
	const matches = (check: Check, requirement: (typeof requirements)[number]) =>
		check.name === requirement.name && (requirement.appId === undefined || check.appId === requirement.appId);
	const missing = requirements.filter((requirement) => !checks.some((check) => matches(check, requirement)));
	const verdicts = checks.map((check) => ({
		check,
		result: checkResult(check),
		relevant: requirements.length === 0 || requirements.some((requirement) => matches(check, requirement)),
	}));
	const relevant = verdicts.filter((verdict) => verdict.relevant).map((verdict) => verdict.result);
	const red = relevant.includes("failed");
	const status = !rules
		? "unknown"
		: red
			? "failed"
			: missing.length || relevant.includes("pending")
				? "pending"
				: relevant.includes("passed") &&
						(requirements.length === 0 || relevant.every((result) => result === "passed"))
					? "passed"
					: "not passed";
	return {
		verdicts,
		missing,
		status,
		requiredRed: !!rules && requirements.length > 0 && red,
		hasRequirements: requirements.length > 0,
	};
}

function closingLines(body: string): Set<number> {
	const issues = new Set<number>();
	let fence: string | undefined;
	const keyword = String.raw`(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[ \t]+#(\d+)`;
	const closing = new RegExp(`^ {0,3}${keyword}(?:[ \t]*,[ \t]*(?:and[ \t]+)?${keyword})*[ \t]*$`, "i");
	const mentions = new RegExp(keyword, "gi");
	for (const line of body.replace(/<!--[\s\S]*?(?:-->|$)/g, "\n").split(/\r?\n/)) {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (marker) {
			if (!fence) fence = marker[1];
			else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
		}
		if (fence) continue;
		if (closing.test(line)) for (const closes of line.matchAll(mentions)) issues.add(Number(closes[1]));
	}
	return issues;
}

function gate(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id, given } = parse(argv, {}, "gate <task> --review <line>", ["review"]);
	const review = reviewLine(given.review);
	const { repo, dir } = places(runner, cwd);
	const initial = request(dir, runner, by, id, "gate");
	const { base, head, issues } = initial.pr!;
	const forge = forgeOf(runner);
	const rules = readForge(() => forge.branchRules(repo, base));
	const remote = taskPullRequest(forge, repo, head, { sources: !!rules?.checkSources?.length });
	const pr = remote?.pr;
	const origin = originUrl(runner, repo);
	const link = remote && readForge(() => forge.pullRequestUrl(repo, remote.number));
	const defaultBranch = issues.length > 0 ? readForge(() => forge.defaultBranch(repo)) : undefined;
	const facts: string[] = [];
	let passed = true;
	const fact = (ok: boolean, text: string) => {
		facts.push(`${ok ? "PASS" : "FAIL"} ${text}`);
		passed &&= ok;
	};
	const task = commit(dir, runner, by, (tasks) => {
		const current = tasks.get(id)!;
		guard(current, "gate");
		if (current.run !== initial.run || current.worktree !== initial.worktree)
			throw new Refusal(`task ${id} changed while reading the forge; see status`);
		free(tasks, current, current.checkout);
		const found = look(runner, current.checkout!);
		const at = typeof found === "string" ? undefined : found.at;
		fact(at?.tree === "", `worktree clean: ${at ? (at.tree ? "dirty" : "clean") : "unknown"}`);
		fact(
			at?.branch === head,
			`worktree branch: ${JSON.stringify(at?.branch ?? "unknown")}, expected ${JSON.stringify(head)}`,
		);
		const exactHead = pr !== undefined && at?.commit === pr.head;
		const prOpen = pr?.state === "OPEN";
		const prBaseMatches = pr?.base === base;
		const prBranchMatches = pr?.headBranch === head && pr.isCrossRepository === false;
		fact(exactHead, `head: ${at?.commit ?? "unknown"}, PR ${pr?.head ?? "unknown"}`);
		fact(prOpen, `PR ${remote ? `#${remote.number}` : "unknown"} open: ${pr?.state ?? "unknown"}`);
		fact(prBaseMatches, `PR base: ${JSON.stringify(pr?.base ?? "unknown")}, expected ${JSON.stringify(base)}`);
		fact(
			prBranchMatches,
			`PR head branch: ${JSON.stringify(pr?.headBranch ?? "unknown")}${pr?.isCrossRepository ? " (fork)" : ""}, expected ${JSON.stringify(head)}`,
		);
		fact(pr?.mergeable === "MERGEABLE", `PR mergeable: ${pr?.mergeable ?? "unknown"}`);
		const { titlePattern } = config(dir);
		if (titlePattern)
			fact(
				!!pr && titlePattern.test(pr.title),
				`PR title: ${JSON.stringify(pr?.title ?? "unknown")}, expected /${titlePattern.source}/`,
			);
		if (!defaultBranch || defaultBranch === base) {
			const closed = closingLines(pr?.body ?? "");
			for (const issue of issues)
				fact(
					!!defaultBranch && closed.has(issue),
					`body closes #${issue}${defaultBranch ? "" : ": default branch unknown"}`,
				);
		}
		const ci = assessCi(pr?.checks ?? [], pr?.checkSourcesUnknown ? undefined : rules);
		const checkFacts: string[] = [];
		for (const { check, result, relevant } of ci.verdicts) {
			const outcome = `${result} on attempt ${check.attempt ?? "unknown"}`;
			const text = `check ${check.name}: ${outcome}`;
			checkFacts.push(`check ${boxLine(check.name)}: ${outcome}`);
			if (relevant && (ci.hasRequirements || result !== "not passed")) fact(result === "passed", text);
			else facts.push(`INFO ${text} (not required)`);
		}
		for (const { name, appId } of ci.missing)
			fact(false, `check ${name}: missing${appId === undefined ? "" : ` (app ${appId})`}`);
		fact(
			ci.status === "passed",
			`CI passed on the PR head${!rules ? ": base rules unknown" : pr?.checkSourcesUnknown ? ": check sources unknown" : ""}`,
		);
		const failedCi = ci.requiredRed && exactHead && at?.branch === head && prOpen && prBaseMatches && prBranchMatches;
		return remote && (passed || failedCi)
			? {
					type: passed ? "gate" : "gate-ci-failed",
					task: id,
					gate: {
						pr: remote.number,
						head: remote.pr.head,
						review,
						facts,
						...(passed && {
							originPin: originPin(origin),
							mergeFacts: [
								...checkFacts.slice(0, 4),
								...(checkFacts.length > 4 ? [`${checkFacts.length - 4} more checks`] : []),
								`Mergeability: ${remote.pr.mergeable}`,
								`Files changed: ${remote.pr.files.length}`,
								`PR: ${link ?? "link unknown"}`,
							],
						}),
					},
				}
			: undefined;
	}).get(id)!;
	if (!passed) {
		const failed = task.state === "FAILED" ? `; task is now ${label(task)}` : "";
		throw new Refusal(`gate for task ${id} did not pass${failed}\n${facts.join("\n")}`);
	}
	return [`task ${id}: GATED at ${task.gated!.head}`, ...facts].join("\n");
}

function matchingMergePr(task: Task, pr: PullRequest): boolean {
	return (
		pr.base === task.pr!.base &&
		pr.headBranch === task.pr!.head &&
		pr.head === task.gated!.head &&
		pr.isCrossRepository === false
	);
}

function mainBehind(runner: Runner, repo: string, base: string, tip: string): string[] {
	const behind = behindCount(runner, repo, base, tip);
	if (behind === undefined) return [`  main checkout: ${base} behind count unknown`];
	return behind ? [`  main checkout: ${base} is ${behind} commit${behind === 1 ? "" : "s"} behind`] : [];
}

function recordMerge(
	dir: string,
	runner: Runner,
	repo: string,
	by: Chief,
	task: Task,
	pr: PullRequest | undefined,
): Task {
	if (pr?.state !== "MERGED" || !pr.mergeCommit || !matchingMergePr(task, pr)) return task;
	const mergeCommit = pr.mergeCommit;
	let recorded = false;
	const result = commit(dir, runner, by, (tasks) => {
		if (tasks.get(task.id)?.mergeIntent?.id !== task.mergeIntent!.id) return undefined;
		recorded = true;
		return { type: "merged", task: task.id, intentId: task.mergeIntent!.id, mergeCommit };
	}).get(task.id)!;
	if (recorded) fastForwardMain(dir, runner, repo, by, task.pr!.base, mergeCommit);
	return result;
}

function recordUpdate(dir: string, runner: Runner, repo: string, by: Chief, task: Task, newHead: string): Task {
	const intentId = task.updateIntent!.id;
	const moved = commit(dir, runner, by, (tasks) =>
		tasks.get(task.id)?.updateIntent?.id === intentId
			? { type: "head-moved", task: task.id, update: intentId, to: newHead }
			: undefined,
	).get(task.id)!;
	return moved.forward?.to === newHead ? fastForwardTask(dir, runner, repo, by, moved) : moved;
}

const updatedPr = (task: Task, pr: PullRequest | undefined) =>
	pr?.state === "OPEN" &&
	pr.head !== task.updateIntent!.head &&
	pr.base === task.pr!.base &&
	pr.headBranch === task.pr!.head &&
	pr.isCrossRepository === false;

function updateLine(task: Task, number: number, newHead: string): string {
	const pr = `PR #${number}`;
	const said = `task ${task.id}: ${pr} was behind base ${task.pr!.base}, which requires it up to date; it was updated to ${newHead} by merging ${task.pr!.base} in, and not merged`;
	if (task.state === "ASKED(user)") return `${said}; task ${task.id} is now ASKED(user): ${task.detail}`;
	const worktree =
		task.left?.commit === newHead
			? `worktree ${task.checkout} fast-forwarded to ${newHead}`
			: `worktree ${task.checkout} was not fast-forwarded; see status`;
	return `${said}; task ${task.id} is now ${label(task)}; ${worktree}; gate again once CI finishes`;
}

const BASE_TURN_MS = 60 * 60_000;

function baseTurn(dir: string, base: string, task: string, runner: Runner) {
	const turns = join(dir, "base-turns");
	mkdirSync(turns, { recursive: true, mode: 0o700 });
	const key = createHash("sha256").update(base).digest("hex");
	let release: () => void;
	try {
		release = acquire(join(turns, `${key}.lock`), 0);
	} catch (error) {
		if (!(error instanceof Held)) throw error;
		throw new Refusal(`base ${base} has another merge or update in progress; retry`);
	}
	const path = join(turns, `${key}.json`);
	try {
		let heldUntil: number | undefined;
		if (existsSync(path)) {
			const value: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (
				!value ||
				typeof value !== "object" ||
				!("task" in value) ||
				typeof value.task !== "string" ||
				!("until" in value) ||
				typeof value.until !== "number" ||
				!Number.isFinite(value.until) ||
				!("kind" in value) ||
				(value.kind !== "update" && value.kind !== "merge") ||
				!("intent" in value) ||
				typeof value.intent !== "string"
			)
				throw new Refusal(`base turn for ${base} is invalid; inspect ${path}`);
			const owner = replay(dir).tasks.get(value.task);
			const done =
				owner &&
				(finished(owner) ||
					releasesBaseTurn(owner.state) ||
					(value.kind === "merge" && owner.mergeIntent?.id !== value.intent) ||
					(value.kind === "update" &&
						owner.updateIntent?.id !== value.intent &&
						owner.lastUpdate !== value.intent));
			if (!done && runner.now().getTime() < value.until) {
				if (value.task !== task)
					throw new Refusal(
						`base ${base} is reserved by task ${value.task} until ${new Date(value.until).toISOString()}; retry after its merge or the deadline`,
					);
				heldUntil = value.until;
			}
		}
		return {
			reserve(kind: "update" | "merge", intent: string) {
				const tmp = join(turns, `${key}.${randomUUID()}.tmp`);
				writePrivate(
					tmp,
					JSON.stringify({ task, kind, intent, until: heldUntil ?? runner.now().getTime() + BASE_TURN_MS }),
				);
				renameSync(tmp, path);
			},
			release,
		};
	} catch (error) {
		release();
		throw error;
	}
}

function merge(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id } = parse(argv, {}, "merge <task>");
	const { repo, dir } = places(runner, cwd);
	request(dir, runner, by, id, "merge-intent");
	const release = acquire(join(dir, "tasks", id, "merge.lock"), 0);
	try {
		const initial = request(dir, runner, by, id, "merge-intent");
		const { base, head } = initial.pr!;
		const turn = baseTurn(dir, base, id, runner);
		try {
			const gate = initial.gated!;
			const forge = forgeOf(runner);
			const defaultBranch = readForge(() => forge.defaultBranch(repo));
			const rules = readForge(() => forge.branchRules(repo, base));
			const behind = rules?.upToDate && !initial.mergeIntent ? behindBase(runner, repo, base, gate.head) : false;
			const protectedBase =
				typeof defaultBranch !== "string" ||
				!defaultBranch.trim() ||
				!rules ||
				rules.prOnly !== false ||
				base === defaultBranch;
			const methods = readForge(() => forge.mergeMethods?.(repo))?.filter(
				(method) => rules?.mergeMethods?.includes(method) ?? true,
			);
			const remote = taskPullRequest(forge, repo, head, {
				pinned: gate.pr,
				attempts: false,
				sources: !!initial.mergeIntent && !!rules?.checkSources?.length,
			});
			const protectionRefusal = () =>
				new Refusal(
					`base ${base} is protected or its protection is unknown; use the user approval route: request ${id} --merge --reason <reason>`,
				);
			if (!remote)
				throw protectedBase ? protectionRefusal() : new Refusal(`PR #${gate.pr} could not be read; see status`);
			let intent = initial.mergeIntent;
			let update = initial.updateIntent;
			let mismatch = false;
			let updating = false;
			let released = false;
			const reserved = commit(dir, runner, by, (tasks) => {
				const current = tasks.get(id)!;
				guard(current, "merge-intent");
				if (
					current.run !== initial.run ||
					JSON.stringify(current.gated) !== JSON.stringify(gate) ||
					current.mergeIntent?.id !== intent?.id ||
					current.updateIntent?.id !== update?.id
				)
					throw new Refusal(`task ${id} changed while reading the forge; see status`);
				if (gate.mergeFacts !== undefined && originMoved(current, runner, repo))
					throw new Refusal(`origin changed since gate for task ${id}; no merge was attempted`);
				const local =
					!intent && (current.mergeApproval || greenInForce(current))
						? look(runner, current.checkout!)
						: undefined;
				if (typeof local === "string") throw new Refusal(`cannot verify the gated checkout for task ${id}`);
				if (
					!matchingMergePr(current, remote.pr) ||
					(local && (local.at.commit !== gate.head || local.at.branch !== head))
				) {
					mismatch = true;
					return update && updatedPr(current, remote.pr) ? undefined : { type: "head-moved", task: id };
				}
				if (update || (!intent && rules?.upToDate && behind !== false)) {
					if (behind === undefined && !update)
						throw new Refusal(
							`cannot tell whether PR #${gate.pr} is behind base ${base}, which requires it up to date; no update or merge was attempted`,
						);
					if (!forge.updateBranch)
						throw new Refusal(
							`the forge cannot update PR #${gate.pr} pinned to the gated commit; base ${base} requires it up to date, and nothing was written`,
						);
					if (remote.pr.state !== "OPEN") {
						if (!update) throw new Refusal(`PR #${gate.pr} is not open; see status`);
						released = true;
						return { type: "update-rejected", task: id, intentId: update.id };
					}
					updating = true;
					if (update) return undefined;
					update = { id: randomUUID(), pr: gate.pr, head: gate.head };
					return { type: "update-intent", task: id, intent: update };
				}
				const pinned = !!usableMergeApproval(current);
				const green =
					protectedBase && !pinned && greenInForce(current) && gate.mergeFacts !== undefined
						? current.green!.words
						: undefined;
				if (protectedBase && !pinned && green === undefined) throw protectionRefusal();
				if (!forge.mergePullRequest) throw new Refusal("the forge cannot pin a merge to the gated commit");
				if (!methods) throw new Refusal(`allowed merge methods for base ${base} are unknown`);
				if (remote.pr.state !== "OPEN") throw new Refusal(`PR #${gate.pr} is not open; see status`);
				if (
					intent &&
					(remote.pr.mergeable !== "MERGEABLE" ||
						assessCi(remote.pr.checks, remote.pr.checkSourcesUnknown ? undefined : rules).status !== "passed")
				)
					throw new Refusal(
						`PR #${gate.pr} retry requires a mergeable PR with passing CI on the gated commit; intent pending`,
					);
				const settings = config(dir);
				const specHead = [...tasks.values()].some((task) => task.pr?.base === head);
				const method = intent?.method ?? (specHead ? settings.specMergeMethod : settings.taskMergeMethod);
				if (!methods.includes(method))
					throw new Refusal(
						`base ${base} does not allow ${method}; allowed merge methods: ${methods.join(", ") || "none"}`,
					);
				if (intent) return undefined;
				intent = {
					id: randomUUID(),
					pr: gate.pr,
					head: gate.head,
					method,
					...(green !== undefined && { greenWords: green }),
				};
				return { type: "merge-intent", task: id, intent };
			}).get(id)!;
			if (mismatch && update && updatedPr(reserved, remote.pr)) {
				const after = recordUpdate(dir, runner, repo, by, reserved, remote.pr.head);
				return updateLine(after, gate.pr, remote.pr.head);
			}
			if (released) throw new Refusal(`task ${id} is now REPORTED: ${reserved.detail}`);
			if (updating) {
				turn.reserve("update", reserved.updateIntent!.id);
				return updateBranch(dir, runner, repo, by, reserved, forge);
			}
			if (mismatch)
				throw new Refusal(
					`PR #${gate.pr} no longer matches the gated base, head branch or commit; task ${id} is now REPORTED`,
				);
			const { id: intentId, pr, head: pinnedHead, method } = reserved.mergeIntent!;
			turn.reserve("merge", intentId);
			let write: "rejected" | undefined;
			try {
				write = forge.mergePullRequest!(repo, pr, pinnedHead, method);
			} catch (error) {
				if (!(error instanceof ForgeUnavailable)) throw error;
				throw new Refusal(`PR #${gate.pr} merge outcome unknown; intent pending; see status`);
			}
			if (write === "rejected" && !initial.mergeIntent) {
				const current = commit(dir, runner, by, (tasks) =>
					tasks.get(id)?.mergeIntent?.id === intentId ? { type: "merge-rejected", task: id, intentId } : undefined,
				).get(id)!;
				if (current.state === "REPORTED")
					throw new Refusal(`forge rejected the merge of PR #${pr}; task ${id} is now REPORTED`);
			}
			const observed = taskPullRequest(forge, repo, head, { pinned: gate.pr, attempts: false })?.pr;
			const result = recordMerge(dir, runner, repo, by, reserved, observed);
			if (result.state !== "MERGED")
				throw new Refusal(`PR #${gate.pr} merge outcome unknown; intent pending; see status`);
			automaticCleanup(dir, runner, repo, by, result, observed);
			const boxless = result.boxlessWords === undefined ? "" : `, without a box, on the user's ${GREEN_ACTION_NAME}`;
			return `task ${id}: MERGED PR #${gate.pr} at ${result.mergeCommit}${boxless}`;
		} finally {
			turn.release();
		}
	} finally {
		release();
	}
}

function updateBranch(dir: string, runner: Runner, repo: string, by: Chief, task: Task, forge: Forge): string {
	const { id: intentId, pr, head } = task.updateIntent!;
	let write: "rejected" | undefined;
	try {
		write = forge.updateBranch!(repo, pr, head);
	} catch (error) {
		if (!(error instanceof ForgeUnavailable)) throw error;
		throw new Refusal(`PR #${pr} update outcome unknown; update intent pending; see status`);
	}
	const observed = taskPullRequest(forge, repo, task.pr!.head, { pinned: pr, attempts: false })?.pr;
	if (write === "rejected" && observed?.state === "OPEN" && observed.head === head) {
		const current = commit(dir, runner, by, (tasks) =>
			tasks.get(task.id)?.updateIntent?.id === intentId
				? { type: "update-rejected", task: task.id, intentId }
				: undefined,
		).get(task.id)!;
		if (current.state === "REPORTED") throw new Refusal(`task ${task.id} is now REPORTED: ${current.detail}`);
	}
	if (!updatedPr(task, observed))
		throw new Refusal(`PR #${pr} update requested; its new head is not yet seen; update intent pending; see status`);
	return updateLine(recordUpdate(dir, runner, repo, by, task, observed!.head), pr, observed!.head);
}

function accept(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id } = parse(argv, {}, "accept <task>");
	const dir = stateDir(runner, cwd);
	request(dir, runner, by, id, "accept");
	let moved: string | undefined;
	const task = commit(dir, runner, by, (tasks) => {
		const task = tasks.get(id)!;
		guard(task, "accept");
		free(tasks, task, task.checkout);
		const now = look(runner, task.checkout!);
		moved = changed(task, now);
		if (moved !== undefined) return checkoutChanged(id, moved, now);
		const { at } = now as Exclude<Looked, string>;
		const { base, checkout } = task;
		if (task.landing !== "none" && at.commit !== base && base !== UNBORN) {
			const behind = runner.exec("git", ["merge-base", "--is-ancestor", base!, at.commit], { cwd: checkout });
			if (behind.code !== 0)
				throw new Refusal(
					`${needsCommit(task)}: ${at.commit} does not have ${base}, the commit the task was launched at, behind it`,
				);
		}
		return { type: "accept", task: id, found: at };
	}).get(id)!;
	if (moved !== undefined) throw new Refusal(`task ${id} is now ASKED(user), and was not accepted: ${moved}`);
	return `task ${id}: ACCEPTED at commit ${task.accepted}`;
}

const overdue = (task: Task, now: Date) =>
	LIVE.includes(task.state) && now.getTime() - Date.parse(task.since!) > task.deadline * 60_000;

const late = (task: Task) => `run ${task.run} is past its deadline of ${task.deadline} minutes; nothing was stopped`;

const waitsOnUser = (task: Task) =>
	task.state === "ASKED(user)" || (task.state === "FAILED" && task.failures >= FAILURE_CAP);

const prLine = ({ base, head, issues }: PrFields) =>
	`base ${base}, head branch ${head}, ${issues.length ? `issues ${issues.map((n) => `#${n}`).join(", ")}` : "no issues"}`;

function confirmsObservation(observed: NonNullable<Task["observedMerge"]>, number: number, pr: PullRequest) {
	return (
		pr.state === "MERGED" &&
		observed.pr === number &&
		observed.base === pr.base &&
		observed.mergeCommit === pr.mergeCommit
	);
}

function recordHandMerge(
	dir: string,
	runner: Runner,
	repo: string,
	by: Chief,
	task: Task,
	remote: NonNullable<ReturnType<typeof taskPullRequest>>,
): Task {
	const { number, pr } = remote;
	const mergeCommit = pr.mergeCommit;
	if (!mergeCommit || !handMergeOf(task, pr)) return task;
	const result = commit(dir, runner, by, (tasks) => {
		const current = tasks.get(task.id)!;
		if (
			current.state !== task.state ||
			current.run !== task.run ||
			current.gated?.pr !== task.gated?.pr ||
			current.gated?.head !== task.gated?.head ||
			current.mergeIntent?.id !== task.mergeIntent?.id ||
			(current.observedMerge && !confirmsObservation(current.observedMerge, number, pr))
		)
			return undefined;
		const hand = { pr: number, base: pr.base, onTaskBase: pr.base === current.pr!.base };
		if (DEFER_HAND_MERGE.includes(current.state))
			return current.observedMerge ? undefined : { type: "hand-merge-observed", task: task.id, mergeCommit, hand };
		if (!IDLE.includes(current.state) || !checkoutMerged(runner, current, pr.head)) return undefined;
		return { type: "merged", task: task.id, intentId: current.mergeIntent?.id, mergeCommit, hand };
	}).get(task.id)!;
	if (!task.handMerge && result.handMerge?.onTaskBase)
		fastForwardMain(dir, runner, repo, by, result.pr!.base, mergeCommit);
	return result;
}

function handMergeOf(task: Task, pr: PullRequest): boolean {
	return (
		pr.state === "MERGED" &&
		!!pr.mergeCommit &&
		!!pr.base &&
		pr.isCrossRepository === false &&
		pr.headBranch === task.pr!.head &&
		(!!task.mergeIntent || !!task.gated || Date.parse(pr.mergedAt ?? "") > Date.parse(task.addedAt))
	);
}

function handMergeLine(hand: HandMerge, outcome = "merged"): string {
	return `PR #${hand.pr}: ${outcome} into ${hand.base}${hand.onTaskBase ? "" : " (not the task's base)"}`;
}

const PR_UNKNOWN = "PR unknown: CI unknown; mergeability unknown";

function prStatus(
	dir: string,
	runner: Runner,
	repo: string,
	by: Chief,
	task: Task,
	rulesOf: (base: string) => BranchRules | null | undefined,
) {
	if (task.noAdapter)
		return { task, line: `PR not read: remote ${REMOTE} has no forge adapter; the task is accepted on its report` };
	if (task.handMerge) return { task, line: handMergeLine(task.handMerge) };
	const gated = task.state === "GATED" ? task.gated : undefined;
	const forge = forgeOf(runner);
	const { base, head } = task.pr!;
	if (task.state === "MERGED") {
		const number = task.gated!.pr;
		const pr =
			task.worktree === "made" ? readForge(() => forge.pullRequest(repo, number, { attempts: false })) : undefined;
		return { task, line: `PR #${number}: recorded merged`, pr };
	}
	const rules = rulesOf(base);
	const pinned = task.mergeIntent?.pr ?? task.observedMerge?.pr ?? task.gated?.pr;
	const reads = { sources: !!rules?.checkSources?.length, attempts: false };
	const remote = taskPullRequest(forge, repo, head, { pinned, unique: true, ...reads });
	if (task.observedMerge && (!remote || !confirmsObservation(task.observedMerge, remote.number, remote.pr)))
		return { task, line: `PR #${task.observedMerge.pr}: hand merge observation not confirmed` };
	if (task.mergeIntent) {
		if (gated?.mergeFacts !== undefined && originMoved(task, runner, repo))
			return { task, line: "merge intent pending: origin changed since gate; outcome unknown" };
		const { pr, head, method } = task.mergeIntent;
		const observed = remote?.pr;
		const current =
			observed && remote && !matchingMergePr(task, observed)
				? recordHandMerge(dir, runner, repo, by, task, remote)
				: recordMerge(dir, runner, repo, by, task, observed);
		if (current.handMerge) return { task: current, line: handMergeLine(current.handMerge) };
		const outcome =
			observed?.state === "OPEN" && matchingMergePr(task, observed)
				? "open at the gated commit; merge may retry after fresh checks"
				: observed?.state === "CLOSED"
					? "PR closed without merging; no retry"
					: "outcome unknown";
		return {
			task: current,
			pr: observed,
			line:
				current.state === "MERGED"
					? `PR #${pr}: merged`
					: `merge intent pending: PR #${pr} at ${head} (${method}); ${outcome}`,
		};
	}
	if (remote?.pr.state === "CLOSED") return { task, line: `PR #${remote.number}: closed without merging` };
	if (remote?.pr.state === "MERGED" && !FINISHED.includes(task.state)) {
		task = recordHandMerge(dir, runner, repo, by, task, remote);
		if (task.handMerge) return { task, line: handMergeLine(task.handMerge) };
		if (IDLE.includes(task.state) && handMergeOf(task, remote.pr) && !checkoutMerged(runner, task, remote.pr.head))
			return {
				task,
				line: `PR #${remote.number}: merged at ${remote.pr.head}, not confirmed to hold the checkout's work; not recorded`,
			};
		if (task.observedMerge) return { task, line: handMergeLine(task.observedMerge, "hand merge observed") };
		return { task, line: `PR #${remote.number}: merge outcome unknown` };
	}
	if (task.forward && task.state === "REPORTED") task = fastForwardTask(dir, runner, repo, by, task);
	if (task.updateIntent) {
		const { pr, head } = task.updateIntent;
		const observed = remote?.pr;
		if (updatedPr(task, observed)) {
			const current = recordUpdate(dir, runner, repo, by, task, observed!.head);
			const next =
				current.state === "ASKED(user)" ? "the worktree was left as it is" : "gate again once CI finishes";
			return { task: current, line: `PR #${pr}: updated to ${observed!.head}; ${next}` };
		}
		const outcome =
			observed?.state === "OPEN" && observed.head === head
				? "open at the gated commit; merge may retry the same pinned update"
				: "outcome unknown";
		return { task, line: `update intent pending: PR #${pr} at ${head}; ${outcome}` };
	}
	if (gated) {
		const updated = commit(dir, runner, by, (tasks) => {
			const current = tasks.get(task.id)!;
			if (
				current.state !== "GATED" ||
				current.run !== task.run ||
				current.gated?.head !== gated.head ||
				current.gated.pr !== gated.pr ||
				current.mergeIntent !== undefined ||
				current.updateIntent !== undefined
			)
				return undefined;
			const found = look(runner, current.checkout!);
			const localMoved = typeof found !== "string" && found.at.commit !== gated.head;
			const remoteMoved = remote !== undefined && remote.pr.head !== gated.head;
			if (localMoved || remoteMoved) return { type: "head-moved", task: task.id };
			return undefined;
		});
		task = updated.get(task.id)!;
	}
	const display = remote ?? (pinned === undefined ? taskPullRequest(forge, repo, head, reads) : undefined);
	if (!display || (!remote && display.pr.state !== "OPEN")) return { task, line: PR_UNKNOWN };
	const { number, pr } = display;
	const { status: ci } = assessCi(pr.checks, pr.checkSourcesUnknown ? undefined : rules);
	return { task, line: `PR #${number}: CI ${ci}; mergeability ${pr.mergeable}` };
}

function automaticCleanup(
	dir: string,
	runner: Runner,
	repo: string,
	by: Chief,
	snapshot: Task,
	pr?: PullRequest | null,
): { task: Task; cleanupLine?: string; worktreeGone?: boolean } {
	const { id, checkout, branch, base, gated } = snapshot;
	if (!checkout || !branch || !ownWorktree(snapshot.landing) || snapshot.worktree !== "made")
		return { task: snapshot, cleanupLine: undefined };
	if (snapshot.noAdapter && FINISHED.includes(snapshot.state))
		return {
			task: snapshot,
			cleanupLine: `kept: remote ${REMOTE} has no forge adapter, so cleanup is the user's command`,
		};
	let worktreeGone = false;
	const refuse = (reason: string, uncertain = false) => ({
		task: snapshot,
		cleanupLine: `${uncertain ? "outcome unknown" : worktreeGone ? "worktree removed; local branch was kept" : "kept"}: ${reason}`,
		worktreeGone,
	});
	if (snapshot.state !== "MERGED" && snapshot.state !== "DROPPED") return { task: snapshot, cleanupLine: undefined };
	if (snapshot.state === "MERGED") {
		if (snapshot.handMerge) return refuse("a merge recorded by hand is left to the user's cleanup");
		if (!pr) return refuse("merged PR cannot be read");
		if (pr.state !== "MERGED" || !matchingMergePr(snapshot, pr) || pr.mergeCommit !== snapshot.mergeCommit)
			return refuse("forge does not confirm the recorded merge");
	}
	if (checkout === repo) return refuse("the task checkout is the main checkout");
	const expected = snapshot.state === "MERGED" ? gated?.head : base;
	if (!expected || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expected))
		return refuse("expected branch tip cannot be read");
	const ref = `refs/heads/${branch}`;
	const tipMismatch =
		snapshot.state === "DROPPED"
			? "dropped branch tip differs from its base"
			: "local branch tip differs from the merged PR head";
	const update = (finish: boolean) =>
		commit(dir, runner, by, (tasks, _lease, attachedCheckouts) => {
			const task = tasks.get(id)!;
			if (
				task.state !== snapshot.state ||
				task.run !== snapshot.run ||
				task.worktree !== "made" ||
				task.checkout !== checkout ||
				task.branch !== branch ||
				task.base !== base ||
				task.mergeCommit !== snapshot.mergeCommit ||
				task.gated?.head !== gated?.head ||
				task.gated?.pr !== gated?.pr
			)
				return undefined;
			const release = lockCleanup(dir, runner, tasks, task);
			try {
				const [main, ...linked] = cleanupWorktrees(runner, repo);
				if (main[0] === `worktree ${checkout}`) throw new Refusal("the task checkout is the main checkout");
				const registered = linked.find((entry) => entry[0] === `worktree ${checkout}`);
				const missing = task.autoCleanup === "started" && !lstatSync(checkout, { throwIfNoEntry: false });
				worktreeGone = missing && !registered;
				if (!worktreeGone && !registered?.includes(`branch ${ref}`))
					throw new Refusal("the task worktree is not registered on its branch");
				const tip = cleanupTip(runner, repo, ref);
				if (tip === undefined && !worktreeGone) throw new Refusal("local branch tip cannot be read");
				if (tip !== undefined && tip !== expected) throw new Refusal(tipMismatch);
				const before = missing ? undefined : removableCheckout(runner, checkout, branch, attachedCheckouts).at;
				if (before && before.commit !== expected) throw new Refusal(tipMismatch);
				if (tip !== undefined && task.state === "DROPPED") {
					const shared = runner.exec(
						"git",
						[
							"for-each-ref",
							"--format=%(refname)%00%(symref)",
							`--contains=${expected}`,
							"refs/heads",
							"refs/tags",
							"refs/remotes",
						],
						{ cwd: repo },
					);
					const retained = shared.stdout.split("\n").some((entry) => {
						const [name, symref] = entry.split("\0");
						return name && name !== ref && symref === "";
					});
					if (shared.code !== 0 || shared.stderr.trim() || !retained)
						throw new Refusal("dropped branch base is not known to be reachable from another ref");
				}
				if (!finish) return task.autoCleanup === "started" ? undefined : { type: "auto-cleanup-started", task: id };
				if (task.autoCleanup !== "started") return undefined;
				if (!worktreeGone) {
					removeWorktree(runner, repo, checkout, before);
					worktreeGone = true;
				}
				rmSync(join(dir, "tasks", id, "scratch"), { recursive: true, force: true });
				if (tip !== undefined) {
					if (cleanupWorktrees(runner, repo).some((entry) => entry.includes(`branch ${ref}`)))
						throw new Refusal("the branch is checked out in another worktree");
					const deleted = runner.exec("git", ["update-ref", "--no-deref", "-d", ref, expected], { cwd: repo });
					if (deleted.code !== 0) throw new Refusal(deleted.stderr.trim());
				}
				return { type: "auto-cleaned", task: id };
			} finally {
				release();
			}
		}).get(id)!;
	try {
		const pending = snapshot.autoCleanup === "started" ? snapshot : update(false);
		return { task: pending.autoCleanup === "started" ? update(true) : pending, cleanupLine: undefined };
	} catch (error) {
		if (error instanceof UncertainRemoval) return refuse(error.message, true);
		if (!(error instanceof Refusal)) throw error;
		return refuse(error.message);
	}
}

function status(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	if (argv.length > 1 || (argv.length === 1 && argv[0].startsWith("-") && !["--all", "--short"].includes(argv[0])))
		throw new Refusal(
			"status takes nothing, --all, --short or a task; usage: chief.ts status [--all | --short | <task>]",
		);
	const taskId = argv.length === 1 && !argv[0].startsWith("-") ? argv[0] : undefined;
	const all = argv[0] === "--all" || taskId !== undefined;
	const short = argv[0] === "--short";
	const { repo, dir } = places(runner, cwd);
	const settings = config(dir);
	const { tasks, unexplained, stopping, open } = settle(dir, runner, by);
	const settingsLines = [
		...(settings.liveCap === LIVE_CAP ? [] : [`liveCap: ${settings.liveCap}`]),
		...(settings.ciFixCap === CI_FIX_CAP ? [] : [`ciFixCap: ${settings.ciFixCap}`]),
		...(settings.answerCap === ANSWER_CAP ? [] : [`answerCap: ${settings.answerCap}`]),
		...(settings.setupCommand === undefined ? [] : [`setupCommand: ${settings.setupCommand}`]),
		...(settings.titlePattern === undefined ? [] : [`titlePattern: ${settings.titlePattern.source}`]),
		...Object.entries(MERGE_DEFAULTS).flatMap(([key, value]) => {
			const method = settings[key as keyof typeof MERGE_DEFAULTS];
			return method === value ? [] : [`${key}: ${method}`];
		}),
	];
	if (taskId !== undefined && !tasks.has(taskId)) throw new Refusal(`there is no task ${taskId}; add it first`);
	if (tasks.size === 0) return [...(short ? [] : settingsLines), "no tasks"].join("\n");
	const now = runner.now();
	const rules = new Map<string, BranchRules | null | undefined>();
	const rulesOf = (base: string) => {
		if (!rules.has(base))
			rules.set(
				base,
				readForge(() => forgeOf(runner).branchRules(repo, base)),
			);
		return rules.get(base);
	};
	const behindMain = (task: Task) =>
		!!task.mergeCommit &&
		task.handMerge?.onTaskBase !== false &&
		(behindCount(runner, repo, task.pr!.base, task.mergeCommit) ?? 0) > 0;
	const listed = [...tasks.values()]
		.filter(
			(task) =>
				all || !finished(task) || task.worktree === "made" || task.boxlessWords !== undefined || behindMain(task),
		)
		.map((task) =>
			task.pr ? prStatus(dir, runner, repo, by, task, rulesOf) : { task, line: undefined, pr: undefined },
		)
		.map(({ task, line, pr }) => ({ line, ...automaticCleanup(dir, runner, repo, by, task, pr) }));
	const current = new Map([...tasks, ...listed.map(({ task }) => [task.id, task] as const)]);
	if (short) return shortStatus(current, listed, unexplained, now, behindMain);
	if (listed.length === 0)
		return [...settingsLines, `no unfinished tasks; --all lists ${tasks.size} finished`].join("\n");
	return [
		...(taskId === undefined ? settingsLines : []),
		...listed
			.filter(({ task }) => taskId === undefined || task.id === taskId)
			.sort((a, b) => Number(waitsOnUser(b.task)) - Number(waitsOnUser(a.task)))
			.flatMap(({ task, line, cleanupLine, worktreeGone }) => [
				`${task.id}: ${stateLabel(task, now)} (landing ${task.landing}${task.run ? `, run ${task.run}${task.unguarded ? ", unguarded" : ""}` : ""}${task.accepted || (task.state === "GATED" && task.gated) ? `, commit ${task.accepted ?? task.gated!.head}` : ""})`,
				...(task.pr ? [`  ${prLine(task.pr)}`, `  ${line}`] : []),
				...heldBack(current, task).map((dependency) => `  waits for ${waitLine(dependency)}`),
				...(task.mergeCommit
					? [
							`  merge commit ${task.mergeCommit}`,
							...(task.handMerge?.onTaskBase === false
								? []
								: mainBehind(runner, repo, task.pr!.base, task.mergeCommit)),
						]
					: []),
				...(overdue(task, now) ? [`  ${late(task)}`] : []),
				...(task.worktree === "made" && !worktreeGone
					? [`  worktree ${task.checkout}, on branch ${task.branch} made from ${task.base}`]
					: []),
				...(task.autoCleanup === "done" ? ["  automatic cleanup: worktree and local branch removed"] : []),
				...(cleanupLine?.split("\n").map((line, i) => `  ${i === 0 ? "automatic cleanup: " : ""}${line}`) ?? []),
				...(task.detail?.split("\n").map((line) => `  ${line}`) ?? []),
				...(task.request && !task.request.green
					? [
							`  approval requested: action ${JSON.stringify(task.request.action)} on target ${JSON.stringify(task.request.target)}`,
						]
					: []),
				...[greenRequestHolder(current, task.id)?.request?.green]
					.filter((green) => green !== undefined)
					.map(
						(green) =>
							`  approval requested: ${GREEN_ACTION}, with ${namesTasks(green.tasks.map((named) => named.id))}`,
					),
				...(task.denial
					? [
							`  denied: action ${JSON.stringify(task.denial.action)} on target ${JSON.stringify(task.denial.target)}`,
						]
					: []),
				...(task.state === "ACCEPTED" && task.landing === "branch" ? [`  ${landedLine(runner, repo, task)}`] : []),
				...new Set((all || !finished(task) ? task.approvals : []).map((a) => approvalLine(task, a))),
				...(task.green && (all || !finished(task)) && task.boxlessWords === undefined ? [greenLine(task)] : []),
				...(task.boxlessWords === undefined
					? []
					: [
							`  merged without a box, on the user's ${GREEN_ACTION_NAME}; the user's words: ${JSON.stringify(task.boxlessWords)}`,
						]),
				...(all || !finished(task) || task.boxlessWords !== undefined
					? answerLines(task.answers, JSON.stringify)
					: []
				).flatMap(({ head, asked, answered }, i) => [
					`  chief answer ${i + 1} of ${settings.answerCap} (${head})`,
					...(asked === undefined ? [] : [`    asked: ${asked}`]),
					`    answered: ${answered}`,
				]),
				...(unexplained.has(task.id) ? [`  ${blocked(task, unexplained.get(task.id)!)}`] : []),
				...(stopping.has(task.id) ? [`  ${stopping.get(task.id)}`] : []),
				...(task.attached ? [`  ${attachedLine(task)}`] : []),
				...(open.has(task.id) ? [`  ${stillOpen(open.get(task.id)!)}`] : []),
			]),
	].join("\n");
}

const NEEDS = ["needs the user", "needs the chief", "waiting"] as const;

type Need = (typeof NEEDS)[number];

const stateLabel = (task: Task, now: Date) => `${label(task)}${overdue(task, now) ? ", OVERDUE" : ""}`;

function shortStatus(
	tasks: Map<string, Task>,
	listed: { task: Task; line?: string; worktreeGone?: boolean }[],
	unexplained: Map<string, string>,
	now: Date,
	behindMain: (task: Task) => boolean,
): string {
	const rows = listed.flatMap(({ task, line, worktreeGone }) => {
		const step = nextStep(tasks, task, unexplained.has(task.id), now, behindMain, worktreeGone);
		if (!step) return [];
		const facts = [
			stateLabel(task, now),
			...(task.run ? [`run ${task.run}`] : []),
			...(line === undefined || line === PR_UNKNOWN || task.noAdapter ? [] : [shortPrFact(line)]),
		].join(", ");
		const tail = ` | next: ${step.next}`;
		const room = SHORT_COLUMNS - `  ${task.id}: `.length - tail.length;
		const fitted = facts.length > room ? `${facts.slice(0, Math.max(room - 1, 0))}…` : facts;
		return [{ need: step.need, line: `  ${task.id}: ${fitted}${tail}` }];
	});
	if (rows.length === 0)
		return `nothing to act on; status --all lists ${tasks.size} task${tasks.size === 1 ? "" : "s"}`;
	return NEEDS.flatMap((need) => {
		const lines = rows.filter((row) => row.need === need).map((row) => row.line);
		return lines.length ? [`${need}:`, ...lines] : [];
	}).join("\n");
}

const SHORT_COLUMNS = 100;

const shortPrFact = (line: string) =>
	line
		.replace(/; mergeability (?:MERGEABLE|UNKNOWN)$/, "")
		.replace("; mergeability ", "; ")
		.replace(/\b([a-f0-9]{7})(?:[a-f0-9]{33}|[a-f0-9]{57})\b/g, "$1");

function nextStep(
	tasks: Map<string, Task>,
	task: Task,
	unexplained: boolean,
	now: Date,
	behindMain: (task: Task) => boolean,
	worktreeGone?: boolean,
): { need: Need; next: string } | undefined {
	const { id, state } = task;
	const step = (need: Need, next: string) => ({ need, next });
	if (unexplained) return step("needs the chief", "reconcile");
	if (waitsOnUser(task))
		return step("needs the user", state === "ASKED(user)" ? `/chief answer ${id} <words>` : `/chief lift ${id}`);
	if (task.request || greenRequestHolder(tasks, id)) return step("needs the user", "approve in the box");
	if (overdue(task, now)) return step("needs the user", `cancel ${id}, or wait`);
	const holding = heldBack(tasks, task);
	if (holding.some((dependency) => dependency.state === "DROPPED" || mergedElsewhere(dependency)))
		return step("needs the user", `ask: /chief drop ${id}, or what it waits for instead`);
	if (finished(task)) {
		if (task.worktree === "made" && !worktreeGone) return step("needs the user", `/chief cleanup ${id}`);
		return behindMain(task) ? step("needs the chief", `status ${id}`) : undefined;
	}
	if (task.mergeIntent || task.updateIntent) return step("needs the chief", `status ${id}, then merge ${id}`);
	if (state === "QUEUED")
		return holding.length
			? step("waiting", `launch ${id} after ${holding.map((other) => other.id).join(", ")}`)
			: step("needs the chief", `launch ${id} --model <provider/id>`);
	if (state === "ASKED(chief)") return step("needs the chief", `answer or escalate ${id}`);
	if (state === "FAILED") return step("needs the chief", `round ${id}`);
	if (state === "GATED") return step("needs the chief", `merge ${id}`);
	if (state === "REPORTED")
		return task.pr && !task.noAdapter
			? step(waitsForCi(task) ? "waiting" : "needs the chief", `gate ${id}`)
			: step("needs the chief", `accept ${id}`);
	return step("waiting", `status ${id}`);
}

function approvalLine(task: Task, a: Task["approvals"][number]): string {
	const named = `action ${JSON.stringify(a.action)} on target ${JSON.stringify(a.target)}`;
	if (task.landing !== "pr" || task.noAdapter || !isMerge(a)) return `  approved: ${named}`;
	if (!a.pin) return `  void: ${named}, pinned to no commit; it approves no merge, and merge will not use it`;
	const at = `${named}, pinned to commit ${a.pin.head.slice(0, 7)}`;
	const { pr, base, head } = a.pin;
	const used =
		task.state === "MERGED" ? task.gated && { pr: task.gated.pr, head: task.gated.head } : usableMergeApproval(task);
	const usable = used?.pr === pr && used.head === head && task.pr?.base === base;
	return usable ? `  approved: ${at}` : `  void: ${at}; it no longer approves a merge, and merge will not use it`;
}

export function answerLines(
	answers: ChiefAnswer[],
	quote: (text: string) => string,
): { head: string; asked?: string; answered: string }[] {
	return answers.map(({ run, question, words, source, model }) => ({
		head: `run ${run}, model ${model === undefined || model === "unknown" ? "unknown" : quote(model)}, source ${source ? `${source.kind} ${quote(source.ref)}` : "not recorded"}`,
		...(question !== undefined && { asked: quote(question) }),
		answered: quote(words),
	}));
}

function state(argv: string[], runner: Runner, cwd: string): string {
	if (argv.length > 0) throw new Refusal("state takes nothing; usage: chief.ts state");
	const { repo, worktrees, dir } = places(runner, cwd);
	const { tasks, lease } = replay(dir);
	const held = lease?.held ? lease : undefined;
	const table = held && processes(runner);
	const top = runner.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
	const here = top.code === 0 ? topOf(top) : undefined;
	const now = runner.now();
	const view: StateView = {
		repo,
		worktrees,
		stateDir: dir,
		notes: join(dir, "notes"),
		...(held && {
			lease: {
				session: held.session,
				generation: held.generation,
				pid: held.holder.pid,
				process: table ? seenIn(table, held.holder) : "unclear",
				...(held.unguarded && { unguarded: true as const }),
			},
		}),
		tasks: [...tasks.values()].map((task) => {
			const live = LIVE.includes(task.state) || task.state === "STOPPING";
			const holding = heldBack(tasks, task);
			return {
				id: task.id,
				state: label(task),
				run: task.run,
				ended: task.endedRun,
				live,
				overdue: overdue(task, now),
				writing: live && task.checkout === here,
				finished: finished(task),
				waitsOnUser: waitsOnUser(task),
				finishedThisGeneration: finished(task) && !!held && task.finishedInGeneration === held.generation,
				waitsForCi: waitsForCi(task) && task.updated!.to,
				landing: task.landing,
				...(task.branch !== undefined && { branch: task.branch }),
				...(task.after && {
					after: task.after.map((id) => ({ id, holds: holding.some((other) => other.id === id) })),
				}),
				...(task.pr && {
					pr: {
						base: task.pr.base,
						head: task.pr.head,
						...(task.prNumber !== undefined && { number: task.prNumber }),
					},
				}),
				...(task.request && { request: task.request, requestOrder: task.requestOrder }),
				...(task.answers.length && { answers: task.answers }),
			};
		}),
	};
	return JSON.stringify(view);
}

const waitsForCi = (task: Task) => task.state === "REPORTED" && task.updated !== undefined;

function ciRead(argv: string[], runner: Runner, cwd: string): string {
	if (argv.length > 0) throw new Refusal("ci takes nothing; usage: chief.ts ci");
	const { repo, dir } = places(runner, cwd);
	const waiting = [...replay(dir).tasks.values()].filter(waitsForCi);
	if (waiting.length === 0) return "[]";
	const forge = forgeOf(runner);
	const reads = waiting.map((task): CiRead => {
		const rules = readForge(() => forge.branchRules(repo, task.pr!.base));
		const pr = readForge(() =>
			forge.pullRequest(repo, task.updated!.pr, { sources: !!rules?.checkSources?.length, attempts: false }),
		);
		if (!rules || !pr) return { task: task.id, ci: "unavailable", finished: false };
		const { status } = assessCi(pr.checks, pr.checkSourcesUnknown ? undefined : rules);
		const finished = pr.head !== task.updated!.from && (status === "passed" || status === "failed");
		return { task: task.id, head: pr.head, ci: status, finished };
	});
	return JSON.stringify(reads);
}

const attachedLine = (task: Task) =>
	`the user has session ${task.opened} open in ${task.checkout} (attach pid ${task.attached!.holder.pid}); no round starts on the task until they leave it`;

const stillOpen = (why: string) =>
	`the session cannot be told to be closed: ${why}; the task stays ATTACHED until it can`;

const blocked = (task: Task, why: string) =>
	`run ${task.run} is unexplained: ${why}; round, attach, cleanup and signalling wait until reconcile explains it`;

function reconcile(_argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { tasks, lines, unexplained, stopping, open } = settle(stateDir(runner, cwd), runner, by);
	for (const [id, why] of unexplained) lines.push(`task ${id}: ${blocked(tasks.get(id)!, why)}`);
	for (const [id, what] of stopping) lines.push(`task ${id}: ${what}`);
	for (const [id, why] of open) lines.push(`task ${id}: ${stillOpen(why)}`);
	return lines.join("\n") || "nothing to reconcile";
}

const STOP_WAIT_MS = 5_000;
const STOP_POLL_MS = 100;
const SIGNAL_LOOKS = 5;

function cancel(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id } = parse(argv, {}, "cancel <task>");
	const dir = stateDir(runner, cwd);
	const { run } = request(dir, runner, by, id, "cancel");
	const known = new Map<number, string>();
	commit(dir, runner, by, (tasks) => {
		const task = tasks.get(id)!;
		if (task.run !== run) throw new Refusal(`task ${id} has gone on from run ${run} to run ${task.run}; see status`);
		if (task.state === "RUNNING") {
			if (evidence(dir, task)) throw new Refusal(`run ${task.run} of task ${id} has ended; see status`);
			const owner = ownerOf(runner, task);
			if (owner.is === "unexplained")
				throw new Refusal(`task ${id} is RUNNING: cancel is not allowed; ${blocked(task, owner.why)}`);
			if (owner.is === "gone") throw new Refusal(`run ${task.run} of task ${id} has no process left; see status`);
		}
		const left = leftOf(runner, task, known);
		if (!left) throw new Refusal(`the processes of task ${id} cannot be told; nothing was signalled`);
		return { type: "cancel", task: id, ...(left.outside.length > 0 ? { others: left.outside } : {}) };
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

function request(
	dir: string,
	runner: Runner,
	by: Chief | undefined,
	id: string,
	command: CommandEvent | "cap-lifted" | "cleanup",
	only?: Parameters<typeof settle>[3],
): Task {
	const { tasks, unexplained } = settle(dir, runner, by, only);
	const task = tasks.get(id);
	if (!task) throw new Refusal(`there is no task ${id}; add it first`);
	guard(task, command);
	const why = unexplained.get(id);
	if (why) throw new Refusal(`task ${id} is ${label(task)}: ${asked(command)} is not allowed; ${blocked(task, why)}`);
	return task;
}

function attach(argv: string[], runner: Runner, cwd: string): string {
	const { task: id } = parse(argv, {}, "attach <task>");
	if (!runner.hasTerminal())
		throw new Refusal(
			`attach opens the session of task ${id} interactively, and this process has no terminal: the user runs \`chief.ts attach ${id}\` in a terminal of their own`,
		);
	const dir = stateDir(runner, cwd);
	if (!existsSync(dir)) throw new Refusal(`there is no task ${id}; add it first`);
	request(dir, runner, UNFENCED, id, "attach", (task, tasks) => {
		const checkout = tasks.get(id)?.checkout;
		return task.id === id || (checkout !== undefined && task.checkout === checkout);
	});
	const holder = identity(runner, process.pid);
	const group = processes(runner)?.get(process.pid)?.pgid;
	if (holder.start === null || group === undefined)
		throw new Refusal(
			`this process is not seen in the process table, so task ${id} could not be told to be attached`,
		);
	let release: () => void;
	mkdirSync(join(dir, "tasks", id), { recursive: true, mode: 0o700 });
	try {
		release = acquire(join(dir, "tasks", id, "run.lock"), 0);
	} catch (error) {
		if (!(error instanceof Held)) throw error;
		throw new Refusal(`a process holds the run lock of task ${id}, as a run of it or another attach does`);
	}
	try {
		const task = commit(dir, runner, UNFENCED, (tasks) => {
			const task = tasks.get(id)!;
			guard(task, "attach");
			if (task.opened === undefined) throw new Refusal(noSession(task));
			free(tasks, task, task.checkout);
			const now = look(runner, task.checkout!);
			if (typeof now === "string")
				throw new Refusal(
					`checkout ${task.checkout} of task ${id} cannot be read: ${now}; its session is opened nowhere else`,
				);
			return { type: "attach", task: id, holder, group };
		}).get(id)!;
		const { opened: session, checkout } = task as Required<Task>;
		let exit: number | undefined;
		let failure: unknown;
		try {
			exit = runner.openSession(session, checkout);
		} catch (error) {
			failure = error;
		}
		let recorded = false;
		const after = commit(dir, runner, UNFENCED, (tasks) => {
			const current = tasks.get(id)!;
			const mine = current.attached?.holder.pid === holder.pid && current.attached.holder.start === holder.start;
			recorded = current.state === "ATTACHED" && mine;
			return recorded ? detached(runner, current) : undefined;
		}).get(id)!;
		if (failure) throw failure;
		if (!recorded)
			throw new Error(
				`the session ${session} of task ${id} is over, and its detach was not this command's to record: the log no longer shows this attach; the task is ${label(after)}`,
			);
		const how = exit === 0 ? "" : `; pi exited with status ${exit}`;
		const found = after.state === "ASKED(user)" && after.finding ? `: ${after.detail}` : "";
		return `task ${id}: detached from session ${session}${how}; the task is ${label(after)}${found}`;
	} finally {
		release();
	}
}

type Command = (argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief) => string;

const COMMANDS: Record<string, Command> = {
	add,
	status,
	reconcile,
	launch,
	cancel,
	round,
	answer,
	escalate,
	accept,
	gate,
	merge,
	base,
	request: fileRequest,
	hold,
	resolve: resolveRequest,
	approve,
	withdraw,
	drop,
	lift,
	cleanup,
	release,
	guard: guardState,
};

function callerOf(argv: string[]): { session?: string; generation?: number; rest: string[] } {
	const said: Record<string, string> = {};
	let i = 0;
	for (; argv[i] === "--session" || argv[i] === "--generation"; i += 2) {
		const name = argv[i].slice(2);
		if (argv[i + 1] === undefined || name in said) throw new Refusal(`--${name} takes one value, once`);
		said[name] = argv[i + 1];
	}
	if (said.session !== undefined && !isSession(said.session))
		throw new Refusal(`--session ${JSON.stringify(said.session)} must be a session id with no space in it`);
	if (said.generation !== undefined && !isCount(said.generation))
		throw new Refusal(`--generation ${JSON.stringify(said.generation)} must be a whole number above 0`);
	const generation = said.generation === undefined ? undefined : Number(said.generation);
	return { session: said.session, generation, rest: argv.slice(i) };
}

export function main(
	argv: string[],
	runner: Runner,
	cwd: string,
	caller: Caller = "chief",
): { code: number; out: string } {
	try {
		const { session, generation, rest: said } = callerOf(argv);
		const [command, ...rest] = said;
		if (command === "claim") {
			if (session === undefined || generation !== undefined)
				throw new Refusal("claim takes --session and no --generation: the claim is given its generation");
			return { code: 0, out: claim(rest, runner, cwd, caller, session) };
		}
		if (command === "state") return { code: 0, out: state(rest, runner, cwd) };
		if (command === "ci") return { code: 0, out: ciRead(rest, runner, cwd) };
		if (command === "attach") {
			if (session !== undefined || generation !== undefined)
				throw new Refusal(
					"attach takes no --session and no --generation: it is the user's, typed at a terminal of their own, whoever is the chief",
				);
			return { code: 0, out: attach(rest, runner, cwd) };
		}
		const handler = command && Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
		if (!handler)
			return {
				code: 1,
				out: `usage: chief.ts ${CALLER} <claim|${Object.keys(COMMANDS).join("|")}> [options], or chief.ts state, or chief.ts ci, or chief.ts attach <task>`,
			};
		if (session === undefined || generation === undefined)
			throw new Refusal(
				`${command} is the chief's: give the session and generation that hold the chief lease, as chief.ts ${CALLER} ${command}`,
			);
		if (command === "cleanup" && rest.length > 1) {
			userOnly(caller, "removing a worktree", "the user types `/chief cleanup <task>`");
			let code = 0;
			const results = rest.map((id) => {
				try {
					return cleanup([id], runner, cwd, caller, { session, generation });
				} catch (error) {
					const refused = error instanceof Refusal;
					code = Math.max(code, refused ? 1 : 2);
					return `task ${id}: ${refused ? "refused" : "error"}: ${(error as Error).message}`;
				}
			});
			return { code, out: results.join("\n") };
		}
		return { code: 0, out: handler(rest, runner, cwd, caller, { session, generation }) };
	} catch (error) {
		if (error instanceof Refusal) return { code: 1, out: `refused: ${error.message}` };
		return { code: 2, out: `error: ${(error as Error).message}` };
	}
}

function runEnv(unguarded: boolean): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, [ME_PI_UNATTENDED]: "1" };
	delete env[ME_PI_CHIEF_GUARD_CHECK];
	if (unguarded) env[ME_PI_GUARD] = GUARD_OFF;
	else delete env[ME_PI_GUARD];
	return env;
}

async function startPi(
	taskDir: string,
	runDir: string,
	task: { session: string; model: string; checkout: string; unguarded: boolean },
) {
	const prompt = readFileSync(join(taskDir, "contract.md"), "utf8");
	const files: number[] = [];
	const env = runEnv(task.unguarded);
	try {
		files.push(openSync(join(runDir, "stream.jsonl"), "w", 0o600));
		files.push(openSync(join(runDir, "stderr.log"), "w", 0o600));
		const pi = spawn("pi", ["-p", "--mode", "json", "--session-id", task.session, "--model", task.model, prompt], {
			cwd: task.checkout,
			env,
			stdio: ["ignore", files[0], files[1]],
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

export async function wrap(argv: string[], runner: Runner): Promise<void> {
	const [dir, id, runArg] = argv;
	const run = Number(runArg);
	const taskDir = join(dir, "tasks", id);
	const runDir = runDirOf(dir, id, run);
	const release = acquire(join(taskDir, "run.lock"), 0);
	try {
		const wrapper = identity(runner, process.pid);
		const task = commit(dir, runner, UNFENCED, (tasks) => {
			const task = tasks.get(id);
			if (task?.state !== "LAUNCHING" || task.run !== run || !task.session || !task.model || !task.checkout)
				throw new Error(`task ${id} is not launching run ${run}; nothing started`);
			const known = task.wrapper?.pid === wrapper.pid && task.wrapper.start === wrapper.start;
			return known ? undefined : { type: "wrapper-started", task: id, run, wrapper };
		}).get(id)!;
		const { session, model, checkout, unguarded } = task as Required<Task>;
		let started: Awaited<ReturnType<typeof startPi>>;
		try {
			for (const name of ["report.md", "exit", "checkout.json"])
				if (lstatSync(join(runDir, name), { throwIfNoEntry: false }))
					throw new Error(`${join(runDir, name)} exists before the run started`);
			started = await startPi(taskDir, runDir, { session, model, checkout, unguarded });
		} catch (error) {
			const detail = (error as Error).message;
			commit(dir, runner, UNFENCED, () => ({ type: "launch-failed", task: id, run, detail }));
			throw error;
		}
		const { pi, exit } = started;
		try {
			const identities = { wrapper, pi: identity(runner, pi.pid!) };
			commit(dir, runner, UNFENCED, () => ({ type: "run-started", task: id, run, ...identities }));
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

export async function cli() {
	if (process.argv[2] === "wrap") await wrap(process.argv.slice(3), systemRunner);
	else {
		const result = main(process.argv.slice(2), systemRunner, process.cwd());
		process.stdout.write(`${result.out}\n`);
		process.exitCode = result.code;
	}
}

if (import.meta.main) await cli();
