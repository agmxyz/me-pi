import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import {
	CTX,
	commandCtx,
	HAIKU,
	LUNA,
	loadModelSet,
	ONE_OFF,
	OPUS,
	POOL_SET,
	pool,
	REGISTRY_MODELS,
	registryFixture,
	resolveRun,
	run,
	SONNET,
	scratch,
	setup,
	text,
	UNAUTHENTICATED,
} from "./helpers/delegate-harness.ts";

test("/delegate models prints a v3 config of the session model, lists the other logged-in models, and writes nothing", async (t) => {
	const main = setup(t, { config: POOL_SET });
	const path = process.env.ME_PI_DELEGATE_CONFIG;
	const original = readFileSync(path, "utf8");
	const context = (model, thinkingLevel) => {
		const { ctx, notes } = commandCtx({ catalog: [HAIKU, OPUS, SONNET], available: [HAIKU, OPUS] });
		return { ctx: Object.assign(ctx, { model, thinkingLevel }), notes };
	};
	const printed = async (model, thinkingLevel) => {
		const { ctx, notes } = context(model, thinkingLevel);
		await main.commands.delegate.handler("models", ctx);
		assert.equal(notes.length, 1);
		assert.equal(notes[0][1], "info");
		const message = notes[0][0];
		const json = message.slice(message.indexOf("\n{") + 1, message.lastIndexOf("\n}") + 2);
		const file = scratch("printed-delegate.json");
		writeFileSync(file, json);
		return { message, config: JSON.parse(json), loaded: loadModelSet(file) };
	};

	const session = await printed({ provider: "anthropic", id: "claude-opus-5-5" }, "high");
	assert.equal(session.config.version, 3);
	assert.deepEqual(session.loaded.scout.models, [{ model: OPUS, thinking: "low" }]);
	assert.deepEqual(session.loaded.worker.models, [{ model: OPUS, thinking: "high" }]);
	assert.ok(session.message.includes(path), session.message);
	assert.ok(session.message.includes(HAIKU), session.message);
	assert.ok(!session.message.includes(SONNET), session.message);

	const unavailable = await printed({ provider: "anthropic", id: "claude-sonnet-5-5" }, "high");
	assert.deepEqual(unavailable.loaded.scout.models, []);
	assert.deepEqual(unavailable.loaded.worker.models, []);
	assert.ok(unavailable.message.includes(HAIKU) && unavailable.message.includes(OPUS), unavailable.message);
	assert.ok(!unavailable.message.includes(SONNET), unavailable.message);

	const unknownThinking = context({ provider: "anthropic", id: "claude-opus-5-5" }, undefined);
	await assert.rejects(
		main.commands.delegate.handler("models", unknownThinking.ctx),
		/the session's thinking level is unknown/,
	);
	const noLookup = context({ provider: "anthropic", id: "claude-opus-5-5" }, "high");
	noLookup.ctx.modelRegistry = {};
	await assert.rejects(main.commands.delegate.handler("models", noLookup.ctx), /model registry lacks lookup/);
	assert.deepEqual([...unknownThinking.notes, ...noLookup.notes], []);

	assert.equal(readFileSync(path, "utf8"), original, "/delegate models never writes the config");
});

test("model pools resolve per-model thinking, the first pool model, and independent overrides", () => {
	assert.deepEqual(resolveRun("scout", {}, POOL_SET), {
		model: LUNA,
		thinking: "off",
	});
	assert.deepEqual(resolveRun("general", {}, POOL_SET), {
		model: LUNA,
		thinking: "max",
	});
	assert.deepEqual(resolveRun("general", { model: OPUS, thinking: "high" }, POOL_SET), {
		model: OPUS,
		thinking: "high",
	});
	assert.deepEqual(resolveRun("general", { model: ONE_OFF }, POOL_SET), {
		model: ONE_OFF,
		thinking: "max",
	});
	assert.deepEqual(resolveRun("general", { model: ONE_OFF, thinking: "low" }, POOL_SET), {
		model: ONE_OFF,
		thinking: "low",
	});
	const perModelSet = {
		...POOL_SET,
		worker: {
			models: [
				{ model: HAIKU, thinking: "high" },
				{ model: OPUS, thinking: "low" },
			],
			thinking: "medium",
		},
	};
	assert.deepEqual(resolveRun("general", { model: OPUS }, perModelSet), {
		model: OPUS,
		thinking: "low",
	});
	assert.deepEqual(resolveRun("general", { thinking: "medium" }, perModelSet), {
		model: HAIKU,
		thinking: "medium",
	});
	assert.deepEqual(resolveRun("general", { model: ONE_OFF }, perModelSet), {
		model: ONE_OFF,
		thinking: "medium",
	});
	assert.deepEqual(resolveRun("scout", { thinking: "high" }, POOL_SET), {
		model: LUNA,
		thinking: "high",
	});
	assert.deepEqual(resolveRun("scout", { model: ONE_OFF, thinking: "off" }, POOL_SET), {
		model: ONE_OFF,
		thinking: "off",
	});
	assert.deepEqual(resolveRun("scout", { model: ONE_OFF, thinking: "high" }, POOL_SET), {
		model: ONE_OFF,
		thinking: "high",
	});
});

test("a general worker uses its own thinking policy for a scout-only model", () => {
	assert.deepEqual(resolveRun("general", { model: HAIKU }, POOL_SET), {
		model: HAIKU,
		thinking: "max",
	});
	assert.deepEqual(resolveRun("general", { model: HAIKU, thinking: "high" }, POOL_SET), {
		model: HAIKU,
		thinking: "high",
	});
});

test("unlisted models use role defaults or independent thinking overrides without changing config", async (t) => {
	const marker = scratch("one-off-marker");
	const config = {
		version: 3,
		scout: { models: [], thinking: "low" },
		worker: {
			models: [
				{ model: HAIKU, thinking: "high" },
				{ model: OPUS, thinking: "low" },
			],
			thinking: "medium",
		},
	};
	const { tool } = setup(t, { config, env: { FAKE_PI_MARKER: marker } });
	const path = process.env.ME_PI_DELEGATE_CONFIG;
	const original = readFileSync(path, "utf8");

	const defaulted = await run(tool, { role: "general", task: "x", runs: [{ model: ONE_OFF }] });
	assert.equal(defaulted.isError, false, text(defaulted));
	assert.match(text(defaulted), new RegExp(`DONE model=${ONE_OFF} thinking=medium`));

	const overridden = await run(tool, {
		role: "general",
		task: "x",
		runs: [{ model: ONE_OFF, thinking: "high" }],
	});
	assert.equal(overridden.isError, false, text(overridden));
	assert.match(text(overridden), new RegExp(`DONE model=${ONE_OFF} thinking=high`));

	const listed = await run(tool, { role: "general", task: "x", runs: [{ model: OPUS }] });
	assert.equal(listed.isError, false, text(listed));
	assert.match(text(listed), new RegExp(`DONE model=${OPUS} thinking=low`));
	assert.equal(readFileSync(path, "utf8"), original, "one-off choices do not persist to delegate.json");
	assert.deepEqual(
		readFileSync(marker, "utf8")
			.trim()
			.split("\n")
			.map((line) => {
				const { model, thinking } = JSON.parse(line);
				return [model, thinking];
			}),
		[
			[ONE_OFF, "medium"],
			[ONE_OFF, "high"],
			[OPUS, "low"],
		],
	);
});

test("one-off models must be exact catalog IDs with usable authentication", async (t) => {
	const marker = scratch("invalid-one-off-marker");
	const { tool } = setup(t, { config: POOL_SET, env: { FAKE_PI_MARKER: marker } });
	const registry = registryFixture({
		catalog: [...REGISTRY_MODELS, UNAUTHENTICATED],
		available: REGISTRY_MODELS,
	});
	const context = { ...CTX, modelRegistry: registry };
	for (const [model, error] of [
		["google/not-in-catalog", /unknown model .*no provider\/id or model id match/],
		[UNAUTHENTICATED, /unauthenticated.*no usable login for provider "unauthed"/],
		["Gemini Flash", /unknown model "Gemini Flash"/],
	]) {
		const res = await run(tool, { role: "general", task: "x", runs: [{ model }] }, undefined, undefined, context);
		assert.equal(res.isError, true, model);
		assert.match(text(res), error);
		assert.match(text(res), /Failure class: model-access[^\n]*BLOCKER: retrying cannot help\./);
	}
	const unsupported = await run(
		tool,
		{ role: "general", task: "x", runs: [{ model: ONE_OFF }] },
		undefined,
		undefined,
		{ ...CTX, modelRegistry: {} },
	);
	assert.equal(unsupported.isError, true);
	assert.match(text(unsupported), /model registry lacks catalog\/auth lookup/);
	assert.match(text(unsupported), /Failure class: model-access[^\n]*BLOCKER: retrying cannot help\./);
	const loggedIn = await run(
		tool,
		{ role: "general", task: "x", runs: [{ model: UNAUTHENTICATED }] },
		undefined,
		undefined,
		{
			...CTX,
			modelRegistry: registryFixture({
				catalog: [...REGISTRY_MODELS, UNAUTHENTICATED],
				available: REGISTRY_MODELS,
				authenticated: ["unauthed"],
			}),
		},
	);
	assert.equal(loggedIn.isError, true);
	assert.match(text(loggedIn), /model "unauthed\/[^"]+" is unavailable: Pi does not list it as available/);
	assert.match(text(loggedIn), /Failure class: model-access[^\n]*BLOCKER: retrying cannot help\./);
	assert.equal(existsSync(marker), false, "invalid or unverifiable models never spawn a worker");
});

test("bare model refs resolve like Pi: one-off validation, canonical --model, and same-model infra retry", async (t) => {
	const GLM = "z-ai/glm-5.3-flash";
	const OR = `openrouter/${GLM}`;
	const marker = scratch("bare-ref-marker");
	const context = { ...CTX, modelRegistry: registryFixture({ catalog: [...REGISTRY_MODELS, OR] }) };
	const { tool } = setup(t, {
		config: { version: 3, scout: pool([LUNA], "low"), worker: pool([GLM], "high") },
		env: { FAKE_PI_MODE: "rate-limit-model", FAKE_PI_FAIL_MODEL: OR, FAKE_PI_MARKER: marker },
		limits: { infraRetryDelaysMs: [1, 1] },
	});
	const launches = () =>
		readFileSync(marker, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line).model);

	const pooled = await run(tool, { role: "general", task: "x" }, undefined, undefined, context);
	assert.equal(pooled.isError, true, text(pooled));
	assert.deepEqual(launches(), [OR, OR, OR], "the canonical ref reaches workers and the infra retry fires");

	writeFileSync(marker, "");
	const oneOff = await run(
		tool,
		{ role: "general", task: "x", runs: [{ model: "gemini-test" }] },
		undefined,
		undefined,
		context,
	);
	assert.equal(oneOff.isError, false, text(oneOff));
	assert.deepEqual(launches(), [ONE_OFF], "a bare unique one-off ref is accepted and canonicalized");
});

test("a bare model id uses its canonical pool entry's thinking", async (t) => {
	for (const [index, configuredModel] of [HAIKU, "claude-haiku-5-5"].entries()) {
		const marker = scratch(`bare-pool-thinking-marker-${index}`);
		const { tool } = setup(t, {
			config: {
				version: 3,
				scout: pool([LUNA], "low"),
				worker: {
					models: [
						{ model: "claude-sonnet-5-5", thinking: "low" },
						{ model: configuredModel, thinking: "high" },
						{ model: OPUS, thinking: "low" },
					],
					thinking: "medium",
				},
			},
			env: { FAKE_PI_MARKER: marker },
		});
		const res = await run(tool, {
			role: "general",
			task: "x",
			runs: [{ model: "claude-haiku-5-5" }],
		});
		assert.equal(res.isError, false, text(res));
		assert.deepEqual(
			readFileSync(marker, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
				.map(({ model, thinking }) => [model, thinking]),
			[[HAIKU, "high"]],
			configuredModel,
		);
	}
});

test("a configured ref that is unknown passes through; an ambiguous one fails naming the config", async (t) => {
	const marker = scratch("bad-config-ref-marker");
	const context = {
		...CTX,
		modelRegistry: registryFixture({ catalog: [...REGISTRY_MODELS, "a/shared", "b/shared"] }),
	};
	const unknown = setup(t, {
		config: { version: 3, scout: pool([LUNA], "low"), worker: pool(["missing/model"], "high") },
		env: { FAKE_PI_MARKER: marker },
	});
	const passed = await run(unknown.tool, { role: "general", task: "x" }, undefined, undefined, context);
	assert.equal(passed.isError, false, text(passed));
	assert.deepEqual(
		readFileSync(marker, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line).model),
		["missing/model"],
		"Pi decides whether an unknown configured ref is a custom id",
	);

	writeFileSync(marker, "");
	const ambiguous = setup(t, {
		config: { version: 3, scout: pool([LUNA], "low"), worker: pool(["shared"], "high") },
		env: { FAKE_PI_MARKER: marker },
	});
	const res = await run(ambiguous.tool, { role: "general", task: "x" }, undefined, undefined, context);
	assert.equal(res.isError, true);
	assert.match(text(res), /ambiguous model "shared" in .*: matches a\/shared, b\/shared; write provider\/id/);
	assert.match(text(res), /Failure class: model-access[^\n]*BLOCKER: retrying cannot help\./);
	assert.equal(readFileSync(marker, "utf8"), "");
});

test("a rate-limited worker does not fall back through its pool", async (t) => {
	const marker = scratch("fallback-marker");
	const { tool } = setup(t, {
		config: {
			version: 3,
			scout: pool([LUNA], "low"),
			worker: pool([HAIKU, SONNET], "max"),
		},
		env: { FAKE_PI_MODE: "rate-limit-model", FAKE_PI_FAIL_MODEL: HAIKU, FAKE_PI_MARKER: marker },
	});
	const res = await run(tool, {
		role: "general",
		task: "x",
	});
	assert.equal(res.isError, true, text(res));
	assert.equal(res.details.round1[0].requested.model, HAIKU);
	const calls = readFileSync(marker, "utf8").trim().split("\n").map(JSON.parse);
	assert.deepEqual(
		calls.map((call) => [call.model, call.thinking]),
		[[HAIKU, "max"]],
	);
	assert.equal(res.usage.cost.total, 0.002);
});

test("Pi's retry classifier separates transient availability from quota and billing exhaustion", () => {
	assert.equal(
		isRetryableAssistantError({ stopReason: "error", errorMessage: "429 rate_limit_error: too many requests" }),
		true,
	);
	for (const errorMessage of [
		"Codex error: The usage limit has been reached",
		"429 quota exceeded for this project",
		"insufficient_quota: check your plan",
		"billing account is disabled",
	])
		assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage }), false, errorMessage);
	assert.equal(isRetryableAssistantError({ stopReason: "stop", errorMessage: "429 rate_limit_error" }), false);
});

test("a competing guard denial and a hard timeout retain both safety causes", async (t) => {
	const competingMarker = scratch("fallback-competing-stop-marker");
	const competing = setup(t, {
		config: {
			version: 3,
			scout: pool([LUNA], "low"),
			worker: pool([HAIKU, SONNET], "max"),
		},
		env: { FAKE_PI_MODE: "blocked-owner-hang", FAKE_PI_FAIL_MODEL: HAIKU, FAKE_PI_MARKER: competingMarker },
		limits: { timeoutSecs: 0.5 },
	});
	const stopped = await run(competing.tool, {
		role: "general",
		task: "competing safety cause",
	});
	assert.equal(stopped.isError, true, text(stopped));
	const stopFacts = stopped.details.round1[0].provenance[0].stopFacts;
	assert.ok(stopFacts.some((fact) => fact.owner === "guard" && fact.cause === "guard-denial"));
	assert.ok(stopFacts.some((fact) => fact.owner === "delegate-parent" && fact.cause === "hard-timeout"));
	assert.equal(stopped.details.round1[0].provenance[0].toolEffects[0].effect, "denied");
	assert.deepEqual(
		readFileSync(competingMarker, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line).model),
		[HAIKU],
	);
});

test("a retry after the scout tool-call allowance retains the tool-call stop", async (t) => {
	const marker = scratch("fallback-scout-call-limit-marker");
	const { tool } = setup(t, {
		config: {
			version: 3,
			scout: pool([HAIKU, SONNET], "low"),
			worker: pool([LUNA], "max"),
		},
		env: { FAKE_PI_MODE: "read-then-retry", FAKE_PI_FAIL_MODEL: HAIKU, FAKE_PI_MARKER: marker },
		limits: { scoutToolCalls: 1 },
	});
	const res = await run(tool, {
		role: "scout",
		task: "shared scout call limit",
	});
	assert.equal(res.isError, true, text(res));
	const provenance = res.details.round1[0].provenance[0];
	assert.equal(res.details.round1[0].toolCallCount, 1);
	assert.deepEqual(
		provenance.toolEffects.map(({ effect, replaySafe }) => [effect, replaySafe]),
		[["completed", true]],
	);
	assert.ok(provenance.stopFacts.some((fact) => fact.cause === "wrap-up-limit" && fact.resource === "tool-calls"));
	assert.deepEqual(
		readFileSync(marker, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line).model),
		[HAIKU],
	);
});
