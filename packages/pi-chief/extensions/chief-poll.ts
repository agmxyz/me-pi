import type { CiRead, StateView } from "../cli.ts";
import type { Display } from "./chief-display.ts";
import type { Guard } from "./chief-guard.ts";
import { type Answer, asChief, type ChiefSession, type Held, heldBy, KEY, quotaDue, runOf } from "./chief-lease.ts";
import { APPROVE_KEY } from "./chief-ui.ts";

const CI_EVERY_LOOKS = 6;
const CI_READ_MS = 20_000;

const WAKE = "chief: status changed; call the `chief` tool with `status --short`.";

export function notifyDecisions(session: ChiefSession, chief: Held, view: StateView) {
	for (const task of view.tasks)
		if (task.decision && !chief.notified.has(task.decision.id)) {
			chief.notified.add(task.decision.id);
			session.ui?.notify(
				`task ${task.id} waits on your ${task.decision.kind} decision; press ${APPROVE_KEY} (oldest first) to open it`,
				"warning",
			);
		}
}

export type Reconcile = (argv: string[], cwd: string, timeout?: number) => Promise<Answer>;

export interface Poll {
	start(): void;
	stop(): void;
}

export function createPoll(
	session: ChiefSession,
	{ display, guard, reconcile, interval }: { display: Display; guard: Guard; reconcile: Reconcile; interval: number },
): Poll {
	const { pi } = session;
	const notified = new Set<string>();
	let timer: ReturnType<typeof setInterval> | undefined;
	let looking = false;
	let shown: string | undefined;

	const stop = () => {
		clearInterval(timer);
		timer = undefined;
	};

	const readCi = (chief: Held, view: StateView) => {
		for (const [id, done] of chief.ciDone)
			if (!view.tasks.some((task) => task.id === id && task.waitsForCi === done.update)) chief.ciDone.delete(id);
		if (!view.tasks.some((task) => task.waitsForCi)) {
			chief.ciLooks = 0;
			chief.ciFailed = undefined;
			return;
		}
		const updates = new Map(view.tasks.map((task) => [task.id, task.waitsForCi]));
		if (chief.ciFailed) {
			const failed = chief.ciFailed;
			chief.ciFailed = undefined;
			throw failed;
		}
		if (chief.ciReading || ++chief.ciLooks < CI_EVERY_LOOKS) return;
		chief.ciLooks = 0;
		chief.ciReading = true;
		reconcile(["ci"], chief.places.repo, CI_READ_MS)
			.then(({ code, out }) => {
				if (code !== 0 || session.held !== chief) return;
				for (const read of JSON.parse(out) as CiRead[]) {
					if (read.ci === "unavailable") continue;
					const update = updates.get(read.task);
					if (read.finished && read.head && update) chief.ciDone.set(read.task, { update, head: read.head });
					else chief.ciDone.delete(read.task);
				}
			})
			.catch((error: Error) => {
				chief.ciFailed = error;
			})
			.finally(() => {
				chief.ciReading = false;
			});
	};

	const ciNews = (chief: Held, view: StateView) =>
		view.tasks
			.filter((task) => task.waitsForCi && chief.ciDone.get(task.id)?.update === task.waitsForCi)
			.map((task) => `${task.id} ${chief.ciDone.get(task.id)!.head}`)
			.filter((key) => !chief.ciWoken.has(key));

	const wake = (chief: Held, view: StateView) => {
		const news = view.tasks.filter(
			(task) =>
				(!task.finished && task.ended > (chief.ended.get(task.id) ?? 0)) ||
				(task.overdue && !chief.overdue.has(runOf(task))) ||
				(task.stalled && !chief.stalled.has(runOf(task))) ||
				(quotaDue(task) && !chief.resumed.has(runOf(task))),
		);
		const ci = ciNews(chief, view);
		if ((news.length === 0 && ci.length === 0) || !chief.isIdle() || chief.unrecorded?.enabled) return;
		pi.sendMessage({ customType: KEY, content: WAKE, display: true }, { triggerTurn: true });
		for (const task of view.tasks) {
			chief.ended.set(task.id, task.ended);
			if (task.overdue) chief.overdue.add(runOf(task));
			if (task.stalled) chief.stalled.add(runOf(task));
			if (quotaDue(task)) chief.resumed.add(runOf(task));
		}
		for (const key of ci) chief.ciWoken.add(key);
	};

	const look = async () => {
		if (!session.held) return;
		const chief = session.held;
		if (chief.unrecorded) guard.record(chief, chief.unrecorded, "again");
		let view = heldBy(session, chief);
		if (view?.tasks.some((task) => task.live)) {
			const reconciled = await reconcile([...asChief(chief), "reconcile"], chief.places.repo);
			if (session.held !== chief) return;
			if (reconciled.code > 1) throw new Error(reconciled.out);
			view = heldBy(session, chief);
		}
		if (!view) {
			session.held = undefined;
			stop();
			display.hideActivity();
			display.hideBadge();
			session.ui?.notify(
				`chief: this session no longer holds the chief lease of ${chief.places.repo}; it is not woken and may edit again`,
				"warning",
			);
			return;
		}
		shown = undefined;
		wake(chief, view);
		display.showActivity(view);
		display.showBadge();
		for (const task of view.tasks) {
			if (task.request && !notified.has(task.request.id)) {
				notified.add(task.request.id);
				session.ui?.notify(
					`task ${task.id} requests approval; type /chief approve ${task.id}, or press ${APPROVE_KEY} (oldest first)`,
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
		notifyDecisions(session, chief, view);
		readCi(chief, view);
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
				if (message !== shown) session.ui?.notify(`chief: the look for ended runs failed: ${message}`, "error");
				shown = message;
			} finally {
				looking = false;
			}
		}, interval);
		timer.unref();
	};

	return { start, stop };
}
