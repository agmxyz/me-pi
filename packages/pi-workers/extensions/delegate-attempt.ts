import {
	type AttemptProvenance,
	bashExitCode,
	type EventRecord,
	eventRecord,
	type FailureClass,
	failedWithoutEffect,
	isProviderRetryFact,
	isStopFact,
	type ProviderRetryFact,
	READ_ONLY_TOOLS,
	type StopFact,
	type StopResource,
	TOOL_PROVENANCE_DETAIL_KEY,
	type ToolEffectFact,
} from "./delegate-provenance.ts";
import { costOf, type Job } from "./delegate-worker.ts";

export const MAX_TOOL_HISTORY = 8;
const PROGRESS_COALESCE_MS = 40;
const WORKER_TOOL_LABELS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"Skill",
	"web_search",
	"fetch_content",
	"get_search_content",
	"write",
	"edit",
	"bash",
]);

export interface RunResult {
	requested: { model?: string; thinking: string };
	web: boolean;
	sessionId?: string;
	outDir?: string;
	files?: string[];
	model?: string;
	output: string;
	failure?: string;
	failureClass?: FailureClass;
	infraRetries?: string[];
	provenance?: AttemptProvenance[];
	toolCallCount?: number;
	turns: number;
	usage: Record<string, any>;
	tools: string[];
	stderr: string;
	ms: number;
}

const MODEL_ACCESS =
	/\bpermission_error\b|\bmodel access (?:is |has been )?(?:disabled|denied|forbidden|not enabled|not allowed)\b|\b(?:not (?:authorized|permitted|allowed) to|no access to)\b[^\n]{0,60}\bmodel\b|\b(?:unknown|invalid|no such|missing|unusable|unavailable)\s+(?:model|catalog)\b(?!\s+parameter\b)|\bmodel\s+(?:ref|reference|id|name)\b[^\n]{0,60}\b(?:invalid|unknown|unusable|unavailable|missing|unrecognized|not found|does not exist)\b|\bmodel\b[^\n]{0,80}\b(?:not found|does not exist|doesn't exist|is disabled|has been disabled|disabled for|unusable|not usable|not supported|unsupported|removed|retired)\b|\bmodel\b[^\n]{0,80}\b(?:is |has been )?(?:unavailable|not available)\b|\bmodel\b[^\n]{0,80}\bnot (?:in|part of) (?:the )?catalog\b/i;
const TRANSIENT_MODEL_ACCESS =
	/\b(?:temporarily|transient(?:ly)?|momentarily|intermittently)\b|\boverloaded\b|\brate.?limit\b|\btoo many requests\b|\b(?:unable|cannot|can't|could not|couldn't)\s+(?:to\s+)?(?:connect|reach)\b|\b(?:network|connection|timeout|timed out)\b|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i;
const ACCOUNT_LIMIT =
	/usage limit|quota|insufficient[_ ](?:quota|credits|funds|balance)|billing|out of budget|available balance|key limit|(?:^|HTTP\s*|status(?:\s*code)?\s*:?\s*)40[13]\b|unauthori[sz]ed|invalid api key/i;
const INFRA_FAILURE =
	/(?:^|HTTP\s*|status(?:\s*code)?\s*:?\s*|code\s*:?\s*)(?:408|409|425|429|5\d\d)\b|overloaded|rate.?limit|too many requests|service.?(?:is.?)?(?:temporarily.?)?unavailable|temporarily\s+(?:not\s+)?available|server.?error|internal.?error|upstream|provider.?returned|network|connection|unable to (?:connect|reach)|cannot (?:connect|reach)|could not (?:connect|reach)|fetch failed|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|timed? ?out|timeout|stream ended|ended without|terminated/i;

export function classifyProviderError(message: string | undefined): FailureClass {
	if (!message) return "model/task";
	if (!TRANSIENT_MODEL_ACCESS.test(message) && MODEL_ACCESS.test(message)) return "model-access";
	if (ACCOUNT_LIMIT.test(message)) return "account";
	return INFRA_FAILURE.test(message) ? "infra" : "model/task";
}

export function addUsage(total: Record<string, any>, usage: Record<string, any> | undefined) {
	for (const [key, value] of Object.entries(usage ?? {})) {
		if (typeof value === "number") total[key] = (total[key] ?? 0) + value;
		else if (value && typeof value === "object") {
			total[key] ??= {};
			addUsage(total[key], value);
		}
	}
}

export interface AttemptBudget {
	limitSecs: number;
	hardDeadline: number;
	limitCostUsd: number | null;
	hardCostCapUsd: number | null;
	toolDeadline: number;
	toolCostCapUsd: number | null;
	toolCalls: number | null;
}

const reached = (cost: number, cap: number | null): boolean => cap !== null && cost >= cap;

function toolLabel(name: string): string {
	const label = name
		.replace(/[^A-Za-z0-9_-]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, 32);
	return WORKER_TOOL_LABELS.has(label) ? label : "tool";
}

export interface AttemptLedgerOptions {
	job: Job;
	run: { model?: string; thinking: string };
	outDir: string | undefined;
	budget: AttemptBudget;
	attemptIndex: number;
	onProgress: (r: RunResult) => void;
}

export interface AttemptLedger {
	readonly result: RunResult;
	readonly provenance: AttemptProvenance;
	attach(kill: (() => void) | undefined): void;
	record(event: any): void;
	malformed(): void;
	stderr(chunk: string): void;
	killFailure(failure: string): void;
	parentFact(cause: StopFact["cause"], resource: StopResource, effect?: StopFact["effect"]): StopFact;
	stop(reason: string, fact?: StopFact): void;
	close(): void;
	settle(code: number | null, problem?: string): RunResult;
}

export function createAttemptLedger({
	job,
	run,
	outDir,
	budget,
	attemptIndex,
	onProgress,
}: AttemptLedgerOptions): AttemptLedger {
	const { web } = job;
	const provenance: AttemptProvenance = {
		jobId: job.jobId,
		attempt: attemptIndex,
		complete: true,
		stopFacts: [],
		toolEffects: [],
	};
	const result: RunResult = {
		requested: run,
		web,
		outDir,
		output: "",
		provenance: [provenance],
		toolCallCount: 0,
		turns: 0,
		usage: {},
		tools: [],
		stderr: "",
		ms: 0,
	};
	let kill: (() => void) | undefined;
	let stopped: string | undefined;
	let providerErrorClass: FailureClass | undefined;
	let finished = false;
	let lastStopReason: string | undefined;
	const activeEffects = new Map<string, ToolEffectFact[]>();
	const seenToolCallIds = new Set<string>();
	let latestAssistantError: { provider: string; model: string; api: string } | undefined;

	let progressTimer: NodeJS.Timeout | undefined;
	let progressPending = false;
	const clearProgressTimer = () => {
		clearTimeout(progressTimer);
		progressTimer = undefined;
	};
	const cancelPendingProgress = () => {
		clearProgressTimer();
		progressPending = false;
	};
	const flushProgress = () => {
		clearProgressTimer();
		if (!progressPending) return;
		progressPending = false;
		onProgress(result);
	};
	const scheduleProgress = () => {
		progressPending = true;
		if (progressTimer) return;
		progressTimer = setTimeout(() => {
			progressTimer = undefined;
			if (!progressPending || finished) return;
			progressPending = false;
			onProgress(result);
		}, PROGRESS_COALESCE_MS);
	};
	const startToolEffect = (event: EventRecord) => {
		result.toolCallCount = (result.toolCallCount ?? 0) + 1;
		const toolCallId = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : "";
		const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
		if (!toolCallId || toolName === "unknown") provenance.complete = false;
		if (toolCallId && seenToolCallIds.has(toolCallId)) {
			provenance.complete = false;
			provenance.stopFacts.push({
				owner: "delegate-parent",
				jobId: job.jobId,
				attempt: attemptIndex,
				toolCallId,
				cause: "tool-failure",
				resource: "tool",
				effect: "unknown",
			});
		}
		if (toolCallId) seenToolCallIds.add(toolCallId);
		const fact: ToolEffectFact = {
			owner: "pi-runtime",
			jobId: job.jobId,
			attempt: attemptIndex,
			toolCallId: toolCallId || "(missing)",
			toolName,
			effect: "unknown",
			replaySafe: false,
		};
		provenance.toolEffects.push(fact);
		if (!toolCallId) return;
		const callsForId = activeEffects.get(toolCallId) ?? [];
		if (callsForId.length) provenance.complete = false;
		callsForId.push(fact);
		activeEffects.set(toolCallId, callsForId);
	};
	const observeToolEffectUpdate = (event: EventRecord) => {
		const toolCallId = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : "";
		const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
		const calls = toolCallId ? activeEffects.get(toolCallId) : undefined;
		if (
			!calls ||
			calls.length !== 1 ||
			calls[0].toolName !== toolName ||
			!Object.hasOwn(event, "partialResult") ||
			!eventRecord(event.partialResult)
		) {
			provenance.complete = false;
			return;
		}
		calls[0].partialResultObserved = true;
	};
	const endToolEffect = (event: EventRecord) => {
		const toolCallId = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : "";
		const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
		const callsForId = toolCallId ? activeEffects.get(toolCallId) : undefined;
		const fact = callsForId?.shift();
		if (callsForId?.length === 0 && toolCallId) activeEffects.delete(toolCallId);
		if (!toolCallId || !fact) provenance.complete = false;
		if (fact && fact.toolName !== toolName) provenance.complete = false;
		const resultRecord = eventRecord(event.result);
		const details = eventRecord(resultRecord?.details);
		const hasMarker = Boolean(details && Object.hasOwn(details, TOOL_PROVENANCE_DETAIL_KEY));
		const marker = details?.[TOOL_PROVENANCE_DETAIL_KEY];
		const ownerFacts: StopFact[] = [];
		if (hasMarker) {
			if (!Array.isArray(marker)) provenance.complete = false;
			else {
				for (const value of marker) {
					if (
						!isStopFact(value) ||
						value.jobId !== job.jobId ||
						value.attempt !== attemptIndex ||
						value.toolCallId !== toolCallId ||
						(value.owner !== "guard" && value.owner !== "delegate-worker")
					) {
						provenance.complete = false;
						continue;
					}
					ownerFacts.push(value);
					provenance.stopFacts.push(value);
				}
			}
		}
		if (!fact) {
			provenance.toolEffects.push({
				owner: "pi-runtime",
				jobId: job.jobId,
				attempt: attemptIndex,
				toolCallId: toolCallId || "(missing)",
				toolName,
				effect: "unknown",
				replaySafe: false,
			});
		}
		if (event.isError === true) {
			const denied = ownerFacts.length > 0 && ownerFacts.every((stopFact) => stopFact.effect === "denied");
			const exitCode = bashExitCode(event.result);
			const completedBashFailure =
				!stopped &&
				!ownerFacts.length &&
				fact?.toolName === "bash" &&
				fact.toolCallId === toolCallId &&
				toolName === "bash" &&
				Number.isInteger(exitCode) &&
				(exitCode as number) >= 1 &&
				(exitCode as number) <= 127 &&
				!provenance.stopFacts.some((stopFact) => stopFact.toolCallId === toolCallId);
			const noEffect =
				!denied &&
				!completedBashFailure &&
				!stopped &&
				!ownerFacts.length &&
				fact?.toolCallId === toolCallId &&
				fact.toolName === toolName &&
				failedWithoutEffect(toolName, event.result);
			if (fact) {
				fact.effect = denied
					? "denied"
					: completedBashFailure
						? "completed"
						: noEffect
							? READ_ONLY_TOOLS.has(toolName)
								? "completed"
								: "not-started"
							: "unknown";
				fact.replaySafe = noEffect && READ_ONLY_TOOLS.has(toolName);
			}
			if (!denied && !noEffect)
				provenance.stopFacts.push({
					owner: "delegate-parent",
					jobId: job.jobId,
					attempt: attemptIndex,
					...(toolCallId && { toolCallId }),
					cause: "tool-failure",
					resource: "tool",
					effect: completedBashFailure ? "completed" : "unknown",
				});
		} else if (event.isError === false && fact && !ownerFacts.length && fact.toolName === toolName) {
			if (fact.toolName === "bash" && bashExitCode(event.result) !== 0) {
				provenance.complete = false;
				fact.effect = "unknown";
				if (bashExitCode(event.result) !== undefined)
					provenance.stopFacts.push({
						owner: "delegate-parent",
						jobId: job.jobId,
						attempt: attemptIndex,
						toolCallId,
						cause: "tool-failure",
						resource: "tool",
						effect: "unknown",
					});
			} else {
				fact.effect = "completed";
				fact.replaySafe = READ_ONLY_TOOLS.has(fact.toolName);
			}
		} else {
			provenance.complete = false;
			if (fact) fact.effect = "unknown";
		}
	};
	const flushUnknownToolEffects = () => {
		if (activeEffects.size) provenance.complete = false;
		for (const callsForId of activeEffects.values())
			for (const fact of callsForId) {
				fact.effect = "unknown";
				fact.replaySafe = false;
			}
		activeEffects.clear();
	};
	const parentFact = (
		cause: StopFact["cause"],
		resource: StopResource,
		effect: StopFact["effect"] = "unknown",
	): StopFact => ({
		owner: "delegate-parent",
		jobId: job.jobId,
		attempt: attemptIndex,
		cause,
		resource,
		effect,
	});
	const retainParentFact = (cause: StopFact["cause"], resource: StopResource) => {
		if (
			!provenance.stopFacts.some(
				(fact) => fact.owner === "delegate-parent" && fact.cause === cause && fact.resource === resource,
			)
		)
			provenance.stopFacts.push(parentFact(cause, resource));
	};

	const processEvent = (event: any) => {
		if (event.type === "tool_execution_start") startToolEffect(event);
		if (event.type === "tool_execution_update") observeToolEffectUpdate(event);
		if (event.type === "tool_execution_end") endToolEffect(event);
		if (event.type === "tool_execution_start") {
			if (typeof event.toolName === "string") {
				result.tools.push(toolLabel(event.toolName));
				if (result.tools.length > MAX_TOOL_HISTORY) result.tools.shift();
				scheduleProgress();
			}
		}
		if (event.type === "auto_retry_start") {
			const failed = latestAssistantError;
			latestAssistantError = undefined;
			const retry = event.attempt;
			if (
				!failed ||
				run.model !== `${failed.provider}/${failed.model}` ||
				!Number.isSafeInteger(retry) ||
				retry < 1
			) {
				provenance.complete = false;
				return;
			}
			const providerRetry: ProviderRetryFact = {
				owner: "pi-runtime",
				jobId: job.jobId,
				attempt: attemptIndex,
				provider: failed.provider,
				model: failed.model,
				api: failed.api,
				sourceEvent: "auto_retry_start",
				retry,
			};
			if (!isProviderRetryFact(providerRetry)) {
				provenance.complete = false;
				return;
			}
			provenance.providerRetry = providerRetry;
			provenance.stopFacts.push({
				owner: "pi-runtime",
				jobId: job.jobId,
				attempt: attemptIndex,
				cause: "provider-retry-classified",
				resource: "provider",
				effect: "unknown",
			});
			const now = Date.now();
			if (now >= budget.hardDeadline) retainParentFact("hard-timeout", "hard-time");
			if (now >= budget.toolDeadline) retainParentFact("wrap-up-limit", "tool-time");
			const spentCost = costOf(result.usage);
			if (reached(spentCost, budget.hardCostCapUsd)) retainParentFact("hard-cost-limit", "hard-cost");
			if (reached(spentCost, budget.toolCostCapUsd)) retainParentFact("wrap-up-limit", "tool-cost");
			if (job.role === "scout" && budget.toolCalls !== null && (result.toolCallCount ?? 0) >= budget.toolCalls)
				retainParentFact("wrap-up-limit", "tool-calls");
			return;
		}
		if (event.type !== "message_end" || event.message?.role !== "assistant") return;
		const msg = event.message;
		result.turns++;
		addUsage(result.usage, msg.usage);
		if (typeof msg.model === "string") result.model = msg.model;
		const text = (Array.isArray(msg.content) ? msg.content : []).filter((p: any) => p?.type === "text");
		if (text.length) result.output = text.map((p: any) => p.text).join("\n");
		lastStopReason = msg.stopReason;
		latestAssistantError =
			msg.stopReason === "error" &&
			typeof msg.provider === "string" &&
			typeof msg.model === "string" &&
			typeof msg.api === "string"
				? { provider: msg.provider, model: msg.model, api: msg.api }
				: undefined;
		providerErrorClass = msg.stopReason === "error" ? classifyProviderError(msg.errorMessage) : undefined;
		const bad = ["error", "aborted", "length"].includes(msg.stopReason);
		result.failure = bad ? msg.errorMessage || `model stopped: ${msg.stopReason}` : undefined;
		if (msg.stopReason !== "stop") {
			const currentCost = costOf(result.usage);
			if (reached(currentCost, budget.toolCostCapUsd)) retainParentFact("wrap-up-limit", "tool-cost");
			if (reached(currentCost, budget.hardCostCapUsd)) {
				retainParentFact("hard-cost-limit", "hard-cost");
				stop(`cost cap $${budget.limitCostUsd} reached`);
			}
		}
		cancelPendingProgress();
		onProgress(result);
	};

	const stop = (reason: string, fact?: StopFact) => {
		if (finished || stopped) return;
		stopped = reason;
		if (fact) provenance.stopFacts.push(fact);
		kill?.();
	};
	const close = () => {
		if (finished) return;
		flushUnknownToolEffects();
		flushProgress();
		finished = true;
		clearProgressTimer();
	};
	const settle = (code: number | null, problem?: string): RunResult => {
		const lastStderr = result.stderr.trim().split("\n").at(-1)?.slice(0, 300);
		const answered = lastStopReason === "stop" && !result.failure && Boolean(result.output.trim());
		if (problem) provenance.complete = false;
		if (answered) {
			const after = [problem, stopped && `stopped: ${stopped}`, code !== 0 && `exit ${code}`].filter(Boolean);
			if (after.length) result.stderr += `\ndelegate: after the final answer: ${after.join("; ")}`;
		} else if (problem) result.failure = problem;
		else if (stopped)
			result.failure = result.failure ? `${result.failure}; stopped: ${stopped}` : `stopped: ${stopped}`;
		else if (code !== 0) result.failure = `exit ${code}: ${result.failure ?? (lastStderr || "no error message")}`;
		else if (!result.failure)
			result.failure = result.output.trim() ? "worker ended without a final answer" : "worker produced no answer";
		if (result.failure) result.failureClass = (!stopped && !problem && providerErrorClass) || "model/task";
		return result;
	};
	return {
		result,
		provenance,
		attach: (killWorker) => {
			kill = killWorker;
		},
		record: (event) => processEvent(event),
		malformed: () => {
			provenance.complete = false;
		},
		stderr: (chunk) => {
			result.stderr = (result.stderr + chunk).slice(-4096);
		},
		killFailure: (failure) => {
			result.stderr += `\ndelegate: ${failure}`;
		},
		parentFact,
		stop,
		close,
		settle,
	};
}

export function infraRetryable(r: RunResult, hardCostCapUsd: number | null = null): boolean {
	const last = r.provenance?.at(-1);
	return (
		(hardCostCapUsd === null || costOf(r.usage) < hardCostCapUsd) &&
		r.failureClass === "infra" &&
		last !== undefined &&
		last.complete &&
		last.stopFacts.every((fact) => fact.cause === "provider-retry-classified") &&
		last.toolEffects.every((fact) => fact.effect === "completed" && fact.replaySafe)
	);
}

export function stopBeforeRetry(r: RunResult, cause: "cancelled" | "session-ended"): RunResult {
	const last = r.provenance?.at(-1);
	last?.stopFacts.push({
		owner: "delegate-parent",
		jobId: last.jobId,
		attempt: last.attempt,
		cause,
		resource: "cancellation",
		effect: "not-started",
	});
	const reason = cause === "cancelled" ? "cancelled" : "session ended";
	return { ...r, failure: `${r.failure}; stopped: ${reason} before the retry`, failureClass: "model/task" };
}

export function mergeAttempts(previous: RunResult, next: RunResult): RunResult {
	const usage = {};
	addUsage(usage, previous.usage);
	addUsage(usage, next.usage);
	return {
		...next,
		infraRetries: [...(previous.infraRetries ?? []), previous.failure ?? "infra failure"],
		provenance: [...(previous.provenance ?? []), ...(next.provenance ?? [])],
		toolCallCount: (previous.toolCallCount ?? 0) + (next.toolCallCount ?? 0),
		turns: previous.turns + next.turns,
		usage,
		tools: [...previous.tools, ...next.tools].slice(-MAX_TOOL_HISTORY),
		ms: previous.ms + next.ms,
	};
}
