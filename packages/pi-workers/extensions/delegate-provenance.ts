export type StopCause =
	| "wrap-up-limit"
	| "hard-timeout"
	| "hard-cost-limit"
	| "provider-retry-classified"
	| "guard-denial"
	| "worker-fence-denial"
	| "tool-failure"
	| "cancelled"
	| "session-ended";

export type StopResource =
	| "tool-time"
	| "hard-time"
	| "tool-cost"
	| "hard-cost"
	| "tool-calls"
	| "provider"
	| "guard"
	| "tool"
	| "cancellation";

export type EffectState = "not-started" | "denied" | "completed" | "partial" | "unknown";
export type StopOwner = "delegate-parent" | "delegate-worker" | "guard" | "pi-runtime";

export interface StopFact {
	owner: StopOwner;
	jobId: string;
	attempt: number;
	toolCallId?: string;
	cause: StopCause;
	resource: StopResource;
	effect: EffectState;
}

export interface ToolEffectFact {
	owner: "pi-runtime";
	jobId: string;
	attempt: number;
	toolCallId: string;
	toolName: string;
	effect: EffectState;
	replaySafe: boolean;
	partialResultObserved?: true;
}

export interface ProviderRetryFact {
	owner: "pi-runtime";
	jobId: string;
	attempt: number;
	provider: string;
	model: string;
	api: string;
	sourceEvent: "auto_retry_start";
	retry: number;
}

export interface AttemptProvenance {
	jobId: string;
	attempt: number;
	complete: boolean;
	stopFacts: StopFact[];
	toolEffects: ToolEffectFact[];
	providerRetry?: ProviderRetryFact;
}

export const TOOL_PROVENANCE_DETAIL_KEY = "__mePiDelegateProvenance";

export function isStopFact(value: unknown): value is StopFact {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const fact = value as Record<string, unknown>;
	return (
		["delegate-parent", "delegate-worker", "guard", "pi-runtime"].includes(String(fact.owner)) &&
		typeof fact.jobId === "string" &&
		Number.isSafeInteger(fact.attempt) &&
		(fact.attempt as number) > 0 &&
		(fact.toolCallId === undefined || typeof fact.toolCallId === "string") &&
		[
			"wrap-up-limit",
			"hard-timeout",
			"hard-cost-limit",
			"provider-retry-classified",
			"guard-denial",
			"worker-fence-denial",
			"tool-failure",
			"cancelled",
			"session-ended",
		].includes(String(fact.cause)) &&
		[
			"tool-time",
			"hard-time",
			"tool-cost",
			"hard-cost",
			"tool-calls",
			"provider",
			"guard",
			"tool",
			"cancellation",
		].includes(String(fact.resource)) &&
		["not-started", "denied", "completed", "partial", "unknown"].includes(String(fact.effect))
	);
}

export function isProviderRetryFact(value: unknown): value is ProviderRetryFact {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const fact = value as Record<string, unknown>;
	return (
		fact.owner === "pi-runtime" &&
		typeof fact.jobId === "string" &&
		Number.isSafeInteger(fact.attempt) &&
		(fact.attempt as number) > 0 &&
		typeof fact.provider === "string" &&
		typeof fact.model === "string" &&
		typeof fact.api === "string" &&
		fact.sourceEvent === "auto_retry_start" &&
		Number.isSafeInteger(fact.retry) &&
		(fact.retry as number) > 0
	);
}

export type FailureClass = "infra" | "account" | "model-access" | "model/task";

export function retryCannotHelp(failureClass: FailureClass | undefined): boolean {
	return failureClass === "account" || failureClass === "model-access";
}

export function failureClassLine(r: { failureClass?: FailureClass; infraRetries?: string[] }): string {
	const retries = r.infraRetries?.length ?? 0;
	const retried = retries ? `; retried ${retries}× on the same model` : "";
	if (r.failureClass === "infra") return `\nFailure class: infra (provider or network, not the task)${retried}.`;
	if (r.failureClass === "account")
		return `\nFailure class: account (quota, key, or billing limit)${retried}; BLOCKER: retrying cannot help.`;
	if (r.failureClass === "model-access")
		return `\nFailure class: model-access (model access or catalog: workspace permission, model not found, or unusable model ref)${retried}; BLOCKER: retrying cannot help.`;
	return retries ? `\nFailure class: model/task${retried} after provider or network failures.` : "";
}

export type EventRecord = Record<string, any>;

export function eventRecord(value: unknown): EventRecord | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as EventRecord) : undefined;
}

export function eventField(record: EventRecord | undefined, key: string): { present: boolean; value?: unknown } {
	if (!record || !Object.hasOwn(record, key)) return { present: false };
	return { present: true, value: record[key] };
}

export function bashStatuses(resultValue: unknown): { exitCode?: number; diagnostics: string[] } {
	const result = eventRecord(resultValue);
	const structured = eventRecord(result?.structuredContent);
	const details = eventRecord(result?.details);
	const fields = [
		["structuredContent.exit_code", eventField(structured, "exit_code")],
		["structuredContent.exitCode", eventField(structured, "exitCode")],
		["details.exit_code", eventField(details, "exit_code")],
		["details.exitCode", eventField(details, "exitCode")],
		["exit_code", eventField(result, "exit_code")],
		["exitCode", eventField(result, "exitCode")],
	] as const;
	const canonical = fields[0][1].value;
	const valid =
		fields[0][1].present &&
		Number.isSafeInteger(canonical) &&
		fields
			.slice(1)
			.every(([, field]) => !field.present || (Number.isSafeInteger(field.value) && field.value === canonical));
	return {
		...(valid ? { exitCode: canonical as number } : {}),
		diagnostics: fields
			.filter(([, field]) => field.present)
			.map(([name, field]) => {
				const value = field.value;
				if (typeof value === "number") return `${name}=${value}`;
				if (typeof value === "string")
					return `${name}=string:${value.length <= 3 && /^\d+$/.test(value) ? value : "[REDACTED]"}`;
				if (typeof value === "boolean" || value === null) return `${name}=${String(value)}`;
				return `${name}=${typeof value}`;
			}),
	};
}

export function bashExitCode(resultValue: unknown): number | undefined {
	return bashStatuses(resultValue).exitCode;
}

export function toolResultText(result: EventRecord | undefined): string | undefined {
	if (!Array.isArray(result?.content)) return undefined;
	const text = result.content.flatMap((part: unknown) => {
		const item = eventRecord(part);
		return item?.type === "text" && typeof item.text === "string" ? [item.text] : [];
	});
	return text.length ? text.join("\n") : undefined;
}

export const READ_ONLY_TOOLS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"Skill",
	"web_search",
	"fetch_content",
	"get_search_content",
]);

const EDIT_REJECTED_BEFORE_WRITE =
	/^(?:Could not find (?:the exact text|edits\[\d+\]) in |Found \d+ occurrences of |(?:edits\[\d+\]\.)?oldText must not be empty in |No changes made to |edits\[\d+\] and edits\[\d+\] overlap in |Could not edit file: |Edit tool input is invalid\.)/;

export function failedWithoutEffect(toolName: string, result: unknown): boolean {
	if (READ_ONLY_TOOLS.has(toolName)) return true;
	return toolName === "edit" && EDIT_REJECTED_BEFORE_WRITE.test(toolResultText(eventRecord(result)) ?? "");
}
