import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	type BranchRules,
	type Forge,
	ForgeUnavailable,
	type MergeMethod,
	type PullRequest,
	tryForge,
} from "./forge.ts";
import {
	behindBase,
	checkoutMerged,
	cleanupTip,
	cleanupWorktrees,
	commitEvent,
	configRef,
	fastForwardMain,
	fastForwardTask,
	fetchBase,
	look,
	originMoved,
	originPin,
	originUrl,
	places,
	pruneOrigin,
	removableCheckout,
	removeWorktree,
	repoConfig,
	stderrEnd,
} from "./git.ts";
import { lockCleanup, request } from "./process.ts";
import {
	acquire,
	finished,
	free,
	greenInForce,
	guard,
	label,
	mergeMethodOf,
	noWorktree,
	protectedBy,
	releasesBaseTurn,
	replay,
	reviewLine,
	untrusted,
	usableMergeApproval,
	writePrivate,
} from "./store.ts";
import {
	type CiRead,
	CONFIG_FILE,
	DEFER_HAND_MERGE,
	FINISHED,
	GREEN_ACTION_NAME,
	type HandMerge,
	Held,
	IDLE,
	type MergeIntent,
	ownWorktree,
	REMOTE,
	Refusal,
	type RepoConfig,
	type Repoctl,
	type RepoctlEvent,
	type Runner,
	type Task,
	UncertainRemoval,
	type Unstamped,
} from "./types.ts";

function readForge<T>(read: () => T): T | undefined {
	const result = tryForge(read);
	return result instanceof ForgeUnavailable ? undefined : result;
}

export const baseRules = (forge: Forge, repo: string, base: string) => readForge(() => forge.branchRules(repo, base));

export const allowedMergeMethods = (
	forge: Forge,
	repo: string,
	rules: BranchRules | null | undefined,
): MergeMethod[] | undefined =>
	rules
		? readForge(() => forge.mergeMethods?.(repo))?.filter((method) => rules.mergeMethods?.includes(method) ?? true)
		: undefined;

type BaseConfig = RepoConfig | { unreadable: string };

export function baseConfig(runner: Runner, at: ReturnType<typeof places>, task: Task, fetch: boolean): BaseConfig {
	try {
		if (fetch) fetchBase(runner, at.repo, task.pr!.base);
		return repoConfig(runner, at, configRef(task));
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		return { unreadable: error.message };
	}
}

export const protectedBase = (
	base: string,
	defaultBranch: string | null | undefined,
	rules: BranchRules | null | undefined,
	config: BaseConfig,
) =>
	typeof defaultBranch !== "string" ||
	!defaultBranch.trim() ||
	!rules ||
	rules.prOnly !== false ||
	base === defaultBranch ||
	"unreadable" in config ||
	protectedBy(config.settings.protect, base);

type MergeAuthority =
	| { by: "approval" | "unprotected" }
	| { by: "autoMerge"; sha256: string }
	| { by: "green"; words: string }
	| { refused: string };

export function mergeAuthority(
	task: Task,
	facts: {
		protectedBase: boolean;
		config: BaseConfig;
		trusted: string | undefined;
		paths: string[] | undefined;
		evidence: boolean;
	},
): MergeAuthority {
	if (usableMergeApproval(task)) return { by: "approval" };
	const { pr, base } = { pr: task.gated!.pr, base: task.pr!.base };
	const route = `use the user approval route: request ${task.id} --merge --reason <reason>`;
	if (task.held) return { refused: `task ${task.id} is held (${JSON.stringify(task.held.reason)}); ${route}` };
	const { config } = facts;
	if ("unreadable" in config)
		return {
			refused: `${CONFIG_FILE} of base ${base} could not be read, so its protect list is unknown: ${config.unreadable}; ${route}`,
		};
	if (facts.paths === undefined)
		return {
			refused: `the changed paths of PR #${pr} could not be read at the gated commit, so it is treated as touching a protected path; ${route}`,
		};
	const touched = facts.paths.filter((path) => protectedBy(config.settings.protect, path));
	if (touched.length)
		return { refused: `PR #${pr} changes protected path ${touched.slice(0, 3).join(", ")}; ${route}` };
	if (!facts.protectedBase) return { by: "unprotected" };
	if (greenInForce(task) && facts.evidence) return { by: "green", words: task.green!.words };
	if (config.settings.autoMerge && config.sha256 && facts.evidence && untrusted(facts.trusted, config) === undefined)
		return { by: "autoMerge", sha256: config.sha256 };
	return { refused: `base ${base} is protected or its protection is unknown; ${route}` };
}

export const boxLine = (text: string) => (text.length <= 160 ? text : `${text.slice(0, 157)}...`);

export function taskPullRequest(
	forge: Forge,
	repo: string,
	head: string,
	options: { pinned?: number; sources?: boolean; attempts?: boolean; paths?: boolean; unique?: boolean },
) {
	const { pinned, unique, ...reads } = options;
	const number = pinned ?? readForge(() => forge.findPullRequest(repo, head, { unique }));
	const pr = number != null ? readForge(() => forge.pullRequest(repo, number, reads)) : undefined;
	return number != null && pr ? { number, pr } : undefined;
}

type Check = PullRequest["checks"][number];

function checkResult(check: Check): "passed" | "failed" | "pending" | "not passed" {
	if (check.status !== "COMPLETED" || check.conclusion === null) return "pending";
	if (check.conclusion === "SUCCESS") return "passed";
	if (["NEUTRAL", "SKIPPED"].includes(check.conclusion)) return "not passed";
	return "failed";
}

function assessCi(checks: Check[], rules: BranchRules | null | undefined) {
	const requirements = (rules?.checks ?? []).flatMap<{ name: string; appId?: number }>((name) => {
		const pinned = rules?.checkSources?.filter((source) => source.name === name);
		return pinned?.length ? pinned : [{ name }];
	});
	const matches = (check: Check, requirement: (typeof requirements)[number]) =>
		check.name === requirement.name && (requirement.appId === undefined || check.appId === requirement.appId);
	const missing = requirements.filter((requirement) => !checks.some((check) => matches(check, requirement)));
	const verdicts = checks.map((check) => ({
		check,
		result: checkResult(check),
		relevant: requirements.length === 0 || requirements.some((requirement) => matches(check, requirement)),
	}));
	const relevant = verdicts.filter((verdict) => verdict.relevant).map((verdict) => verdict.result);
	const red = relevant.includes("failed");
	const status = !rules
		? "unknown"
		: red
			? "failed"
			: missing.length || relevant.includes("pending")
				? "pending"
				: relevant.includes("passed") &&
						(requirements.length === 0 || relevant.every((result) => result === "passed"))
					? "passed"
					: "not passed";
	return {
		verdicts,
		missing,
		status,
		requiredRed: !!rules && requirements.length > 0 && red,
		hasRequirements: requirements.length > 0,
	};
}

export function readTaskCi(forge: Forge, repo: string, task: Task): CiRead {
	const rules = readForge(() => forge.branchRules(repo, task.pr!.base));
	const pr = readForge(() =>
		forge.pullRequest(repo, task.updated!.pr, { sources: !!rules?.checkSources?.length, attempts: false }),
	);
	if (!rules || !pr) return { task: task.id, ci: "unavailable", finished: false };
	const { status } = assessCi(pr.checks, pr.checkSourcesUnknown ? undefined : rules);
	const finished = pr.head !== task.updated!.from && (status === "passed" || status === "failed");
	return { task: task.id, head: pr.head, ci: status, finished };
}

function closingLines(body: string): Set<number> {
	const issues = new Set<number>();
	let fence: string | undefined;
	const keyword = String.raw`(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[ \t]+#(\d+)`;
	const closing = new RegExp(`^ {0,3}${keyword}(?:[ \t]*,[ \t]*(?:and[ \t]+)?${keyword})*[ \t]*$`, "i");
	const mentions = new RegExp(keyword, "gi");
	for (const line of body.replace(/<!--[\s\S]*?(?:-->|$)/g, "\n").split(/\r?\n/)) {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (marker) {
			if (!fence) fence = marker[1];
			else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
		}
		if (fence) continue;
		if (closing.test(line)) for (const closes of line.matchAll(mentions)) issues.add(Number(closes[1]));
	}
	return issues;
}

export function matchingMergePr(task: Task, pr: PullRequest): boolean {
	return (
		pr.base === task.pr!.base &&
		pr.headBranch === task.pr!.head &&
		pr.head === task.gated!.head &&
		pr.isCrossRepository === false
	);
}

export function gateTask(
	runner: Runner,
	cwd: string,
	forge: Forge,
	by: Repoctl,
	id: string,
	rawReview: string | undefined,
): string {
	const review = reviewLine(rawReview);
	const { repo, dir } = places(runner, cwd);
	const initial = request(dir, runner, by, id, "gate");
	const { base, head, issues } = initial.pr!;
	const rules = readForge(() => forge.branchRules(repo, base));
	const remote = taskPullRequest(forge, repo, head, { sources: !!rules?.checkSources?.length });
	const pr = remote?.pr;
	const origin = originUrl(runner, repo);
	const link = remote && readForge(() => forge.pullRequestUrl(repo, remote.number));
	const defaultBranch = issues.length > 0 ? readForge(() => forge.defaultBranch(repo)) : undefined;
	const facts: string[] = [];
	let passed = true;
	const fact = (ok: boolean, text: string) => {
		facts.push(`${ok ? "PASS" : "FAIL"} ${text}`);
		passed &&= ok;
	};
	const tasks = commitEvent(dir, runner, by, (tasks) => {
		const current = tasks.get(id)!;
		guard(current, "gate");
		if (current.run !== initial.run || current.worktree !== initial.worktree)
			throw new Refusal(`task ${id} changed while reading the forge; see status`);
		free(tasks, current, current.checkout);
		const found = look(runner, current.checkout!);
		const at = typeof found === "string" ? undefined : found.at;
		fact(at?.tree === "", `worktree clean: ${at ? (at.tree ? "dirty" : "clean") : "unknown"}`);
		fact(
			at?.branch === head,
			`worktree branch: ${JSON.stringify(at?.branch ?? "unknown")}, expected ${JSON.stringify(head)}`,
		);
		const exactHead = pr !== undefined && at?.commit === pr.head;
		const prOpen = pr?.state === "OPEN";
		const prBaseMatches = pr?.base === base;
		const prBranchMatches = pr?.headBranch === head && pr.isCrossRepository === false;
		fact(exactHead, `head: ${at?.commit ?? "unknown"}, PR ${pr?.head ?? "unknown"}`);
		fact(prOpen, `PR ${remote ? `#${remote.number}` : "unknown"} open: ${pr?.state ?? "unknown"}`);
		fact(prBaseMatches, `PR base: ${JSON.stringify(pr?.base ?? "unknown")}, expected ${JSON.stringify(base)}`);
		fact(
			prBranchMatches,
			`PR head branch: ${JSON.stringify(pr?.headBranch ?? "unknown")}${pr?.isCrossRepository ? " (fork)" : ""}, expected ${JSON.stringify(head)}`,
		);
		fact(pr?.mergeable === "MERGEABLE", `PR mergeable: ${pr?.mergeable ?? "unknown"}`);
		if (!defaultBranch || defaultBranch === base) {
			const closed = closingLines(pr?.body ?? "");
			for (const issue of issues)
				fact(
					!!defaultBranch && closed.has(issue),
					`body closes #${issue}${defaultBranch ? "" : ": default branch unknown"}`,
				);
		}
		const ci = assessCi(pr?.checks ?? [], pr?.checkSourcesUnknown ? undefined : rules);
		const checkFacts: string[] = [];
		for (const { check, result, relevant } of ci.verdicts) {
			const outcome = `${result} on attempt ${check.attempt ?? "unknown"}`;
			const text = `check ${check.name}: ${outcome}`;
			checkFacts.push(`check ${boxLine(check.name)}: ${outcome}`);
			if (relevant && (ci.hasRequirements || result !== "not passed")) fact(result === "passed", text);
			else facts.push(`INFO ${text} (not required)`);
		}
		for (const { name, appId } of ci.missing)
			fact(false, `check ${name}: missing${appId === undefined ? "" : ` (app ${appId})`}`);
		fact(
			ci.status === "passed",
			`CI passed on the PR head${!rules ? ": base rules unknown" : pr?.checkSourcesUnknown ? ": check sources unknown" : ""}`,
		);
		const failedCi = ci.requiredRed && exactHead && at?.branch === head && prOpen && prBaseMatches && prBranchMatches;
		return remote && (passed || failedCi)
			? {
					type: passed ? "gate" : "gate-ci-failed",
					task: id,
					gate: {
						pr: remote.number,
						head: remote.pr.head,
						review,
						facts,
						...(passed && {
							originPin: originPin(origin),
							mergeFacts: [
								...checkFacts.slice(0, 4),
								...(checkFacts.length > 4 ? [`${checkFacts.length - 4} more checks`] : []),
								`Mergeability: ${remote.pr.mergeable}`,
								`Files changed: ${remote.pr.files.length}`,
								`PR: ${link ?? "link unknown"}`,
							],
						}),
					},
				}
			: undefined;
	});
	const task = tasks.get(id)!;
	if (!passed) {
		const failed = task.state === "FAILED" ? `; task is now ${label(task)}` : "";
		throw new Refusal(`gate for task ${id} did not pass${failed}\n${facts.join("\n")}`);
	}
	const { method, source } = mergeMethodOf(tasks, task, allowedMergeMethods(forge, repo, rules));
	return [
		`task ${id}: GATED at ${task.gated!.head}; merge would now use ${method ?? "an unknown method"} (${source}), and decides it again at merge time`,
		...facts,
	].join("\n");
}

function recordMerge(
	dir: string,
	runner: Runner,
	repo: string,
	by: Repoctl,
	task: Task,
	pr: PullRequest | undefined,
): Task {
	if (pr?.state !== "MERGED" || !pr.mergeCommit || !matchingMergePr(task, pr)) return task;
	const mergeCommit = pr.mergeCommit;
	let recorded = false;
	const result = commitEvent(dir, runner, by, (tasks) => {
		if (tasks.get(task.id)?.mergeIntent?.id !== task.mergeIntent!.id) return undefined;
		recorded = true;
		return { type: "merged", task: task.id, intentId: task.mergeIntent!.id, mergeCommit };
	}).get(task.id)!;
	if (recorded) fastForwardMain(dir, runner, repo, by, task.pr!.base, mergeCommit);
	return result;
}

function recordUpdate(dir: string, runner: Runner, repo: string, by: Repoctl, task: Task, newHead: string): Task {
	const intentId = task.updateIntent!.id;
	const moved = commitEvent(dir, runner, by, (tasks) =>
		tasks.get(task.id)?.updateIntent?.id === intentId
			? { type: "head-moved", task: task.id, update: intentId, to: newHead }
			: undefined,
	).get(task.id)!;
	return moved.forward?.to === newHead ? fastForwardTask(dir, runner, repo, by, moved) : moved;
}

const updatedPr = (task: Task, pr: PullRequest | undefined) =>
	pr?.state === "OPEN" &&
	pr.head !== task.updateIntent!.head &&
	pr.base === task.pr!.base &&
	pr.headBranch === task.pr!.head &&
	pr.isCrossRepository === false;

function updateLine(task: Task, number: number, newHead: string): string {
	const pr = `PR #${number}`;
	const said = `task ${task.id}: ${pr} was behind base ${task.pr!.base}, which requires it up to date; it was updated to ${newHead} by merging ${task.pr!.base} in, and not merged`;
	if (task.state === "ASKED(user)") return `${said}; task ${task.id} is now ASKED(user): ${task.detail}`;
	const worktree =
		task.left?.commit === newHead
			? `worktree ${task.checkout} fast-forwarded to ${newHead}`
			: `worktree ${task.checkout} was not fast-forwarded; see status`;
	return `${said}; task ${task.id} is now ${label(task)}; ${worktree}; gate again once CI finishes`;
}

const BASE_TURN_MS = 60 * 60_000;
const UNCLEAR_MERGE_MS = 60 * 60_000;

function baseTurn(dir: string, base: string, task: string, runner: Runner) {
	const turns = join(dir, "base-turns");
	mkdirSync(turns, { recursive: true, mode: 0o700 });
	const key = createHash("sha256").update(base).digest("hex");
	let release: () => void;
	try {
		release = acquire(join(turns, `${key}.lock`), 0);
	} catch (error) {
		if (!(error instanceof Held)) throw error;
		throw new Refusal(`base ${base} has another merge or update in progress; retry`);
	}
	const path = join(turns, `${key}.json`);
	try {
		let heldUntil: number | undefined;
		if (existsSync(path)) {
			const value: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (
				!value ||
				typeof value !== "object" ||
				!("task" in value) ||
				typeof value.task !== "string" ||
				!("until" in value) ||
				typeof value.until !== "number" ||
				!Number.isFinite(value.until) ||
				!("kind" in value) ||
				(value.kind !== "update" && value.kind !== "merge") ||
				!("intent" in value) ||
				typeof value.intent !== "string"
			)
				throw new Refusal(`base turn for ${base} is invalid; inspect ${path}`);
			const owner = replay(dir).tasks.get(value.task);
			const done =
				owner &&
				(finished(owner) ||
					releasesBaseTurn(owner.state) ||
					(value.kind === "merge" && owner.mergeIntent?.id !== value.intent) ||
					(value.kind === "update" &&
						owner.updateIntent?.id !== value.intent &&
						owner.lastUpdate !== value.intent));
			if (!done && runner.now().getTime() < value.until) {
				if (value.task !== task)
					throw new Refusal(
						`base ${base} is reserved by task ${value.task} until ${new Date(value.until).toISOString()}; retry after its merge or the deadline`,
					);
				heldUntil = value.until;
			}
		}
		return {
			reserve(kind: "update" | "merge", intent: string) {
				const tmp = join(turns, `${key}.${randomUUID()}.tmp`);
				writePrivate(
					tmp,
					JSON.stringify({ task, kind, intent, until: heldUntil ?? runner.now().getTime() + BASE_TURN_MS }),
				);
				renameSync(tmp, path);
			},
			release,
		};
	} catch (error) {
		release();
		throw error;
	}
}

export function mergeTask(runner: Runner, cwd: string, forge: Forge, by: Repoctl, id: string): string {
	const at = places(runner, cwd);
	const { repo, dir } = at;
	request(dir, runner, by, id, "merge-intent");
	const release = acquire(join(dir, "tasks", id, "merge.lock"), 0);
	try {
		const initial = request(dir, runner, by, id, "merge-intent");
		const { base, head } = initial.pr!;
		const turn = baseTurn(dir, base, id, runner);
		try {
			const gate = initial.gated!;
			const defaultBranch = readForge(() => forge.defaultBranch(repo));
			const rules = readForge(() => forge.branchRules(repo, base));
			const behind = rules?.upToDate && !initial.mergeIntent ? behindBase(runner, repo, base, gate.head) : false;
			const config = baseConfig(runner, at, initial, true);
			const guarded = protectedBase(base, defaultBranch, rules, config);
			const methods = allowedMergeMethods(forge, repo, rules);
			const remote = taskPullRequest(forge, repo, head, {
				pinned: gate.pr,
				attempts: false,
				paths: true,
				sources: !!initial.mergeIntent && !!rules?.checkSources?.length,
			});
			if (!remote) throw new Refusal(`PR #${gate.pr} could not be read; see status`);
			let intent: MergeIntent | undefined = initial.mergeIntent;
			let update = initial.updateIntent;
			let mismatch = false;
			let updating = false;
			let released = false;
			let settled: string | undefined;
			const reserved = commitEvent(dir, runner, by, (tasks, _lease, _attached, trusted) => {
				const current = tasks.get(id)!;
				guard(current, "merge-intent");
				if (
					current.run !== initial.run ||
					JSON.stringify(current.gated) !== JSON.stringify(gate) ||
					current.mergeIntent?.id !== intent?.id ||
					current.updateIntent?.id !== update?.id
				)
					throw new Refusal(`task ${id} changed while reading the forge; see status`);
				if (gate.mergeFacts !== undefined && originMoved(current, runner, repo))
					throw new Refusal(`origin changed since gate for task ${id}; no merge was attempted`);
				const local =
					!intent &&
					(current.mergeApproval || greenInForce(current) || ("settings" in config && config.settings.autoMerge))
						? look(runner, current.checkout!)
						: undefined;
				if (typeof local === "string") throw new Refusal(`cannot verify the gated checkout for task ${id}`);
				if (
					!matchingMergePr(current, remote.pr) ||
					(local && (local.at.commit !== gate.head || local.at.branch !== head))
				) {
					mismatch = true;
					return update && updatedPr(current, remote.pr) ? undefined : { type: "head-moved", task: id };
				}
				const settle = (why: string, waits = true): Unstamped<RepoctlEvent> => {
					const { id: intentId, at } = current.mergeIntent!;
					const until = Date.parse(at) + UNCLEAR_MERGE_MS;
					if (waits && runner.now().getTime() < until)
						throw new Refusal(
							`${why}; intent pending, since the first request may still land: from ${new Date(until).toISOString()}, merge releases the task instead`,
						);
					settled = why;
					return { type: "merge-rejected", task: id, intentId };
				};
				if (intent && remote.pr.state === "CLOSED")
					return settle(`PR #${gate.pr} is not open: reopen it, or ask the user to drop the task`, false);
				if (intent && remote.pr.state !== "OPEN") throw new Refusal(`PR #${gate.pr} is not open; see status`);
				if (update || (!intent && rules?.upToDate && behind !== false)) {
					if (behind === undefined && !update)
						throw new Refusal(
							`cannot tell whether PR #${gate.pr} is behind base ${base}, which requires it up to date; no update or merge was attempted`,
						);
					if (!forge.updateBranch)
						throw new Refusal(
							`the forge cannot update PR #${gate.pr} pinned to the gated commit; base ${base} requires it up to date, and nothing was written`,
						);
					if (remote.pr.state !== "OPEN") {
						if (!update) throw new Refusal(`PR #${gate.pr} is not open; see status`);
						released = true;
						return { type: "update-rejected", task: id, intentId: update.id };
					}
					updating = true;
					if (update) return undefined;
					update = { id: randomUUID(), pr: gate.pr, head: gate.head };
					return { type: "update-intent", task: id, intent: update };
				}
				const authority = mergeAuthority(current, {
					protectedBase: guarded,
					config,
					trusted,
					paths: remote.pr.head === gate.head ? remote.pr.paths : undefined,
					evidence: gate.mergeFacts !== undefined,
				});
				if ("refused" in authority) {
					const known = !("unreadable" in config) && remote.pr.paths && rules && defaultBranch;
					if (intent && known) return settle(authority.refused);
					throw new Refusal(authority.refused);
				}
				const green = authority.by === "green" ? authority.words : undefined;
				const autoMerge = authority.by === "autoMerge" ? authority.sha256 : undefined;
				if (!forge.mergePullRequest) throw new Refusal("the forge cannot pin a merge to the gated commit");
				if (!methods) throw new Refusal(`allowed merge methods for base ${base} are unknown`);
				if (remote.pr.state !== "OPEN") throw new Refusal(`PR #${gate.pr} is not open; see status`);
				if (intent) {
					const ci = assessCi(remote.pr.checks, remote.pr.checkSourcesUnknown ? undefined : rules).status;
					const why = `PR #${gate.pr} retry requires a mergeable PR with passing CI on the gated commit`;
					const red = ci === "failed" || (ci === "not passed" && remote.pr.checks.length > 0);
					if (red || !["MERGEABLE", "UNKNOWN"].includes(remote.pr.mergeable)) return settle(why);
					if (remote.pr.mergeable !== "MERGEABLE" || ci !== "passed") throw new Refusal(`${why}; intent pending`);
				}
				const { method, source } = mergeMethodOf(tasks, current, methods);
				if (!method) throw new Refusal(`no merge method for base ${base}: ${source}`);
				if (!methods.includes(method)) {
					const why = `base ${base} does not allow ${method}; allowed merge methods: ${methods.join(", ") || "none"}`;
					if (intent) return settle(why);
					throw new Refusal(why);
				}
				if (intent) return undefined;
				intent = {
					id: randomUUID(),
					pr: gate.pr,
					head: gate.head,
					method,
					...(green !== undefined && { greenWords: green }),
					...(autoMerge !== undefined && { autoMerge }),
				};
				return { type: "merge-intent", task: id, intent };
			}).get(id)!;
			if (mismatch && update && updatedPr(reserved, remote.pr)) {
				const after = recordUpdate(dir, runner, repo, by, reserved, remote.pr.head);
				return updateLine(after, gate.pr, remote.pr.head);
			}
			if (released) throw new Refusal(`task ${id} is now REPORTED: ${reserved.detail}`);
			if (settled !== undefined) throw new Refusal(`${settled}; task ${id} is now REPORTED`);
			if (updating) {
				turn.reserve("update", reserved.updateIntent!.id);
				return updateBranch(dir, runner, repo, forge, by, reserved);
			}
			if (mismatch)
				throw new Refusal(
					`PR #${gate.pr} no longer matches the gated base, head branch or commit; task ${id} is now REPORTED`,
				);
			const { id: intentId, pr, head: pinnedHead, method } = reserved.mergeIntent!;
			turn.reserve("merge", intentId);
			let write: "rejected" | undefined;
			try {
				write = forge.mergePullRequest!(repo, pr, pinnedHead, method);
			} catch (error) {
				if (!(error instanceof ForgeUnavailable)) throw error;
				throw new Refusal(`PR #${gate.pr} merge outcome unknown; intent pending; see status`);
			}
			const observed = taskPullRequest(forge, repo, head, { pinned: gate.pr, attempts: false })?.pr;
			const stillOpen = observed?.state === "OPEN" && matchingMergePr(reserved, observed);
			if (write === "rejected" && (!initial.mergeIntent || stillOpen)) {
				const current = commitEvent(dir, runner, by, (tasks) =>
					tasks.get(id)?.mergeIntent?.id === intentId ? { type: "merge-rejected", task: id, intentId } : undefined,
				).get(id)!;
				if (current.state === "REPORTED")
					throw new Refusal(`forge rejected the merge of PR #${pr}; task ${id} is now REPORTED`);
			}
			const result = recordMerge(dir, runner, repo, by, reserved, observed);
			if (result.state !== "MERGED")
				throw new Refusal(`PR #${gate.pr} merge outcome unknown; intent pending; see status`);
			automaticCleanup(dir, runner, repo, by, result, observed);
			const boxless =
				result.boxlessWords !== undefined
					? `, without a box, on the user's ${GREEN_ACTION_NAME}`
					: result.boxlessConfig !== undefined
						? `, without a box, on autoMerge in the trusted ${CONFIG_FILE}`
						: "";
			return `task ${id}: MERGED PR #${gate.pr} at ${result.mergeCommit}${boxless}`;
		} finally {
			turn.release();
		}
	} finally {
		release();
	}
}

function updateBranch(dir: string, runner: Runner, repo: string, forge: Forge, by: Repoctl, task: Task): string {
	const { id: intentId, pr, head } = task.updateIntent!;
	let write: "rejected" | undefined;
	try {
		write = forge.updateBranch!(repo, pr, head);
	} catch (error) {
		if (!(error instanceof ForgeUnavailable)) throw error;
		throw new Refusal(`PR #${pr} update outcome unknown; update intent pending; see status`);
	}
	const observed = taskPullRequest(forge, repo, task.pr!.head, { pinned: pr, attempts: false })?.pr;
	if (write === "rejected" && observed?.state === "OPEN" && observed.head === head) {
		const current = commitEvent(dir, runner, by, (tasks) =>
			tasks.get(task.id)?.updateIntent?.id === intentId
				? { type: "update-rejected", task: task.id, intentId }
				: undefined,
		).get(task.id)!;
		if (current.state === "REPORTED") throw new Refusal(`task ${task.id} is now REPORTED: ${current.detail}`);
	}
	if (!updatedPr(task, observed))
		throw new Refusal(`PR #${pr} update requested; its new head is not yet seen; update intent pending; see status`);
	return updateLine(recordUpdate(dir, runner, repo, by, task, observed!.head), pr, observed!.head);
}

function confirmsObservation(observed: NonNullable<Task["observedMerge"]>, number: number, pr: PullRequest) {
	return (
		pr.state === "MERGED" &&
		observed.pr === number &&
		observed.base === pr.base &&
		observed.mergeCommit === pr.mergeCommit
	);
}

function recordHandMerge(
	dir: string,
	runner: Runner,
	repo: string,
	by: Repoctl,
	task: Task,
	remote: NonNullable<ReturnType<typeof taskPullRequest>>,
): Task {
	const { number, pr } = remote;
	const mergeCommit = pr.mergeCommit;
	if (!mergeCommit || !handMergeOf(task, pr)) return task;
	const result = commitEvent(dir, runner, by, (tasks) => {
		const current = tasks.get(task.id)!;
		if (
			current.state !== task.state ||
			current.run !== task.run ||
			current.gated?.pr !== task.gated?.pr ||
			current.gated?.head !== task.gated?.head ||
			current.mergeIntent?.id !== task.mergeIntent?.id ||
			(current.observedMerge && !confirmsObservation(current.observedMerge, number, pr))
		)
			return undefined;
		const hand = { pr: number, base: pr.base, onTaskBase: pr.base === current.pr!.base };
		if (DEFER_HAND_MERGE.includes(current.state))
			return current.observedMerge ? undefined : { type: "hand-merge-observed", task: task.id, mergeCommit, hand };
		if (!IDLE.includes(current.state) || !checkoutMerged(runner, current, pr.head)) return undefined;
		return { type: "merged", task: task.id, intentId: current.mergeIntent?.id, mergeCommit, hand };
	}).get(task.id)!;
	if (!task.handMerge && result.handMerge?.onTaskBase)
		fastForwardMain(dir, runner, repo, by, result.pr!.base, mergeCommit);
	return result;
}

function handMergeOf(task: Task, pr: PullRequest): boolean {
	return (
		pr.state === "MERGED" &&
		!!pr.mergeCommit &&
		!!pr.base &&
		pr.isCrossRepository === false &&
		pr.headBranch === task.pr!.head &&
		(!!task.mergeIntent || !!task.gated || Date.parse(pr.mergedAt ?? "") > Date.parse(task.addedAt))
	);
}

function handMergeLine(hand: HandMerge, outcome = "merged"): string {
	return `PR #${hand.pr}: ${outcome} into ${hand.base}${hand.onTaskBase ? "" : " (not the task's base)"}`;
}

const PR_UNKNOWN = "PR unknown: CI unknown; mergeability unknown";

export function prStatus(
	dir: string,
	runner: Runner,
	repo: string,
	forge: Forge,
	by: Repoctl,
	task: Task,
	rulesCache = new Map<string, BranchRules | null | undefined>(),
): { task: Task; line: string; pr?: PullRequest | null; unknown?: true } {
	const rulesOf = (base: string) => {
		if (!rulesCache.has(base)) rulesCache.set(base, baseRules(forge, repo, base));
		return rulesCache.get(base);
	};
	if (task.noAdapter)
		return { task, line: `PR not read: remote ${REMOTE} has no forge adapter; the task is accepted on its report` };
	if (task.handMerge) return { task, line: handMergeLine(task.handMerge) };
	const gated = task.state === "GATED" ? task.gated : undefined;
	const { base, head } = task.pr!;
	if (task.state === "MERGED") {
		const number = task.gated!.pr;
		const pr =
			task.worktree === "made" ? readForge(() => forge.pullRequest(repo, number, { attempts: false })) : undefined;
		return { task, line: `PR #${number}: recorded merged`, pr };
	}
	const rules = rulesOf(base);
	const pinned = task.mergeIntent?.pr ?? task.observedMerge?.pr ?? task.gated?.pr;
	const reads = { sources: !!rules?.checkSources?.length, attempts: false, paths: !!gated };
	const remote = taskPullRequest(forge, repo, head, { pinned, unique: true, ...reads });
	if (task.observedMerge && (!remote || !confirmsObservation(task.observedMerge, remote.number, remote.pr)))
		return { task, line: `PR #${task.observedMerge.pr}: hand merge observation not confirmed` };
	if (task.mergeIntent) {
		if (gated?.mergeFacts !== undefined && originMoved(task, runner, repo))
			return { task, line: "merge intent pending: origin changed since gate; outcome unknown" };
		const { pr, head, method } = task.mergeIntent;
		const observed = remote?.pr;
		const current =
			observed && remote && !matchingMergePr(task, observed)
				? recordHandMerge(dir, runner, repo, by, task, remote)
				: recordMerge(dir, runner, repo, by, task, observed);
		if (current.handMerge) return { task: current, line: handMergeLine(current.handMerge) };
		const outcome =
			observed?.state === "OPEN" && matchingMergePr(task, observed)
				? "open at the gated commit; merge may retry after fresh checks"
				: observed?.state === "CLOSED"
					? "PR closed without merging; merge releases the task"
					: "outcome unknown";
		return {
			task: current,
			pr: observed,
			line:
				current.state === "MERGED"
					? `PR #${pr}: merged`
					: `merge intent pending: PR #${pr} at ${head} (${method}); ${outcome}`,
		};
	}
	if (remote?.pr.state === "CLOSED") return { task, line: `PR #${remote.number}: closed without merging` };
	if (remote?.pr.state === "MERGED" && !FINISHED.includes(task.state)) {
		task = recordHandMerge(dir, runner, repo, by, task, remote);
		if (task.handMerge) return { task, line: handMergeLine(task.handMerge) };
		if (IDLE.includes(task.state) && handMergeOf(task, remote.pr) && !checkoutMerged(runner, task, remote.pr.head))
			return {
				task,
				line: `PR #${remote.number}: merged at ${remote.pr.head}, not confirmed to hold the checkout's work; not recorded`,
			};
		if (task.observedMerge) return { task, line: handMergeLine(task.observedMerge, "hand merge observed") };
		return { task, line: `PR #${remote.number}: merge outcome unknown` };
	}
	if (task.forward && task.state === "REPORTED") task = fastForwardTask(dir, runner, repo, by, task);
	if (task.updateIntent) {
		const { pr, head } = task.updateIntent;
		const observed = remote?.pr;
		if (updatedPr(task, observed)) {
			const current = recordUpdate(dir, runner, repo, by, task, observed!.head);
			const next =
				current.state === "ASKED(user)" ? "the worktree was left as it is" : "gate again once CI finishes";
			return { task: current, line: `PR #${pr}: updated to ${observed!.head}; ${next}` };
		}
		const outcome =
			observed?.state === "OPEN" && observed.head === head
				? "open at the gated commit; merge may retry the same pinned update"
				: "outcome unknown";
		return { task, line: `update intent pending: PR #${pr} at ${head}; ${outcome}` };
	}
	if (gated) {
		const updated = commitEvent(dir, runner, by, (tasks) => {
			const current = tasks.get(task.id)!;
			if (
				current.state !== "GATED" ||
				current.run !== task.run ||
				current.gated?.head !== gated.head ||
				current.gated.pr !== gated.pr ||
				current.mergeIntent !== undefined ||
				current.updateIntent !== undefined
			)
				return undefined;
			const found = look(runner, current.checkout!);
			const localMoved = typeof found !== "string" && found.at.commit !== gated.head;
			const remoteMoved = remote !== undefined && remote.pr.head !== gated.head;
			if (localMoved || remoteMoved) return { type: "head-moved", task: task.id };
			return undefined;
		});
		task = updated.get(task.id)!;
	}
	const display = remote ?? (pinned === undefined ? taskPullRequest(forge, repo, head, reads) : undefined);
	if (!display || (!remote && display.pr.state !== "OPEN")) return { task, line: PR_UNKNOWN, unknown: true };
	const { number, pr } = display;
	const { status: ci } = assessCi(pr.checks, pr.checkSourcesUnknown ? undefined : rules);
	return { task, pr: remote?.pr, line: `PR #${number}: CI ${ci}; mergeability ${pr.mergeable}` };
}

const cleanupMissing = (task: Task, checkout: string) =>
	task.autoCleanup === "started" && !lstatSync(checkout, { throwIfNoEntry: false });

export function cleanupTask(dir: string, runner: Runner, repo: string, by: Repoctl, id: string): string {
	const task = commitEvent(dir, runner, by, (tasks, _lease, attachedCheckouts) => {
		const task = tasks.get(id)!;
		guard(task, "cleanup");
		if (task.worktree !== "made") throw new Refusal(noWorktree(task));
		const { checkout, branch } = task as Required<Task>;
		const release = lockCleanup(dir, runner, tasks, task);
		try {
			const gone =
				cleanupMissing(task, checkout) &&
				!cleanupWorktrees(runner, repo).some((entry) => entry[0] === `worktree ${checkout}`);
			if (!gone)
				removeWorktree(
					runner,
					repo,
					checkout,
					removableCheckout(runner, checkout, branch, attachedCheckouts.has(checkout)).at,
				);
		} finally {
			release();
		}
		return { type: "cleanup", task: id };
	}).get(id)!;
	const moved = task.state === "ASKED(user)" ? "; the task is now ASKED(user)" : "";
	return `task ${id}: worktree ${task.checkout} is removed, and branch ${task.branch} is kept${moved}`;
}

function pruneStreams(dir: string, id: string): { files: number; bytes: number } {
	const task = join(dir, "tasks", id);
	const runs = join(task, "runs");
	const pruned = { files: 0, bytes: 0 };
	const realDir = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
	if (!realDir(task) || !realDir(runs)) return pruned;
	for (const run of readdirSync(runs, { withFileTypes: true })) {
		if (!run.isDirectory()) continue;
		const stream = join(runs, run.name, "stream.jsonl");
		const stat = lstatSync(stream, { throwIfNoEntry: false });
		if (!stat?.isFile()) continue;
		rmSync(stream, { force: true });
		pruned.files++;
		pruned.bytes += stat.size;
	}
	return pruned;
}

export function gcStreams(dir: string, runner: Runner, by: Repoctl, repo?: string): string {
	const tasks = [...commitEvent(dir, runner, by, () => undefined).values()].filter(finished);
	const total = { files: 0, bytes: 0 };
	for (const task of tasks) {
		const { files, bytes } = pruneStreams(dir, task.id);
		total.files += files;
		total.bytes += bytes;
	}
	const pruned = repo === undefined ? { failed: "no git checkout" } : pruneOrigin(runner, repo);
	const pruneLine =
		"failed" in pruned
			? `could not prune stale origin refs: ${pruned.failed}`
			: pruned.refs.length === 0
				? "pruned no stale origin refs"
				: `pruned ${pruned.refs.length} stale origin ${pruned.refs.length === 1 ? "ref" : "refs"}: ${pruned.refs.join(", ")}`;
	return `gc: removed ${total.files} stream.jsonl ${total.files === 1 ? "file" : "files"}, reclaiming ${total.bytes} bytes, from ${tasks.length} finished ${tasks.length === 1 ? "task" : "tasks"}, ${pruneLine}`;
}

export function automaticCleanup(
	dir: string,
	runner: Runner,
	repo: string,
	by: Repoctl,
	snapshot: Task,
	pr?: PullRequest | null,
): { task: Task; cleanupLine?: string; worktreeGone?: boolean } {
	const { id, checkout, branch, base, gated } = snapshot;
	if (!checkout || !branch || !ownWorktree(snapshot.landing) || snapshot.worktree !== "made")
		return { task: snapshot, cleanupLine: undefined };
	if (snapshot.noAdapter && FINISHED.includes(snapshot.state))
		return {
			task: snapshot,
			cleanupLine: `kept: remote ${REMOTE} has no forge adapter, so cleanup is the user's command`,
		};
	let worktreeGone = false;
	const refuse = (reason: string, uncertain = false) => ({
		task: snapshot,
		cleanupLine: `${uncertain ? "outcome unknown" : worktreeGone ? "worktree removed; local branch was kept" : "kept"}: ${reason}`,
		worktreeGone,
	});
	if (snapshot.state !== "MERGED" && snapshot.state !== "DROPPED") return { task: snapshot, cleanupLine: undefined };
	if (snapshot.state === "MERGED") {
		if (snapshot.handMerge) return refuse("a merge recorded by hand is left to the user's cleanup");
		if (!pr) return refuse("merged PR cannot be read");
		if (pr.state !== "MERGED" || !matchingMergePr(snapshot, pr) || pr.mergeCommit !== snapshot.mergeCommit)
			return refuse("forge does not confirm the recorded merge");
	}
	if (checkout === repo) return refuse("the task checkout is the main checkout");
	const expected = snapshot.state === "MERGED" ? gated?.head : base;
	if (!expected || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expected))
		return refuse("expected branch tip cannot be read");
	const ref = `refs/heads/${branch}`;
	const tipMismatch =
		snapshot.state === "DROPPED"
			? "dropped branch tip differs from its base"
			: "local branch tip differs from the merged PR head";
	const update = (finish: boolean) =>
		commitEvent(dir, runner, by, (tasks, _lease, attachedCheckouts) => {
			const task = tasks.get(id)!;
			if (
				task.state !== snapshot.state ||
				task.run !== snapshot.run ||
				task.worktree !== "made" ||
				task.checkout !== checkout ||
				task.branch !== branch ||
				task.base !== base ||
				task.mergeCommit !== snapshot.mergeCommit ||
				task.gated?.head !== gated?.head ||
				task.gated?.pr !== gated?.pr
			)
				return undefined;
			const release = lockCleanup(dir, runner, tasks, task);
			try {
				const [main, ...linked] = cleanupWorktrees(runner, repo);
				if (main[0] === `worktree ${checkout}`) throw new Refusal("the task checkout is the main checkout");
				const registered = linked.find((entry) => entry[0] === `worktree ${checkout}`);
				const missing = cleanupMissing(task, checkout);
				worktreeGone = missing && !registered;
				if (!worktreeGone && !registered?.includes(`branch ${ref}`))
					throw new Refusal("the task worktree is not registered on its branch");
				const tip = cleanupTip(runner, repo, ref);
				if (tip === undefined && !worktreeGone) throw new Refusal("local branch tip cannot be read");
				if (tip !== undefined && tip !== expected) throw new Refusal(tipMismatch);
				const ignoredCheck = attachedCheckouts.has(checkout);
				const before = missing ? undefined : removableCheckout(runner, checkout, branch, ignoredCheck).at;
				if (before && before.commit !== expected) throw new Refusal(tipMismatch);
				if (tip !== undefined && task.state === "DROPPED") {
					const shared = runner.exec(
						"git",
						[
							"for-each-ref",
							"--format=%(refname)%00%(symref)",
							`--contains=${expected}`,
							"refs/heads",
							"refs/tags",
							"refs/remotes",
						],
						{ cwd: repo },
					);
					const retained = shared.stdout.split("\n").some((entry) => {
						const [name, symref] = entry.split("\0");
						return name && name !== ref && symref === "";
					});
					if (shared.code !== 0 || shared.stderr.trim() || !retained)
						throw new Refusal("dropped branch base is not known to be reachable from another ref");
				}
				if (!finish) return task.autoCleanup === "started" ? undefined : { type: "auto-cleanup-started", task: id };
				if (task.autoCleanup !== "started") return undefined;
				if (!worktreeGone) {
					removeWorktree(runner, repo, checkout, before);
					worktreeGone = true;
				}
				rmSync(join(dir, "tasks", id, "scratch"), { recursive: true, force: true });
				if (tip !== undefined) {
					if (cleanupWorktrees(runner, repo).some((entry) => entry.includes(`branch ${ref}`)))
						throw new Refusal("the branch is checked out in another worktree");
					const deleted = runner.exec("git", ["update-ref", "--no-deref", "-d", ref, expected], { cwd: repo });
					if (deleted.code !== 0) throw new Refusal(stderrEnd(deleted));
				}
				return { type: "auto-cleaned", task: id };
			} finally {
				release();
			}
		}).get(id)!;
	try {
		const pending = snapshot.autoCleanup === "started" ? snapshot : update(false);
		if (pending.autoCleanup !== "started") return { task: pending, cleanupLine: undefined };
		const cleaned = update(true);
		if (cleaned.autoCleanup === "done") {
			pruneStreams(dir, id);
			if (snapshot.state === "MERGED") pruneOrigin(runner, repo);
		}
		return { task: cleaned, cleanupLine: undefined };
	} catch (error) {
		if (error instanceof UncertainRemoval) return refuse(error.message, true);
		if (!(error instanceof Refusal)) throw error;
		return refuse(error.message);
	}
}
