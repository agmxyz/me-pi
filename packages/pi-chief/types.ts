import type { Forge, MergeMethod } from "./forge.ts";
import type { GUARD_OFF, GUARD_ON } from "./guard-protocol.ts";

export interface Result {
	code: number;
	stdout: string;
	stderr: string;
}

export interface Runner {
	forge?: Forge;
	classifyCommand?(command: string, branch: string): string | undefined;
	exec(
		cmd: string,
		args: string[],
		options?: { cwd?: string; env?: Record<string, string>; timeout?: number; output?: string },
	): Result;
	startWrapper(dir: string, task: string, run: number, checkout: string): number;
	groupExists(pgid: number): boolean;
	kill(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
	sleep(ms: number): void;
	hasTerminal(): boolean;
	openSession(session: string, checkout: string): number;
	now(): Date;
}

export class Refusal extends Error {}

export class Held extends Error {}

export class UncertainRemoval extends Error {}

export const LANDINGS = ["none", "in-place", "branch", "pr"] as const;
export type Landing = (typeof LANDINGS)[number];

export type WorkspaceKind = "git" | "plain";
export const PLAIN_BRANCH = "(plain)";
export const PLAIN_COMMIT = "(plain)";

export const ownWorktree = (landing: Landing) => landing === "branch" || landing === "pr";

export const REMOTE = "origin";

export interface PrFields {
	base: string;
	head: string;
	issues: number[];
}

export type State =
	| "QUEUED"
	| "LAUNCHING"
	| "RUNNING"
	| "STOPPING"
	| "ASKED(chief)"
	| "ASKED(user)"
	| "REPORTED"
	| "GATED"
	| "MERGED"
	| "FAILED"
	| "ATTACHED"
	| "ACCEPTED"
	| "DROPPED";

export const STOP_CAUSES = ["cancelled", "stalled", "overdue"] as const;
export type StopCause = (typeof STOP_CAUSES)[number];

export type FailReason = "launch" | "crash" | "lost" | "provider" | "no_report" | StopCause | "ci";

export const GREEN_VOIDS = ["asked-user", "failed-twice", "hold"] as const;
export type GreenVoid = (typeof GREEN_VOIDS)[number];

export const GREEN_ACTION = "merge when green";
export const GREEN_ACTION_NAME = "merge-when-green approval";

export const SESSION_LOST: FailReason[] = ["launch", "crash", "lost", "cancelled", "stalled", "overdue"];

export const FAILURE_CAP = 2;

export const LIVE_CAP = 4;
export const CI_FIX_CAP = 3;
export const ANSWER_CAP = 3;

export const DEADLINE_MINUTES = 90;
export const STALL_MINUTES = 15;

export const CARRIED = 20_000;

export const DETACHED = "(detached)";
export const UNBORN = "(initial)";
export const UNTOUCHED = "nothing was reset or restored";

export const IDLE: State[] = ["QUEUED", "ASKED(chief)", "ASKED(user)", "REPORTED", "GATED", "FAILED"];
export const DEFER_HAND_MERGE: State[] = ["LAUNCHING", "RUNNING", "STOPPING", "ATTACHED"];
export const LIVE: State[] = ["LAUNCHING", "RUNNING"];
export const WRITING: State[] = ["STOPPING", "ATTACHED"];
export const FINISHED: State[] = ["ACCEPTED", "DROPPED", "MERGED"];
export const UNFENCED = undefined;

export type Caller = "chief" | "user";

export interface Identity {
	pid: number;
	start: string | null;
}

export interface Checkout {
	branch: string;
	commit: string;
	tree: string;
}

export type Looked = { at: Checkout; changes: string[] } | string;

export interface Places {
	kind: WorkspaceKind;
	repo: string;
	worktrees: string;
	dir: string;
}

export type RunResult =
	| { outcome: "reported" }
	| { outcome: "asked" }
	| { outcome: "failed"; reason: FailReason; detail: string; resumeAfter?: string };

export interface MergeIntent {
	id: string;
	pr: number;
	head: string;
	method: MergeMethod;
	greenWords?: string;
}

export interface UpdateIntent {
	id: string;
	pr: number;
	head: string;
}

export interface GateEvidence {
	pr: number;
	head: string;
	review: string;
	facts: string[];
	mergeFacts?: string[];
	originPin?: string;
}

export const SOURCE_KINDS = ["brief", "issue", "spec", "repo", "notes"] as const;

export interface AnswerSource {
	kind: (typeof SOURCE_KINDS)[number];
	ref: string;
}

export interface ChiefAnswer {
	run: number;
	question?: string;
	words: string;
	source?: AnswerSource;
	model?: string;
}

export interface Brought {
	what: "the chief's message" | "the chief's answer" | "the user's answer";
	text: string;
	about?: string;
}

export interface MergeRequest {
	pr: number;
	base: string;
	head: string;
	review: string;
	facts: string[];
}

export interface GreenTask {
	id: string;
	base: string;
	head: string;
}

export interface ApprovalRequest {
	merge?: MergeRequest;
	green?: { tasks: GreenTask[]; words: string };
	id: string;
	action: string;
	target: string;
	reason: string;
	command?: string;
	warnings?: string[];
	unchecked?: string;
}

export type MergePin = { pr: number; base: string; head: string };

export const DECISION_KINDS = ["drop", "lift", "cleanup", "answer"] as const;

export type DecisionKind = (typeof DECISION_KINDS)[number];

export const CHIEF_SUGGESTION = "chief-suggestion";

export interface Decision {
	id: string;
	kind: DecisionKind;
	suggestion?: string;
}

export interface DecisionView extends Decision {
	task: string;
	state: string;
	landing: Landing;
	detail?: string;
	pr?: { base: string; head: string; number?: number };
	worktree?: string;
	branch?: string;
	uncommitted?: string[] | string;
	unpushed?: number | string;
}

export interface Approval {
	action: string;
	target: string;
	words: string;
}

export type GuardSetting = typeof GUARD_ON | typeof GUARD_OFF;

export interface HandMerge {
	pr: number;
	base: string;
	onTaskBase: boolean;
}

export type LifecycleEvent = { at: string; task: string } & (
	| {
			type: "launch";
			workspace?: WorkspaceKind;
			run: number;
			session: string;
			model: string;
			checkout: string;
			as: Checkout;
			launcher: Identity;
			guard?: GuardSetting;
	  }
	| { type: "round"; session: string; launcher: Identity; message?: string; guard?: GuardSetting }
	| {
			type: "answer";
			session: string;
			launcher: Identity;
			by: Caller;
			words: string;
			question?: string;
			source?: AnswerSource;
			model?: string;
			found?: Checkout;
			guard?: GuardSetting;
			picked?: typeof CHIEF_SUGGESTION;
	  }
	| { type: "worktree-created"; run: number }
	| { type: "wrapper-started"; run: number; wrapper: Identity }
	| { type: "run-started"; run: number; wrapper: Identity; pi: Identity }
	| { type: "launch-failed"; run: number; detail: string; found?: Checkout }
	| ({ type: "run-ended"; run: number; exit: number | null; found?: Checkout } & RunResult)
	| { type: "cancel"; others?: Identity[]; cause?: StopCause; detail?: string }
	| { type: "stopped"; cause?: StopCause; detail?: string; found?: Checkout }
	| { type: "checkout-changed"; detail: string; found?: Checkout }
	| { type: "gate"; gate: GateEvidence }
	| { type: "merge-intent"; intent: MergeIntent }
	| { type: "merged"; intentId?: string; mergeCommit: string; hand?: HandMerge }
	| { type: "hand-merge-observed"; hand: HandMerge; mergeCommit: string }
	| { type: "merge-rejected"; intentId: string }
	| { type: "head-moved"; update?: string; to?: string }
	| { type: "auto-cleanup-started" | "auto-cleaned" }
	| { type: "update-intent"; intent: UpdateIntent }
	| { type: "update-rejected"; intentId: string }
	| { type: "worktree-fast-forwarded"; found: Checkout }
	| { type: "gate-ci-failed"; gate: GateEvidence }
	| { type: "accept"; found: Checkout }
	| { type: "attach"; holder: Identity; group: number }
	| { type: "detach"; detail?: string; found?: Checkout }
	| { type: "escalate" | "drop" | "cap-lifted" | "cleanup" }
);

export type LeaseEvent = { at: string } & (
	| { type: "lease-claimed"; session: string; generation: number; holder: Identity; takeover?: true }
	| { type: "lease-guard"; session: string; generation: number; guard: GuardSetting }
	| { type: "lease-released"; session: string; generation: number }
);

export type ChiefEvent =
	| ({
			at: string;
			task: string;
			type: "task-added";
			landing: Landing;
			deadline?: number;
			stall?: number;
			after?: string[];
			noAdapter?: true;
	  } & Partial<PrFields>)
	| ({ at: string; task: string; type: "approval-request" } & ApprovalRequest)
	| {
			at: string;
			task: string;
			type: "request-resolved";
			id: string;
			choice: "approve" | "deny";
			action: string;
			target: string;
			words: string;
	  }
	| ({ at: string; task: string; type: "decision-proposed" } & Decision)
	| { at: string; task: string; type: "decision-declined"; id: string }
	| ({ at: string; task: string; type: "approval" } & Approval)
	| { at: string; task: string; type: "approval-withdrawn"; action: string; target: string }
	| { at: string; task: string; type: "merge-when-green-voided"; why: GreenVoid; reason?: string }
	| LifecycleEvent
	| LeaseEvent;

export type Unstamped<E> = E extends unknown ? Omit<E, "at"> : never;

export interface Task {
	id: string;
	addedAt: string;
	landing: Landing;
	pr?: PrFields;
	prNumber?: number;
	noAdapter?: true;
	after?: string[];
	state: State;
	approvals: (Approval & { pin?: MergePin })[];
	request?: ApprovalRequest;
	requestOrder?: number;
	decision?: Decision;
	decisionOrder?: number;
	denial?: { action: string; target: string };
	reason?: FailReason;
	detail?: string;
	resumeAfter?: string;
	run: number;
	startedRun: number;
	endedRun: number;
	failures: number;
	providerRetries?: number;
	gateFailed?: true;
	answers: ChiefAnswer[];
	asking: boolean;
	brought?: Brought;
	session?: string;
	guarded?: boolean;
	opened?: string;
	model?: string;
	checkout?: string;
	workspace?: WorkspaceKind;
	branch?: string;
	base?: string;
	launchTree?: string;
	worktree?: "made" | "removed";
	autoCleanup?: "started" | "done";
	left?: Checkout;
	finding?: { shown?: Checkout };
	accepted?: string;
	gated?: GateEvidence;
	mergeApproval?: MergePin;
	green?: {
		words: string;
		lapsed?: GreenVoid;
		voided?: { why: GreenVoid; reason?: string };
	};
	boxlessWords?: string;
	mergeIntent?: MergeIntent;
	updateIntent?: UpdateIntent;
	forward?: { pr: number; from: string; to: string };
	updated?: { pr: number; from: string; to: string };
	lastUpdate?: string;
	mergeCommit?: string;
	handMerge?: HandMerge;
	observedMerge?: HandMerge & { mergeCommit: string };
	broken?: string;
	launcher?: Identity;
	wrapper?: Identity;
	pi?: Identity;
	since?: string;
	deadline: number;
	stall: number;
	finishedInGeneration?: number;
	others?: Identity[];
	stopCause?: StopCause;
	stopDetail?: string;
	prior?: Pick<Task, "state" | "reason" | "detail">;
	attached?: { holder: Identity; group: number };
}

export const isPlainTask = (task: Pick<Task, "workspace" | "branch" | "base">) =>
	task.workspace === "plain" ||
	(task.workspace === undefined && task.branch === PLAIN_BRANCH && task.base === PLAIN_COMMIT);

export interface Lease {
	session: string;
	generation: number;
	holder: Identity;
	held: boolean;
	guarded: boolean;
}

export interface Chief {
	session: string;
	generation: number;
}

export interface Log {
	tasks: Map<string, Task>;
	attachedCheckouts: Set<string>;
	requestCount: number;
	lease?: Lease;
}

export interface ChiefConfig {
	liveCap: number;
	ciFixCap: number;
	answerCap: number;
	setupCommand?: string;
	teardownCommand?: string;
	titlePattern?: RegExp;
	contractNotes: string[];
	taskMergeMethod: MergeMethod;
	specMergeMethod: MergeMethod;
	defaultedMergeMethods: ("taskMergeMethod" | "specMergeMethod")[];
}

export interface StateView {
	kind: WorkspaceKind;
	repo: string;
	worktrees: string;
	stateDir: string;
	notes: string;
	lease?: {
		session: string;
		generation: number;
		pid: number;
		process: "live" | "gone" | "unclear";
		guarded?: true;
	};
	tasks: {
		id: string;
		state: string;
		run: number;
		ended: number;
		live: boolean;
		overdue: boolean;
		stalled: string | false;
		writing: boolean;
		finished: boolean;
		waitsOnUser: boolean;
		finishedThisGeneration: boolean;
		waitsForCi: string | false;
		reason?: FailReason;
		detail?: string;
		resumeAfter?: string;
		landing: Landing;
		branch?: string;
		after?: { id: string; holds: boolean }[];
		pr?: { base: string; head: string; number?: number };
		request?: ApprovalRequest;
		requestOrder?: number;
		decision?: Decision;
		decisionOrder?: number;
		answers?: ChiefAnswer[];
	}[];
}

export interface CiRead {
	task: string;
	head?: string;
	ci: string;
	finished: boolean;
}
