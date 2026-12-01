import { TOOL_PROVENANCE_DETAIL_KEY } from "../../packages/pi-workers/extensions/delegate-provenance.ts";

type ReplyOptions = { cost?: number; stopReason?: string; errorMessage?: string };

export const usage = (cost: number) => ({
	input: 10,
	output: 5,
	totalTokens: 15,
	cost: { input: cost / 2, output: cost / 2, total: cost },
});

export const reply = (
	modelRef: string,
	text: string,
	{ cost = 0.002, stopReason = "stop", errorMessage }: ReplyOptions = {},
) => {
	const slash = modelRef.indexOf("/");
	return {
		type: "message_end",
		message: {
			role: "assistant",
			provider: slash > 0 ? modelRef.slice(0, slash) : "",
			model: slash > 0 ? modelRef.slice(slash + 1) : modelRef,
			api: "fake-api",
			usage: usage(cost),
			stopReason,
			errorMessage,
			content: [{ type: "text", text }],
		},
	};
};

export const toolStart = (toolCallId: string, toolName: string, args: Record<string, unknown> = {}) => ({
	type: "tool_execution_start",
	toolCallId,
	toolName,
	args,
});

export const toolEnd = (toolCallId: string, toolName: string, isError: boolean, result: Record<string, unknown>) => ({
	type: "tool_execution_end",
	toolCallId,
	toolName,
	isError,
	result,
});

export const textResult = (text: string) => ({ content: [{ type: "text", text }] });

export const autoRetryStart = (errorMessage?: string) => ({
	type: "auto_retry_start",
	attempt: 1,
	maxAttempts: 3,
	delayMs: 1,
	errorMessage,
});

export const providerRetry = (modelRef: string, errorMessage: string, { cost }: { cost?: number } = {}) => [
	reply(modelRef, "", { cost, stopReason: "error", errorMessage }),
	autoRetryStart(errorMessage),
];

export const malformedRetry = (modelRef: string) => [
	reply(modelRef, "", { stopReason: "error", errorMessage: "temporary provider failure" }),
	{ type: "auto_retry_start", attempt: 0, maxAttempts: 3 },
];

export const safeRead = () => [
	toolStart("safe-read", "read", { path: "README.md" }),
	toolEnd("safe-read", "read", false, textResult("read completed")),
];

export const unfinishedCall = () => [toolStart("unfinished", "bash", { command: "printf maybe-effect" })];

export const guardDenialFact = (jobId: string, attempt: number) => ({
	owner: "guard",
	jobId,
	attempt,
	toolCallId: "blocked-call",
	cause: "guard-denial",
	resource: "guard",
	effect: "denied",
});

export const guardDenial = (facts: unknown[]) => [
	toolStart("blocked-call", "bash", { command: "git push origin main" }),
	toolEnd("blocked-call", "bash", true, {
		...textResult("Blocked by guard"),
		details: { [TOOL_PROVENANCE_DETAIL_KEY]: facts },
	}),
];
