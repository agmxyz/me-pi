import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { driftNote } from "./repoctl-drift.ts";
import type { Guard } from "./repoctl-guard.ts";
import { ANSWERED, asRepoctl, type Held, heldBy, KEY, type RepoctlSession, type ViewTask } from "./repoctl-lease.ts";
import { type ReloadHook, reloadOnDrift, routePickers, runUserArgv } from "./repoctl-pickers.ts";
import { openOldestProposal } from "./repoctl-proposals.ts";
import { type ApprovalChoice, approvalOverlay, waitingOnKey } from "./repoctl-ui.ts";

const USAGE =
	"usage: /repoctl, /repoctl setup [--check], or as the repoctl: /repoctl trust [task] | approve [task] | drop [task] | lift [task] | cleanup [task ...] | gc | answer [task] [words]";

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

export async function openOldest(
	session: RepoctlSession,
	guard: Guard,
	dialogs: ExtensionUIContext,
	reload?: ReloadHook,
	withProposals = false,
) {
	if (!session.held) return dialogs.notify("this session is not the repoctl", "warning");
	const repoctl = session.held;
	const view = heldBy(session, repoctl);
	const next = view && waitingOnKey(view.tasks)[0];
	if (next) return requestBox(session, repoctl, next, dialogs, reload);
	if (withProposals) return openOldestProposal(session, guard, repoctl, dialogs, reload);
	return dialogs.notify("no approval request is waiting", "info");
}

export async function routeTyped(session: RepoctlSession, guard: Guard, args: string, ctx: ExtensionCommandContext) {
	if (!session.held) return ctx.ui.notify(`this session is not the repoctl: type /repoctl first; ${USAGE}`, "warning");
	const repoctl = session.held;
	const reload = { isIdle: () => ctx.isIdle(), reload: () => ctx.reload() };
	const [verb, id, ...rest] = args.split(/\s+/);
	if (verb === "approve" && !id) return openOldest(session, guard, ctx.ui, reload);
	const pending =
		verb === "approve" && rest.length === 0
			? heldBy(session, repoctl)?.tasks.find((task) => task.id === id && task.request)
			: undefined;
	if (pending) return requestBox(session, repoctl, pending, ctx.ui, reload);
	if ((verb === "drop" || verb === "lift" || verb === "cleanup" || verb === "answer") && id === undefined)
		return routePickers(session, guard, verb, undefined, ctx);
	if (verb === "answer" && rest.length === 0) return routePickers(session, guard, "answer", id, ctx);
	if (session.dialogOpen) return ctx.ui.notify("another repoctl dialog is open", "warning");
	session.dialogOpen = true;
	let argv: string[] | string;
	try {
		argv = await typed(args, ctx.ui);
	} finally {
		session.dialogOpen = false;
	}
	if (typeof argv === "string") return ctx.ui.notify(argv, "warning");
	runUserArgv(session, guard, repoctl, argv, ctx.ui);
}
