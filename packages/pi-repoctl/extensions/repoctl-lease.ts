import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Caller, StateView, Where } from "../cli.ts";
import type { GuardState } from "../guard-protocol.ts";
import type { Runner } from "../types.ts";

export const KEY = "repoctl";
export const ANSWERED = { triggerTurn: true, deliverAs: "followUp" } as const;

export interface Answer {
	code: number;
	out: string;
}

export type Call = (argv: string[], cwd: string, caller?: Caller, at?: Where) => Answer;

export type ViewTask = StateView["tasks"][number];

export type ProposalVerb = "drop" | "cleanup" | "lift" | "answer" | "run";

export type Proposal = { verb: Exclude<ProposalVerb, "run">; task: string } | { verb: "run"; command: string };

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
	proposals: Proposal[];
	runner?: Runner;
	isIdle: () => boolean;
	model: () => string | undefined;
	unrecorded?: GuardState;
	refusalOwesTurn?: boolean;
}

export interface RepoctlSession {
	pi: ExtensionAPI;
	call: Call;
	held?: Held;
	ui?: ExtensionUIContext;
	dialogOpen: boolean;
	closed?: true;
	drifted: () => string[];
	runTimeout?: number;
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

export const PROPOSAL_CAP = 8;

type Seen = Pick<Held, "ended" | "overdue" | "stalled" | "resumed" | "ciWoken" | "refusalOwesTurn">;

export interface ReloadStash {
	session: string;
	generation: number;
	repo: string;
	proposals: Proposal[];
	seen?: Seen;
}

const STASH_KEY = Symbol.for("pi-repoctl.reload-proposals");

const stashHost = () => globalThis as { [key: symbol]: ReloadStash | undefined };

export function stashForReload(repoctl: Held): void {
	const { ended, overdue, stalled, resumed, ciWoken, refusalOwesTurn } = repoctl;
	stashHost()[STASH_KEY] = {
		session: repoctl.session,
		generation: repoctl.generation,
		repo: repoctl.places.repo,
		proposals: repoctl.proposals.map((proposal) => ({ ...proposal })),
		seen: { ended, overdue, stalled, resumed, ciWoken, refusalOwesTurn },
	};
}

export function dropReloadStash(): void {
	delete stashHost()[STASH_KEY];
}

export function takeReloadStash(): ReloadStash | undefined {
	const host = stashHost();
	const stash = host[STASH_KEY];
	delete host[STASH_KEY];
	return stash;
}

interface CommandRun {
	session: string;
	generation: number;
	stop: () => void;
	result?: string;
}

const RUNS_KEY = Symbol.for("pi-repoctl.command-runs");

function commandRuns(): Map<string, CommandRun> {
	const host = globalThis as { [key: symbol]: Map<string, CommandRun> | undefined };
	host[RUNS_KEY] ??= new Map();
	return host[RUNS_KEY];
}

export function commandRunning(cwd: string): boolean {
	const run = commandRuns().get(cwd);
	return run !== undefined && run.result === undefined;
}

export function startCommandRun(repoctl: Held, stop: () => void): CommandRun {
	const run = { session: repoctl.session, generation: repoctl.generation, stop };
	commandRuns().set(repoctl.places.repo, run);
	return run;
}

export function stopCommandRuns(session: string): void {
	const runs = commandRuns();
	for (const [cwd, run] of runs) {
		if (run.session !== session) continue;
		runs.delete(cwd);
		if (run.result === undefined) run.stop();
	}
}

export function endCommandRun(session: RepoctlSession, cwd: string, run: CommandRun, result: string): void {
	if (session.closed) {
		run.result = result;
		return;
	}
	commandRuns().delete(cwd);
	session.pi.sendMessage({ customType: KEY, content: result, display: true }, ANSWERED);
}

export function deliverCommandRun({ pi }: RepoctlSession, repoctl: Held): void {
	const cwd = repoctl.places.repo;
	const run = commandRuns().get(cwd);
	if (run?.result === undefined) return;
	commandRuns().delete(cwd);
	if (run.session !== repoctl.session || run.generation !== repoctl.generation) return;
	pi.sendMessage({ customType: KEY, content: run.result, display: true }, ANSWERED);
}

export function addProposal(repoctl: Held, verb: ProposalVerb, key: string): "added" | "duplicate" | "full" {
	if (verb === "run") {
		if (repoctl.proposals.some((waiting) => waiting.verb === "run" && waiting.command === key)) return "duplicate";
		if (repoctl.proposals.length >= PROPOSAL_CAP) return "full";
		repoctl.proposals.push({ verb: "run", command: key });
		return "added";
	}
	if (repoctl.proposals.some((waiting) => "task" in waiting && waiting.verb === verb && waiting.task === key))
		return "duplicate";
	if (repoctl.proposals.length >= PROPOSAL_CAP) return "full";
	repoctl.proposals.push({ verb, task: key });
	return "added";
}

export function dropProposal(repoctl: Held, verb: ProposalVerb, key: string): boolean {
	const at = repoctl.proposals.findIndex(
		(waiting) => waiting.verb === verb && (waiting.verb === "run" ? waiting.command === key : waiting.task === key),
	);
	if (at < 0) return false;
	repoctl.proposals.splice(at, 1);
	return true;
}

export function dropProposalsForArgv(repoctl: Held, argv: string[]): boolean {
	const [verb, ...tasks] = argv;
	if (verb === "drop" || verb === "lift" || verb === "answer")
		return tasks[0] ? dropProposal(repoctl, verb, tasks[0]) : false;
	if (verb !== "cleanup") return false;
	let dropped = false;
	for (const task of tasks) if (!task.startsWith("-") && dropProposal(repoctl, "cleanup", task)) dropped = true;
	return dropped;
}
