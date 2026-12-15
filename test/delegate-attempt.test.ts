import "./helpers/test-home.ts";
import assert from "node:assert/strict";
import test from "node:test";
import * as pi from "./helpers/pi-events.ts";

const { createAttemptLedger, infraRetryable, mergeAttempts } = await import(
	"../packages/pi-workers/extensions/delegate-attempt.ts"
);

const MODEL = "anthropic/claude-test";
const FAR = Date.now() + 3_600_000;
const BUDGET = {
	limitSecs: 300,
	hardDeadline: FAR,
	limitCostUsd: 5,
	hardCostCapUsd: 5,
	toolDeadline: FAR,
	toolCostCapUsd: 4,
	toolCalls: null,
};

const reply = (value: string, options?: Parameters<typeof pi.reply>[2]) => pi.reply(MODEL, value, options);

function ledgerFor(
	records: unknown[],
	{
		role = "general",
		budget = BUDGET,
		model = MODEL,
		exit = 0 as number | null,
	}: { role?: string; budget?: typeof BUDGET; model?: string; exit?: number | null } = {},
) {
	const job: any = { role, web: false, output: false, jobId: "job-1" };
	const progress: unknown[] = [];
	const kills: string[] = [];
	const ledger = createAttemptLedger({
		job,
		run: { model, thinking: "low" },
		outDir: undefined,
		budget,
		attemptIndex: 1,
		onProgress: (r) => progress.push(r),
	});
	ledger.attach(() => kills.push("kill"));
	for (const record of records) ledger.record(record);
	ledger.close();
	const result = ledger.settle(exit);
	return { result, provenance: ledger.provenance, kills, progress };
}

test("ledger: a completed read is a replay-safe completed effect and the answer settles", () => {
	const { result, provenance } = ledgerFor([...pi.safeRead(), reply("done")]);
	assert.equal(result.failure, undefined);
	assert.equal(result.output, "done");
	assert.equal(result.toolCallCount, 1);
	assert.deepEqual(result.tools, ["read"]);
	assert.equal(provenance.complete, true);
	assert.deepEqual(
		provenance.toolEffects.map((f) => [f.toolCallId, f.effect, f.replaySafe]),
		[["safe-read", "completed", true]],
	);
	assert.deepEqual(provenance.stopFacts, []);
});

test("ledger: an edit rejected before writing is not-started", () => {
	const { provenance } = ledgerFor([
		pi.toolStart("edit-mismatch", "edit", { path: "a.ts" }),
		pi.toolEnd("edit-mismatch", "edit", true, pi.textResult("Could not find the exact text in a.ts")),
		reply("done"),
	]);
	assert.deepEqual(
		provenance.toolEffects.map((f) => [f.effect, f.replaySafe]),
		[["not-started", false]],
	);
	assert.deepEqual(provenance.stopFacts, []);
});

test("ledger: bash exit codes decide the effect; contradictory aliases leave it unknown", () => {
	const { provenance } = ledgerFor([
		pi.toolStart("exit-1", "bash", { command: "false" }),
		pi.toolEnd("exit-1", "bash", true, { ...pi.textResult("failed"), structuredContent: { exit_code: 1 } }),
		pi.toolStart("exit-0", "bash", { command: "true" }),
		pi.toolEnd("exit-0", "bash", false, {
			...pi.textResult("ok"),
			structuredContent: { exit_code: 0 },
			details: { exitCode: 0 },
		}),
		pi.toolStart("alias-mismatch", "bash", { command: "true" }),
		pi.toolEnd("alias-mismatch", "bash", false, {
			...pi.textResult("ok"),
			structuredContent: { exit_code: 0 },
			exitCode: 2,
		}),
		reply("done"),
	]);
	assert.deepEqual(
		provenance.toolEffects.map((f) => [f.toolCallId, f.effect]),
		[
			["exit-1", "completed"],
			["exit-0", "completed"],
			["alias-mismatch", "unknown"],
		],
	);
	assert.equal(provenance.complete, false);
	assert.deepEqual(
		provenance.stopFacts.map((f) => [f.toolCallId, f.cause, f.effect]),
		[["exit-1", "tool-failure", "completed"]],
	);
});

test("ledger: shell-429 bash failure without a structured exit code records an unknown tool-failure effect", () => {
	const { provenance } = ledgerFor(
		[
			pi.toolStart("shell-429", "bash", { command: "echo 429 rate_limit_error" }),
			pi.toolEnd("shell-429", "bash", true, pi.textResult("429 rate_limit_error: too many requests")),
			reply("", { stopReason: "error", errorMessage: "429 rate_limit_error: too many requests" }),
		],
		{ exit: 1 },
	);
	assert.ok(provenance.stopFacts.some((fact) => fact.cause === "tool-failure"));
	assert.equal(provenance.toolEffects[0].effect, "unknown");
	assert.equal(provenance.toolEffects[0].partialResultObserved, undefined);
});

test("ledger: partial-result-then-retry observes a partial result and keeps the failed effect unknown", () => {
	const toolCallId = "partial-result";
	const { provenance } = ledgerFor(
		[
			pi.toolStart(toolCallId, "bash", { command: "printf before-failure" }),
			{
				type: "tool_execution_update",
				toolCallId,
				toolName: "bash",
				args: { command: "printf before-failure" },
				partialResult: { ...pi.textResult("partial output"), details: {} },
			},
			pi.toolEnd(toolCallId, "bash", true, {
				...pi.textResult("tool failed after partial output"),
				details: {},
			}),
			...pi.providerRetry(MODEL, "temporary provider failure"),
		],
		{ exit: 1 },
	);
	assert.ok(provenance.stopFacts.some((fact) => fact.cause === "tool-failure"));
	assert.equal(provenance.toolEffects[0].effect, "unknown");
	assert.equal(provenance.toolEffects[0].partialResultObserved, true);
	assert.notEqual(provenance.toolEffects[0].effect, "partial");
});

test("ledger: a guard denial marker is retained as a denied owner fact", () => {
	const fact = pi.guardDenialFact("job-1", 1);
	const foreign = pi.guardDenialFact("other-job", 1);
	const { provenance } = ledgerFor([...pi.guardDenial([fact, foreign]), reply("done")]);
	assert.deepEqual(provenance.stopFacts, [fact]);
	assert.equal(provenance.toolEffects[0].effect, "denied");
	assert.equal(provenance.complete, false, "a foreign owner fact marks the ledger incomplete");
});

test("ledger: auto_retry_start correlates with the requested model's provider error", () => {
	const retry = pi.providerRetry(MODEL, "429 rate_limit_error: too many requests");
	const { result, provenance } = ledgerFor(retry, { exit: 1 });
	assert.deepEqual(provenance.providerRetry, {
		owner: "pi-runtime",
		jobId: "job-1",
		attempt: 1,
		provider: "anthropic",
		model: "claude-test",
		api: "fake-api",
		sourceEvent: "auto_retry_start",
		retry: 1,
	});
	assert.deepEqual(
		provenance.stopFacts.map((f) => f.cause),
		["provider-retry-classified"],
	);
	assert.equal(provenance.complete, true);
	assert.equal(result.failureClass, "infra");
	assert.equal(infraRetryable(result), true);

	const mismatch = ledgerFor(retry, { model: "openai/other", exit: 1 });
	assert.equal(mismatch.provenance.providerRetry, undefined);
	assert.equal(mismatch.provenance.complete, false);
	assert.equal(infraRetryable(mismatch.result), false);

	const malformed = ledgerFor(pi.malformedRetry(MODEL), { exit: 1 });
	assert.equal(malformed.provenance.providerRetry, undefined);
	assert.equal(malformed.provenance.complete, false);
});

test("ledger: infra retry eligibility includes the spent-cost cap", () => {
	const { result } = ledgerFor(pi.providerRetry(MODEL, "429 rate_limit_error: too many requests"), { exit: 1 });
	assert.equal(infraRetryable(result, 0.002), false, "spend equal to the cap is ineligible");
	assert.equal(infraRetryable(result, 0.002001), true, "spend below the cap remains eligible");
	assert.equal(infraRetryable(result, null), true, "a disabled cost cap does not limit eligibility");
});

test("ledger: auto_retry_start matches a provider id containing slashes", () => {
	const failure = pi.reply("gateway/v1/model", "", {
		stopReason: "error",
		errorMessage: "429 rate_limit_error: too many requests",
	});
	failure.message.provider = "gateway/v1";
	failure.message.model = "model";
	const { result, provenance } = ledgerFor([failure, { type: "auto_retry_start", attempt: 1, maxAttempts: 3 }], {
		model: "gateway/v1/model",
		exit: 1,
	});
	assert.deepEqual(provenance.providerRetry, {
		owner: "pi-runtime",
		jobId: "job-1",
		attempt: 1,
		provider: "gateway/v1",
		model: "model",
		api: "fake-api",
		sourceEvent: "auto_retry_start",
		retry: 1,
	});
	assert.equal(provenance.complete, true);
	assert.equal(result.failureClass, "infra");
	assert.equal(infraRetryable(result), true);
});

test("ledger: reaching the hard cost cap on a continuing reply stops synchronously", () => {
	const budget = { ...BUDGET, limitCostUsd: 1, hardCostCapUsd: 1, toolCostCapUsd: 0.8 };
	const { result, provenance, kills } = ledgerFor([reply("working", { cost: 1.5, stopReason: "toolUse" })], {
		budget,
		exit: null,
	});
	assert.deepEqual(kills, ["kill"]);
	assert.deepEqual(
		provenance.stopFacts.map((f) => [f.cause, f.resource]),
		[
			["wrap-up-limit", "tool-cost"],
			["hard-cost-limit", "hard-cost"],
		],
	);
	assert.equal(result.failure, "stopped: cost cap $1 reached");
	assert.equal(result.failureClass, "model/task");

	const final = ledgerFor([reply("answer", { cost: 1.5 })], { budget });
	assert.deepEqual(final.kills, [], "a final answer over the cap is kept");
	assert.equal(final.result.failure, undefined);
});

test("ledger: with the cost cap off, no cost fact or stop at any cost; time limits still record", () => {
	const budget = { ...BUDGET, limitCostUsd: null, hardCostCapUsd: null, toolCostCapUsd: null };
	const { result, provenance, kills } = ledgerFor(
		[
			reply("working", { cost: 1_000_000, stopReason: "toolUse" }),
			...pi.providerRetry(MODEL, "temporary provider failure", { cost: 1_000_000 }),
			reply("answer", { cost: 1_000_000 }),
		],
		{ budget },
	);
	assert.deepEqual(kills, []);
	const facts = (p) => p.stopFacts.map((f) => [f.cause, f.resource]);
	assert.deepEqual(facts(provenance), [["provider-retry-classified", "provider"]]);
	assert.equal(result.failure, undefined);
	assert.ok(result.usage.cost.total >= 3_000_000, "the handback still reports cost");

	const late = ledgerFor(pi.providerRetry(MODEL, "temporary provider failure", { cost: 1_000_000 }), {
		budget: { ...budget, toolDeadline: Date.now() - 1 },
		exit: 1,
	});
	assert.deepEqual(late.kills, []);
	assert.deepEqual(facts(late.provenance), [
		["provider-retry-classified", "provider"],
		["wrap-up-limit", "tool-time"],
	]);
});

test("ledger: close flushes an unclosed call as an unknown effect", () => {
	const { provenance, result } = ledgerFor(pi.unfinishedCall(), {
		exit: 1,
	});
	assert.equal(provenance.complete, false);
	assert.deepEqual(
		provenance.toolEffects.map((f) => [f.toolCallId, f.effect, f.replaySafe]),
		[["unfinished", "unknown", false]],
	);
	assert.equal(result.failure, "exit 1: no error message");
});

test("mergeAttempts keeps every attempt's provenance, usage, and earlier failure", () => {
	const first = ledgerFor(pi.providerRetry(MODEL, "temporary provider failure"), { exit: 1 }).result;
	const second = ledgerFor([reply("ok")]).result;
	const merged = mergeAttempts(first, second);
	assert.equal(merged.output, "ok");
	assert.deepEqual(merged.infraRetries, ["exit 1: temporary provider failure"]);
	assert.equal(merged.provenance?.length, 2);
	assert.equal(merged.turns, 2);
	assert.equal(merged.usage.cost.total, 0.004);
});
