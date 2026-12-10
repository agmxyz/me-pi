import { GUARD_QUERY_EVENT, GUARD_STATE_EVENT, type GuardQuery, type GuardState } from "../guard-protocol.ts";
import { driftNote } from "./chief-drift.ts";
import { asChief, type ChiefSession, type Held, KEY } from "./chief-lease.ts";

export const onOff = ({ enabled }: GuardState) => (enabled ? "on" : "off");

export interface Guard {
	now(): GuardState | undefined;
	record(chief: Held, state: GuardState, attempt?: "first" | "again"): string | undefined;
}

export function createGuard(session: ChiefSession): Guard {
	const { pi, call } = session;

	const now = (): GuardState | undefined => {
		let current: GuardState | undefined;
		pi.events.emit(GUARD_QUERY_EVENT, ((state) => {
			current = state;
		}) satisfies GuardQuery);
		return current;
	};

	const record = (chief: Held, state: GuardState, attempt: "first" | "again" = "first") => {
		const done = call([...asChief(chief), "guard", onOff(state)], chief.places.repo, "user");
		chief.unrecorded = done.code === 0 ? undefined : state;
		if (done.code === 0) return done.out;
		if (attempt === "again") return undefined;
		const until = state.enabled
			? "; until it is, this session runs no bash and no chief tool and takes no /chief answer, so it starts no run unguarded"
			: "";
		session.ui?.notify(
			`chief: guard ${onOff(state)} was not recorded for the runs this session starts, and is tried again${until}: ${done.out}`,
			"error",
		);
		return undefined;
	};

	pi.events.on(GUARD_STATE_EVENT, (state) => {
		if (!session.held) return;
		const changed = session.drifted();
		if (changed.length > 0)
			return session.ui?.notify(
				`${driftNote(changed)}: guard ${onOff(state as GuardState)} was not recorded for the runs this session starts; type /reload, then /guard ${onOff(state as GuardState)} again`,
				"error",
			);
		const recorded = record(session.held, state as GuardState);
		if (recorded === undefined) return;
		const content = `The user typed \`/guard ${onOff(state as GuardState)}\`: ${recorded}`;
		pi.sendMessage({ customType: KEY, content, display: true });
	});

	return { now, record };
}
