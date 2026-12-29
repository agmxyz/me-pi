import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	bgCtx,
	classifyProviderError,
	commandCtx,
	HAIKU,
	LIMITS,
	OPUS,
	pool,
	run,
	SONNET,
	scratch,
	setup,
	TEST_HOME,
	text,
	waitFor,
} from "./helpers/delegate-harness.ts";

test("permanent model-access and catalog errors have their own non-retryable class", () => {
	for (const message of [
		"Model access is disabled for claude-opus-5-5 in this workspace",
		'403 {"type":"error","error":{"type":"permission_error","message":"Model access is disabled for claude-opus-5-5 in this workspace"}}',
		"model not found: unavailable",
		"model not found in Pi's catalog",
		"invalid model: provider/removed-model",
		"unknown model: no provider/id or model id match in Pi's catalog",
		"unusable model ref: provider/removed-model",
		"model unavailable: provider/removed-model",
		"model provider/removed-model is unavailable",
		"model ref is invalid: provider/removed-model",
		"model provider/removed-model is not in the catalog",
		"not authorized to access model provider/removed-model",
	])
		assert.equal(classifyProviderError(message), "model-access", message);
});

test("provider errors are classified as infra, account, or model/task", () => {
	for (const message of [
		"Upstream error from OpenInference: Upstream returned HTTP 409",
		"Request timed out",
		"fetch failed: ECONNRESET",
		"503 Service Unavailable",
		"429 rate_limit_error: too many requests",
		"unable to connect to model provider anthropic: ECONNRESET",
		"cannot reach model endpoint",
		"model claude-opus-5-5 is temporarily not available",
		"503 model claude-opus-5-5 is temporarily not available",
		"model access request timed out",
	])
		assert.equal(classifyProviderError(message), "infra", message);
	for (const message of [
		"403 Key limit exceeded (total limit)",
		"429 quota exceeded for this project",
		"insufficient_quota: check your plan",
		"401 Unauthorized",
	])
		assert.equal(classifyProviderError(message), "account", message);
	for (const message of [
		"invalid request: tool schema rejected",
		"400 invalid_request_error: max_tokens: 550 > 512",
		"400 invalid_request_error: invalid model parameter max_tokens",
		"",
		undefined,
	])
		assert.equal(classifyProviderError(message), "model/task", String(message));
});

test("an infra failure without effects is retried on the same model; effects or account limits are not", async (t) => {
	const counter = () => join(mkdtempSync(join(TEST_HOME, "infra-")), "runs");
	const { tool } = setup(t, {
		env: { FAKE_PI_MODE: "infra-flaky", FAKE_PI_INFRA_FAILS: "2", FAKE_PI_ERROR: "Upstream returned HTTP 409" },
		limits: { infraRetryDelaysMs: [1, 1] },
	});
	process.env.FAKE_PI_COUNTER = counter();
	const retried = await run(tool, { role: "scout", task: "look" });
	assert.equal(retried.isError, false, text(retried));
	assert.match(text(retried), /Answered after run 3\./);
	const [r] = retried.details.round1;
	assert.deepEqual(r.infraRetries, ["exit 1: Upstream returned HTTP 409", "exit 1: Upstream returned HTTP 409"]);
	assert.deepEqual(
		r.provenance.map((p) => p.attempt),
		[1, 2, 3],
	);

	process.env.FAKE_PI_COUNTER = counter();
	process.env.FAKE_PI_INFRA_FAILS = "5";
	const exhausted = await run(tool, { role: "scout", task: "look" });
	assert.equal(exhausted.isError, true);
	assert.match(
		text(exhausted),
		/^Failure class: infra \(provider or network, not the task\); retried 2× on the same model\.$/m,
	);
	assert.equal(readFileSync(process.env.FAKE_PI_COUNTER, "utf8"), "3");

	process.env.FAKE_PI_COUNTER = counter();
	process.env.FAKE_PI_ERROR = "403 Key limit exceeded (total limit)";
	const account = await run(tool, { role: "scout", task: "look" });
	assert.match(
		text(account),
		/^Failure class: account \(quota, key, or billing limit\); BLOCKER: retrying cannot help\.$/m,
	);
	assert.equal(readFileSync(process.env.FAKE_PI_COUNTER, "utf8"), "1");
});

const RETRY_DELAY_MS = 61_000;

function retryWait(t): Promise<void> {
	const original = globalThis.setTimeout;
	return new Promise((started) => {
		t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
			if (ms === RETRY_DELAY_MS) started();
			return original(callback, ms, ...args);
		});
	});
}

test(
	"a job cancelled during a retry wait reports the cancellation and frees its session",
	{ timeout: 20000 },
	async (t) => {
		const { tool, handlers, commands, messages } = setup(t, {
			env: { FAKE_PI_MODE: "", FAKE_PI_FAIL_MODEL: HAIKU },
			limits: { infraRetryDelaysMs: [1, RETRY_DELAY_MS] },
		});
		t.after(async () => {
			await handlers.session_shutdown();
		});
		const first = await run(tool, { task: "first", runs: [{ model: HAIKU }] });
		assert.equal(first.isError, false, text(first));

		const waiting = retryWait(t);
		process.env.FAKE_PI_MODE = "rate-limit-model";
		await run(tool, { task: "follow up", resume: "w1", background: true }, undefined, undefined, bgCtx().ctx);
		await waiting;
		await commands.delegate.handler("cancel bg1", commandCtx().ctx);
		await waitFor(() => messages.length === 1, "the cancelled job's handback");
		const { content, details } = messages[0].message;
		assert.match(content, /429 rate_limit_error: too many requests; stopped: cancelled before the retry/);
		assert.doesNotMatch(content, /infra/);
		const [r] = details.round1;
		assert.equal(r.failureClass, "model/task");
		assert.equal(r.provenance.length, 2, "cancelled in the second wait, before a third attempt");
		assert.equal(r.provenance[1].stopFacts.at(-1).cause, "cancelled");

		process.env.FAKE_PI_MODE = "";
		const again = await run(tool, { task: "resume after the cancel", resume: "w1" });
		assert.equal(again.isError, false, text(again));
	},
);

test("a call whose session ends during a retry wait reports the session end", { timeout: 20000 }, async (t) => {
	const { tool, handlers } = setup(t, {
		env: { FAKE_PI_MODE: "rate-limit-model", FAKE_PI_FAIL_MODEL: HAIKU },
		limits: { infraRetryDelaysMs: [RETRY_DELAY_MS] },
	});
	t.after(async () => {
		await handlers.session_shutdown();
	});
	const waiting = retryWait(t);
	const call = run(tool, { task: "look", runs: [{ model: HAIKU }] });
	await waiting;
	await handlers.session_shutdown();
	const res = await call;
	assert.match(text(res), /stopped: session ended before the retry/);
	assert.doesNotMatch(text(res), /infra/);
	const [r] = res.details.round1;
	assert.equal(r.failureClass, "model/task");
	assert.equal(r.provenance[0].stopFacts.at(-1).cause, "session-ended");
});

test("workspace 403 and model-not-found failures fail fast with a blocker and never fall back", async (t) => {
	const config = { version: 3, scout: { models: [] }, worker: pool([HAIKU, SONNET], "max") };
	for (const message of [
		"403 permission_error: Model access is disabled for anthropic/claude-haiku-5-5 in this workspace",
		"model not found: unavailable",
	]) {
		const marker = scratch("model-access-marker");
		const { tool } = setup(t, {
			config,
			env: {
				FAKE_PI_MODE: "quota-model",
				FAKE_PI_FAIL_MODEL: HAIKU,
				FAKE_PI_ERROR: message,
				FAKE_PI_MARKER: marker,
			},
			limits: { infraRetryDelaysMs: [1, 1] },
		});
		const res = await run(tool, { role: "general", task: "look" });
		assert.equal(res.isError, true, message);
		assert.match(text(res), /Failure class: model-access[^\n]*BLOCKER: retrying cannot help\./);
		const [r] = res.details.round1;
		assert.equal(r.failureClass, "model-access");
		assert.equal(r.requested.model, HAIKU);
		assert.equal(r.infraRetries, undefined);
		assert.deepEqual(
			readFileSync(marker, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line).model),
			[HAIKU],
			`${message}: no retry and no fallback to ${SONNET}`,
		);
	}
});

test("a panel keeps each run on its requested model when one has a workspace 403", async (t) => {
	const marker = scratch("panel-model-access-marker");
	const { tool } = setup(t, {
		env: {
			FAKE_PI_MODE: "quota-model",
			FAKE_PI_FAIL_MODEL: HAIKU,
			FAKE_PI_ERROR:
				"403 permission_error: Model access is disabled for anthropic/claude-haiku-5-5 in this workspace",
			FAKE_PI_MARKER: marker,
		},
		limits: { infraRetryDelaysMs: [1, 1] },
	});
	const res = await run(tool, { role: "general", task: "panel", runs: [{ model: HAIKU }, { model: OPUS }] });
	assert.equal(res.isError, true, text(res));
	assert.deepEqual(
		readFileSync(marker, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line).model)
			.sort(),
		[HAIKU, OPUS],
		"each run launched once on its requested model",
	);
	const failed = res.details.round1.find((r: any) => r.requested.model === HAIKU);
	const answered = res.details.round1.find((r: any) => r.requested.model === OPUS);
	assert.equal(failed.failureClass, "model-access");
	assert.equal(failed.infraRetries, undefined);
	assert.equal(answered.failure, undefined);
});

test("a provider retry after the cost cap is spent records a stop and is not retried on the same model", async (t) => {
	const marker = scratch("spent-budget-retry-marker");
	const launches = () => readFileSync(marker, "utf8").trim().split("\n").length;
	const { tool } = setup(t, {
		env: { FAKE_PI_MODE: "rate-limit-model", FAKE_PI_FAIL_MODEL: OPUS, FAKE_PI_MARKER: marker },
		limits: { infraRetryDelaysMs: [1, 1] },
	});
	const control = await run(tool, { role: "scout", task: "look", runs: [{ model: OPUS }] });
	assert.equal(control.isError, true);
	assert.equal(launches(), 3, "with budget left, the infra failure is retried on the same model");

	rmSync(marker);
	Object.assign(LIMITS, { costCapUsd: 0.002 });
	const spent = await run(tool, { role: "scout", task: "look", runs: [{ model: OPUS }] });
	assert.equal(spent.isError, true);
	assert.equal(launches(), 1, "a spent cost cap stops the same-model retry");
	const [r] = spent.details.round1;
	assert.equal(r.infraRetries, undefined);
	assert.ok(
		r.provenance[0].stopFacts.some((fact) => fact.owner === "delegate-parent" && fact.resource === "tool-cost"),
	);
});

test("an infra retry stops at the aggregate spent-cost cap", async (t) => {
	const cappedMarker = scratch("aggregate-spent-cap-marker");
	const cappedSetup = setup(t, {
		env: { FAKE_PI_MODE: "rate-limit-model", FAKE_PI_FAIL_MODEL: OPUS, FAKE_PI_MARKER: cappedMarker },
		limits: { costCapUsd: 0.004, wrapUpShare: 1, infraRetryDelaysMs: [1, 1] },
	});
	const capped = await run(cappedSetup.tool, { role: "scout", task: "look", runs: [{ model: OPUS }] });
	const belowMarker = scratch("aggregate-spent-below-cap-marker");
	const belowSetup = setup(t, {
		env: { FAKE_PI_MODE: "rate-limit-model", FAKE_PI_FAIL_MODEL: OPUS, FAKE_PI_MARKER: belowMarker },
		limits: { costCapUsd: 0.004001, wrapUpShare: 1, infraRetryDelaysMs: [1, 1] },
	});
	const below = await run(belowSetup.tool, { role: "scout", task: "look", runs: [{ model: OPUS }] });
	const launches = (marker) => readFileSync(marker, "utf8").trim().split("\n").length;
	assert.equal(launches(cappedMarker), 2, "spend equal to the cap starts no third attempt");
	assert.equal(capped.details.round1[0].provenance.length, 2);
	assert.equal(capped.details.round1[0].usage.cost.total, 0.004);
	assert.equal(capped.details.round1[0].infraRetries.length, 1);
	assert.ok(
		capped.details.round1[0].provenance
			.at(-1)
			.stopFacts.some((fact) => fact.cause === "hard-cost-limit" && fact.resource === "hard-cost"),
		"the exhausted aggregate cap is recorded",
	);
	assert.equal(launches(belowMarker), 3, "spend just below the cap leaves one retry eligible");
	assert.equal(below.details.round1[0].provenance.length, 3);
	assert.equal(below.details.round1[0].usage.cost.total, 0.006);
	assert.equal(below.details.round1[0].infraRetries.length, 2);
});
