import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { InspectTask, InspectView, LoggedTask } from "../cli.ts";
import { driftNote } from "./repoctl-drift.ts";
import type { Guard } from "./repoctl-guard.ts";
import {
	ANSWERED,
	asRepoctl,
	dropProposalsForArgv,
	type Held,
	heldBy,
	KEY,
	type RepoctlSession,
} from "./repoctl-lease.ts";
import { answerInputBox, boundedAscii, confirmationBox } from "./repoctl-ui.ts";

const FAILED = "the script failed, and may or may not have recorded it; read `status` before typing it again";

export const ANSWER_GUARD_REFUSED =
	"/repoctl answer: refused: the lease does not yet record that guard is on in this session, so the run this answer starts would be unguarded; nothing was recorded. Type it again once /guard on is recorded.";

const VERBS = ["setup", "trust", "approve", "drop", "lift", "cleanup", "gc", "answer"];
const TASK_VERBS = ["trust", "approve", "drop", "lift", "cleanup", "answer"];

type PickVerb = "drop" | "cleanup" | "lift" | "answer";

const VERB_TEXT: Record<PickVerb, { none: string; nothing: string; pick: string }> = {
	drop: {
		none: "no task can be dropped",
		nothing: "/repoctl drop: nothing was dropped",
		pick: "Drop which task?",
	},
	cleanup: {
		none: "no task has a worktree to remove",
		nothing: "/repoctl cleanup: nothing was removed",
		pick: "Clean up which task's worktree?",
	},
	lift: {
		none: "no task can have its retry cap lifted",
		nothing: "/repoctl lift: nothing was lifted",
		pick: "Lift the retry cap of which task?",
	},
	answer: {
		none: "no task is waiting for an answer",
		nothing: "/repoctl answer: nothing was answered",
		pick: "Answer which task?",
	},
};

export interface ReloadHook {
	isIdle(): boolean;
	reload(): Promise<void>;
}

export interface DriftRefusal extends ReloadHook {
	notify(text: string, type: "error"): void;
}

export async function reloadOnDrift(
	session: RepoctlSession,
	hooks: DriftRefusal,
	refused: string,
	retry: { idle: string; busy: string },
) {
	if (!hooks.isIdle()) {
		hooks.notify(`${refused}; type /reload once the response finishes, then ${retry.busy}`, "error");
		return true;
	}
	const content = `${refused}; Pi is asked to reload pi-repoctl, and once it has, ${retry.idle}.`;
	session.pi.sendMessage({ customType: KEY, content, display: true });
	await hooks.reload();
	return true;
}

export function runUserArgv(
	session: RepoctlSession,
	guard: Guard,
	repoctl: Held,
	argv: string[],
	dialogs: { notify(text: string, type?: "info" | "warning" | "error"): void },
	options: { followUp?: boolean } = {},
) {
	const { pi, call } = session;
	if (repoctl.unrecorded) guard.record(repoctl, repoctl.unrecorded, "again");
	if (repoctl.unrecorded?.enabled && argv[0] === "answer") return dialogs.notify(ANSWER_GUARD_REFUSED, "error");
	dropProposalsForArgv(repoctl, argv);
	const done = call([...asRepoctl(repoctl), ...argv], repoctl.places.repo, "user");
	if (argv[0] === "cleanup" && argv.length > 2 && done.code !== 0) {
		const content = `The user typed \`/repoctl cleanup ${argv.slice(1).join(" ")}\`: ${done.out}`;
		pi.sendMessage({ customType: KEY, content, display: true });
		return dialogs.notify(
			`/repoctl cleanup: ${done.code === 1 ? "refused for a task; the message above says which" : FAILED}`,
			"error",
		);
	}
	if (done.code === 1) return dialogs.notify(`/repoctl ${argv[0]}: ${done.out}`, "error");
	if (done.code !== 0) return dialogs.notify(`/repoctl ${argv[0]}: ${FAILED}: ${done.out}`, "error");
	const typedLine = ["/repoctl", ...(argv[0] === "cleanup" || argv[0] === "gc" ? argv : argv.slice(0, 2))].join(" ");
	const content = `The user typed \`${typedLine}\`: ${done.out}`;
	const followUp = argv[0] === "approve" || (options.followUp && argv[0] !== "answer");
	pi.sendMessage({ customType: KEY, content, display: true }, followUp ? ANSWERED : undefined);
}

export function readInspect(
	session: RepoctlSession,
	repoctl: Held,
	withGit: string[] = [],
): { ok: true; view: InspectView } | { ok: false; out: string } {
	const read = session.call(["inspect", ...withGit], repoctl.places.repo, undefined, repoctl.at);
	if (read.code !== 0) return { ok: false, out: read.out };
	return { ok: true, view: JSON.parse(read.out) as InspectView };
}

export function leaseLost(session: RepoctlSession, repoctl: Held): boolean {
	if (session.held !== repoctl) return true;
	try {
		return heldBy(session, repoctl) === undefined;
	} catch {
		return true;
	}
}

export async function refuseDrift(
	session: RepoctlSession,
	dialogs: Pick<ExtensionCommandContext["ui"], "notify">,
	reload: ReloadHook | undefined,
	verb: PickVerb | "run",
	refused: string,
	retry?: { idle: string; busy: string },
	proposal = false,
): Promise<boolean> {
	const changed = session.drifted();
	if (changed.length === 0) return false;
	const reopen = (kind: PickVerb | "run") =>
		kind === "run"
			? "open it with ctrl+alt+a"
			: `open it with ctrl+alt+a (or use the typed \`/repoctl ${kind}\` command)`;
	if (!reload) {
		dialogs.notify(
			`${driftNote(changed)}: ${refused}; type /reload, then ${proposal ? reopen(verb) : "open it again"}`,
			"error",
		);
		return true;
	}
	const fallback = proposal ? reopen(verb) : verb === "run" ? "open it again" : `open \`/repoctl ${verb}\` again`;
	await reloadOnDrift(
		session,
		{ ...reload, notify: (text, type) => dialogs.notify(text, type) },
		`${driftNote(changed)}: ${refused}`,
		retry ?? { idle: fallback, busy: fallback },
	);
	return true;
}

export function ensureAnswerGuard(
	guard: Guard,
	repoctl: Held,
	dialogs: Pick<ExtensionCommandContext["ui"], "notify">,
): boolean {
	if (!repoctl.unrecorded?.enabled) return true;
	guard.record(repoctl, repoctl.unrecorded, "again");
	if (!repoctl.unrecorded?.enabled) return true;
	dialogs.notify(ANSWER_GUARD_REFUSED, "error");
	return false;
}

const DROP_RANK: Record<string, number> = {
	FAILED: 0,
	"ASKED(user)": 1,
	"ASKED(repoctl)": 2,
	GATED: 3,
	REPORTED: 4,
	QUEUED: 5,
};

function pickerRank(verb: PickVerb, task: LoggedTask): number {
	if (verb === "drop") return DROP_RANK[task.stateCode] ?? 6;
	if (verb === "answer") return task.stateCode === "ASKED(user)" ? 0 : 1;
	if (verb === "cleanup") return task.stateCode === "FAILED" || task.stateCode === "ASKED(user)" ? 0 : 1;
	return 0;
}
function sortTasks<T extends LoggedTask>(verb: PickVerb, tasks: T[]): T[] {
	return [...tasks].sort(
		(left, right) =>
			pickerRank(verb, left) - pickerRank(verb, right) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
	);
}

function pickerLabel(verb: PickVerb, task: InspectTask): string {
	const base = `${task.id}: ${task.state}, landing ${task.landing}`;
	if (verb !== "cleanup") return boundedAscii(base);
	const warning = task.finished ? "" : "; warning: cleanup moves it to ASKED(user)";
	return boundedAscii(`${base}${warning}`);
}

function aheadText(task: InspectTask): string {
	const ahead = task.checkout?.commitsAhead;
	return typeof ahead === "number" ? String(ahead) : ahead === null ? "not applicable" : "unknown";
}

function worktreeLines(task: InspectTask): string[] {
	const checkout = task.checkout;
	if (!checkout) return ["Worktree: none"];
	if (task.worktree === "removed") return [`Worktree: ${checkout.path} (removed by cleanup)`];
	if (checkout.gone) return [`Worktree: ${checkout.path} (gone after partial automatic cleanup)`];
	if (!checkout.readable) return [`Worktree: ${checkout.path} (cannot be read: ${checkout.unreadable ?? "unknown"})`];
	if (checkout.kind === "plain")
		return [
			`Plain directory: ${checkout.path} (${checkout.clean ? "unchanged since launch" : "changed since launch: dirty"})`,
		];
	const count = checkout.dirtyCount ?? checkout.dirtyEntries?.length ?? 0;
	const status = checkout.clean
		? "clean"
		: `dirty: ${count} ${count === 1 ? "entry" : "entries"} (${(checkout.dirtyEntries ?? []).slice(0, 5).join(", ")}${(checkout.dirtyCount ?? 0) > 5 ? ", ..." : ""})`;
	const lines = [`Worktree: ${checkout.path} (${status})`];
	if (checkout.wrongBranch) lines.push(`wrong branch: on ${checkout.branch}, expected ${checkout.expectedBranch}`);
	else if (checkout.branch) lines.push(`Branch: on ${checkout.branch}`);
	return lines;
}
function attachedText(task: InspectTask): string {
	const checkout = task.checkout;
	if (!checkout) return "Attached checkout: no";
	const ignored = checkout.ignoredError
		? ` (ignored files unreadable: ${checkout.ignoredError})`
		: (checkout.ignoredEntries?.length ?? 0) > 0
			? ` (ignored files: ${checkout.ignoredEntries!.slice(0, 5).join(", ")})`
			: "";
	return `Attached checkout: ${checkout.attached ? "yes" : "no"}${ignored}`;
}

function prText(task: InspectTask): string {
	if (!task.pr) return "Pull request: none";
	return `Pull request: #${task.pr.number ?? "unassigned"}, base ${task.pr.base}, head branch ${task.pr.head}`;
}

export function factsFor(verb: PickVerb, task: InspectTask): string[] {
	const lines = [
		`Task: ${task.id} is ${task.state} (landing ${task.landing}, run ${task.run})`,
		prText(task),
		...worktreeLines(task),
		`${attachedText(task)}; Commits ahead of base (unpushed): ${aheadText(task)}`,
		`automatic cleanup preview (auto-clean preview): ${verb === "drop" ? task.dropAutoCleanPreview : task.autoCleanPreview}`,
		`Unfinished dependents (--after): ${task.dependents.join(", ") || "none"}`,
	];
	if (verb === "cleanup" && !task.finished) lines.push("Warning: task is unfinished: cleanup moves it to ASKED(user)");
	return lines;
}

function batchFacts(verb: PickVerb, tasks: InspectTask[]): string[] {
	const lines: string[] = [];
	for (const task of tasks) {
		lines.push(
			`Task ${task.id}: ${task.state}, landing ${task.landing}; ${prText(task)}; ${attachedText(task)}`,
			...worktreeLines(task).map((line) => `  ${line}`),
			`  Commits ahead of base (unpushed): ${aheadText(task)}; automatic cleanup preview (auto-clean preview): ${task.autoCleanPreview}; Unfinished dependents (--after): ${task.dependents.join(", ") || "none"}`,
		);
		if (verb === "cleanup" && !task.finished)
			lines.push(`  Warning: task ${task.id} is unfinished: cleanup moves it to ASKED(user)`);
	}
	return lines;
}
export type RecheckText = { lease: string; drift: string; stale: (id: string) => string };

export async function recheckTargets(
	session: RepoctlSession,
	repoctl: Held,
	dialogs: Pick<ExtensionCommandContext["ui"], "notify">,
	reload: ReloadHook | undefined,
	verb: PickVerb,
	baseline: Map<string, string>,
	text: RecheckText,
	proposal = false,
): Promise<{ refused: boolean; tasks?: Map<string, InspectTask> }> {
	if (leaseLost(session, repoctl)) {
		dialogs.notify(text.lease, "error");
		return { refused: true };
	}
	if (await refuseDrift(session, dialogs, reload, verb, text.drift, undefined, proposal)) return { refused: true };
	const fresh = readInspect(session, repoctl, [...baseline.keys()]);
	if (!fresh.ok) {
		dialogs.notify(`/repoctl ${verb}: ${fresh.out}`, "error");
		return { refused: true };
	}
	const tasks = new Map(fresh.view.tasks.map((task) => [task.id, task]));
	for (const [id, stamp] of baseline) {
		const now = tasks.get(id);
		if (!now || JSON.stringify(now) !== stamp) {
			dialogs.notify(text.stale(id), "error");
			return { refused: true };
		}
	}
	return { refused: false, tasks };
}

export interface TaskBoxHooks {
	followUp?: boolean;
	proposal?: boolean;
	onDecline?: () => Promise<"done" | "notify" | "abort">;
	beforeExecute?: () => void;
}

type Notifier = Pick<ExtensionCommandContext["ui"], "notify">;

export function relayRefusals(session: RepoctlSession, repoctl: Held, dialogs: Notifier, confirmed: string): Notifier {
	return {
		notify: (text, type) => {
			dialogs.notify(text, type);
			if (type !== "error" || leaseLost(session, repoctl)) return;
			const content = `The user confirmed the proposal to ${confirmed}, and it was refused or failed: ${text}`;
			const drifted = session.drifted().length > 0;
			const turnNow = !drifted && !repoctl.unrecorded?.enabled && repoctl.isIdle();
			if (!turnNow && !drifted) repoctl.refusalOwesTurn = true;
			session.pi.sendMessage(
				{ customType: KEY, content, display: true },
				turnNow ? ANSWERED : { triggerTurn: false },
			);
		},
	};
}

export async function openTaskBox(
	session: RepoctlSession,
	guard: Guard,
	repoctl: Held,
	verb: PickVerb,
	targets: InspectTask[],
	batch: boolean,
	dialogs: ExtensionUIContext,
	reload: ReloadHook | undefined,
	hooks: TaskBoxHooks = {},
) {
	const outcome = hooks.proposal ? relayRefusals(session, repoctl, dialogs, `${verb} task ${targets[0].id}`) : dialogs;
	if (verb === "answer") {
		const target = targets[0];
		const stamp = JSON.stringify(target);
		const words = await answerInputBox(
			dialogs,
			`Answer task ${target.id} in your own words`,
			factsFor("answer", target),
		);
		if (words === undefined) return;
		const trimmed = words.trim();
		if (!trimmed) return dialogs.notify("/repoctl answer: no answer was given, and nothing was answered", "warning");
		const checked = await recheckTargets(
			session,
			repoctl,
			outcome,
			reload,
			verb,
			new Map([[target.id, stamp]]),
			{
				lease: "/repoctl answer: refused: this session no longer holds the repoctl lease; nothing was answered",
				drift: "the answer box is refused and nothing was answered",
				stale: (id) =>
					`/repoctl answer: refused: task ${id} changed while the answer box was open; nothing was answered`,
			},
			hooks.proposal ?? false,
		);
		if (checked.refused) return;
		hooks.beforeExecute?.();
		runUserArgv(session, guard, repoctl, ["answer", target.id, `--words=${trimmed}`], outcome);
		return;
	}
	const ids = targets.map((task) => task.id);
	const stamps = new Map(targets.map((task) => [task.id, JSON.stringify(task)]));
	const title = batch ? `Cleanup ${ids.length} finished worktrees?` : confirmationTitle(verb, ids[0]);
	const facts = batch ? batchFacts(verb, targets) : factsFor(verb, targets[0]);
	const yes = batch ? `Yes, cleanup ${ids.length} finished worktrees` : yesLabel(verb, ids[0]);
	const choice = await confirmationBox(dialogs, title, facts, yes);
	if (choice === undefined) return;
	if (choice === "no") {
		const declined = hooks.onDecline ? await hooks.onDecline() : "notify";
		if (declined !== "notify") return;
		return dialogs.notify(VERB_TEXT[verb].nothing, "info");
	}
	const checked = await recheckTargets(
		session,
		repoctl,
		outcome,
		reload,
		verb,
		stamps,
		{
			lease: `/repoctl ${verb}: refused: this session no longer holds the repoctl lease; nothing was done`,
			drift: `the ${verb} box is refused and nothing was changed`,
			stale: (id) => `/repoctl ${verb}: refused: task ${id} changed while the box was open; nothing was done`,
		},
		hooks.proposal ?? false,
	);
	if (checked.refused) return;
	hooks.beforeExecute?.();
	runUserArgv(session, guard, repoctl, verb === "cleanup" ? ["cleanup", ...ids] : [verb, ids[0]], outcome, {
		followUp: hooks.followUp,
	});
}

export async function routePickers(
	session: RepoctlSession,
	guard: Guard,
	verb: PickVerb,
	taskId: string | undefined,
	ctx: ExtensionCommandContext,
) {
	const repoctl = session.held;
	if (!repoctl) return;
	const dialogs = ctx.ui;
	const reload: ReloadHook = { isIdle: () => ctx.isIdle(), reload: () => ctx.reload() };
	if (session.dialogOpen) return dialogs.notify("another repoctl dialog is open", "warning");
	session.dialogOpen = true;
	try {
		if (verb === "answer" && !ensureAnswerGuard(guard, repoctl, dialogs)) return;
		const logged = taskId === undefined ? readInspect(session, repoctl) : undefined;
		if (logged && !logged.ok) return dialogs.notify(`/repoctl ${verb}: ${logged.out}`, "error");
		const offered = logged ? logged.view.log.filter((task) => task.eligible[verb]).map((task) => task.id) : [taskId!];
		const initial = readInspect(session, repoctl, offered);
		if (!initial.ok) return dialogs.notify(`/repoctl ${verb}: ${initial.out}`, "error");
		let targets: InspectTask[] = [];
		let batch = false;
		if (taskId !== undefined) {
			const found = initial.view.tasks.find((task) => task.id === taskId);
			if (!found)
				return dialogs.notify(`/repoctl answer: refused: there is no task ${taskId}; add it first`, "error");
			if (!found.eligible.answer)
				return dialogs.notify(
					`/repoctl answer: refused: task ${taskId} is ${found.state}: answer is not allowed`,
					"error",
				);
			targets = [found];
		} else {
			const eligible = initial.view.tasks.filter((task) => task.eligible[verb]);
			if (eligible.length === 0) return dialogs.notify(`/repoctl ${verb}: ${VERB_TEXT[verb].none}`, "info");
			if (eligible.length === 1) targets = eligible;
			else {
				const finished =
					verb === "cleanup"
						? sortTasks(
								verb,
								eligible.filter((task) => task.finished),
							)
						: [];
				const rest = sortTasks(verb, verb === "cleanup" ? eligible.filter((task) => !task.finished) : eligible);
				const entries: { label: string; ids: string[]; batch: boolean }[] = [];
				if (verb === "cleanup") {
					for (const task of finished)
						entries.push({ label: pickerLabel(verb, task), ids: [task.id], batch: false });
					if (finished.length > 1)
						entries.push({
							label: `All ${finished.length} finished worktrees`,
							ids: finished.map((task) => task.id),
							batch: true,
						});
				}
				for (const task of rest) entries.push({ label: pickerLabel(verb, task), ids: [task.id], batch: false });
				const picked = await dialogs.select(
					VERB_TEXT[verb].pick,
					entries.map((entry) => entry.label),
				);
				if (picked === undefined) return;
				const chosen =
					entries.find((entry) => entry.label === picked) ??
					entries.find((entry) => !entry.batch && entry.ids[0] === picked) ??
					entries.find((entry) => !entry.batch && picked.startsWith(`${entry.ids[0]}: `));
				if (!chosen) return;
				const initialById = new Map(initial.view.tasks.map((task) => [task.id, task]));
				const baseline = new Map(chosen.ids.map((id) => [id, JSON.stringify(initialById.get(id))] as const));
				const checked = await recheckTargets(session, repoctl, dialogs, reload, verb, baseline, {
					lease: `/repoctl ${verb}: refused: this session no longer holds the repoctl lease; nothing was done`,
					drift: `the ${verb} box is refused and nothing was changed`,
					stale: (id) =>
						`/repoctl ${verb}: refused: task ${id} changed while the picker was open; nothing was done`,
				});
				if (checked.refused) return;
				targets = chosen.ids.map((id) => checked.tasks!.get(id)!);
				batch = chosen.batch;
			}
		}
		await openTaskBox(session, guard, repoctl, verb, targets, batch, dialogs, reload);
	} finally {
		session.dialogOpen = false;
	}
}

export function confirmationTitle(verb: "drop" | "cleanup" | "lift", id: string): string {
	if (verb === "drop") return `Drop task ${id}?`;
	if (verb === "lift") return `Lift the retry cap of task ${id}?`;
	return `Cleanup task ${id}?`;
}

export function yesLabel(verb: "drop" | "cleanup" | "lift", id: string): string {
	if (verb === "drop") return `Yes, drop ${id}`;
	if (verb === "lift") return `Yes, lift ${id}`;
	return `Yes, cleanup ${id}`;
}

function setupItems(body: string): { value: string; label: string }[] {
	if (body === "" || "setup".startsWith(body)) return [{ value: "setup", label: "setup" }];
	if (body.startsWith("setup ") && "setup --check".startsWith(body))
		return [{ value: "setup --check", label: "setup --check" }];
	return [];
}

export function argumentCompletions(session: RepoctlSession, prefix: string) {
	try {
		const body = prefix.trimStart();
		const repoctl = session.held;
		if (!repoctl) return setupItems(body);
		const trailingSpace = /\s$/.test(body);
		const tokens = body === "" ? [] : body.split(/\s+/);
		if (tokens.length === 0) return VERBS.map((verb) => ({ value: verb, label: verb }));
		if (tokens.length === 1 && !trailingSpace) {
			const partial = tokens[0];
			return VERBS.filter((verb) => verb.startsWith(partial)).map((verb) => ({ value: verb, label: verb }));
		}
		const verb = tokens[0]!;
		if (!VERBS.includes(verb)) return [];
		if (verb === "setup") return setupItems(body);
		if (!TASK_VERBS.includes(verb)) return [];
		const args = tokens.slice(1);
		const current = trailingSpace ? "" : (args.at(-1) ?? "");
		const prior = args.slice(0, -1);
		const priorDone = prior.filter(Boolean);
		if (verb !== "cleanup" && priorDone.length > 0) return [];
		const read = readInspect(session, repoctl);
		if (!read.ok) return [];
		const tasks = read.view.log;
		const pickVerb = verb === "drop" || verb === "lift" || verb === "cleanup" || verb === "answer" ? verb : undefined;
		const eligibleTasks = pickVerb ? tasks.filter((task) => task.eligible[pickVerb]) : tasks;
		const eligible =
			pickVerb === "cleanup"
				? [
						...sortTasks(
							pickVerb,
							eligibleTasks.filter((task) => task.finished),
						),
						...sortTasks(
							pickVerb,
							eligibleTasks.filter((task) => !task.finished),
						),
					]
				: pickVerb
					? sortTasks(pickVerb, eligibleTasks)
					: tasks;
		const seen = new Set(priorDone);
		return eligible
			.filter((task) => !seen.has(task.id) && task.id.startsWith(current))
			.map((task) => ({
				value: [verb, ...priorDone, task.id].join(" "),
				label: task.id,
			}));
	} catch {
		return [];
	}
}
