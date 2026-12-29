import {
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MergeMethod } from "./forge.ts";
import { GUARD_OFF, GUARD_ON } from "./guard-protocol.ts";
import {
	CARRIED,
	type Checkout,
	CONFIG_FILE,
	DEADLINE_MINUTES,
	DEFER_HAND_MERGE,
	DETACHED,
	type Eligibility,
	FAILURE_CAP,
	type FailReason,
	FINISHED,
	GREEN_ACTION,
	GREEN_VOIDS,
	type GreenTask,
	type HandMerge,
	Held,
	IDLE,
	type Identity,
	isPlainTask,
	LEGACY_LANDING,
	type Lease,
	type LeaseEvent,
	LIVE,
	LIVE_CAP,
	type LifecycleEvent,
	type Log,
	type MergePin,
	ownWorktree,
	PLAIN_BRANCH,
	PLAIN_COMMIT,
	type PrFields,
	REMOTE,
	Refusal,
	type RepoConfig,
	type Repoctl,
	type RepoctlConfig,
	type RepoctlEvent,
	type Runner,
	SESSION_LOST,
	SOURCE_KINDS,
	STALL_MINUTES,
	STOP_CAUSES,
	type State,
	type Task,
	UNBORN,
	UNTOUCHED,
	type Unstamped,
	WRITING,
} from "./types.ts";

export const GUARD_STATES = [GUARD_ON, GUARD_OFF] as const;

export const UNCHECKED = "the request carries no command, so whether it can run was not checked";

export const SOURCE_LIST = `${SOURCE_KINDS.slice(0, -1).join(", ")} or ${SOURCE_KINDS.at(-1)}`;

export const nextSession = (task: Task) =>
	task.session === undefined || task.broken ? `${task.id}-${task.run + 1}` : task.session;

const ACCEPTS: Record<LifecycleEvent["type"], State[]> = {
	launch: ["QUEUED"],
	"worktree-created": ["LAUNCHING"],
	"wrapper-started": ["LAUNCHING"],
	"run-started": ["LAUNCHING"],
	"launch-failed": ["LAUNCHING"],
	"run-ended": ["RUNNING"],
	cancel: ["RUNNING", "STOPPING"],
	stopped: ["STOPPING"],
	answer: ["ASKED(repoctl)", "ASKED(user)"],
	escalate: ["ASKED(repoctl)"],
	round: ["REPORTED", "GATED", "FAILED"],
	detach: IDLE,
	accept: ["REPORTED", "GATED"],
	gate: ["REPORTED"],
	"merge-intent": ["GATED"],
	merged: IDLE,
	"hand-merge-observed": [...DEFER_HAND_MERGE, ...IDLE],
	"merge-rejected": ["GATED"],
	"head-moved": ["GATED"],
	"update-intent": ["GATED"],
	"update-rejected": ["GATED"],
	"worktree-fast-forwarded": ["REPORTED"],
	"gate-ci-failed": ["REPORTED"],
	drop: IDLE,
	"cap-lifted": ["REPORTED", "FAILED"],
	cleanup: ["ASKED(repoctl)", "ASKED(user)", "REPORTED", "GATED", "FAILED", "ACCEPTED", "DROPPED", "MERGED"],
	"auto-cleanup-started": ["MERGED", "DROPPED"],
	"auto-cleaned": ["MERGED", "DROPPED"],
	"checkout-changed": ["REPORTED", "GATED", "FAILED", "ASKED(repoctl)", "ASKED(user)"],
};

const COMMAND_EVENTS = [
	"launch",
	"cancel",
	"answer",
	"escalate",
	"round",
	"accept",
	"gate",
	"merge-intent",
	"drop",
] as const;

export type CommandEvent = (typeof COMMAND_EVENTS)[number];

export const label = (task: Task) => (task.state === "FAILED" ? `FAILED(${task.reason})` : task.state);

export const asked = (type: LifecycleEvent["type"]) =>
	type === "cap-lifted" ? "lift" : type === "merge-intent" ? "merge" : type;

export const atFailureCap = (task: Task) => task.failures >= FAILURE_CAP;

export const liftable = (task: Task) => atFailureCap(task) && ACCEPTS["cap-lifted"].includes(task.state);

export function eligibility(task: Task): Eligibility {
	const settled = !task.mergeIntent && !task.updateIntent;
	return {
		drop: settled && ACCEPTS.drop.includes(task.state),
		lift: settled && liftable(task),
		cleanup: settled && ACCEPTS.cleanup.includes(task.state) && task.worktree === "made",
		answer: settled && task.state === "ASKED(user)",
	};
}

export const finished = (task: Task) => FINISHED.includes(task.state);

export const releasesBaseTurn = (state: State) => state === "FAILED" || state === "ASKED(user)";

export const greenInForce = (task: Task) => !!task.pr && !!task.green && !task.green.voided && !task.green.lapsed;

export const greenRequestHolder = (tasks: Map<string, Task>, id: string) =>
	[...tasks.values()].find((other) => other.request?.green?.tasks.some((named) => named.id === id));

export const namesTasks = (ids: string[]) => `${ids.length === 1 ? "task" : "tasks"} ${ids.join(", ")}`;

export const needsCommit = (task: Task) =>
	`task ${task.id} has landing ${task.landing}, and accept needs ${task.landing === "branch" ? `branch ${task.branch} ahead of its base` : `a new commit on branch ${task.branch}`}`;

const LISTED_CHANGES = 20;

export function requirePlainNoneUnchanged(task: Task, found: Checkout, changes: string[] = []): void {
	if (task.landing !== "none") return;
	if (isPlainTask(task)) {
		if (found.tree === task.launchTree) return;
		throw new Refusal(
			`accepting task ${task.id} needs the plain directory contents to be unchanged since launch, but they were modified; nothing was touched`,
		);
	}
	if (found.tree === task.launchTree && found.commit === task.base) return;
	const commit =
		found.commit === task.base
			? ""
			: `: it is at commit ${found.commit}, not ${task.base}, the commit it was launched at`;
	const listing =
		changes.length === 0
			? []
			: [
					". `git status` lists:",
					...changes.slice(0, LISTED_CHANGES).map((line) => `  ${line.slice(0, 300)}`),
					...(changes.length > LISTED_CHANGES ? [`  and ${changes.length - LISTED_CHANGES} more`] : []),
				];
	throw new Refusal(
		[
			`accepting task ${task.id} needs the checkout to be unchanged since launch, but checkout ${task.checkout} has changed since launch (by the run or by the user)${commit}; nothing was touched${listing.length > 0 ? listing[0] : ""}`,
			...listing.slice(1),
		].join("\n"),
	);
}

const notAccepted = (task: Task) =>
	`task ${task.id} has landing pr, which accept does not end, so the task stays ${label(task)}`;

export const legacyLanding = (task: Task) =>
	`task ${task.id} has landing ${LEGACY_LANDING}, which was removed: no run starts for it; ${task.state === "REPORTED" ? "accept it, or " : ""}ask the user to drop it`;

export const noWorktree = (task: Task) =>
	`task ${task.id} has no worktree that its launch made${task.worktree === "removed" ? " and that is still there: cleanup removed it" : ""}; there is nothing to remove`;

export const unmade = (task: Task) => ownWorktree(task.landing) && task.worktree === undefined;

export const isMinutes = (minutes: unknown): minutes is number => Number.isInteger(minutes) && (minutes as number) > 0;

export const isIdentity = (p: unknown): p is Identity =>
	typeof p === "object" &&
	p !== null &&
	Number.isInteger((p as Identity).pid) &&
	(p as Identity).pid > 0 &&
	typeof (p as Identity).start === "string";

export const isCheckout = (c: unknown): c is Checkout =>
	typeof c === "object" &&
	c !== null &&
	["branch", "commit", "tree"].every((part) => typeof (c as Record<string, unknown>)[part] === "string") &&
	(c as Checkout).branch !== "" &&
	(c as Checkout).commit !== "";

export const isSession = (session: unknown): session is string =>
	typeof session === "string" && /^[!-~]+$/.test(session) && !session.startsWith("-");

export function carriable(text: string, what: string): void {
	if (text.length > CARRIED)
		throw new Refusal(`${what} is ${text.length} characters long, and a round carries at most ${CARRIED}`);
	if (text.includes("\0")) throw new Refusal(`${what} holds a NUL character, which a prompt cannot carry`);
}

export function reviewLine(text: string | undefined): string {
	if (typeof text !== "string" || !text.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text))
		throw new Refusal("--review must be one non-empty line with no control characters");
	carriable(text, "the repoctl's review");
	return text.trim();
}

export function modelRef(value: unknown, what = "--model"): string {
	if (typeof value !== "string" || !value.trim() || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value))
		throw new Refusal(`${what} must be one non-empty model ref on one line, without control or format characters`);
	return value.trim();
}

export const gatedOn = (task: Task, pin: MergePin) =>
	task.state === "GATED" && task.gated?.pr === pin.pr && task.gated.head === pin.head && task.pr?.base === pin.base;

export const usableMergeApproval = (task: Task) =>
	task.mergeApproval && gatedOn(task, task.mergeApproval) ? task.mergeApproval : undefined;

function validHandMerge(task: Task, hand: HandMerge): boolean {
	return !!(
		task.pr &&
		hand &&
		Number.isSafeInteger(hand.pr) &&
		hand.pr > 0 &&
		typeof hand.base === "string" &&
		hand.base &&
		hand.onTaskBase === (hand.base === task.pr.base) &&
		(!task.mergeIntent || hand.pr === task.mergeIntent.pr)
	);
}

function prFields(e: Partial<PrFields> & { task: string }): PrFields {
	const { base, head, issues } = e;
	const named = (part: unknown) => typeof part === "string" && part !== "";
	if (!named(base) || !named(head) || !Array.isArray(issues) || !issues.every((n) => Number.isSafeInteger(n) && n > 0))
		throw new Refusal(`a pr task ${e.task} must name its base, its head branch and its issues`);
	return { base: base!, head: head!, issues };
}

export function guard(task: Task, type: LifecycleEvent["type"]): void {
	if ((type === "gate" || type === "merge-intent") && !task.pr)
		throw new Refusal(`${asked(type)} is only for pr tasks, not landing ${task.landing}`);
	const gates = (command: string) => ["gate", "merge-intent"].includes(command) && task.noAdapter;
	if (task.mergeIntent && !["merge-intent", "merged", "merge-rejected", "head-moved"].includes(type))
		throw new Refusal(`task ${task.id} has a pending merge intent; see status`);
	if (task.updateIntent && !["merge-intent", "head-moved", "update-rejected", "merged"].includes(type))
		throw new Refusal(`task ${task.id} has a pending update intent; see status`);
	if (type === "accept" && task.pr && !task.noAdapter) throw new Refusal(notAccepted(task));
	if (ACCEPTS[type].includes(task.state) && !gates(type)) return;
	const allowed = COMMAND_EVENTS.filter(
		(command) =>
			ACCEPTS[command].includes(task.state) &&
			(!["gate", "merge-intent"].includes(command) || task.pr) &&
			!gates(command) &&
			(command !== "accept" || !task.pr || task.noAdapter),
	);
	const why = gates(type)
		? `task ${task.id} has no forge adapter for remote ${REMOTE}, so ${asked(type)} is not allowed: the repoctl accepts it on its report`
		: `task ${task.id} is ${label(task)}: ${asked(type)} is not allowed`;
	throw new Refusal(`${why}; allowed commands: ${allowed.map(asked).join(", ") || "none"}`);
}

function fold(task: Task, e: LifecycleEvent): void {
	if ((e.type === "run-started" || e.type === "wrapper-started") && e.run <= task.startedRun) return;
	if ((e.type === "run-ended" || e.type === "launch-failed") && e.run <= task.endedRun) return;
	guard(task, e.type);
	if ("run" in e && e.run !== (e.type === "launch" ? task.run + 1 : task.run))
		throw new Refusal(`task ${task.id} is at run ${task.run}: ${e.type} names run ${e.run}`);
	const become = (state: State, reason?: FailReason, detail?: string) => {
		if (state !== "GATED") {
			if (task.request?.merge) delete task.request;
			delete task.mergeApproval;
		}
		if (state !== "GATED" && state !== "MERGED") delete task.gated;
		if (state !== "REPORTED") {
			delete task.forward;
			delete task.updated;
		}
		if (releasesBaseTurn(state)) delete task.lastUpdate;
		task.state = state;
		task.reason = reason;
		task.detail = detail;
		if (state === "FAILED" && SESSION_LOST.includes(reason!)) task.broken = label(task);
	};
	const named = (found: unknown, where: string): Checkout => {
		if (isCheckout(found)) return found;
		throw new Refusal(`the ${e.type} of task ${task.id} must name ${where} by branch, commit and tree`);
	};
	const leave = (found: unknown) => {
		task.left = found === undefined ? undefined : named(found, "the checkout as found");
	};
	const ask = (detail: string, shown: Checkout | undefined) => {
		task.finding = { shown };
		task.asking = true;
		become("ASKED(user)", undefined, detail);
	};
	const switched = () => {
		const { left } = task;
		if (!left || left.branch === task.branch) return;
		const failure = task.state === "FAILED" && task.detail ? ` (${task.detail})` : "";
		ask(
			`run ${task.run} ended as ${label(task)}${failure} with checkout ${task.checkout} on branch ${left.branch}, not on ${task.branch}, the branch recorded for the task; ${UNTOUCHED}`,
			left,
		);
	};
	switch (e.type) {
		case "launch":
		case "answer":
		case "round": {
			if (e.type === "round" && atFailureCap(task))
				throw new Refusal(
					`task ${task.id} has FAILED ${task.failures} runs in a row: a further round waits until the user lifts the cap`,
				);
			if (e.type === "answer") takeAnswer(task, e);
			if (typeof e.session !== "string" || e.session === "")
				throw new Refusal(`the ${e.type} of task ${task.id} must name its run's session`);
			if (e.guard !== undefined && e.guard !== GUARD_ON && e.guard !== GUARD_OFF)
				throw new Refusal(
					`the ${e.type} of task ${task.id} says guard ${JSON.stringify(e.guard)}: a run's guard state is ${GUARD_STATES.join(" or ")}`,
				);
			if (e.type === "launch") {
				const as = named(e.as, "its checkout");
				if (e.workspace !== undefined && e.workspace !== "git" && e.workspace !== "plain")
					throw new Refusal(`the launch of task ${task.id} names an unknown workspace kind`);
				const plainShape = as.branch === PLAIN_BRANCH && as.commit === PLAIN_COMMIT;
				if (e.workspace !== undefined && (e.workspace === "plain") !== plainShape)
					throw new Refusal(
						`the launch of task ${task.id} names a workspace kind that does not match its checkout`,
					);
				const workspace = e.workspace ?? (plainShape ? "plain" : "git");
				if (ownWorktree(task.landing) && (as.tree !== "" || as.branch === DETACHED || as.commit === UNBORN))
					throw new Refusal(
						`task ${task.id} has landing ${task.landing}: its launch names the worktree it makes, clean, on a branch, at the commit that is the branch's base`,
					);
				Object.assign(task, {
					workspace,
					model: modelRef(e.model, `the launch of task ${task.id}`),
					checkout: e.checkout,
					branch: as.branch,
					base: as.commit,
					launchTree: as.tree,
				});
			}
			if (e.type !== "launch" && e.runModel !== undefined)
				task.model = modelRef(e.runModel, `the ${e.type} of task ${task.id}`);
			if (e.type === "round" && e.message !== undefined) {
				if (task.asking && task.reason !== "stalled")
					throw new Refusal(
						`task ${task.id} asked a question and no run has reported since: a round on it brings the answer already given, and takes no message`,
					);
				task.brought.push({ what: "the repoctl's message", text: e.message });
			}
			Object.assign(task, {
				session: e.session,
				launcher: e.launcher,
				wrapper: undefined,
				pi: undefined,
				resumeAfter: undefined,
			});
			task.guarded = e.guard === GUARD_ON;
			Object.assign(task, { finding: undefined, broken: undefined });
			if (task.worktree === "removed") task.worktree = "made";
			task.since = e.at;
			task.run += 1;
			become("LAUNCHING");
			break;
		}
		case "worktree-created":
			if (!ownWorktree(task.landing))
				throw new Refusal(`task ${task.id} has landing ${task.landing}, which is given no worktree of its own`);
			task.worktree = "made";
			break;
		case "auto-cleanup-started":
			task.autoCleanup = "started";
			break;
		case "auto-cleaned":
			task.autoCleanup = "done";
			task.worktree = "removed";
			break;
		case "cleanup":
			if (task.worktree !== "made") throw new Refusal(noWorktree(task));
			task.worktree = "removed";
			if (!FINISHED.includes(task.state))
				ask(
					`worktree ${task.checkout} was removed by the user's cleanup, and branch ${task.branch} was kept: the task has no checkout to run in`,
					undefined,
				);
			break;
		case "wrapper-started":
			task.wrapper = e.wrapper;
			break;
		case "run-started":
			Object.assign(task, { startedRun: e.run, wrapper: e.wrapper, pi: e.pi });
			become("RUNNING");
			break;
		case "launch-failed":
			task.endedRun = e.run;
			task.resumeAfter = undefined;
			task.failures += 1;
			leave(e.found);
			become("FAILED", "launch", e.detail);
			switched();
			break;
		case "run-ended":
			task.endedRun = e.run;
			task.resumeAfter = e.outcome === "failed" ? e.resumeAfter : undefined;
			leave(e.found);
			if (e.outcome === "failed" && e.resumeAfter === undefined) task.failures += 1;
			else if (e.outcome !== "failed" && !task.gateFailed) task.failures = 0;
			if (e.outcome !== "failed") delete task.providerRetries;
			else if (e.resumeAfter !== undefined) task.providerRetries = (task.providerRetries ?? 0) + 1;
			if (e.outcome === "failed") {
				become("FAILED", e.reason, e.detail);
				switched();
				break;
			}
			task.brought = [];
			task.asking = e.outcome === "asked";
			become(e.outcome === "reported" ? "REPORTED" : "ASKED(repoctl)");
			switched();
			break;
		case "cancel":
			if (e.others !== undefined && !(Array.isArray(e.others) && e.others.every(isIdentity)))
				throw new Refusal(`the cancel of task ${task.id} must name processes by pid and start time`);
			if (e.cause !== undefined && !STOP_CAUSES.includes(e.cause))
				throw new Refusal(`the stop cause of task ${task.id} must be one of ${STOP_CAUSES.join(", ")}`);
			if (e.detail !== undefined && (typeof e.detail !== "string" || e.detail.trim() === ""))
				throw new Refusal(`the cancel detail of task ${task.id} must be non-empty text`);
			task.others = e.others;
			if (e.cause !== undefined) task.stopCause = e.cause;
			if (e.detail !== undefined) task.stopDetail = e.detail;
			become("STOPPING");
			break;
		case "stopped": {
			if (e.cause !== undefined && !STOP_CAUSES.includes(e.cause))
				throw new Refusal(`the stop cause of task ${task.id} must be one of ${STOP_CAUSES.join(", ")}`);
			if (e.detail !== undefined && (typeof e.detail !== "string" || e.detail.trim() === ""))
				throw new Refusal(`the stop detail of task ${task.id} must be non-empty text`);
			const cause = e.cause ?? task.stopCause ?? "cancelled";
			const detail = e.detail ?? task.stopDetail;
			task.others = undefined;
			task.stopCause = undefined;
			task.stopDetail = undefined;
			task.endedRun = task.run;
			task.resumeAfter = undefined;
			task.failures += 1;
			leave(e.found);
			become("FAILED", cause, detail);
			switched();
			break;
		}
		case "checkout-changed":
			if (typeof e.detail !== "string" || e.detail.trim() === "")
				throw new Refusal(`the checkout-changed of task ${task.id} must say what was found`);
			ask(e.detail, e.found === undefined ? undefined : named(e.found, "the checkout as found"));
			break;
		case "cap-lifted":
			if (!atFailureCap(task))
				throw new Refusal(
					`task ${task.id} has FAILED ${task.failures} runs in a row, and the cap is ${FAILURE_CAP}: there is nothing to lift, and a round may start`,
				);
			task.failures = 0;
			delete task.gateFailed;
			delete task.providerRetries;
			break;
		case "escalate":
			become("ASKED(user)");
			break;
		case "detach": {
			if (e.detail === undefined) break;
			if (typeof e.detail !== "string" || e.detail.trim() === "")
				throw new Refusal(`the detach of task ${task.id} must say what was found, when it found anything`);
			ask(e.detail, e.found === undefined ? undefined : named(e.found, "the checkout as found"));
			break;
		}
		case "merge-intent":
			if (
				task.mergeIntent ||
				task.updateIntent ||
				!task.gated?.head ||
				task.gated.head !== e.intent.head ||
				task.gated.pr !== e.intent.pr ||
				(e.intent.greenWords !== undefined && (typeof e.intent.greenWords !== "string" || !greenInForce(task))) ||
				(e.intent.autoMerge !== undefined && (!isSha256(e.intent.autoMerge) || e.intent.greenWords !== undefined))
			)
				throw new Refusal(`merge intent for task ${task.id} does not match its gate`);
			task.mergeIntent = { ...e.intent, at: e.at };
			break;
		case "hand-merge-observed":
			if (!validHandMerge(task, e.hand) || task.observedMerge || !e.mergeCommit)
				throw new Refusal(`invalid hand merge observation for task ${task.id}`);
			task.observedMerge = { ...e.hand, mergeCommit: e.mergeCommit };
			task.prNumber = e.hand.pr;
			break;
		case "merged":
			if (
				task.mergeIntent?.id !== e.intentId ||
				!e.mergeCommit ||
				(e.hand === undefined ? !e.intentId : !validHandMerge(task, e.hand))
			)
				throw new Refusal(`invalid merge result for task ${task.id}`);
			if (e.hand === undefined && task.mergeIntent?.greenWords !== undefined)
				task.boxlessWords = task.mergeIntent.greenWords;
			if (e.hand === undefined && task.mergeIntent?.autoMerge !== undefined)
				task.boxlessConfig = task.mergeIntent.autoMerge;
			delete task.mergeIntent;
			delete task.updateIntent;
			task.mergeCommit = e.mergeCommit;
			task.handMerge = e.hand;
			if (e.hand) task.prNumber = e.hand.pr;
			delete task.observedMerge;
			if (!task.request?.green) delete task.request;
			become("MERGED");
			break;
		case "merge-rejected":
			if (task.mergeIntent?.id !== e.intentId)
				throw new Refusal(`merge rejection for task ${task.id} does not match a pending intent`);
			delete task.mergeIntent;
			become("REPORTED");
			break;
		case "head-moved": {
			const intent = task.updateIntent;
			if (e.update !== undefined && (intent?.id !== e.update || typeof e.to !== "string" || !e.to))
				throw new Refusal(`update result for task ${task.id} does not match a pending intent`);
			delete task.mergeIntent;
			delete task.updateIntent;
			become("REPORTED");
			if (intent && e.update !== undefined) {
				task.forward = { pr: intent.pr, from: intent.head, to: e.to! };
				task.updated = { pr: intent.pr, from: intent.head, to: e.to! };
				task.lastUpdate = intent.id;
			}
			break;
		}
		case "update-intent":
			if (
				task.mergeIntent ||
				task.updateIntent ||
				task.gated?.head !== e.intent.head ||
				task.gated.pr !== e.intent.pr
			)
				throw new Refusal(`update intent for task ${task.id} does not match its gate`);
			task.updateIntent = e.intent;
			break;
		case "update-rejected": {
			const intent = task.updateIntent;
			if (intent?.id !== e.intentId)
				throw new Refusal(`update rejection for task ${task.id} does not match a pending intent`);
			delete task.updateIntent;
			become(
				"REPORTED",
				undefined,
				`PR #${intent.pr} was not updated from ${intent.head}: the forge refused or the PR is not open; a round merges origin/${task.pr!.base} into ${task.pr!.head}, resolves any conflict, runs the check and pushes`,
			);
			break;
		}
		case "worktree-fast-forwarded": {
			const found = named(e.found, "the worktree it fast-forwarded");
			if (found.branch !== task.branch || found.tree !== "")
				throw new Refusal(`a fast-forward of task ${task.id} must leave its branch clean`);
			task.left = found;
			delete task.forward;
			break;
		}
		case "gate-ci-failed":
		case "gate": {
			if (!task.pr) throw new Refusal(`gate is only for pr tasks, not landing ${task.landing}`);
			reviewLine(e.gate.review);
			task.prNumber = e.gate.pr;
			if (e.type === "gate-ci-failed") {
				task.failures += 1;
				task.gateFailed = true;
				become("FAILED", "ci", `the gate found failed CI on PR #${e.gate.pr} at ${e.gate.head}`);
			} else {
				task.failures = 0;
				delete task.gateFailed;
				task.gated = e.gate;
				become("GATED");
			}
			break;
		}
		case "accept": {
			const found = named(e.found, "the checkout it accepts");
			if (found.branch !== task.branch)
				throw new Refusal(
					`task ${task.id} is recorded on branch ${task.branch}: an accept on branch ${found.branch} is not allowed`,
				);
			requirePlainNoneUnchanged(task, found);
			if (!isPlainTask(task) && task.landing !== "none" && found.tree !== "")
				throw new Refusal(
					`accepting task ${task.id} needs a clean tree, and ${task.checkout} has changes; nothing was touched`,
				);
			if (!isPlainTask(task) && task.landing !== "none" && found.commit === task.base)
				throw new Refusal(`${needsCommit(task)}: it is at ${found.commit}, the commit it was launched at`);
			task.accepted = found.commit;
			if (!task.request?.green) delete task.request;
			become("ACCEPTED");
			break;
		}
		case "drop":
			if (!task.request?.green) delete task.request;
			become("DROPPED");
			break;
	}
}

function takeAnswer(task: Task, e: Extract<LifecycleEvent, { type: "answer" }>): void {
	if ((e.by !== "repoctl" && e.by !== "user") || typeof e.words !== "string" || e.words.trim() === "")
		throw new Refusal(
			`an answer on task ${task.id} must say whether it is the repoctl's or the user's, and its words`,
		);
	const user = task.state === "ASKED(user)";
	if (e.by === "user" && !user)
		throw new Refusal(`task ${task.id} is ${label(task)}: the user answers a question once it is escalated`);
	if (e.by === "repoctl" && user)
		throw new Refusal(`task ${task.id} is ASKED(user): only the user's answer leaves it`);
	const said = (value: unknown) => typeof value === "string" && value.trim() !== "";
	const parts = [e.question, e.source, e.model];
	const legacy = e.by === "repoctl" && parts.every((part) => part === undefined);
	const sourced =
		e.by === "repoctl" &&
		said(e.question) &&
		said(e.model) &&
		typeof e.source === "object" &&
		SOURCE_KINDS.includes(e.source?.kind) &&
		said(e.source?.ref);
	if (!legacy && !sourced && !(e.by === "user" && parts.every((part) => part === undefined)))
		throw new Refusal(
			`a repoctl's answer on task ${task.id} records its question, a source (${SOURCE_LIST}) with a reference, and the repoctl's model; the user's records none of them`,
		);
	if (e.by === "repoctl")
		task.answers.push({
			run: task.run,
			words: e.words,
			...(sourced && { question: e.question, source: { kind: e.source!.kind, ref: e.source!.ref }, model: e.model }),
		});
	const about = e.by === "user" && task.finding ? task.detail : undefined;
	task.brought.push({ what: `the ${e.by}'s answer`, text: e.words, ...(about !== undefined && { about }) });
	if (e.by !== "user") return;
	if (!isCheckout(e.found))
		throw new Refusal(`the user's answer on task ${task.id} must name the checkout it was given for`);
}

function lapse(tasks: Map<string, Task>, task: Task): void {
	const why = task.state === "ASKED(user)" ? "asked-user" : atFailureCap(task) ? "failed-twice" : undefined;
	if (FINISHED.includes(task.state)) shrinkGreenRequest(tasks, task.id);
	else if (why) dropGreenRequests(tasks, task.id);
	if (why && greenInForce(task)) task.green!.lapsed = why;
}

function dropGreenRequests(tasks: Map<string, Task>, id: string): void {
	for (const other of tasks.values())
		if (other.request?.green?.tasks.some((named) => named.id === id)) delete other.request;
}

function shrinkGreenRequest(tasks: Map<string, Task>, id: string): void {
	const holder = greenRequestHolder(tasks, id);
	if (!holder) return;
	const request = holder.request!;
	const left = request.green!.tasks.filter((named) => named.id !== id);
	const order = holder.requestOrder;
	delete holder.request;
	const freeTask = left.find((named) => !tasks.get(named.id)!.request);
	if (!freeTask) return;
	const rest = [freeTask, ...left.filter((named) => named !== freeTask)];
	const next = tasks.get(freeTask.id)!;
	next.request = {
		...request,
		target: namesTasks(rest.map((named) => named.id)),
		green: { ...request.green!, tasks: rest },
	};
	next.requestOrder = order;
}

export function refuseOverBatch(tasks: Map<string, Task>, id: string): void {
	const holder = greenRequestHolder(tasks, id);
	if (holder)
		throw new Refusal(
			`task ${id} holds a pending merge-when-green request for ${namesTasks(holder.request!.green!.tasks.map((named) => named.id))}; the user answers it in the box first`,
		);
}

function greenTasks(tasks: Map<string, Task>, e: { task: string; green: { tasks: GreenTask[] } }): Task[] {
	const list = e.green.tasks;
	const ids = Array.isArray(list) ? list.map((named) => named?.id) : [];
	if (
		ids.length === 0 ||
		ids[0] !== e.task ||
		new Set(ids).size !== ids.length ||
		!list.every((named) => [named.id, named.base, named.head].every((part) => typeof part === "string" && part))
	)
		throw new Refusal(
			`a merge-when-green request for task ${e.task} names its tasks once each, first itself, with their base and head branch`,
		);
	return list.map(({ id, base, head }) => {
		const named = tasks.get(id);
		if (!named?.pr || FINISHED.includes(named.state) || named.pr.base !== base || named.pr.head !== head)
			throw new Refusal(
				`task ${id} is not the unfinished pr task from ${head} into ${base} that the request names; nothing was recorded`,
			);
		return named;
	});
}

export function free(
	tasks: Map<string, Task>,
	task: Task,
	checkout: string | undefined,
	allowParallelNone = false,
): void {
	const busy = [...tasks.values()].find(
		(o) =>
			o !== task &&
			o.checkout === checkout &&
			(WRITING.includes(o.state) ||
				(LIVE.includes(o.state) && !(allowParallelNone && task.landing === "none" && o.landing === "none"))),
	);
	if (!busy) return;
	throw new Refusal(
		`checkout ${checkout} has the live run of task ${busy.id} (${label(busy)}): a checkout takes one run at a time`,
	);
}

export function room(
	tasks: Map<string, Task>,
	task: Task,
	checkout: string | undefined,
	maxParallel: number | undefined,
): void {
	free(tasks, task, checkout, true);
	const cap = maxParallel ?? LIVE_CAP;
	const live = [...tasks.values()].filter((other) => other !== task && LIVE.includes(other.state));
	if (live.length >= cap)
		throw new Refusal(
			`${live.length} tasks are launching or running (${live.map((other) => other.id).join(", ")}): at most ${cap} run at once${maxParallel === undefined ? "" : `, by maxParallel in ${CONFIG_FILE}`}`,
		);
}

export function comesAfter(tasks: Map<string, Task>, id: string, after: string[]): void {
	if (after.includes(id)) throw new Refusal(`task ${id} comes after itself, which is a cycle`);
	const unknown = after.find((other) => !tasks.has(other));
	if (unknown !== undefined)
		throw new Refusal(`task ${id} comes after ${unknown}, and there is no task ${unknown}; add it first`);
}

export const mergedElsewhere = (task: Task) => task.state === "MERGED" && task.handMerge?.onTaskBase === false;

const released = (dependency: Task) =>
	dependency.state === "ACCEPTED" || (dependency.state === "MERGED" && !mergedElsewhere(dependency));

export function waitLine(dependency: Task): string {
	const { id, pr, handMerge } = dependency;
	if (mergedElsewhere(dependency))
		return `${id} (MERGED into ${handMerge!.base}, not its base ${pr!.base}, which releases nothing: ask the user)`;
	if (dependency.state === "DROPPED") return `${id} (DROPPED, which releases nothing: ask the user)`;
	return `${id} (${label(dependency)}, released when ${pr && !dependency.noAdapter ? `MERGED into ${pr.base}` : "ACCEPTED"})`;
}

const waitsFor = (tasks: Map<string, Task>, task: Task) =>
	(task.after ?? []).map((id) => tasks.get(id)!).filter((dependency) => !released(dependency));

export const heldBack = (tasks: Map<string, Task>, task: Task) =>
	task.state === "QUEUED" ? waitsFor(tasks, task) : [];

export function ordered(tasks: Map<string, Task>, task: Task): void {
	const waiting = waitsFor(tasks, task);
	if (waiting.length)
		throw new Refusal(`task ${task.id} waits for ${waiting.map(waitLine).join(", ")}; nothing was launched`);
}

const holdsLease = (lease: Lease | undefined, by: Repoctl): lease is Lease =>
	lease?.held === true && lease.session === by.session && lease.generation === by.generation;

export const leaseLabel = (lease: Lease | undefined) =>
	lease?.held
		? `session ${lease.session} holds it (generation ${lease.generation}, pid ${lease.holder.pid})`
		: "it is free; /repoctl claims it";

function fence(lease: Lease | undefined, by: Repoctl): void {
	if (holdsLease(lease, by)) return;
	throw new Refusal(
		`session ${by.session} (generation ${by.generation}) does not hold the repoctl lease: ${leaseLabel(lease)}`,
	);
}

function foldLease(log: Log, e: LeaseEvent): void {
	if (e.type === "lease-claimed") {
		const next = (log.lease?.generation ?? 0) + 1;
		if (!isSession(e.session) || !isIdentity(e.holder) || e.generation !== next)
			throw new Refusal(`a claim of the repoctl lease must name a session, its process, and generation ${next}`);
		log.lease = { session: e.session, generation: e.generation, holder: e.holder, held: true, guarded: false };
		return;
	}
	fence(log.lease, e);
	if (e.type === "lease-guard") {
		if (!GUARD_STATES.includes(e.guard))
			throw new Refusal(`the guard state of the repoctl's session is ${GUARD_STATES.join(" or ")}`);
		log.lease!.guarded = e.guard === GUARD_ON;
		return;
	}
	log.lease!.held = false;
}

function foldApproval(task: Task, e: Extract<RepoctlEvent, { type: "approval" | "approval-withdrawn" }>): void {
	const said = (...parts: unknown[]) => parts.every((part) => typeof part === "string" && part.trim() !== "");
	if (e.type === "approval-withdrawn") {
		const kept = task.approvals.filter((a) => a.action !== e.action || a.target !== e.target);
		if (!said(e.action, e.target) || kept.length === task.approvals.length)
			throw new Refusal(
				`task ${e.task} has no approval of action ${JSON.stringify(e.action)} on target ${JSON.stringify(e.target)} to withdraw`,
			);
		task.approvals = kept;
		return;
	}
	const { action, target, words } = e;
	if (!said(action, target, words))
		throw new Refusal(`an approval for task ${e.task} must name an action, a target and the user's words`);
	task.approvals.push({ action, target, words });
}

export const isSha256 = (text: unknown) => typeof text === "string" && /^[0-9a-f]{64}$/.test(text);

function applyEvent(log: Log, e: RepoctlEvent): void {
	if (e.type === "lease-claimed" || e.type === "lease-released" || e.type === "lease-guard") {
		foldLease(log, e);
		return;
	}
	if (e.type === "config-trusted") {
		if (!isSha256(e.sha256)) throw new Refusal(`a trust of ${CONFIG_FILE} names its sha256 in hex`);
		log.trusted = e.sha256;
		return;
	}
	const { tasks } = log;
	const task = tasks.get(e.task);
	if (e.type === "task-added") {
		if (task) throw new Refusal(`task ${e.task} already exists`);
		const deadline = e.deadline ?? DEADLINE_MINUTES;
		if (!isMinutes(deadline))
			throw new Refusal(`the deadline of task ${e.task} must be a whole number of minutes above 0`);
		const stall = e.stall ?? STALL_MINUTES;
		if (!isMinutes(stall))
			throw new Refusal(`the stall time of task ${e.task} must be a whole number of minutes above 0`);
		const fresh = { state: "QUEUED" as const, approvals: [], run: 0, startedRun: 0, endedRun: 0, failures: 0 };
		const pr = e.landing === "pr" ? prFields(e) : undefined;
		if (e.landing !== "pr" && (e.base !== undefined || e.head !== undefined || e.issues !== undefined))
			throw new Refusal(`task ${e.task} has landing ${e.landing}, which takes no base, head branch or issues`);
		if (e.noAdapter !== undefined && (e.noAdapter !== true || !pr))
			throw new Refusal(`task ${e.task} can be without a forge adapter only as a pr task`);
		if (e.after !== undefined && !(Array.isArray(e.after) && e.after.every((id) => typeof id === "string")))
			throw new Refusal(`task ${e.task} must name the tasks it comes after by id`);
		comesAfter(tasks, e.task, e.after ?? []);
		tasks.set(e.task, {
			id: e.task,
			addedAt: e.at,
			landing: e.landing,
			...(pr && { pr }),
			...(e.noAdapter && { noAdapter: e.noAdapter }),
			...(e.after?.length && { after: e.after }),
			deadline,
			stall,
			answers: [],
			asking: false,
			brought: [],
			...fresh,
		});
		return;
	}
	if (!task) throw new Refusal(`there is no task ${e.task}; add it first`);
	if (e.type === "approval-request") {
		if (![e.id, e.action, e.target, e.reason].every((part) => typeof part === "string" && part.trim()))
			throw new Refusal(`a request for task ${e.task} must name an id, an action, a target and a reason`);
		if (
			(e.command !== undefined && typeof e.command !== "string") ||
			(e.unchecked !== undefined && typeof e.unchecked !== "string") ||
			(e.warnings !== undefined &&
				!(Array.isArray(e.warnings) && e.warnings.every((warning) => typeof warning === "string")))
		)
			throw new Refusal(`a request for task ${e.task} has a command, warnings or note that is not text`);
		if (e.command !== undefined && e.unchecked !== undefined)
			throw new Refusal(
				`a request for task ${e.task} carries both a checked command and a note that it was not checked; only one is allowed`,
			);
		if (FINISHED.includes(task.state)) throw new Refusal(`task ${e.task} is ${task.state}`);
		if (e.green !== undefined) {
			if (e.merge || e.command !== undefined || e.action !== GREEN_ACTION)
				throw new Refusal(
					`a merge-when-green request for task ${e.task} is the script's, filed with --merge-when-green`,
				);
			const named = greenTasks(tasks, { task: e.task, green: e.green });
			if (typeof e.green.words !== "string" || !e.green.words.trim())
				throw new Refusal(`a merge-when-green request for task ${e.task} carries the user's words`);
			if (e.target !== namesTasks(named.map(({ id }) => id)))
				throw new Refusal(`a merge-when-green request for task ${e.task} targets exactly the tasks it names`);
		}
		task.request = {
			id: e.id,
			action: e.action,
			target: e.target,
			reason: e.reason,
			...(e.command !== undefined && { command: e.command }),
			...(e.warnings !== undefined && { warnings: e.warnings }),
			...(e.green
				? {
						green: {
							tasks: e.green.tasks.map(({ id, base, head }) => ({ id, base, head })),
							words: e.green.words,
						},
					}
				: e.merge
					? { merge: e.merge }
					: e.command === undefined && { unchecked: e.unchecked ?? UNCHECKED }),
		};
		task.requestOrder = ++log.requestCount;
		delete task.denial;
		return;
	}
	if (e.type === "request-resolved") {
		const pending = task.request;
		if (
			!pending ||
			pending.id !== e.id ||
			pending.action !== e.action ||
			pending.target !== e.target ||
			!["approve", "deny"].includes(e.choice) ||
			typeof e.words !== "string"
		)
			throw new Refusal(`request ${e.id} is no longer pending for task ${e.task}`);
		if (e.choice === "approve") {
			carriable(e.words, "the approval's words");
			if (pending.merge) {
				const { pr, base, head } = pending.merge;
				if (!gatedOn(task, { pr, base, head }))
					throw new Refusal(`task ${task.id} is no longer gated on the requested commit`);
				task.mergeApproval = { pr, base, head };
			}
			if (pending.green) {
				if (!e.words.trim()) throw new Refusal(`an approval for task ${e.task} must carry the user's words`);
				for (const named of greenTasks(tasks, { task: e.task, green: pending.green })) {
					named.green = { words: e.words };
					lapse(tasks, named);
				}
				delete task.request;
				return;
			}
			foldApproval(task, {
				type: "approval",
				task: e.task,
				at: e.at,
				action: pending.action,
				target: pending.target,
				words: e.words,
			});
			if (pending.merge) task.approvals.at(-1)!.pin = task.mergeApproval;
		} else task.denial = { action: pending.action, target: pending.target };
		delete task.request;
		return;
	}
	if (e.type === "merge-when-green-voided") {
		const { green } = task;
		if (e.why === "hold" && e.held === true) {
			if (
				!task.pr ||
				FINISHED.includes(task.state) ||
				(task.held && !task.mergeApproval) ||
				typeof e.reason !== "string" ||
				!e.reason.trim()
			)
				throw new Refusal(
					`task ${e.task} cannot be held: it has no PR, is held already with no approval to revoke, or the hold has no reason`,
				);
			task.held = { reason: e.reason };
			delete task.mergeApproval;
			if (task.request?.merge) delete task.request;
			dropGreenRequests(tasks, task.id);
			if (greenInForce(task)) green!.voided = { why: e.why, reason: e.reason };
			return;
		}
		const legacyHold = e.why === "hold" && e.held === undefined;
		if (
			!green ||
			green.voided ||
			!GREEN_VOIDS.includes(e.why) ||
			(legacyHold
				? !greenInForce(task) || typeof e.reason !== "string" || !e.reason.trim()
				: e.held !== undefined || green.lapsed !== e.why)
		)
			throw new Refusal(`task ${e.task} has no merge-when-green approval in force for this void`);
		green.voided = legacyHold ? { why: e.why, reason: e.reason } : { why: e.why };
		dropGreenRequests(tasks, task.id);
		return;
	}
	if (e.type === "decision-proposed" || e.type === "decision-declined") return;
	if (e.type === "attach") {
		if (task.request?.merge) delete task.request;
		delete task.mergeApproval;
		if (task.checkout !== undefined) log.attachedCheckouts.add(task.checkout);
		return;
	}
	if (e.type === "approval" || e.type === "approval-withdrawn") {
		foldApproval(task, e);
		if (e.type === "approval-withdrawn" && e.action === "merge" && e.target === `PR #${task.mergeApproval?.pr}`)
			delete task.mergeApproval;
		return;
	}
	if (e.type === "launch" || e.type === "round" || e.type === "answer") {
		guard(task, e.type);
		free(tasks, task, e.type === "launch" ? e.checkout : task.checkout, true);
		if (e.guard === GUARD_ON && !(log.lease?.held && log.lease.guarded))
			throw new Refusal(
				`the ${e.type} of task ${e.task} starts its run with guard on, and the repoctl lease does not say its session has guard on`,
			);
	}
	const wasFinished = finished(task);
	fold(task, e);
	if (!wasFinished && finished(task)) task.finishedInGeneration = log.lease?.generation;
	lapse(tasks, task);
}

const LOCK_WAIT_MS = 15_000;
const SQLITE_BUSY = 5;

export function writePrivate(path: string, text: string): void {
	writeFileSync(path, text, { mode: 0o600 });
}

export function replacePrivate(path: string, text: string): void {
	const temporary = `${path}.tmp`;
	writePrivate(temporary, text);
	renameSync(temporary, path);
}

const TASK_METHOD_ORDER: readonly MergeMethod[] = ["squash", "merge", "rebase"];

const SPEC_METHOD_ORDER: readonly MergeMethod[] = ["merge", "squash", "rebase"];

const isSpecPr = (tasks: Map<string, Task>, task: Task) =>
	[...tasks.values()].some((other) => other.pr?.base === task.pr!.head);

export function pickMergeMethod(
	spec: boolean,
	allowed: readonly MergeMethod[] | undefined,
): { method?: MergeMethod; source: string } {
	const kind = spec ? "spec PR" : "task PR";
	if (!allowed) return { source: `${kind}; the forge's allowed merge methods are unknown` };
	const method = (spec ? SPEC_METHOD_ORDER : TASK_METHOD_ORDER).find((each) => allowed.includes(each));
	if (!method) return { source: `${kind}; the forge allows no merge method` };
	const fallback = spec && method !== "merge" ? ", as the forge does not allow merge" : "";
	return { method, source: `${kind}, chosen from the forge's allowed ${allowed.join(", ")}${fallback}` };
}

export function mergeMethodOf(
	tasks: Map<string, Task>,
	task: Task,
	allowed: readonly MergeMethod[] | undefined,
): { method?: MergeMethod; source: string } {
	if (task.mergeIntent) return { method: task.mergeIntent.method, source: "pending merge intent" };
	return pickMergeMethod(isSpecPr(tasks, task), allowed);
}

export const notesLines = (notes: string[]) =>
	notes.length === 0
		? []
		: [
				"",
				`From the repo's ${CONFIG_FILE}; these add to the rules above and lift none of them:`,
				"",
				...notes.map((note) => `- ${note}`),
			];

export const CONFIG_KEYS = [
	"base",
	"setup",
	"check",
	"fastCheck",
	"notes",
	"protect",
	"autoMerge",
	"maxParallel",
] as const;

export type ConfigKey = (typeof CONFIG_KEYS)[number];

const oneLine = (text: unknown) =>
	typeof text === "string" && text.trim() !== "" && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text);

function lines(value: unknown, key: string): string[] {
	const list = value ?? [];
	if (!Array.isArray(list) || !list.every(oneLine))
		throw new Refusal(
			`${CONFIG_FILE}: ${key} must be an array of non-empty strings without control, format or line-separator characters`,
		);
	return list;
}

export function refuseDirectoryPattern(pattern: string): never {
	const name = pattern.replace(/^(?:\.?\/)+|\/+$/g, "").replace(/(?:^|\/)\*\*$/, "");
	throw new Refusal(
		`${CONFIG_FILE}: protect pattern ${JSON.stringify(pattern)} names a directory, which matches no changed path; patterns are matched against repo-relative paths and base names, so write ${JSON.stringify(name ? `${name}/**` : "**")}, and keep the bare name beside it when it also names a base`,
	);
}

function protectPatterns(patterns: string[]): string[] {
	const directory = patterns.find(
		(pattern) => pattern.startsWith("/") || pattern.startsWith("./") || pattern.endsWith("/"),
	);
	if (directory !== undefined) refuseDirectoryPattern(directory);
	return patterns;
}

export function parseConfig(text: string): RepoctlConfig {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		if (error instanceof SyntaxError) throw new Refusal(`${CONFIG_FILE}: invalid JSON: ${error.message}`);
		throw error;
	}
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Refusal(`${CONFIG_FILE} must be a JSON object`);
	const entries = value as Record<string, unknown>;
	for (const key of Object.keys(entries))
		if (!(CONFIG_KEYS as readonly string[]).includes(key)) throw new Refusal(`${CONFIG_FILE}: unknown key ${key}`);
	const { base, setup, check, fastCheck, autoMerge, maxParallel } = entries;
	for (const [key, said] of Object.entries({ base, setup, check, fastCheck }))
		if (said !== undefined && !oneLine(said))
			throw new Refusal(
				`${CONFIG_FILE}: ${key} must be a non-empty string on one line, without control or format characters such as bidi overrides`,
			);
	if (autoMerge !== undefined && typeof autoMerge !== "boolean")
		throw new Refusal(`${CONFIG_FILE}: autoMerge must be true or false`);
	if (
		maxParallel !== undefined &&
		!(Number.isInteger(maxParallel) && (maxParallel as number) >= 1 && (maxParallel as number) <= LIVE_CAP)
	)
		throw new Refusal(`${CONFIG_FILE}: maxParallel must be a whole number from 1 to ${LIVE_CAP}`);
	const notes = lines(entries.notes, "notes");
	const commands = Math.max(
		(check as string | undefined)?.length ?? 0,
		(fastCheck as string | undefined)?.length ?? 0,
	);
	const rendered = notesLines(notes).join("\n").length + commands;
	if (rendered > CARRIED)
		throw new Refusal(
			`${CONFIG_FILE}: check, fastCheck and notes render to ${rendered} characters, and a contract carries at most ${CARRIED}`,
		);
	return {
		...(base !== undefined && { base: base as string }),
		...(setup !== undefined && { setup: setup as string }),
		...(check !== undefined && { check: check as string }),
		...(fastCheck !== undefined && { fastCheck: fastCheck as string }),
		notes,
		protect: protectPatterns(lines(entries.protect, "protect")),
		autoMerge: autoMerge === true,
		...(maxParallel !== undefined && { maxParallel: maxParallel as number }),
	};
}

const globPattern = (glob: string) =>
	new RegExp(
		`^${glob
			.split(/(\*\*\/|\*\*|\*|\?)/)
			.map((part) =>
				part === "**/"
					? "(?:.*/)?"
					: part === "**"
						? ".*"
						: part === "*"
							? "[^/]*"
							: part === "?"
								? "[^/]"
								: part.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
			)
			.join("")}$`,
	);

export const protectedBy = (protect: string[], name: string): boolean =>
	[CONFIG_FILE, ...protect].some((glob) => globPattern(glob).test(name));

export const needsTrust = (settings: RepoctlConfig) => settings.setup !== undefined || settings.autoMerge;

export function untrusted(trusted: string | undefined, config: RepoConfig): string | undefined {
	const { settings, sha256, ref } = config;
	if (!needsTrust(settings) || trusted === sha256) return undefined;
	const sets = [
		...(settings.setup === undefined ? [] : ["setup"]),
		...(settings.autoMerge ? ["autoMerge: true"] : []),
	];
	return `${CONFIG_FILE} at ${ref} (sha256 ${sha256}) sets ${sets.join(" and ")}, and the user has not trusted this version of it: ask the user, who types \`/repoctl trust\` (or \`/repoctl trust <task>\` for a pr task's base) to read and trust it`;
}

export function refuseUntrusted(trusted: string | undefined, config: RepoConfig): void {
	const why = untrusted(trusted, config);
	if (why) throw new Refusal(why);
}

export const runDirOf = (dir: string, task: string, run: number) => join(dir, "tasks", task, "runs", String(run));

export function ownReport(runDir: string): string | undefined {
	const path = join(runDir, "report.md");
	return lstatSync(path, { throwIfNoEntry: false })?.isFile() ? path : undefined;
}

export function acquire(path: string, waitMs: number): () => void {
	try {
		closeSync(openSync(path, "wx", 0o600));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const lock = new DatabaseSync(path);
	try {
		lock.exec(`PRAGMA busy_timeout = ${waitMs}`);
		lock.exec("BEGIN IMMEDIATE");
	} catch (error) {
		lock.close();
		if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
		throw new Held(`${path} is held by another process`);
	}
	return () => lock.close();
}

function mend(dir: string): void {
	const path = join(dir, "events.jsonl");
	if (!existsSync(path)) return;
	const log = readFileSync(path);
	const whole = log.lastIndexOf("\n") + 1;
	if (whole < log.length) truncateSync(path, whole);
}

const NON_LIFECYCLE_EVENTS: Record<Exclude<RepoctlEvent["type"], LifecycleEvent["type"]>, true> = {
	"lease-claimed": true,
	"lease-guard": true,
	"lease-released": true,
	"config-trusted": true,
	"task-added": true,
	"approval-request": true,
	"request-resolved": true,
	attach: true,
	"decision-proposed": true,
	"decision-declined": true,
	approval: true,
	"approval-withdrawn": true,
	"merge-when-green-voided": true,
};

const EVENT_TYPES = new Set([...Object.keys(ACCEPTS), ...Object.keys(NON_LIFECYCLE_EVENTS)]);

const REPLAY_ONLY: readonly RepoctlEvent["type"][] = [
	"attach",
	"detach",
	"decision-proposed",
	"decision-declined",
	"approval-withdrawn",
];

export function replay(dir: string): Log {
	const log: Log = {
		tasks: new Map<string, Task>(),
		attachedCheckouts: new Set<string>(),
		requestCount: 0,
	};
	const path = join(dir, "events.jsonl");
	if (!existsSync(path)) return log;
	readFileSync(path, "utf8")
		.split("\n")
		.slice(0, -1)
		.forEach((line, i) => {
			if (!line.trim()) return;
			try {
				const event = JSON.parse(line) as RepoctlEvent;
				if (!EVENT_TYPES.has(event.type)) throw new Error(`unknown event type ${JSON.stringify(event.type)}`);
				applyEvent(log, event);
			} catch (error) {
				throw new Error(`${path}:${i + 1} holds an event the task lifecycle refuses: ${(error as Error).message}`);
			}
		});
	return log;
}

const ENDS_RUN = ["run-ended", "launch-failed", "stopped"];

function withCheckout(
	tasks: Map<string, Task>,
	body: Unstamped<RepoctlEvent>,
	inspectCheckout: (checkout: string) => Checkout | undefined,
): Unstamped<RepoctlEvent> {
	if (!("task" in body)) return body;
	const checkout = tasks.get(body.task)?.checkout;
	if (!ENDS_RUN.includes(body.type) || Object.hasOwn(body, "found") || checkout === undefined) return body;
	const found = inspectCheckout(checkout);
	return found === undefined ? body : ({ ...body, found } as Unstamped<RepoctlEvent>);
}

export function commit(
	dir: string,
	runner: Pick<Runner, "now">,
	by: Repoctl | undefined,
	make: (
		tasks: Map<string, Task>,
		lease: Lease | undefined,
		attachedCheckouts: Set<string>,
		trusted: string | undefined,
	) => Unstamped<RepoctlEvent> | undefined,
	inspectCheckout: (checkout: string) => Checkout | undefined,
): Map<string, Task> {
	if (by && !existsSync(dir)) fence(undefined, by);
	mkdirSync(dirname(dir), { recursive: true });
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const release = acquire(join(dir, "lock"), LOCK_WAIT_MS);
	try {
		mend(dir);
		const log = replay(dir);
		if (by) fence(log.lease, by);
		const append = (body: Unstamped<RepoctlEvent>) => {
			if (REPLAY_ONLY.includes(body.type))
				throw new Error(`a ${body.type} event is only replayed from an old log, never recorded`);
			const event = { at: runner.now().toISOString(), ...body } as RepoctlEvent;
			applyEvent(log, event);
			const fd = openSync(join(dir, "events.jsonl"), "a", 0o600);
			try {
				writeFileSync(fd, `${JSON.stringify(event)}\n`);
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
		};
		const made = make(log.tasks, log.lease, log.attachedCheckouts, log.trusted);
		if (made) append(withCheckout(log.tasks, made, inspectCheckout));
		for (const task of log.tasks.values()) {
			const why = task.green?.lapsed;
			if (why && !task.green!.voided) append({ task: task.id, type: "merge-when-green-voided", why });
		}
		return log.tasks;
	} finally {
		release();
	}
}
