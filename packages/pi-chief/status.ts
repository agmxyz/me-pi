import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { isMerge } from "./contract.ts";
import { automaticCleanup, prStatus, readTaskCi } from "./delivery.ts";
import type { Forge } from "./forge.ts";
import { behindCount, landedLine, look, places, topOf } from "./git.ts";
import { blocked, processStatus, settle, stillOpen } from "./process.ts";
import {
	config,
	DEFAULTED_METHOD,
	finished,
	greenRequestHolder,
	heldBack,
	label,
	mergedElsewhere,
	mergeMethodOf,
	namesTasks,
	replay,
	runDirOf,
	usableMergeApproval,
	waitLine,
} from "./store.ts";
import {
	ANSWER_CAP,
	type Chief,
	type ChiefAnswer,
	type ChiefConfig,
	CI_FIX_CAP,
	type CiRead,
	type DecisionView,
	FAILURE_CAP,
	GREEN_ACTION,
	GREEN_ACTION_NAME,
	type GreenVoid,
	isPlainTask,
	LIVE,
	LIVE_CAP,
	type Places,
	type PrFields,
	Refusal,
	type Runner,
	type StateView,
	type Task,
	UNBORN,
} from "./types.ts";

const GREEN_WHY: Record<GreenVoid, string> = {
	"asked-user": "the task waited on the user (ASKED(user))",
	"failed-twice": "the task failed twice in a row",
	hold: "the chief called hold",
};

const NEEDS = ["needs the user", "needs the chief", "waiting"] as const;

type Need = (typeof NEEDS)[number];

const SHORT_COLUMNS = 100;

function greenLine(task: Task): string {
	const { words, voided, lapsed } = task.green!;
	const why = voided ?? (lapsed && { why: lapsed, reason: undefined });
	if (!why)
		return `  merge when green: approved by the user, with no commit pinned; the user's words: ${JSON.stringify(words)}`;
	const reason = why.reason === undefined ? "" : `: ${JSON.stringify(why.reason)}`;
	return `  merge when green: voided, ${GREEN_WHY[why.why]}${reason}; only a new approval from the user restores it`;
}

function mainBehind(runner: Runner, repo: string, base: string, tip: string): string[] {
	const behind = behindCount(runner, repo, base, tip);
	if (behind === undefined) return [`  main checkout: ${base} behind count unknown`];
	return behind ? [`  main checkout: ${base} is ${behind} commit${behind === 1 ? "" : "s"} behind`] : [];
}

const overdue = (task: Task, now: Date) =>
	LIVE.includes(task.state) && now.getTime() - Date.parse(task.since!) > task.deadline * 60_000;

const STREAM_TAIL = 512 * 1024;

const TOOL_HEAD = 60;

const TOOL_NAME = 24;

const PROGRESS = new Set([
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_end",
]);

type StreamEvent = {
	type?: unknown;
	toolCallId?: unknown;
	toolName?: unknown;
	args?: Record<string, unknown>;
	partialResult?: unknown;
	timestamp?: unknown;
	entry?: { timestamp?: unknown };
};

function readTail(path: string): { text: string; cut: boolean; written: number } | undefined {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
		const { size, mtimeMs } = stat;
		const start = Math.max(0, size - STREAM_TAIL);
		const bytes = Buffer.alloc(size - start);
		let read = 0;
		while (read < bytes.length) {
			const n = readSync(fd, bytes, read, bytes.length - read, start + read);
			if (n === 0) break;
			read += n;
		}
		return { text: bytes.subarray(0, read).toString("utf8"), cut: start > 0, written: mtimeMs };
	} finally {
		closeSync(fd);
	}
}

function parseEvent(line: string): StreamEvent | undefined {
	try {
		const event = JSON.parse(line);
		return typeof event === "object" && event !== null ? event : undefined;
	} catch {
		return undefined;
	}
}

function stampOf(event: StreamEvent): number | undefined {
	const stamp = event.entry?.timestamp ?? event.timestamp;
	const at = typeof stamp === "string" ? Date.parse(stamp) : Number.NaN;
	return Number.isFinite(at) ? at : undefined;
}

const ESCAPES = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[ -/]*[0-~]/g;

function plain(text: string, max: number): string {
	const chars = [
		...text
			.replace(ESCAPES, "")
			.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
			.replace(/\s+/g, " ")
			.trim(),
	];
	return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`;
}

function toolOf(event: StreamEvent): string {
	const name = (typeof event.toolName === "string" && plain(event.toolName, TOOL_NAME)) || "unknown";
	const args = event.args && typeof event.args === "object" ? event.args : {};
	const arg = ["command", "path", "task", "name"].map((key) => args[key]).find((value) => typeof value === "string");
	const head = typeof arg === "string" ? plain(arg.split("\n")[0], TOOL_HEAD) : "";
	return head ? `${name} ${JSON.stringify(head)}` : name;
}

export function lastProgress(path: string, since: number): { at: number; tool?: string } | undefined {
	const tail = readTail(path);
	if (!tail) return undefined;
	const lines = tail.text.split("\n");
	const unfinished = lines.pop() !== "";
	if (tail.cut) lines.shift();
	const output = new Map<unknown, string>();
	let progressed = unfinished;
	let after: number | undefined;
	let tool: string | undefined;
	for (const line of lines) {
		const event = parseEvent(line);
		if (!event) continue;
		if (event.type === "tool_execution_start") tool = toolOf(event);
		const update = event.type === "tool_execution_update";
		const shown = JSON.stringify(event.partialResult ?? null);
		const newOutput = update && (output.has(event.toolCallId) ? output.get(event.toolCallId) !== shown : !tail.cut);
		if (update) output.set(event.toolCallId, shown);
		if (newOutput || PROGRESS.has(event.type as string)) {
			progressed = true;
			after = undefined;
		} else after ??= stampOf(event);
	}
	if (unfinished) after = undefined;
	const at = !progressed && !tail.cut ? since : (after ?? tail.written);
	return { at: Math.max(at, since), ...(tool && { tool }) };
}

function stallOf(dir: string, task: Task, now: Date): string | undefined {
	if (!LIVE.includes(task.state)) return undefined;
	const since = Date.parse(task.since!);
	if (now.getTime() - since < task.stall * 60_000) return undefined;
	const progress = lastProgress(join(runDirOf(dir, task.id, task.run), "stream.jsonl"), since);
	if (!progress) return undefined;
	const { at, tool } = progress;
	const minutes = Math.floor((now.getTime() - at) / 60_000);
	if (minutes < task.stall) return undefined;
	return `STALLED: no progress for ${minutes} min; last tool: ${tool ?? "none"}`;
}

const late = (task: Task) => `run ${task.run} is past its deadline of ${task.deadline} minutes; nothing was stopped`;

const waitsOnUser = (task: Task) =>
	task.state === "ASKED(user)" || (task.state === "FAILED" && task.failures >= FAILURE_CAP);

const prLine = ({ base, head, issues }: PrFields) =>
	`base ${base}, head branch ${head}, ${issues.length ? `issues ${issues.map((n) => `#${n}`).join(", ")}` : "no issues"}`;

const stateLabel = (task: Task, now: Date, stalls: Map<string, string>) =>
	`${label(task)}${overdue(task, now) ? ", OVERDUE" : ""}${stalls.has(task.id) ? ", STALLED" : ""}`;

const shortPrFact = (line: string) =>
	line
		.replace(/; mergeability (?:MERGEABLE|UNKNOWN)$/, "")
		.replace("; mergeability ", "; ")
		.replace(/\b([a-f0-9]{7})(?:[a-f0-9]{33}|[a-f0-9]{57})\b/g, "$1");

const mergesNext = (task: Task) => task.state === "GATED" && task.mergeIntent === undefined;

function methodLine(tasks: Map<string, Task>, task: Task, settings: ChiefConfig): string {
	const { method, source } = mergeMethodOf(tasks, task, settings);
	return `merge method: ${method} (${source})`;
}

const waitsForCi = (task: Task) => task.state === "REPORTED" && task.updated !== undefined;

const attachedLine = (task: Task) =>
	`the user has session ${task.opened} open in ${task.checkout} (attach pid ${task.attached!.holder.pid}); no round starts on the task until they leave it`;

function nextStep(
	tasks: Map<string, Task>,
	task: Task,
	unexplained: boolean,
	now: Date,
	stalls: Map<string, string>,
	behindMain: (task: Task) => boolean,
	worktreeGone?: boolean,
): { need: Need; next: string } | undefined {
	const { id, state } = task;
	const step = (need: Need, next: string) => ({ need, next });
	if (unexplained) return step("needs the chief", "reconcile");
	if (waitsOnUser(task))
		return step(
			"needs the user",
			state === "ASKED(user)" ? `propose ${id} answer --suggestion <words>` : `propose ${id} lift`,
		);
	if (task.request || greenRequestHolder(tasks, id)) return step("needs the user", "approve in the box");
	if (overdue(task, now)) return step("needs the user", `cancel ${id}, or wait`);
	if (stalls.has(id)) return step("needs the chief", `status ${id}`);
	const holding = heldBack(tasks, task);
	if (holding.some((dependency) => dependency.state === "DROPPED" || mergedElsewhere(dependency)))
		return step("needs the user", `ask: propose ${id} drop, or what it waits for instead`);
	if (finished(task)) {
		if (task.worktree === "made" && !worktreeGone) return step("needs the user", `propose ${id} cleanup`);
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

function shortStatus(
	tasks: Map<string, Task>,
	listed: { task: Task; line?: string; unknown?: true; worktreeGone?: boolean }[],
	unexplained: Map<string, string>,
	now: Date,
	stalls: Map<string, string>,
	behindMain: (task: Task) => boolean,
	settings: ChiefConfig,
): string {
	const rows = listed.flatMap(({ task, line, unknown, worktreeGone }) => {
		const step = nextStep(tasks, task, unexplained.has(task.id), now, stalls, behindMain, worktreeGone);
		if (!step) return [];
		const facts = [
			stateLabel(task, now, stalls),
			...(task.run ? [`run ${task.run}`] : []),
			...(mergesNext(task) ? [`merge method ${mergeMethodOf(tasks, task, settings).method}`] : []),
			...(line === undefined || unknown || task.noAdapter ? [] : [shortPrFact(line)]),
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

export type StatusView = { mode: "default" } | { mode: "all" } | { mode: "short" } | { mode: "task"; taskId: string };

export function renderStatus(runner: Runner, cwd: string, forge: Forge, by: Chief, view: StatusView): string {
	const taskId = view.mode === "task" ? view.taskId : undefined;
	const all = view.mode === "all" || view.mode === "task";
	const short = view.mode === "short";
	const { repo, dir } = places(runner, cwd);
	const settings = config(dir);
	const { tasks, unexplained, stopping, open } = settle(dir, runner, by);
	const settingsLines = [
		...(settings.liveCap === LIVE_CAP ? [] : [`liveCap: ${settings.liveCap}`]),
		...(settings.ciFixCap === CI_FIX_CAP ? [] : [`ciFixCap: ${settings.ciFixCap}`]),
		...(settings.answerCap === ANSWER_CAP ? [] : [`answerCap: ${settings.answerCap}`]),
		...(settings.setupCommand === undefined ? [] : [`setupCommand: ${settings.setupCommand}`]),
		...(settings.teardownCommand === undefined ? [] : [`teardownCommand: ${settings.teardownCommand}`]),
		...(settings.titlePattern === undefined ? [] : [`titlePattern: ${settings.titlePattern.source}`]),
		...([...tasks.values()].some((task) => task.landing === "pr" && !finished(task))
			? (["taskMergeMethod", "specMergeMethod"] as const)
			: []
		).map(
			(key) =>
				`${key}: ${settings[key]}${settings.defaultedMergeMethods.includes(key) ? ` (${DEFAULTED_METHOD})` : ""}`,
		),
	];
	if (taskId !== undefined && !tasks.has(taskId)) throw new Refusal(`there is no task ${taskId}; add it first`);
	if (tasks.size === 0) return [...(short ? [] : settingsLines), "no tasks"].join("\n");
	const now = runner.now();
	const rulesCache = new Map<string, ReturnType<Forge["branchRules"]> | undefined>();
	const behindMain = (task: Task) =>
		!!task.mergeCommit &&
		task.handMerge?.onTaskBase !== false &&
		(behindCount(runner, repo, task.pr!.base, task.mergeCommit) ?? 0) > 0;
	const listed = [...tasks.values()]
		.filter(
			(task) =>
				all ||
				!finished(task) ||
				task.worktree === "made" ||
				(!short && task.boxlessWords !== undefined) ||
				behindMain(task),
		)
		.map((task) =>
			task.pr
				? prStatus(dir, runner, repo, forge, by, task, rulesCache)
				: { task, line: undefined, pr: undefined, unknown: undefined },
		)
		.map(({ task, line, pr, unknown }) => ({ line, unknown, ...automaticCleanup(dir, runner, repo, by, task, pr) }));
	const current = new Map([...tasks, ...listed.map(({ task }) => [task.id, task] as const)]);
	const stalls = new Map(
		listed.flatMap(({ task }) => {
			const stall = stallOf(dir, task, now);
			return stall === undefined ? [] : [[task.id, stall] as const];
		}),
	);
	if (short) return shortStatus(current, listed, unexplained, now, stalls, behindMain, settings);
	if (listed.length === 0)
		return [...settingsLines, `no unfinished tasks; --all lists ${tasks.size} finished`].join("\n");
	return [
		...(taskId === undefined ? settingsLines : []),
		...listed
			.filter(({ task }) => taskId === undefined || task.id === taskId)
			.sort((a, b) => Number(waitsOnUser(b.task)) - Number(waitsOnUser(a.task)))
			.flatMap(({ task, line, cleanupLine, worktreeGone }) => [
				`${task.id}: ${stateLabel(task, now, stalls)} (landing ${task.landing}${task.run ? `, run ${task.run}${task.guarded ? ", guarded" : ""}` : ""}${!isPlainTask(task) && (task.accepted || (task.state === "GATED" && task.gated)) ? `, commit ${task.accepted ?? task.gated!.head}` : ""})`,
				...(task.pr ? [`  ${prLine(task.pr)}`, `  ${line}`] : []),
				...(mergesNext(task) ? [`  ${methodLine(current, task, settings)}`] : []),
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
				...(stalls.has(task.id) ? [`  ${stalls.get(task.id)}`] : []),
				...(task.worktree === "made" && !worktreeGone
					? [`  worktree ${task.checkout}, on branch ${task.branch} made from ${task.base}`]
					: []),
				...(task.autoCleanup === "done" ? ["  automatic cleanup: worktree and local branch removed"] : []),
				...(cleanupLine?.split("\n").map((line, i) => `  ${i === 0 ? "automatic cleanup: " : ""}${line}`) ?? []),
				...(task.detail?.split("\n").map((line) => `  ${line}`) ?? []),
				...(task.state === "FAILED" && task.resumeAfter
					? [`  quota cooldown: resume after ${task.resumeAfter}`]
					: []),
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

export interface Where extends Places {
	here: string | undefined;
}

export function whereOf(runner: Runner, cwd: string): Where {
	const at = places(runner, cwd);
	if (at.kind === "plain") return { ...at, here: at.repo };
	const top = runner.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
	return { ...at, here: top.code === 0 ? topOf(top) : undefined };
}

export function stateView(runner: Runner, cwd: string, at: Where = whereOf(runner, cwd)): StateView {
	const { kind, repo, worktrees, dir, here } = at;
	const { tasks, lease } = replay(dir);
	const held = lease?.held ? lease : undefined;
	const now = runner.now();
	return {
		kind,
		repo,
		worktrees,
		stateDir: dir,
		notes: join(dir, "notes"),
		...(held && {
			lease: {
				session: held.session,
				generation: held.generation,
				pid: held.holder.pid,
				process: processStatus(runner, held.holder),
				...(held.guarded && { guarded: true as const }),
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
				stalled: stallOf(dir, task, now) ?? false,
				writing: live && task.checkout === here,
				finished: finished(task),
				waitsOnUser: waitsOnUser(task),
				finishedThisGeneration: finished(task) && !!held && task.finishedInGeneration === held.generation,
				waitsForCi: waitsForCi(task) && task.updated!.to,
				...(task.state === "FAILED" && {
					reason: task.reason,
					...(task.detail !== undefined && { detail: task.detail }),
					...(task.resumeAfter !== undefined && { resumeAfter: task.resumeAfter }),
				}),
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
				...(task.decision && { decision: task.decision, decisionOrder: task.decisionOrder }),
				...(task.answers.length && { answers: task.answers }),
			};
		}),
	};
}

export function readCi(runner: Runner, cwd: string, forge: Forge): CiRead[] {
	const { repo, dir } = places(runner, cwd);
	const waiting = [...replay(dir).tasks.values()].filter(waitsForCi);
	return waiting.map((task) => readTaskCi(forge, repo, task));
}

function unpushed(runner: Runner, repo: string, branch: string, base: string | undefined): number | string {
	const from = base === undefined || base === UNBORN ? [] : [base];
	const counted = runner.exec(
		"git",
		["rev-list", "--count", `refs/heads/${branch}`, "--not", "--remotes", ...from, "--"],
		{ cwd: repo },
	);
	return counted.code === 0 ? Number(counted.stdout.trim()) : `unknown: ${counted.stderr.trim()}`;
}

export function decisionView(runner: Runner, cwd: string, id: string): DecisionView {
	const { repo, dir } = places(runner, cwd);
	const task = replay(dir).tasks.get(id);
	if (!task) throw new Refusal(`there is no task ${id}; add it first`);
	if (!task.decision) throw new Refusal(`task ${id} has no decision pending`);
	const kept = task.worktree === "made" && task.checkout !== undefined;
	const now = task.checkout !== undefined && task.worktree !== "removed" ? look(runner, task.checkout) : undefined;
	const branch = !isPlainTask(task) && task.branch !== undefined ? task.branch : undefined;
	return {
		task: id,
		...task.decision,
		state: label(task),
		landing: task.landing,
		...(task.detail !== undefined && { detail: task.detail }),
		...(task.pr && {
			pr: { base: task.pr.base, head: task.pr.head, ...(task.prNumber !== undefined && { number: task.prNumber }) },
		}),
		...(kept && { worktree: task.checkout }),
		...(branch !== undefined && { branch, unpushed: unpushed(runner, repo, branch, task.base) }),
		...(now !== undefined && { uncommitted: typeof now === "string" ? `unknown: ${now}` : now.changes }),
	};
}
