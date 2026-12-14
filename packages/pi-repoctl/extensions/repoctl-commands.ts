import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { driftNote } from "./repoctl-drift.ts";
import type { Guard } from "./repoctl-guard.ts";
import { ANSWERED, asRepoctl, type RepoctlSession, type Held, heldBy, KEY, type ViewTask } from "./repoctl-lease.ts";
import { type ApprovalChoice, approvalOverlay, waitingOnKey } from "./repoctl-ui.ts";

const FAILED = "the script failed, and may or may not have recorded it; read `status` before typing it again";

const USAGE =
	"usage: /repoctl, /repoctl setup [--check], or as the repoctl: /repoctl trust [task] | approve <task> | drop <task> | lift <task> | cleanup <task> [task ...] | gc | answer <task> <words>";

async function typed(args: string, dialogs: ExtensionUIContext): Promise<string[] | string> {
	const [verb, task, ...rest] = args.split(/\s+/);
	if (verb === "gc") return task ? USAGE : [verb];
	if (!task) return USAGE;
	if (verb === "answer") {
		const words = args.replace(/^\S+\s+\S+\s*/, "");
		return words ? ["answer", task, `--words=${words}`] : USAGE;
	}
	if (verb === "cleanup") return [verb, task, ...rest];
	if (rest.length > 0) return USAGE;
	if (verb === "drop" || verb === "lift") return [verb, task];
	if (verb === "approve") {
		const parts: string[] = [];
		for (const [part, hint] of [
			["action", "one command or operation, such as `git branch -D`"],
			["target", "the one thing it acts on, such as `branch old-spike`"],
			["words", "your approval, in your own words"],
		]) {
			const said = (await dialogs.input(`Approve for task ${task}: the ${part} (${hint})`))?.trim();
			if (!said) return `/repoctl approve: no ${part} was given, and nothing was approved`;
			parts.push(`--${part}=${said}`);
		}
		return ["approve", task, ...parts];
	}
	return USAGE;
}

interface ReloadHook {
	isIdle(): boolean;
	reload(): Promise<void>;
}

interface DriftRefusal extends ReloadHook {
	notify(text: string, type: "error"): void;
}

async function reloadOnDrift(
	session: RepoctlSession,
	hook: DriftRefusal,
	refused: string,
	retry: { idle: string; busy: string },
) {
	if (!hook.isIdle()) {
		hook.notify(`${refused}; type /reload once the response finishes, then ${retry.busy}`, "error");
		return true;
	}
	const content = `${refused}; Pi is asked to reload pi-repoctl, and once it has, ${retry.idle}.`;
	session.pi.sendMessage({ customType: KEY, content, display: true });
	await hook.reload();
	return true;
}

export async function stoppedOnDrift(session: RepoctlSession, args: string, ctx: ExtensionCommandContext) {
	const changed = session.drifted();
	if (changed.length === 0) return false;
	const typedLine = `/repoctl${args ? ` ${args}` : ""}`;
	const refused = `${driftNote(changed)}: \`${typedLine}\` was not run`;
	return reloadOnDrift(
		session,
		{ isIdle: () => ctx.isIdle(), reload: () => ctx.reload(), notify: (text, type) => ctx.ui.notify(text, type) },
		refused,
		{ idle: `type \`${typedLine}\` again`, busy: `\`${typedLine}\` again` },
	);
}

const APPROVAL_REFUSED = "the approval box is refused and nothing was approved or denied";
const APPROVAL_REFRESH = "type /reload, then open it again (or /repoctl approve, which auto-reloads when idle)";

function refusedOnDrift(session: RepoctlSession, dialogs: ExtensionUIContext) {
	const changed = session.drifted();
	if (changed.length === 0) return false;
	dialogs.notify(`${driftNote(changed)}: ${APPROVAL_REFUSED}; ${APPROVAL_REFRESH}`, "error");
	return true;
}

async function driftedInBox(session: RepoctlSession, dialogs: ExtensionUIContext, reload: ReloadHook | undefined) {
	if (!reload) return refusedOnDrift(session, dialogs);
	const changed = session.drifted();
	if (changed.length === 0) return false;
	const refused = `${driftNote(changed)}: ${APPROVAL_REFUSED}`;
	return reloadOnDrift(
		session,
		{
			isIdle: () => reload.isIdle(),
			reload: () => reload.reload(),
			notify: (text, type) => dialogs.notify(text, type),
		},
		refused,
		{ idle: "open it again", busy: "open it again" },
	);
}

export async function requestBox(
	session: RepoctlSession,
	repoctl: Held,
	task: ViewTask,
	dialogs: ExtensionUIContext,
	reload?: ReloadHook,
) {
	const { pi, call } = session;
	if (!task.request) return;
	if (refusedOnDrift(session, dialogs)) return;
	if (session.dialogOpen) return dialogs.notify("another repoctl dialog is open", "warning");
	session.dialogOpen = true;
	try {
		let current: ViewTask | undefined = task;
		while (current?.request && session.held === repoctl) {
			const request = current.request;
			const box = approvalOverlay(current, request);
			const choice = await dialogs.custom<ApprovalChoice | undefined>(box.create, box.options);
			if (!choice || session.held !== repoctl) return;
			const note = choice === "note" ? (await dialogs.input("Approval note"))?.trim() : "";
			if (note === undefined || session.held !== repoctl) return;
			if (choice === "note" && !note) return dialogs.notify("an empty approval note approves nothing", "warning");
			if (await driftedInBox(session, dialogs, reload)) return;
			const done = call(
				[
					...asRepoctl(repoctl),
					"resolve",
					current.id,
					`--id=${request.id}`,
					`--choice=${choice === "deny" ? "deny" : "approve"}`,
					...(note ? [`--words=${note}`] : []),
				],
				repoctl.places.repo,
				"user",
			);
			if (done.code === 0) {
				const content = `The user answered the approval box of task ${current.id}: ${done.out}`;
				pi.sendMessage({ customType: KEY, content, display: true }, ANSWERED);
				return;
			}
			if (done.code !== 1) throw new Error(done.out);
			const view = heldBy(session, repoctl);
			current = view?.tasks.find((candidate) => candidate.id === current!.id);
			if (!current?.request || current.request.id === request.id) {
				dialogs.notify(done.out, "error");
				return;
			}
		}
	} finally {
		session.dialogOpen = false;
	}
}

export async function openOldest(session: RepoctlSession, dialogs: ExtensionUIContext, reload?: ReloadHook) {
	if (!session.held) return dialogs.notify("this session is not the repoctl", "warning");
	const repoctl = session.held;
	const view = heldBy(session, repoctl);
	const next = view && waitingOnKey(view.tasks)[0];
	if (!next) return dialogs.notify("no approval request is waiting", "info");
	return requestBox(session, repoctl, next, dialogs, reload);
}

export async function routeTyped(session: RepoctlSession, guard: Guard, args: string, ctx: ExtensionCommandContext) {
	const { pi, call } = session;
	if (!session.held) return ctx.ui.notify(`this session is not the repoctl: type /repoctl first; ${USAGE}`, "warning");
	const repoctl = session.held;
	const reload = { isIdle: () => ctx.isIdle(), reload: () => ctx.reload() };
	const [verb, id, ...rest] = args.split(/\s+/);
	if (verb === "approve" && !id) return openOldest(session, ctx.ui, reload);
	const pending =
		verb === "approve" && rest.length === 0
			? heldBy(session, repoctl)?.tasks.find((task) => task.id === id && task.request)
			: undefined;
	if (pending) return requestBox(session, repoctl, pending, ctx.ui, reload);
	if (session.dialogOpen) return ctx.ui.notify("another repoctl dialog is open", "warning");
	session.dialogOpen = true;
	let argv: string[] | string;
	try {
		argv = await typed(args, ctx.ui);
	} finally {
		session.dialogOpen = false;
	}
	if (typeof argv === "string") return ctx.ui.notify(argv, "warning");
	if (repoctl.unrecorded) guard.record(repoctl, repoctl.unrecorded, "again");
	if (repoctl.unrecorded?.enabled && argv[0] === "answer")
		return ctx.ui.notify(
			"/repoctl answer: refused: the lease does not yet record that guard is on in this session, so the run this answer starts would be unguarded; nothing was recorded. Type it again once /guard on is recorded.",
			"error",
		);
	const done = call([...asRepoctl(repoctl), ...argv], repoctl.places.repo, "user");
	if (argv[0] === "cleanup" && argv.length > 2 && done.code !== 0) {
		const content = `The user typed \`/repoctl cleanup ${argv.slice(1).join(" ")}\`: ${done.out}`;
		pi.sendMessage({ customType: KEY, content, display: true });
		return ctx.ui.notify(
			`/repoctl cleanup: ${done.code === 1 ? "refused for a task; the message above says which" : FAILED}`,
			"error",
		);
	}
	if (done.code === 1) return ctx.ui.notify(`/repoctl ${argv[0]}: ${done.out}`, "error");
	if (done.code !== 0) return ctx.ui.notify(`/repoctl ${argv[0]}: ${FAILED}: ${done.out}`, "error");
	const typedLine = ["/repoctl", ...(argv[0] === "cleanup" || argv[0] === "gc" ? argv : argv.slice(0, 2))].join(" ");
	const content = `The user typed \`${typedLine}\`: ${done.out}`;
	pi.sendMessage({ customType: KEY, content, display: true }, argv[0] === "approve" ? ANSWERED : undefined);
}
