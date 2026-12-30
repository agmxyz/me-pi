import { join } from "node:path";
import { isMerge } from "./contract.ts";
import {
	allowedMergeMethods,
	automaticCleanup,
	baseConfig,
	baseRules,
	mergeAuthority,
	protectedBase,
	prStatus,
	readTaskCi,
} from "./delivery.ts";
import type { BranchRules, Forge } from "./forge.ts";
import { tryForge } from "./forge.ts";
import {
	behindCount,
	configRef,
	fastForwardMain,
	fastForwardMainHold,
	landedLine,
	places,
	repoConfig,
	topOf,
} from "./git.ts";
import { blocked, processStatus, settle } from "./process.ts";
import { lastProgress, overdue, stallOf } from "./stall.ts";
import {
	atFailureCap,
	eligibility,
	finished,
	greenRequestHolder,
	heldBack,
	label,
	liftable,
	mergedElsewhere,
	mergeMethodOf,
	namesTasks,
	replay,
	untrusted,
	usableMergeApproval,
	waitLine,
} from "./store.ts";
import {
	ANSWER_CAP,
	type CiRead,
	CONFIG_FILE,
	GREEN_ACTION,
	GREEN_ACTION_NAME,
	type GreenVoid,
	isPlainTask,
	LEGACY_LANDING,
	LIVE,
	type Places,
	type PrFields,
	Refusal,
	type RepoConfig,
	type Repoctl,
	type RepoctlAnswer,
	type RepoctlConfig,
	type Runner,
	type State,
	type StateView,
	type Task,
} from "./types.ts";

const GREEN_WHY: Record<GreenVoid, string> = {
	"asked-user": "the task waited on the user (ASKED(user))",
	"failed-twice": "the task failed twice in a row",
	hold: "the repoctl called hold",
};

const NEEDS = ["needs the user", "needs the repoctl", "waiting"] as const;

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

function mainBehind(base: string, behind: number | undefined, held?: string): string[] {
	if (behind === undefined) return [`  main checkout: ${base} behind count unknown`];
	if (!behind) return [];
	const why = held === undefined ? "" : `; fast-forward held: ${held}`;
	return [`  main checkout: ${base} is ${behind} commit${behind === 1 ? "" : "s"} behind${why}`];
}

export { lastProgress };

const late = (task: Task) => `run ${task.run} is past its deadline of ${task.deadline} minutes; nothing was stopped`;

export const waitsOnUser = (task: Task) =>
	task.state === "ASKED(user)" || (task.state === "FAILED" && atFailureCap(task));

const prLine = ({ base, head, issues }: PrFields) =>
	`base ${base}, head branch ${head}, ${issues.length ? `issues ${issues.map((n) => `#${n}`).join(", ")}` : "no issues"}`;

const stateLabel = (task: Task, now: Date, stalls: Map<string, string>) =>
	`${label(task)}${overdue(task, now) ? ", OVERDUE" : ""}${stalls.has(task.id) ? ", STALLED" : ""}`;

const shortPrFact = (line: string) =>
	line
		.replace(/; mergeability (?:MERGEABLE|UNKNOWN)$/, "")
		.replace("; mergeability ", "; ")
		.replace(/\b([a-f0-9]{7})(?:[a-f0-9]{33}|[a-f0-9]{57})\b/g, "$1");

const LEGACY_STUCK: State[] = ["QUEUED", "FAILED", "ASKED(repoctl)", "ASKED(user)"];

const mergesNext = (task: Task) => task.state === "GATED" && task.mergeIntent === undefined;

type MethodOf = (task: Task) => ReturnType<typeof mergeMethodOf>;

const methodLine = (methodOf: MethodOf, task: Task) => {
	const { method, source } = methodOf(task);
	return `merge method: ${method ?? "unknown"} (${source})`;
};

const waitsForCi = (task: Task) => task.state === "REPORTED" && task.updated !== undefined;

function nextStep(
	tasks: Map<string, Task>,
	task: Task,
	unexplained: boolean,
	now: Date,
	stalls: Map<string, string>,
	behindMain: (task: Task) => boolean,
	refusals: Map<string, string>,
	worktreeGone?: boolean,
): { need: Need; next: string } | undefined {
	const { id, state } = task;
	const step = (need: Need, next: string) => ({ need, next });
	if (unexplained) return step("needs the repoctl", `status ${id}`);
	const requested = !!task.request || !!greenRequestHolder(tasks, id);
	if (task.landing === LEGACY_LANDING && LEGACY_STUCK.includes(state))
		return step("needs the user", requested ? "approve in the box" : `ask: /repoctl drop ${id}`);
	if (waitsOnUser(task))
		return step("needs the user", `ask: /repoctl ${state === "ASKED(user)" ? `answer ${id} <words>` : `lift ${id}`}`);
	if (requested) return step("needs the user", "approve in the box");
	if (overdue(task, now)) return step("needs the user", `cancel ${id}, or wait`);
	if (stalls.has(id)) return step("needs the repoctl", `status ${id}`);
	const holding = heldBack(tasks, task);
	if (holding.some((dependency) => dependency.state === "DROPPED" || mergedElsewhere(dependency)))
		return step("needs the user", `ask: /repoctl drop ${id}, or what it waits for instead`);
	if (finished(task)) {
		if (task.worktree === "made" && !worktreeGone) return step("needs the user", `ask: /repoctl cleanup ${id}`);
		return behindMain(task) ? step("needs the repoctl", `status ${id}`) : undefined;
	}
	if (task.mergeIntent || task.updateIntent) return step("needs the repoctl", `status ${id}, then merge ${id}`);
	if (state === "QUEUED")
		return holding.length
			? step("waiting", `launch ${id} after ${holding.map((other) => other.id).join(", ")}`)
			: step("needs the repoctl", `launch ${id} --model <provider/id>`);
	if (state === "ASKED(repoctl)") return step("needs the repoctl", `answer or escalate ${id}`);
	if (state === "FAILED")
		return step(
			"needs the repoctl",
			task.reason === "provider" ? `round ${id} --model <provider/id>` : `round ${id}`,
		);
	if (state === "GATED") return step("needs the repoctl", refusals.has(id) ? `request ${id} --merge` : `merge ${id}`);
	if (state === "REPORTED") {
		const orLift = liftable(task) ? `, or ask: /repoctl lift ${id}` : "";
		return task.pr && !task.noAdapter
			? step(waitsForCi(task) ? "waiting" : "needs the repoctl", `gate ${id}${orLift}`)
			: step("needs the repoctl", `accept ${id}${orLift}`);
	}
	return step("waiting", `status ${id}`);
}

function shortStatus(
	tasks: Map<string, Task>,
	listed: { task: Task; line?: string; unknown?: true; worktreeGone?: boolean }[],
	unexplained: Map<string, string>,
	now: Date,
	stalls: Map<string, string>,
	behindMain: (task: Task) => boolean,
	methodOf: MethodOf,
	refusals: Map<string, string>,
): string {
	const rows = listed.flatMap(({ task, line, unknown, worktreeGone }) => {
		const step = nextStep(tasks, task, unexplained.has(task.id), now, stalls, behindMain, refusals, worktreeGone);
		if (!step) return [];
		const facts = [
			stateLabel(task, now, stalls),
			...(task.run ? [`run ${task.run}`] : []),
			...(mergesNext(task) ? [`merge method ${methodOf(task).method ?? "unknown"}`] : []),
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
	answers: RepoctlAnswer[],
	quote: (text: string) => string,
): { head: string; asked?: string; answered: string }[] {
	return answers.map(({ run, question, words, source, model }) => ({
		head: `run ${run}, model ${model === undefined || model === "unknown" ? "unknown" : quote(model)}, source ${source ? `${source.kind} ${quote(source.ref)}` : "not recorded"}`,
		...(question !== undefined && { asked: quote(question) }),
		answered: quote(words),
	}));
}

function configLines(settings: RepoctlConfig, distrust: string | undefined): string[] {
	const { base, setup, check, maxParallel, autoMerge } = settings;
	return [
		...(base === undefined ? [] : [`base: ${base}`]),
		...(setup === undefined ? [] : [`setup: ${setup}`]),
		...(check === undefined ? [] : [`check: ${check}`]),
		...(maxParallel === undefined ? [] : [`maxParallel: ${maxParallel}`]),
		...(autoMerge ? ["autoMerge: true"] : []),
		...(distrust === undefined ? [] : [`untrusted: ${distrust}`]),
	];
}

export type StatusView = { mode: "default" } | { mode: "all" } | { mode: "short" } | { mode: "task"; taskId: string };

export function renderStatus(runner: Runner, cwd: string, forge: Forge, by: Repoctl, view: StatusView): string {
	const taskId = view.mode === "task" ? view.taskId : undefined;
	const all = view.mode === "all" || view.mode === "task";
	const short = view.mode === "short";
	const at = places(runner, cwd);
	const { repo, dir } = at;
	const config = repoConfig(runner, at);
	const { tasks, unexplained, stopping } = settle(dir, runner, by);
	const { trusted } = replay(dir);
	const baseDistrust = [
		...new Set([...tasks.values()].filter((task) => task.pr && !finished(task)).map(configRef)),
	].flatMap((ref) => {
		if (runner.exec("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: repo }).code !== 0)
			return [`unread: ${ref} is not fetched, so its ${CONFIG_FILE} is unknown until a launch or round fetches it`];
		let base: RepoConfig;
		try {
			base = repoConfig(runner, at, ref);
		} catch (error) {
			if (!(error instanceof Refusal)) throw error;
			return [`invalid: ${error.message}`];
		}
		const why = base.sha256 === config.sha256 ? undefined : untrusted(trusted, base);
		return why === undefined ? [] : [`untrusted: ${why}`];
	});
	const settingsLines = [...configLines(config.settings, untrusted(trusted, config)), ...baseDistrust];
	if (taskId !== undefined && !tasks.has(taskId)) throw new Refusal(`there is no task ${taskId}; add it first`);
	if (tasks.size === 0) return [...(short ? [] : settingsLines), "no tasks"].join("\n");
	const now = runner.now();
	const behindCounts = new Map<string, number | undefined>();
	const fastForwardHeld = new Map<string, string>();
	const measureBehind = (task: Task) => {
		if (!task.mergeCommit || !task.pr || task.handMerge?.onTaskBase === false) return;
		const base = task.pr.base;
		let behind = behindCount(runner, repo, base, task.mergeCommit);
		if (task.state === "MERGED" && behind !== undefined && behind > 0) {
			const known = fastForwardMainHold(runner, repo, tasks, base);
			if (known !== undefined) {
				fastForwardHeld.set(task.id, known);
			} else {
				const why = fastForwardMain(dir, runner, repo, by, base, task.mergeCommit);
				behind = behindCount(runner, repo, base, task.mergeCommit);
				if ((behind ?? 0) > 0)
					fastForwardHeld.set(task.id, why ?? "the base branch stayed behind after fast-forward");
			}
		}
		behindCounts.set(task.id, behind);
	};
	for (const task of tasks.values()) measureBehind(task);
	const rulesCache = new Map<string, BranchRules | null | undefined>();
	const behindMain = (task: Task) =>
		!!task.mergeCommit && task.handMerge?.onTaskBase !== false && (behindCounts.get(task.id) ?? 0) > 0;
	const listed = [...tasks.values()]
		.filter(
			(task) =>
				all ||
				!finished(task) ||
				task.worktree === "made" ||
				(!short && (task.boxlessWords !== undefined || task.boxlessConfig !== undefined)) ||
				behindMain(task),
		)
		.map((task) =>
			task.pr
				? prStatus(dir, runner, repo, forge, by, task, rulesCache)
				: { task, line: undefined, pr: undefined, unknown: undefined },
		)
		.map(({ task, line, pr, unknown }) => ({
			line,
			unknown,
			read: pr,
			...automaticCleanup(dir, runner, repo, by, task, pr),
		}));
	for (const { task } of listed) if (!behindCounts.has(task.id)) measureBehind(task);
	const current = new Map([...tasks, ...listed.map(({ task }) => [task.id, task] as const)]);
	const stalls = new Map(
		listed.flatMap(({ task }) => {
			const stall = stallOf(dir, task, now);
			return stall === undefined ? [] : [[task.id, stall] as const];
		}),
	);
	const allowedCache = new Map<string, ReturnType<typeof allowedMergeMethods>>();
	const allowedOn = (base: string) => {
		if (!rulesCache.has(base)) rulesCache.set(base, baseRules(forge, repo, base));
		if (!allowedCache.has(base)) allowedCache.set(base, allowedMergeMethods(forge, repo, rulesCache.get(base)));
		return allowedCache.get(base);
	};
	const methodOf: MethodOf = (task) => mergeMethodOf(current, task, allowedOn(task.pr!.base));
	let defaultBranch: string | null | undefined;
	const configs = new Map<string, ReturnType<typeof baseConfig>>();
	const refusals = new Map(
		listed.flatMap(({ task, read }) => {
			if (!mergesNext(task) || task.request || task.noAdapter || (!read && !task.held)) return [];
			if (taskId !== undefined && task.id !== taskId) return [];
			if (defaultBranch === undefined) {
				const found = tryForge(() => forge.defaultBranch(repo));
				defaultBranch = typeof found === "string" ? found : null;
			}
			const base = task.pr!.base;
			if (!rulesCache.has(base)) rulesCache.set(base, baseRules(forge, repo, base));
			if (!configs.has(base)) configs.set(base, baseConfig(runner, at, task, false));
			const config = configs.get(base)!;
			const authority = mergeAuthority(task, {
				protectedBase: protectedBase(base, defaultBranch, rulesCache.get(base), config),
				config,
				trusted,
				paths: read?.head === task.gated!.head ? read.paths : undefined,
				evidence: task.gated!.mergeFacts !== undefined,
			});
			return "refused" in authority ? [[task.id, authority.refused] as const] : [];
		}),
	);
	if (short) return shortStatus(current, listed, unexplained, now, stalls, behindMain, methodOf, refusals);
	if (listed.length === 0)
		return [...settingsLines, `no unfinished tasks; --all lists ${tasks.size} finished`].join("\n");
	return [
		...(taskId === undefined ? settingsLines : []),
		...listed
			.filter(({ task }) => taskId === undefined || task.id === taskId)
			.sort((a, b) => Number(waitsOnUser(b.task)) - Number(waitsOnUser(a.task)))
			.flatMap(({ task, line, cleanupLine, worktreeGone }) => [
				`${task.id}: ${stateLabel(task, now, stalls)} (landing ${task.landing}${task.run ? `, run ${task.run}${task.guarded ? ", guarded" : ""}` : ""}${task.model === undefined ? "" : `, model ${task.model}`}${!isPlainTask(task) && (task.accepted || (task.state === "GATED" && task.gated)) ? `, commit ${task.accepted ?? task.gated!.head}` : ""})`,
				...(task.pr ? [`  ${prLine(task.pr)}`, `  ${line}`] : []),
				...(mergesNext(task) ? [`  ${methodLine(methodOf, task)}`] : []),
				...(refusals.has(task.id) ? [`  merge refused: ${refusals.get(task.id)}`] : []),
				...(task.held && !finished(task) ? [`  held: ${JSON.stringify(task.held.reason)}`] : []),
				...heldBack(current, task).map((dependency) => `  waits for ${waitLine(dependency)}`),
				...(task.mergeCommit
					? [
							`  merge commit ${task.mergeCommit}`,
							...(task.handMerge?.onTaskBase === false
								? []
								: mainBehind(task.pr!.base, behindCounts.get(task.id), fastForwardHeld.get(task.id))),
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
					? [`  provider retry: resume after ${task.resumeAfter}`]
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
				...(task.boxlessConfig === undefined
					? []
					: [`  merged without a box, on autoMerge in the trusted ${CONFIG_FILE} (sha256 ${task.boxlessConfig})`]),
				...(task.boxlessWords === undefined
					? []
					: [
							`  merged without a box, on the user's ${GREEN_ACTION_NAME}; the user's words: ${JSON.stringify(task.boxlessWords)}`,
						]),
				...(all || !finished(task) || task.boxlessWords !== undefined
					? answerLines(task.answers, JSON.stringify)
					: []
				).flatMap(({ head, asked, answered }, i) => [
					`  repoctl answer ${i + 1} of ${ANSWER_CAP} (${head})`,
					...(asked === undefined ? [] : [`    asked: ${asked}`]),
					`    answered: ${answered}`,
				]),
				...(unexplained.has(task.id) ? [`  ${blocked(task, unexplained.get(task.id)!)}`] : []),
				...(stopping.has(task.id) ? [`  ${stopping.get(task.id)}`] : []),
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
				eligible: eligibility(task),
				...(task.state === "FAILED" && {
					reason: task.reason,
					...(task.detail !== undefined && { detail: task.detail }),
					...(task.resumeAfter !== undefined && { resumeAfter: task.resumeAfter }),
					...(task.guarded && { guarded: true }),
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
