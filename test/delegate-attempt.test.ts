import "./helpers/test-home.ts";
import assert from "node:assert/strict";
import test from "node:test";
import * as events from "./helpers/pi-events.ts";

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

const reply = (value: string, options?: Parameters<typeof events.reply>[2]) => events.reply(MODEL, value, options);
const { toolStart: start, toolEnd: end, textResult: text } = events;

function ledgerFor(
	events: unknown[],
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
	for (const event of events) ledger.record(event);
	ledger.close();
	const result = ledger.settle(exit);
	return { result, provenance: ledger.provenance, kills, progress };
}

test("ledger: a completed read is a replay-safe completed effect and the answer settles", () => {
	const { result, provenance } = ledgerFor([...events.safeRead(), reply("done")]);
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
		start("edit-mismatch", "edit", { path: "a.ts" }),
		end("edit-mismatch", "edit", true, text("Could not find the exact text in a.ts")),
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
		start("exit-1", "bash", { command: "false" }),
		end("exit-1", "bash", true, { ...text("failed"), structuredContent: { exit_code: 1 } }),
		start("exit-0", "bash", { command: "true" }),
		end("exit-0", "bash", false, { ...text("ok"), structuredContent: { exit_code: 0 }, details: { exitCode: 0 } }),
		start("alias-mismatch", "bash", { command: "true" }),
		end("alias-mismatch", "bash", false, { ...text("ok"), structuredContent: { exit_code: 0 }, exitCode: 2 }),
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

test("ledger: a guard denial marker is retained as a denied owner fact", () => {
	const fact = events.guardDenialFact("job-1", 1);
	const foreign = events.guardDenialFact("other-job", 1);
	const { provenance } = ledgerFor([...events.guardDenial([fact, foreign]), reply("done")]);
	assert.deepEqual(provenance.stopFacts, [fact]);
	assert.equal(provenance.toolEffects[0].effect, "denied");
	assert.equal(provenance.complete, false, "a foreign owner fact marks the ledger incomplete");
});

test("ledger: auto_retry_start correlates with the requested model's provider error", () => {
	const retry = events.providerRetry(MODEL, "429 rate_limit_error: too many requests");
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

	const malformed = ledgerFor(events.malformedRetry(MODEL), { exit: 1 });
	assert.equal(malformed.provenance.providerRetry, undefined);
	assert.equal(malformed.provenance.complete, false);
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
			...events.providerRetry(MODEL, "temporary provider failure", { cost: 1_000_000 }),
			reply("answer", { cost: 1_000_000 }),
		],
		{ budget },
	);
	assert.deepEqual(kills, []);
	const facts = (p) => p.stopFacts.map((f) => [f.cause, f.resource]);
	assert.deepEqual(facts(provenance), [["provider-retry-classified", "provider"]]);
	assert.equal(result.failure, undefined);
	assert.ok(result.usage.cost.total >= 3_000_000, "the handback still reports cost");

	const late = ledgerFor(events.providerRetry(MODEL, "temporary provider failure", { cost: 1_000_000 }), {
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
	const { provenance, result } = ledgerFor(events.unfinishedCall(), {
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
	const first = ledgerFor(events.providerRetry(MODEL, "temporary provider failure"), { exit: 1 }).result;
	const second = ledgerFor([reply("ok")]).result;
	const merged = mergeAttempts(first, second);
	assert.equal(merged.output, "ok");
	assert.deepEqual(merged.infraRetries, ["exit 1: temporary provider failure"]);
	assert.equal(merged.provenance?.length, 2);
	assert.equal(merged.turns, 2);
	assert.equal(merged.usage.cost.total, 0.004);
});
