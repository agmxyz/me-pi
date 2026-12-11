import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { DecisionView } from "../cli.ts";
import { refusedOnDrift, requestBox } from "./chief-commands.ts";
import { ANSWERED, type Answer, asChief, type ChiefSession, type Held, heldBy, KEY } from "./chief-lease.ts";
import { ANSWER_OPTIONS, decisionBox, waitingOnKey } from "./chief-ui.ts";

const REFUSED = "the decision box is refused and nothing was done";

const FAILED = "the script failed, and may or may not have recorded it; read `status` before choosing again";

const UNGUARDED =
	"the lease does not yet record that guard is on in this session, so the run this answer starts would be unguarded; nothing was recorded. Type /chief answer once /guard on is recorded.";

function readDecision(session: ChiefSession, chief: Held, task: string): DecisionView | string {
	const read = session.call(["decision", task], chief.places.repo);
	if (read.code === 1) return read.out;
	if (read.code !== 0) throw new Error(read.out);
	return JSON.parse(read.out);
}

function tell(session: ChiefSession, content: string) {
	session.pi.sendMessage({ customType: KEY, content, display: true }, ANSWERED);
}

function declined(session: ChiefSession, chief: Held, view: DecisionView, dialogs: ExtensionUIContext, said: string) {
	if (refusedOnDrift(session, dialogs, REFUSED)) return;
	const done = session.call([...asChief(chief), "decline", view.task, `--id=${view.id}`], chief.places.repo, "user");
	if (done.code > 1) throw new Error(done.out);
	if (done.code === 1) return dialogs.notify(`the ${view.kind} box of task ${view.task}: ${done.out}`, "error");
	tell(session, said);
}

function settle(session: ChiefSession, dialogs: ExtensionUIContext, what: string, done: Answer) {
	if (done.code > 1) dialogs.notify(`${what}: ${FAILED}: ${done.out}`, "error");
	else if (done.code === 1) dialogs.notify(`${what}: ${done.out}`, "error");
	tell(session, `${what}: ${done.code > 1 ? `${FAILED}: ` : ""}${done.out}`);
}

async function chooseAnswer(
	session: ChiefSession,
	chief: Held,
	view: DecisionView,
	dialogs: ExtensionUIContext,
): Promise<string[] | undefined> {
	const box = decisionBox(view);
	const picked = await dialogs.select(box.title, box.options);
	if (session.held !== chief) return;
	if (picked === undefined)
		return void tell(
			session,
			`The user closed the answer box of task ${view.task}: nothing was recorded, and the task stays ASKED(user).`,
		);
	if (picked === ANSWER_OPTIONS.escalate)
		return void declined(
			session,
			chief,
			view,
			dialogs,
			`The user chose Escalate in the answer box of task ${view.task}: no answer was recorded, and the task stays ASKED(user); ask the user in your own words.`,
		);
	if (picked === ANSWER_OPTIONS.suggestion) return [`--words=${view.suggestion!}`, "--picked=chief-suggestion"];
	const words = (await dialogs.input(`Your answer to task ${view.task}`))?.trim();
	if (session.held !== chief) return;
	if (!words)
		return void dialogs.notify(`an empty answer answers nothing; task ${view.task} stays ASKED(user)`, "warning");
	return [`--words=${words}`];
}

async function decide(session: ChiefSession, chief: Held, task: string, dialogs: ExtensionUIContext) {
	const view = readDecision(session, chief, task);
	if (typeof view === "string") return dialogs.notify(`the decision box of task ${task}: ${view}`, "error");
	const what = `The user answered the ${view.kind} box of task ${task}`;
	let argv: string[];
	if (view.kind === "answer") {
		const words = await chooseAnswer(session, chief, view, dialogs);
		if (!words) return;
		if (chief.unrecorded?.enabled) return dialogs.notify(`the answer box: refused: ${UNGUARDED}`, "error");
		argv = ["answer", task, ...words];
	} else {
		const box = decisionBox(view);
		const picked = await dialogs.select(box.title, box.options);
		if (session.held !== chief) return;
		if (picked === undefined)
			return tell(
				session,
				`The user closed the ${view.kind} box of task ${task}: nothing was done, and it still waits.`,
			);
		if (picked !== box.yes) return declined(session, chief, view, dialogs, `${what}: No; nothing was done.`);
		argv = [view.kind, task];
	}
	if (refusedOnDrift(session, dialogs, REFUSED)) return;
	const now = readDecision(session, chief, task);
	if (typeof now === "string" || now.id !== view.id)
		return dialogs.notify(
			`the ${view.kind} box of task ${task}: the task changed while the box was open, so nothing was done; read it again in \`status\``,
			"error",
		);
	settle(session, dialogs, what, session.call([...asChief(chief), ...argv], chief.places.repo, "user"));
}

export async function openDecision(session: ChiefSession, chief: Held, task: string, dialogs: ExtensionUIContext) {
	if (refusedOnDrift(session, dialogs, REFUSED)) return;
	if (session.dialogOpen) return dialogs.notify("another chief dialog is open", "warning");
	session.dialogOpen = true;
	try {
		await decide(session, chief, task, dialogs);
	} finally {
		session.dialogOpen = false;
	}
}

export async function openOldest(session: ChiefSession, dialogs: ExtensionUIContext) {
	if (!session.held) return dialogs.notify("this session is not the chief", "warning");
	const chief = session.held;
	const view = heldBy(session, chief);
	const next = view && waitingOnKey(view.tasks)[0];
	if (!next) return dialogs.notify("no approval request or decision is waiting", "info");
	if (next.kind === "decision") return openDecision(session, chief, next.task.id, dialogs);
	return requestBox(session, chief, next.task, dialogs);
}
