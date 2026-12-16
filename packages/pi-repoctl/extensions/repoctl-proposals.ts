import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { InspectTask } from "../cli.ts";
import { driftNote } from "./repoctl-drift.ts";
import type { Guard } from "./repoctl-guard.ts";
import {
	addProposal,
	dropProposal,
	type Held,
	KEY,
	PROPOSAL_CAP,
	type ProposalVerb,
	type RepoctlSession,
} from "./repoctl-lease.ts";
import {
	ANSWER_GUARD_REFUSED,
	confirmationTitle,
	factsFor,
	leaseLost,
	type ReloadHook,
	readInspect,
	recheckTargets,
	reloadOnDrift,
	runUserArgv,
	yesLabel,
} from "./repoctl-pickers.ts";
import { APPROVE_KEY, answerInputBox, confirmationBox } from "./repoctl-ui.ts";

const PROPOSE_VERBS: readonly ProposalVerb[] = ["drop", "cleanup", "lift", "answer"];

export const PROPOSE_SYNTAX = "propose drop|cleanup|lift|answer <task>";

export const PROPOSE_USAGE = `usage: ${PROPOSE_SYNTAX}`;

export interface ProposeResult {
	verb: ProposalVerb;
	task: string;
	status: "added" | "duplicate" | "full";
	out: string;
}

function pruneAgainst(repoctl: Held, tasks: Map<string, InspectTask>): boolean {
	const kept = repoctl.proposals.filter(({ verb, task }) => tasks.get(task)?.eligible[verb] === true);
	if (kept.length === repoctl.proposals.length) return false;
	repoctl.proposals.splice(0, repoctl.proposals.length, ...kept);
	return true;
}

export function pruneProposals(session: RepoctlSession, repoctl: Held): boolean {
	if (repoctl.proposals.length === 0) return false;
	const read = readInspect(session, repoctl);
	if (!read.ok) return false;
	return pruneAgainst(repoctl, new Map(read.view.tasks.map((task) => [task.id, task])));
}

export function propose(session: RepoctlSession, repoctl: Held, args: string[]): ProposeResult {
	const [verb, task] = args;
	if (args.length !== 2 || !PROPOSE_VERBS.includes(verb as ProposalVerb) || !task || task.startsWith("-")) {
		throw new Error(
			`refused: propose takes exactly drop, cleanup, lift or answer and one task, with no flags or extra words; ${PROPOSE_USAGE}`,
		);
	}
	const choice = verb as ProposalVerb;
	if (leaseLost(session, repoctl))
		throw new Error("refused: this session no longer holds the repoctl lease; nothing was proposed");
	const read = readInspect(session, repoctl);
	if (!read.ok) throw new Error(read.out.startsWith("refused:") ? read.out : `refused: ${read.out}`);
	const tasks = new Map(read.view.tasks.map((found) => [found.id, found]));
	pruneAgainst(repoctl, tasks);
	const found = tasks.get(task);
	if (!found) throw new Error(`refused: there is no task ${task}; add it first`);
	if (!found.eligible[choice]) throw new Error(`refused: task ${task} is ${found.state}: ${choice} is not allowed`);
	const status = addProposal(repoctl, choice, task);
	if (status === "duplicate")
		return {
			verb: choice,
			task,
			status,
			out: `task ${task}: the ${choice} is already waiting for the user under ${APPROVE_KEY}; nothing is done until they choose`,
		};
	if (status === "full")
		return {
			verb: choice,
			task,
			status,
			out: `task ${task}: the ${choice} was not proposed because ${PROPOSAL_CAP} proposals already wait for the user under ${APPROVE_KEY}`,
		};
	return {
		verb: choice,
		task,
		status,
		out: `task ${task}: the ${choice} waits for the user under ${APPROVE_KEY}; nothing is done until they choose, and the choice comes to you as a message`,
	};
}

async function proposalDrift(
	session: RepoctlSession,
	dialogs: ExtensionUIContext,
	reload: ReloadHook | undefined,
	verb: ProposalVerb,
	refused: string,
): Promise<boolean> {
	const changed = session.drifted();
	if (changed.length === 0) return false;
	if (!reload) {
		dialogs.notify(
			`${driftNote(changed)}: ${refused}; type /reload, then open it again (or /repoctl approve, which auto-reloads when idle)`,
			"error",
		);
		return true;
	}
	await reloadOnDrift(
		session,
		{ ...reload, notify: (text, type) => dialogs.notify(text, type) },
		`${driftNote(changed)}: ${refused}`,
		{ idle: `open the ${verb} box again`, busy: `open the ${verb} box again` },
	);
	return true;
}

export async function openOldestProposal(
	session: RepoctlSession,
	guard: Guard,
	repoctl: Held,
	dialogs: ExtensionUIContext,
	reload?: ReloadHook,
): Promise<void> {
	const { pi } = session;
	if (session.held !== repoctl) return;
	if (session.dialogOpen) return dialogs.notify("another repoctl dialog is open", "warning");
	if (leaseLost(session, repoctl)) {
		const first = repoctl.proposals[0];
		if (first)
			return dialogs.notify(
				`/repoctl ${first.verb}: refused: this session no longer holds the repoctl lease; nothing was done`,
				"error",
			);
		return dialogs.notify("no approval request is waiting", "info");
	}
	const fresh = readInspect(session, repoctl);
	if (!fresh.ok) {
		if (repoctl.proposals.length === 0) return dialogs.notify("no approval request is waiting", "info");
		return dialogs.notify(`the proposal box: ${fresh.out}`, "error");
	}
	const tasks = new Map(fresh.view.tasks.map((task) => [task.id, task]));
	pruneAgainst(repoctl, tasks);
	if (repoctl.proposals.length === 0) return dialogs.notify("no approval request is waiting", "info");
	const next = repoctl.proposals[0]!;
	const live = tasks.get(next.task);
	if (!live) {
		dropProposal(repoctl, next.verb, next.task);
		return dialogs.notify("no approval request is waiting", "info");
	}
	if (await proposalDrift(session, dialogs, reload, next.verb, `the ${next.verb} box is refused and nothing was done`))
		return;
	session.dialogOpen = true;
	try {
		if (next.verb === "answer" && repoctl.unrecorded?.enabled) {
			guard.record(repoctl, repoctl.unrecorded, "again");
			if (repoctl.unrecorded?.enabled) return dialogs.notify(ANSWER_GUARD_REFUSED, "error");
		}
		const stamp = JSON.stringify(live);
		if (next.verb === "answer") {
			const words = await answerInputBox(
				dialogs,
				`Answer task ${live.id} in your own words`,
				factsFor("answer", live),
			);
			if (session.held !== repoctl || words === undefined) return;
			const trimmed = words.trim();
			if (!trimmed)
				return dialogs.notify("/repoctl answer: no answer was given, and nothing was answered", "warning");
			const checked = await recheckTargets(
				session,
				repoctl,
				dialogs,
				reload,
				"answer",
				new Map([[live.id, stamp]]),
				{
					lease: "/repoctl answer: refused: this session no longer holds the repoctl lease; nothing was answered",
					drift: "the answer box is refused and nothing was answered",
					stale: (id) =>
						`/repoctl answer: refused: task ${id} changed while the answer box was open; nothing was answered`,
				},
			);
			if (checked.refused) return;
			dropProposal(repoctl, "answer", live.id);
			runUserArgv(session, guard, repoctl, ["answer", live.id, `--words=${trimmed}`], dialogs);
			return;
		}
		const choice = await confirmationBox(
			dialogs,
			confirmationTitle(next.verb, live.id),
			factsFor(next.verb, live),
			yesLabel(next.verb, live.id),
		);
		if (session.held !== repoctl || choice === undefined) return;
		if (leaseLost(session, repoctl))
			return dialogs.notify(
				`/repoctl ${next.verb}: refused: this session no longer holds the repoctl lease; nothing was done`,
				"error",
			);
		if (choice === "no") {
			if (
				await proposalDrift(
					session,
					dialogs,
					reload,
					next.verb,
					`the ${next.verb} box is refused and nothing was done`,
				)
			)
				return;
			dropProposal(repoctl, next.verb, live.id);
			pi.sendMessage({
				customType: KEY,
				content: `The user declined the proposal to ${next.verb} task ${live.id}: nothing was done`,
				display: true,
			});
			return;
		}
		const checked = await recheckTargets(session, repoctl, dialogs, reload, next.verb, new Map([[live.id, stamp]]), {
			lease: `/repoctl ${next.verb}: refused: this session no longer holds the repoctl lease; nothing was done`,
			drift: `the ${next.verb} box is refused and nothing was done`,
			stale: (id) => `/repoctl ${next.verb}: refused: task ${id} changed while the box was open; nothing was done`,
		});
		if (checked.refused) return;
		dropProposal(repoctl, next.verb, live.id);
		runUserArgv(session, guard, repoctl, [next.verb, live.id], dialogs, { followUp: true });
	} finally {
		session.dialogOpen = false;
	}
}
