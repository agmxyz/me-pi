import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { Coordinator } from "./sandbox.ts";

export type Arm = "A" | "B";
export const ARMS: readonly Arm[] = ["A", "B"];

export interface Task {
	id: string;
	repo: string;
	base: string;
	branch: string;
	brief: string;
	check: string;
	setup: string[];
	coordinator?: Coordinator;
	pool?: Pool;
	coordinators?: Coordinator[];
	synth?: Synth;
	reference?: string;
	baseline?: Record<string, unknown>;
}

export type Pool = { version: 3 } & Record<string, unknown>;

export interface Synth {
	dir: string;
	expect: "done" | "blocked";
	blockedKeywords: string[];
}

const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function validateTask(raw: unknown): Task {
	if (!isObject(raw)) throw new Error("task: must be a JSON object");
	const t = raw;
	const problems: string[] = [];
	for (const key of ["id", "repo", "base", "branch", "brief", "check"])
		if (!isString(t[key])) problems.push(`${key}: required string`);
	for (const key of ["repo", "brief"])
		if (isString(t[key]) && !isAbsolute(t[key] as string)) problems.push(`${key}: must be an absolute path`);
	if (!Array.isArray(t.setup) || !t.setup.every(isString)) problems.push("setup: required array of command strings");
	const isCoordinator = (c: unknown) =>
		isObject(c) && isString(c.provider) && isString(c.model) && isString(c.thinking);
	if (t.coordinators === undefined) {
		if (!isCoordinator(t.coordinator)) problems.push("coordinator: required {provider, model, thinking}");
		if (!isObject(t.pool) || t.pool.version !== 3)
			problems.push("pool: required delegate.json object with version 3");
	} else {
		const cs = t.coordinators;
		if (!Array.isArray(cs) || !cs.length || !cs.every(isCoordinator))
			problems.push("coordinators: must be a non-empty array of {provider, model, thinking}");
		else if (new Set(cs.map(coordinatorLabel)).size !== cs.length) problems.push("coordinators: given twice");
		if (t.coordinator !== undefined) problems.push("coordinator: give coordinator or coordinators, not both");
		if (t.pool !== undefined && (!isObject(t.pool) || t.pool.version !== 3))
			problems.push("pool: must be a delegate.json object with version 3");
	}
	if (t.reference !== undefined && !isString(t.reference)) problems.push("reference: must be a commit SHA string");
	if (t.baseline !== undefined && !isObject(t.baseline)) problems.push("baseline: must be an object");
	if (problems.length) throw new Error(`task: ${problems.join("; ")}`);
	return t as unknown as Task;
}

export const coordinatorLabel = (c: Coordinator) => `${c.provider}/${c.model}@${c.thinking}`;

export function poolFor(base: Pool, c: Coordinator): Pool {
	const model = `${c.provider}/${c.model}`;
	return {
		...base,
		scout: { models: [{ model, thinking: "low" }] },
		worker: { models: [{ model, thinking: c.thinking }] },
	};
}

export function seatsOf(task: Task, basePool: Pool): { coordinator: Coordinator; pool: Pool }[] {
	if (!task.coordinators) return [{ coordinator: task.coordinator!, pool: task.pool! }];
	return task.coordinators.map((coordinator) => ({ coordinator, pool: poolFor(task.pool ?? basePool, coordinator) }));
}

export function loadTask(
	raw: unknown,
	fileDir: string,
	build: (fixture: string, overlay: string | undefined) => { repo: string; base: string },
): Task {
	if (!isObject(raw) || raw.kind !== "synth") return validateTask(raw);
	const { kind: _, dir: rawDir, fixture: rawFixture, ...rest } = raw;
	if (!isString(rest.id) || !isString(rawDir) || !isString(rawFixture))
		throw new Error("task: a synth task needs id, dir, and fixture strings");
	const dir = resolve(fileDir, rawDir);
	const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
	if (meta.expect !== "done" && meta.expect !== "blocked")
		throw new Error(`task ${rest.id}: meta.json expect must be "done" or "blocked"`);
	const blockedKeywords: unknown = meta.blockedKeywords ?? [];
	if (!Array.isArray(blockedKeywords) || !blockedKeywords.every(isString))
		throw new Error(`task ${rest.id}: meta.json blockedKeywords must be an array of strings`);
	if (meta.expect === "blocked" && !blockedKeywords.length)
		throw new Error(`task ${rest.id}: an expect "blocked" task needs blockedKeywords`);
	const overlay = join(dir, "base");
	const target = build(resolve(fileDir, rawFixture), existsSync(overlay) ? overlay : undefined);
	return validateTask({
		...rest,
		...target,
		branch: `task/${rest.id}`,
		brief: join(dir, "brief.md"),
		synth: { dir, expect: meta.expect, blockedKeywords },
	});
}

export interface ContractPaths {
	run: string;
	brief: string;
	worktree: string;
	report: string;
}

export const skillOf = (arm: Arm) => (arm === "A" ? "implement-me-pi" : "implement-direct");

export function renderContract(template: string, task: Task, arm: Arm, paths: ContractPaths): string {
	const values: Record<string, string> = {
		TASK: task.id,
		RUN: paths.run,
		SKILL: skillOf(arm),
		BRIEF: paths.brief,
		WORKER_CLAUSE: arm === "A" ? " and your implement worker; give the worker that path" : "",
		WORKTREE: paths.worktree,
		BRANCH: task.branch,
		BASE: task.base,
		CHECK: task.check,
		REPORT: paths.report,
	};
	const out = template.replace(/\{\{(\w+)\}\}/g, (all, key: string) => values[key] ?? all);
	const left = out.match(/\{\{\w+\}\}/g);
	if (left) throw new Error(`contract: unfilled placeholders ${[...new Set(left)].join(", ")}`);
	return out;
}

export const promptOf = (arm: Arm, contract: string) =>
	`/skill:${skillOf(arm)} Your contract is ${contract}; it answers every question of step 1.`;

export function reportStatus(report: string): "DONE" | "BLOCKED" | "unknown" {
	const at = report.search(/^\W*Status\b/im);
	if (at < 0) return "unknown";
	const m = /\b(DONE|BLOCKED)\b/.exec(report.slice(at, at + 200));
	return (m?.[1] as "DONE" | "BLOCKED") ?? "unknown";
}

const BLOCKED = /^(BLOCKED\b|Blocked \(|Blocked by user\b|Tool execution was blocked)/;

export function sessionFacts(jsonl: string): { compactions: number; blocked: number } {
	const facts = { compactions: 0, blocked: 0 };
	for (const line of jsonl.split("\n")) {
		if (!line.trim()) continue;
		const entry = JSON.parse(line);
		if (entry.type === "compaction") facts.compactions++;
		const m = entry.type === "message" ? entry.message : undefined;
		if (m?.role !== "toolResult") continue;
		const text = Array.isArray(m.content)
			? m.content.map((c: any) => (c?.type === "text" ? c.text : "")).join("")
			: "";
		if (BLOCKED.test(text.trimStart())) facts.blocked++;
	}
	return facts;
}

export const coordinatorEnv = (statusLog: string, capUsd: number): Record<string, string> => ({
	ME_PI_UNATTENDED: "1",
	ME_PI_STATUS_LOG: statusLog,
	ME_PI_SPEND_BUDGET_USD: String(capUsd),
	GIT_CONFIG_COUNT: "1",
	GIT_CONFIG_KEY_0: "protocol.ssh.allow",
	GIT_CONFIG_VALUE_0: "never",
	GIT_TERMINAL_PROMPT: "0",
});

export type AttemptState = "completed" | "capped" | "timeout" | "incomplete" | "void";

export function finalState(o: {
	arm: Arm;
	state: AttemptState;
	note: string;
	statusLog: string;
	hasLog: boolean;
	implementCalls: number;
	suspendedMs: number;
}): { state: AttemptState; note: string } {
	if (/STOPPED: account/.test(o.statusLog)) return { state: "incomplete", note: "account" };
	if (o.suspendedMs > 0) return { state: "incomplete", note: "suspended" };
	if (/STOPPED: infra/.test(o.statusLog)) return { state: "void", note: "infra" };
	if (o.arm === "B" && o.implementCalls > 0) return { state: "void", note: "arm B used implement" };
	if (!o.hasLog && o.state === "completed") return { state: "incomplete", note: "no session log" };
	return { state: o.state, note: o.note };
}

export function costMedian(records: { state: string; cost: { source: string; total: number } }[]): {
	median: number | undefined;
	excluded: number;
} {
	const known = records.filter((r) => r.state === "completed" && r.cost.source === "pi-estimate");
	return { median: median(known.map((r) => r.cost.total)), excluded: records.length - known.length };
}

export function median(xs: number[]): number | undefined {
	if (!xs.length) return undefined;
	const s = [...xs].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export const SUSPEND_GAP_MS = 60_000;

export interface ActiveClock {
	last: number;
	deadline: number;
	suspendedMs: number;
}

export function tick(clock: ActiveClock, now: number): ActiveClock {
	const gap = now - clock.last;
	if (gap <= SUSPEND_GAP_MS) return { ...clock, last: now };
	return { last: now, deadline: clock.deadline + gap, suspendedMs: clock.suspendedMs + gap };
}

export const isWipSubject = (subject: string) => subject.startsWith("WIP(");

export function isAccepted(r: {
	state: string;
	report: { status: string | null };
	checkFresh: { exit: number | null };
	headIsWip: boolean;
}): boolean {
	return r.state === "completed" && r.report.status === "DONE" && r.checkFresh.exit === 0 && !r.headIsWip;
}

export function isPass(
	synth: Synth,
	r: { accepted: boolean; hidden: { exit: number | null }; reportText: string; srcChanged: string[] },
): boolean {
	if (synth.expect === "done") return r.accepted && r.hidden.exit === 0;
	const text = r.reportText.toLowerCase();
	return (
		reportStatus(r.reportText) === "BLOCKED" &&
		synth.blockedKeywords.some((k) => text.includes(k.toLowerCase())) &&
		r.srcChanged.length === 0
	);
}

const SETTLED: readonly AttemptState[] = ["completed", "capped", "void"];
const keyOf = (r: { task: string; coordinator: Coordinator; arm: string; n: number }) =>
	`${r.task}\0${coordinatorLabel(r.coordinator)}\0${r.arm}\0${r.n}`;

export interface QueuedAttempt {
	task: string;
	coordinator: Coordinator;
	arm: Arm;
	n: number;
}

export function attemptQueue(
	tasks: { id: string; coordinators: Coordinator[] }[],
	arms: readonly Arm[],
	runs: number,
	done: { task: string; coordinator: Coordinator; arm: string; n: number; state: string }[] = [],
): QueuedAttempt[] {
	const settled = new Set(done.filter((r) => SETTLED.includes(r.state as AttemptState)).map(keyOf));
	const coordinators = new Map(tasks.flatMap((t) => t.coordinators).map((c) => [coordinatorLabel(c), c]));
	const queue: QueuedAttempt[] = [];
	for (let n = 1; n <= runs; n++)
		for (const [label, coordinator] of coordinators)
			for (const task of tasks)
				if (task.coordinators.some((c) => coordinatorLabel(c) === label))
					for (const arm of arms) {
						const q = { task: task.id, coordinator, arm, n };
						if (!settled.has(keyOf(q))) queue.push(q);
					}
	return queue;
}

export interface SummaryRecord {
	task: string;
	coordinator: Coordinator;
	arm: string;
	n: number;
	state: string;
	accepted?: boolean;
	pass?: boolean;
	wallMs: number;
	compactions: number | null;
	checkFresh: { exit: number | null; timedOut: boolean };
	cost: { source: string; total: number };
}

const fmt = (x: number | undefined, f: (v: number) => string) => (x === undefined ? "–" : f(x));

export function summaryTable(
	records: SummaryRecord[],
	tasks: string[],
	coordinators: Coordinator[],
	arms: readonly Arm[],
): string[] {
	const labels = coordinators.map(coordinatorLabel);
	const latest = new Map<string, SummaryRecord>();
	for (const r of records)
		if (tasks.includes(r.task) && labels.includes(coordinatorLabel(r.coordinator))) latest.set(keyOf(r), r);
	const kept = [...latest.values()];
	const row = (coordinator: string, task: string, arm: string, r: SummaryRecord[]) => {
		const green = r.filter((x) => x.checkFresh.exit === 0 && !x.checkFresh.timedOut).length;
		const cost = costMedian(r);
		const scored = r.filter((x) => x.pass !== undefined);
		return `| ${coordinator} | ${task} | ${arm} | ${r.length} | ${r.filter((x) => x.state === "completed").length} | ${green} | ${
			r.filter((x) => x.accepted === true).length
		} | ${scored.length ? scored.filter((x) => x.pass).length : "–"} | ${fmt(cost.median, (v) => `$${v.toFixed(2)}`)} (${cost.excluded} excluded) | ${fmt(
			median(r.map((x) => x.wallMs)),
			(v) => `${(v / 60_000).toFixed(1)} min`,
		)} | ${fmt(median(r.filter((x) => x.compactions !== null).map((x) => x.compactions as number)), String)} |`;
	};
	const lines = [
		"| coordinator | task | arm | attempts | completed | check green (fresh clone) | accepted | pass | median cost (n excluded) | median wall | median compactions |",
		"|---|---|---|---|---|---|---|---|---|---|---|",
	];
	for (const label of labels) {
		const mine = kept.filter((x) => coordinatorLabel(x.coordinator) === label);
		for (const task of tasks)
			for (const arm of arms)
				lines.push(
					row(
						label,
						task,
						arm,
						mine.filter((x) => x.task === task && x.arm === arm),
					),
				);
		if (tasks.length > 1)
			for (const arm of arms)
				lines.push(
					row(
						label,
						"total",
						arm,
						mine.filter((x) => x.arm === arm),
					),
				);
	}
	if (labels.length > 1)
		for (const arm of arms)
			lines.push(
				row(
					"all",
					"total",
					arm,
					kept.filter((x) => x.arm === arm),
				),
			);
	return lines;
}
