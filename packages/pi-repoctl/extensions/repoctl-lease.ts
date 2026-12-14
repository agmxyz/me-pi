import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Caller, StateView, Where } from "../cli.ts";
import type { GuardState } from "../guard-protocol.ts";

export const KEY = "repoctl";
export const ANSWERED = { triggerTurn: true, deliverAs: "followUp" } as const;

export interface Answer {
	code: number;
	out: string;
}

export type Call = (argv: string[], cwd: string, caller?: Caller, at?: Where) => Answer;

export type ViewTask = StateView["tasks"][number];

export interface Held {
	session: string;
	generation: number;
	places: Pick<StateView, "repo" | "worktrees" | "notes" | "stateDir">;
	at: Where;
	ended: Map<string, number>;
	overdue: Set<string>;
	stalled: Set<string>;
	resumed: Set<string>;
	ciLooks: number;
	ciReading: boolean;
	ciDone: Map<string, { update: string; head: string }>;
	ciWoken: Set<string>;
	ciFailed?: Error;
	isIdle: () => boolean;
	model: () => string | undefined;
	unrecorded?: GuardState;
	configHinted?: true;
}

export interface RepoctlSession {
	pi: ExtensionAPI;
	call: Call;
	held?: Held;
	ui?: ExtensionUIContext;
	dialogOpen: boolean;
	drifted: () => string[];
}

export const ownLease = (lease: StateView["lease"], session: string, pid: number) =>
	lease?.session === session && lease.pid === pid && lease.process === "live" ? lease : undefined;

export const asRepoctl = ({ session, generation }: Held) => ["--session", session, "--generation", String(generation)];

export const runOf = (task: ViewTask) => `${task.id} ${task.run}`;

export const quotaDue = (task: ViewTask) =>
	task.resumeAfter !== undefined && Date.parse(task.resumeAfter) <= Date.now();

export function readState(call: Call, cwd: string, at?: Where): StateView | { refused: string } {
	const read = call(["state"], cwd, undefined, at);
	if (read.code === 1) return { refused: read.out };
	if (read.code !== 0) throw new Error(read.out);
	return JSON.parse(read.out);
}

export function heldBy({ call }: RepoctlSession, repoctl: Held): StateView | undefined {
	const view = readState(call, repoctl.places.repo, repoctl.at);
	if ("refused" in view) return undefined;
	return view.lease?.session === repoctl.session && view.lease.generation === repoctl.generation ? view : undefined;
}
