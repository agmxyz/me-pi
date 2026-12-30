import type { CiRead, StateView } from "../cli.ts";
import type { Display } from "./repoctl-display.ts";
import { driftNote } from "./repoctl-drift.ts";
import type { Guard } from "./repoctl-guard.ts";
import {
	type Answer,
	asRepoctl,
	deliverCommandRun,
	type Held,
	heldBy,
	KEY,
	quotaDue,
	type RepoctlSession,
	runOf,
} from "./repoctl-lease.ts";
import { pruneProposals } from "./repoctl-proposals.ts";
import { APPROVE_KEY } from "./repoctl-ui.ts";

const CI_EVERY_LOOKS = 6;
const CI_READ_MS = 20_000;

const WAKE = "repoctl: status changed; call the `repoctl` tool with `status --short`.";
const REFUSED = "repoctl: a proposal the user confirmed was refused or failed; the message about it above says why.";

export type Reconcile = (argv: string[], cwd: string, timeout?: number) => Promise<Answer>;

export interface Poll {
	start(): void;
	stop(): void;
}

export function createPoll(
	session: RepoctlSession,
	{ display, guard, reconcile, interval }: { display: Display; guard: Guard; reconcile: Reconcile; interval: number },
): Poll {
	const { pi } = session;
	const notified = new Set<string>();
	let timer: ReturnType<typeof setInterval> | undefined;
	let looking = false;
	let shown: string | undefined;
	let driftShown: string | undefined;

	const stop = () => {
		clearInterval(timer);
		timer = undefined;
	};

	const readCi = (repoctl: Held, view: StateView) => {
		for (const [id, done] of repoctl.ciDone)
			if (!view.tasks.some((task) => task.id === id && task.waitsForCi === done.update)) repoctl.ciDone.delete(id);
		if (!view.tasks.some((task) => task.waitsForCi)) {
			repoctl.ciLooks = 0;
			repoctl.ciFailed = undefined;
			return;
		}
		const updates = new Map(view.tasks.map((task) => [task.id, task.waitsForCi]));
		if (repoctl.ciFailed) {
			const failed = repoctl.ciFailed;
			repoctl.ciFailed = undefined;
			throw failed;
		}
		if (repoctl.ciReading || ++repoctl.ciLooks < CI_EVERY_LOOKS) return;
		repoctl.ciLooks = 0;
		repoctl.ciReading = true;
		reconcile(["ci"], repoctl.places.repo, CI_READ_MS)
			.then(({ code, out }) => {
				if (code !== 0 || session.held !== repoctl) return;
				for (const read of JSON.parse(out) as CiRead[]) {
					if (read.ci === "unavailable") continue;
					const update = updates.get(read.task);
					if (read.finished && read.head && update) repoctl.ciDone.set(read.task, { update, head: read.head });
					else repoctl.ciDone.delete(read.task);
				}
			})
			.catch((error: Error) => {
				repoctl.ciFailed = error;
			})
			.finally(() => {
				repoctl.ciReading = false;
			});
	};

	const ciNews = (repoctl: Held, view: StateView) =>
		view.tasks
			.filter((task) => task.waitsForCi && repoctl.ciDone.get(task.id)?.update === task.waitsForCi)
			.map((task) => `${task.id} ${repoctl.ciDone.get(task.id)!.head}`)
			.filter((key) => !repoctl.ciWoken.has(key));

	const wake = (repoctl: Held, view: StateView) => {
		const news = view.tasks.filter(
			(task) =>
				(!task.finished && task.ended > (repoctl.ended.get(task.id) ?? 0)) ||
				(task.overdue && !repoctl.overdue.has(runOf(task))) ||
				(task.stalled && !repoctl.stalled.has(runOf(task))) ||
				(quotaDue(task) && !repoctl.resumed.has(runOf(task))),
		);
		const ci = ciNews(repoctl, view);
		const changed = news.length > 0 || ci.length > 0;
		const owed = repoctl.refusalOwesTurn && session.drifted().length === 0;
		if ((!changed && !owed) || !repoctl.isIdle() || repoctl.unrecorded?.enabled) return;
		pi.sendMessage({ customType: KEY, content: changed ? WAKE : REFUSED, display: true }, { triggerTurn: true });
		repoctl.refusalOwesTurn = false;
		for (const task of view.tasks) {
			repoctl.ended.set(task.id, task.ended);
			if (task.overdue) repoctl.overdue.add(runOf(task));
			if (task.stalled) repoctl.stalled.add(runOf(task));
			if (quotaDue(task)) repoctl.resumed.add(runOf(task));
		}
		for (const key of ci) repoctl.ciWoken.add(key);
	};

	const look = async () => {
		if (!session.held) return;
		const repoctl = session.held;
		const changed = [...session.drifted()].sort();
		const driftKey = changed.join("\n");
		if (changed.length > 0 && driftKey !== driftShown) {
			driftShown = driftKey;
			session.ui?.notify(
				`${driftNote(changed)}; type /reload (or /repoctl approve to reload when idle) before approving or opening a proposal with ctrl+alt+a`,
				"warning",
			);
		}
		if (repoctl.unrecorded) guard.record(repoctl, repoctl.unrecorded, "again");
		let view = heldBy(session, repoctl);
		if (view) deliverCommandRun(session, repoctl);
		if (view?.tasks.some((task) => task.live)) {
			const reconciled = await reconcile([...asRepoctl(repoctl), "reconcile"], repoctl.places.repo);
			if (session.held !== repoctl) return;
			if (reconciled.code > 1) throw new Error(reconciled.out);
			view = heldBy(session, repoctl);
		}
		if (!view) {
			session.held = undefined;
			stop();
			display.hideActivity();
			display.hideBadge();
			session.ui?.notify(
				`repoctl: this session no longer holds the repoctl lease of ${repoctl.places.repo}; it is not woken and may edit again`,
				"warning",
			);
			return;
		}
		shown = undefined;
		wake(repoctl, view);
		pruneProposals(repoctl, view.tasks);
		display.showActivity(view);
		display.showBadge();
		for (const task of view.tasks) {
			if (task.request && !notified.has(task.request.id)) {
				notified.add(task.request.id);
				session.ui?.notify(
					`task ${task.id} requests approval; type /repoctl approve ${task.id}, or press ${APPROVE_KEY} (oldest first)`,
					"warning",
				);
			}
		}
		for (const task of view.tasks) {
			if (task.stalled && !notified.has(`stalled ${runOf(task)}`)) {
				notified.add(`stalled ${runOf(task)}`);
				session.ui?.notify(`task ${task.id} run ${task.run} ${task.stalled}; nothing was stopped`, "warning");
			}
		}
		readCi(repoctl, view);
	};

	const start = () => {
		shown = undefined;
		timer = setInterval(async () => {
			if (looking) return;
			looking = true;
			try {
				await look();
			} catch (error) {
				const message = (error as Error).message;
				if (message !== shown) session.ui?.notify(`repoctl: the look for ended runs failed: ${message}`, "error");
				shown = message;
			} finally {
				looking = false;
			}
		}, interval);
		timer.unref();
	};

	return { start, stop };
}
