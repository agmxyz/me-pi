import { GUARD_QUERY_EVENT, GUARD_STATE_EVENT, type GuardQuery, type GuardState } from "../guard-protocol.ts";
import { driftNote } from "./repoctl-drift.ts";
import { asRepoctl, type Held, KEY, type RepoctlSession } from "./repoctl-lease.ts";

export const onOff = ({ enabled }: GuardState) => (enabled ? "on" : "off");

export interface Guard {
	now(): GuardState | undefined;
	record(repoctl: Held, state: GuardState, attempt?: "first" | "again"): string | undefined;
}

export function createGuard(session: RepoctlSession): Guard {
	const { pi, call } = session;

	const now = (): GuardState | undefined => {
		let current: GuardState | undefined;
		pi.events.emit(GUARD_QUERY_EVENT, ((state) => {
			current = state;
		}) satisfies GuardQuery);
		return current;
	};

	const record = (repoctl: Held, state: GuardState, attempt: "first" | "again" = "first") => {
		const changed = session.drifted();
		const done =
			changed.length > 0
				? undefined
				: call([...asRepoctl(repoctl), "guard", onOff(state)], repoctl.places.repo, "user");
		repoctl.unrecorded = done?.code === 0 ? undefined : state;
		if (done?.code === 0) return done.out;
		if (attempt === "again") return undefined;
		const until = state.enabled
			? "; until it is, this session runs no bash and no repoctl tool and takes no /repoctl answer, so it starts no run unguarded"
			: "";
		session.ui?.notify(
			done
				? `repoctl: guard ${onOff(state)} was not recorded for the runs this session starts, and is tried again${until}: ${done.out}`
				: `${driftNote(changed)}: guard ${onOff(state)} was not recorded for the runs this session starts${until}; type /reload, then /guard ${onOff(state)} again`,
			"error",
		);
		return undefined;
	};

	pi.events.on(GUARD_STATE_EVENT, (state) => {
		if (!session.held) return;
		const recorded = record(session.held, state as GuardState);
		if (recorded === undefined) return;
		const content = `The user typed \`/guard ${onOff(state as GuardState)}\`: ${recorded}`;
		pi.sendMessage({ customType: KEY, content, display: true });
	});

	return { now, record };
}
