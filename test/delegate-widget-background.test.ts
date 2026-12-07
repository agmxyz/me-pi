import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import {
	bgCtx,
	CTX,
	commandCtx,
	HAIKU,
	LUNA,
	modelSet,
	OPUS,
	POOL_SET,
	run,
	SONNET,
	scratch,
	setup,
	text,
	trackIntervals,
	tuiCtx,
	waitFor,
} from "./helpers/delegate-harness.ts";

test(
	"the TUI widget shows only background activity while foreground progress stays inline",
	{ timeout: 20000 },
	async (t) => {
		const release = scratch("activity-release");
		let shutdown: (() => Promise<void>) | undefined;
		t.after(async () => {
			await shutdown?.();
		});
		const { tool, messages, handlers } = setup(t, {
			config: POOL_SET,
			env: { FAKE_PI_MODE: "tool-activity", FAKE_PI_ACTIVITY_RELEASE: release },
		});
		shutdown = () => handlers.session_shutdown();
		const intervals = trackIntervals(t);
		const ui = tuiCtx();
		const first = await run(
			tool,
			{ role: "scout", task: "PRIVATE_TASK_ONE", runs: [{ model: HAIKU }], background: true },
			undefined,
			undefined,
			ui.ctx,
		);
		assert.match(text(first), /^Started background job bg1 /);
		const second = await run(
			tool,
			{ role: "general", task: "PRIVATE_TASK_TWO", runs: [{ model: OPUS }], background: true },
			undefined,
			undefined,
			ui.ctx,
		);
		assert.match(text(second), /^Started background job bg2 /);

		let foregroundDone = false;
		const foregroundUpdates = [];
		const foreground = tool
			.execute(
				"call-foreground-9",
				{ role: "general", task: "PRIVATE_TASK_THREE", runs: [{ model: LUNA, thinking: "low" }] },
				undefined,
				(update) => foregroundUpdates.push(update),
				ui.ctx,
			)
			.then((result) => {
				foregroundDone = true;
				return result;
			});
		await waitFor(() => {
			const rows = ui.widget();
			return (
				rows.some((line) => line.includes("bg1 claude-haiku-5-5 @off") && line.includes("read")) &&
				rows.some((line) => line.includes("bg2 claude-opus-5-5 @max") && line.includes("grep")) &&
				foregroundUpdates.some(
					(update) =>
						!update.details.view.runs[0].done &&
						update.content[0].text.includes("gpt-6-luna @low") &&
						update.content[0].text.includes("grep"),
				)
			);
		}, "widget tool-start updates before turn completion");
		assert.equal(foregroundDone, false, "foreground tool call is still waiting on its answer");
		const live = ui.widget().join("\n");
		assert.doesNotMatch(
			live,
			/PRIVATE_(?:TASK_ONE|TASK_TWO|TASK_THREE|ARGUMENT|COMMAND|OUTPUT|REASONING|STDERR)|activity answer|stderr/i,
		);
		assert.equal(ui.widget().length, 2, "only the two background workers have widget rows");
		assert.doesNotMatch(live, /gpt-6-luna|PRIVATE_TASK_THREE/);
		assert.deepEqual([...intervals.values()], [1000], "one TUI-only elapsed timer for the active panel");
		const timer = [...intervals.keys()][0];
		const rendersBeforeTick = ui.requests.length;
		timer.callback();
		assert.equal(ui.requests.length, rendersBeforeTick + 1, "each one-second tick refreshes elapsed time");

		writeFileSync(release, "release");
		assert.equal((await foreground).isError, false);
		await waitFor(() => messages.length === 2, "both background answers");
		for (const id of ["bg1", "bg2"]) {
			assert.ok(messages.some(({ message }) => message.content.startsWith(`Background delegate job ${id}:`)));
		}
		assert.deepEqual(ui.widget(), [], "the widget hides when every worker is idle");
		assert.equal(intervals.size, 0, "completion clears the elapsed timer");
	},
);

test("foreground progress keeps ● through rebuttal without creating a widget", async (t) => {
	const { tool } = setup(t, {
		config: modelSet([HAIKU, OPUS]),
		env: { FAKE_PI_MODE: "tool-activity", FAKE_PI_ACTIVITY_DELAY: "300" },
	});
	const ui = tuiCtx();
	const updates = [];
	const result = await run(
		tool,
		{ role: "general", task: "personas", runs: [{ model: HAIKU }, { model: OPUS }], rebuttal: true },
		undefined,
		(update) => updates.push(update),
		ui.ctx,
	);
	assert.equal(result.isError, false);
	for (const update of updates) {
		assert.ok(
			update.details.view.runs.every((r) => !("persona" in r)),
			"no worker records a persona",
		);
		assert.doesNotMatch(update.content[0].text, /doing honest work|elf-eyes|\u200d/u);
	}
	assert.ok(
		updates.some((u) => u.details.view.stage === "Rebuttal"),
		"the rebuttal round reported progress",
	);
	const active = updates.flatMap((update) =>
		update.details.view.runs.filter((run) => !run.done).map((run) => [update.details.view.stage, run.model]),
	);
	assert.ok(
		active.some(([stage]) => stage === "Rebuttal"),
		"inline progress showed the rebuttal round",
	);
	assert.deepEqual(ui.widget(), [], "foreground workers have no widget rows");
	assert.equal(ui.updates.length, 0, "foreground-only execution never sets the widget");
	assert.deepEqual(
		result.details.view.runs.filter((r) => "persona" in r),
		[],
		"completed runs carry no persona",
	);
});

test("a foreground scout shows ● inline without a widget", async (t) => {
	const { tool } = setup(t, { env: { FAKE_PI_MODE: "tool-activity", FAKE_PI_ACTIVITY_DELAY: "300" } });
	const ui = tuiCtx();
	const updates = [];
	const result = await run(tool, { role: "scout", task: "look" }, undefined, (u) => updates.push(u), ui.ctx);
	assert.equal(result.isError, false);
	const live = updates.find((u) => !u.details.view.runs[0].done);
	assert.match(live.content[0].text, /^● \S+ @\w+ (?:\d+s · )?turn \d+/u);
	assert.doesNotMatch(live.content[0].text, /elf-eyes|doing honest work|\u200d/u);
	assert.deepEqual(ui.widget(), []);
	assert.equal(ui.updates.length, 0);
});

test("the elapsed timer stops between rebuttal rounds and restarts for active rows", async (t) => {
	const intervals = trackIntervals(t);
	const { tool, messages } = setup(t, {
		config: modelSet([HAIKU, OPUS]),
		env: { FAKE_PI_MODE: "tool-activity", FAKE_PI_ACTIVITY_DELAY: "300" },
	});
	const ui = tuiCtx();
	await run(
		tool,
		{ role: "general", task: "timer lifecycle", runs: [{}, {}], rebuttal: true, background: true },
		undefined,
		undefined,
		ui.ctx,
	);
	await waitFor(() => intervals.started.length === 2, "the rebuttal timer restart");
	assert.deepEqual(intervals.cleared, [intervals.started[0]], "the idle round boundary cleared its timer");
	assert.equal(intervals.size, 1, "the second round owns one live timer");
	assert.ok(
		ui.widget().some((line) => line.includes("R2")),
		"the restarted widget shows rebuttal workers",
	);
	await waitFor(() => messages.length === 1, "the background rebuttal answer");
	assert.equal(messages[0].message.details.failed, false);
	assert.equal(intervals.size, 0, "the final idle state clears the restarted timer");
	assert.deepEqual(intervals.cleared, intervals.started);
});

test("concurrent foreground calls stay inline and never set a widget", async (t) => {
	const { tool } = setup(t, {
		env: { FAKE_PI_MODE: "tool-activity", FAKE_PI_ACTIVITY_DELAY: "300" },
	});
	const ui = tuiCtx();
	const firstUpdates = [];
	const secondUpdates = [];
	const first = tool.execute(
		"call_01JAZ9M4X2F1D8B3C5E7|fc_01JAZ9M4X2F1D8B3C5E7",
		{ role: "general", task: "first foreground" },
		undefined,
		(update) => firstUpdates.push(update),
		ui.ctx,
	);
	const second = tool.execute(
		"call_01JAZ9M4X2F1D8B3C5E8|fc_01JAZ9M4X2F1D8B3C5E8",
		{ role: "general", task: "second foreground" },
		undefined,
		(update) => secondUpdates.push(update),
		ui.ctx,
	);
	await waitFor(
		() =>
			firstUpdates.some((update) => !update.details.view.runs[0].done) &&
			secondUpdates.some((update) => !update.details.view.runs[0].done),
		"both foreground calls stream inline progress",
	);
	assert.deepEqual(ui.widget(), []);
	assert.equal(ui.updates.length, 0);
	assert.equal((await first).isError, false);
	assert.equal((await second).isError, false);
});

test("foreground progress keeps the first pool model after a provider retry without a widget", async (t) => {
	const { tool } = setup(t, {
		config: {
			version: 3,
			scout: { models: [], thinking: "low" },
			worker: {
				models: [
					{ model: HAIKU, thinking: "high" },
					{ model: SONNET, thinking: "low" },
				],
				thinking: "medium",
			},
		},
		env: { FAKE_PI_MODE: "rate-limit-model", FAKE_PI_FAIL_MODEL: HAIKU },
	});
	const ui = tuiCtx();
	const updates = [];
	const result = await run(
		tool,
		{ role: "general", task: "fallback widget" },
		undefined,
		(update) => updates.push(update),
		ui.ctx,
	);
	assert.equal(result.isError, true);
	assert.ok(updates.some((update) => update.content[0].text.includes("claude-haiku-5-5 @high")));
	assert.ok(
		updates.every(
			(update) =>
				!update.content[0].text.includes("claude-sonnet-5-5 @low") && !update.content[0].text.includes("↻"),
		),
		"the disabled fallback never appears as a started worker",
	);
	assert.deepEqual(ui.widget(), []);
	assert.equal(ui.updates.length, 0);
});

test("the TUI widget shows the rebuttal stage for a background job", async (t) => {
	const { tool, messages } = setup(t, { config: modelSet([HAIKU, OPUS]) });
	const ui = tuiCtx();
	const result = await run(
		tool,
		{
			role: "general",
			task: "PRIVATE_REBUTTAL_TASK",
			runs: [{ model: HAIKU }, { model: OPUS }],
			rebuttal: true,
			background: true,
		},
		undefined,
		undefined,
		ui.ctx,
	);
	assert.match(text(result), /^Started background job bg1 /);
	await waitFor(() => messages.length === 1, "the background rebuttal answer");
	assert.ok(ui.snapshots.some((snapshot) => snapshot.some((line) => line.includes("R2"))));
	assert.doesNotMatch(ui.snapshots.flat().join("\n"), /PRIVATE_REBUTTAL_TASK|DONE model=/);
	assert.deepEqual(ui.widget(), [], "the widget hides after the rebuttal finishes");
});

test("the TUI widget cleans up on cancellation and session replacement", async (t) => {
	const intervals = trackIntervals(t);
	const main = setup(t, { env: { FAKE_PI_MODE: "hang" } });
	const ui = tuiCtx();
	const { tool, handlers, commands, messages } = main;
	await run(tool, { role: "scout", task: "cancel me", background: true }, undefined, undefined, ui.ctx);
	await waitFor(() => ui.widget().some((line) => line.includes(" bg1 ")), "background widget row");
	assert.equal(intervals.size, 1);
	await commands.delegate.handler("cancel bg1", commandCtx().ctx);
	await waitFor(() => messages.length === 1, "cancelled report");
	assert.deepEqual(ui.widget(), [], "cancellation hides the idle widget");
	assert.equal(intervals.size, 0, "cancellation clears the elapsed timer");

	await run(tool, { role: "scout", task: "session replacement", background: true }, undefined, undefined, ui.ctx);
	await waitFor(() => ui.widget().some((line) => line.includes(" bg2 ")), "second background widget row");
	assert.equal(intervals.size, 1);
	await handlers.session_shutdown({ reason: "new" });
	assert.deepEqual(ui.widget(), [], "session replacement removes the widget");
	assert.equal(intervals.size, 0, "session replacement clears the elapsed timer");
});

test("non-TUI worker execution creates no widget or elapsed timer", async (t) => {
	const intervals = trackIntervals(t);
	let widgetCalls = 0;
	const { tool } = setup(t, { env: { FAKE_PI_MODE: "tool-activity" } });
	const printCtx = {
		...CTX,
		mode: "print",
		ui: { setWidget: () => widgetCalls++ },
	};
	const printed = await run(tool, { role: "scout", task: "not interactive" }, undefined, undefined, printCtx);
	assert.equal(printed.isError, false);
	assert.equal(widgetCalls, 0, "print mode never touches setWidget");
	assert.equal(intervals.size, 0, "non-TUI calls create no timer");
});

test("background: returns a job id at once, then delivers the answer as a message that starts a turn", async (t) => {
	const { tool, messages, messageRenderers } = setup(t);
	const { ctx, statuses } = bgCtx();
	const res = await run(tool, { role: "scout", task: "look around", background: true }, undefined, undefined, ctx);
	assert.equal(res.isError, undefined);
	assert.match(
		text(res),
		/^Started background job bg1 \(.+\)\. Its answer arrives as a later message; \/delegate cancel bg1 stops it\.$/,
	);
	await waitFor(() => messages.length === 1, "the background answer");
	const [{ message, options }] = messages;
	assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
	assert.equal(message.customType, "delegate");
	assert.equal(message.display, true);
	assert.match(message.content, /^Background delegate job bg1:\n\n/);
	assert.ok(message.details.view, "details keep the run view");
	const plain = { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t };
	assert.equal(message.details.job, "bg1");
	assert.equal(message.details.failed, false);
	const drawn = messageRenderers.delegate(message, { expanded: false, outputPad: 1 }, plain).render(200);
	assert.deepEqual(
		drawn.map((l) => l.trimEnd().replace(/\$[\d.]+ \d+s DONE .*/, "$X Ns DONE")),
		[" delegate job bg1", " ✓ claude-session @low $X Ns DONE"],
		"the handback collapses to its job line and its run",
	);
	assert.deepEqual(statuses, [], "no footer status line: the activity widget shows running jobs");
});

for (const unattended of [undefined, "1"])
	test(`background: print and JSON modes refuse a job and launch no worker; a foreground call then runs (ME_PI_UNATTENDED=${unattended})`, async (t) => {
		const marker = scratch("background-refusal-marker");
		const { tool, messages, commands } = setup(t, {
			env: { FAKE_PI_MARKER: marker, ME_PI_UNATTENDED: unattended },
		});
		assert.equal(process.env.ME_PI_UNATTENDED, unattended);
		const launches = () => (existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n").length : 0);
		const ctxFor = (mode: string) => ({ ...CTX, mode, hasUI: false, ui: {} });
		for (const mode of ["print", "json"]) {
			const refused = await run(
				tool,
				{ role: "scout", task: "x", background: true },
				undefined,
				undefined,
				ctxFor(mode),
			);
			assert.equal(refused.isError, true);
			assert.equal(
				text(refused),
				`background: true is refused in ${mode} mode: the run exits when its reply ends, so the job's answer would be lost. Run it in the foreground: call delegate again without background and wait for the answer.`,
			);
		}
		const { ctx: cmd, notes } = commandCtx();
		await commands.delegate.handler("status", cmd);
		assert.match(notes[0][0], /^Running: none\nLast calls: none$/m, "the refused calls recorded no job and no call");

		for (const mode of ["print", "json"])
			for (const params of [
				{ role: "scout", task: "x" },
				{ role: "scout", task: "x", background: false },
			]) {
				const foreground = await run(tool, params, undefined, undefined, ctxFor(mode));
				assert.equal(foreground.isError, false, `${mode} foreground`);
				assert.equal(foreground.details.background, undefined);
				assert.match(text(foreground), /DONE/, "the worker's answer came back in the tool result");
			}
		assert.equal(launches(), 4, "only the four foreground calls launched a worker");
		assert.equal(messages.length, 0, "no background answer was delivered");
	});

test("background: the refusal follows the mode, not ME_PI_UNATTENDED", async (t) => {
	const { tool, messages } = setup(t, { env: { ME_PI_UNATTENDED: "1" } });
	assert.equal(process.env.ME_PI_UNATTENDED, "1");
	const tui = await run(tool, { role: "scout", task: "x", background: true }, undefined, undefined, {
		...tuiCtx().ctx,
		hasUI: true,
	});
	assert.match(text(tui), /^Started background job bg1 /);
	const rpc = await run(tool, { role: "scout", task: "y", background: true }, undefined, undefined, {
		...bgCtx().ctx,
		mode: "rpc",
		hasUI: true,
	});
	assert.match(text(rpc), /^Started background job bg2 /);
	await waitFor(() => messages.length === 2, "both background answers");
});

test("the registered handback renderer keeps BLOCKED lines, counts ones trimmed away, and reads array content", (t) => {
	const { messageRenderers } = setup(t);
	const plain = { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t };
	const view = {
		stage: "Done",
		web: false,
		runs: [{ model: "m", thinking: "low", web: false, done: true, turns: 1, cost: 0, ms: 0, output: "Answer" }],
	};
	const body =
		"Answer\n- BLOCKED: a: x\n[9 bytes cut]\nBLOCKED: b: y\n+4 more BLOCKED in the full answer\nBLOCKED: c: z\nBLOCKED: d: w";
	const content = [{ type: "text", text: `Background delegate job bg2:\n\n${body}` }];
	const drawn = messageRenderers
		.delegate({ content, details: { view } }, { expanded: false, outputPad: 0 }, plain)
		.render(200);
	assert.deepEqual(
		drawn.map((l) => l.trimEnd()),
		[
			"delegate job bg2",
			"✓ m @low $0.0000 0s Answer",
			"- BLOCKED: a: x",
			"BLOCKED: b: y",
			"BLOCKED: c: z",
			"… 5 more BLOCKED lines",
		],
	);
	const failed = messageRenderers
		.delegate(
			{ content: "Background delegate job bg3 failed:\n\n✗ boom", details: {} },
			{ expanded: false, outputPad: 0 },
			plain,
		)
		.render(200);
	assert.deepEqual(
		failed.map((l) => l.trimEnd()),
		["delegate job bg3 failed", "✗ boom"],
	);
});

test("background: the turn's abort does not stop a job; /delegate cancel does, without starting a turn", async (t) => {
	const { tool, messages, commands } = setup(t, { env: { FAKE_PI_MODE: "hang" } });
	const turn = new AbortController();
	const { ctx } = bgCtx();
	await run(tool, { role: "scout", task: "x", background: true }, turn.signal, undefined, ctx);
	turn.abort();
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(messages.length, 0, "still running after the turn was aborted");
	const { ctx: cmd, notes } = commandCtx();
	await commands.delegate.handler("status", cmd);
	assert.match(notes[0][0], /Running \(1\):\n {2}bg1 scout: /);
	await commands.delegate.handler("cancel bg1", cmd);
	assert.equal(notes[1][0], "Cancelling background job bg1.");
	await waitFor(() => messages.length === 1, "the cancelled job's report");
	assert.deepEqual(messages[0].options, { triggerTurn: false, deliverAs: "followUp" });
	assert.match(messages[0].message.content, /^Background delegate job bg1 failed:\n\n✗ stopped: cancelled/);
	await commands.delegate.handler("cancel bg1", cmd);
	assert.equal(notes[2][0], "No running background job bg1.");
	await assert.rejects(commands.delegate.handler("cancel", cmd), /Usage: \/delegate cancel <id>/);
});

test("at most 4 workers run at once across foreground and background calls", async (t) => {
	const { tool, commands, messages } = setup(t, { env: { FAKE_PI_MODE: "hang" } });
	const { ctx } = bgCtx();
	await run(tool, { role: "scout", task: "x", runs: [{}, {}, {}], background: true }, undefined, undefined, ctx);
	const over = await run(tool, { role: "scout", task: "y", runs: [{}, {}] });
	assert.equal(over.isError, true);
	assert.match(text(over), /^3 worker\(s\) already running; at most 4 run at once\./);
	const second = await run(tool, { role: "scout", task: "z", background: true }, undefined, undefined, ctx);
	assert.match(text(second), /^Started background job bg2 /);
	const { ctx: cmd } = commandCtx();
	await commands.delegate.handler("cancel bg1", cmd);
	await commands.delegate.handler("cancel bg2", cmd);
	await waitFor(() => messages.length === 2, "both cancelled reports");
});

test("concurrency counts active workers rather than a call's model entries", async (t) => {
	const { tool, commands, messages } = setup(t, {
		env: {
			FAKE_PI_MODE: "rate-limit-delayed",
			FAKE_PI_FAIL_MODEL: OPUS,
			FAKE_PI_RETRY_DELAY: "60000",
		},
	});
	const { ctx } = bgCtx();
	await run(
		tool,
		{
			role: "general",
			task: "one active worker",
			runs: [{ model: OPUS }, { model: HAIKU }, { model: LUNA }],
			background: true,
		},
		undefined,
		undefined,
		ctx,
	);
	const status = commandCtx();
	await waitFor(() => {
		void commands.delegate.handler("status", status.ctx);
		return status.notes.at(-1)?.[0].match(/^ {4}Worker \d+:/gm)?.length === 1;
	}, "two round-one workers to finish");
	const second = await run(tool, {
		role: "general",
		task: "three available slots",
		runs: [{ model: LUNA }, { model: LUNA }, { model: LUNA }],
	});
	assert.equal(second.isError, false, text(second));
	const { ctx: cmd } = commandCtx();
	await commands.delegate.handler("cancel bg1", cmd);
	await waitFor(() => messages.length === 1, "the cancelled job's report");
});

test("background: a job stopped by session shutdown delivers nothing; background must be a boolean", async (t) => {
	const { tool, handlers, messages } = setup(t, { env: { FAKE_PI_MODE: "hang" } });
	const { ctx } = bgCtx();
	await run(tool, { role: "scout", task: "x", background: true }, undefined, undefined, ctx);
	await handlers.session_shutdown();
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(messages.length, 0);
	const bad = await run(tool, { role: "scout", task: "x", background: "yes" });
	assert.equal(bad.isError, true);
	assert.equal(text(bad), "background must be true or false");
});

test("leaving the session with background jobs running asks first, No by default, and a no keeps the session and the jobs", async (t) => {
	const { tool, handlers, messages } = setup(t, { env: { FAKE_PI_MODE: "hang" } });
	const asked = [];
	let answer: string | undefined = "No, stay in this session";
	const ui = {
		...CTX,
		hasUI: true,
		ui: {
			setStatus: () => {},
			select: async (title, options) => {
				asked.push([title, options]);
				return answer;
			},
		},
	};
	assert.equal(await handlers.session_before_switch({ reason: "new" }, ui), undefined);
	assert.equal(asked.length, 0, "no jobs, no question");
	await run(tool, { role: "scout", task: "x", background: true }, undefined, undefined, bgCtx().ctx);
	await run(tool, { role: "scout", task: "y", background: true }, undefined, undefined, bgCtx().ctx);
	assert.deepEqual(await handlers.session_before_switch({ reason: "new" }, ui), { cancel: true });
	assert.deepEqual(asked[0], [
		"bg1, bg2 still running in the background; leaving this session ends them.",
		["No, stay in this session", "Yes, end them"],
	]);
	assert.deepEqual(await handlers.session_before_fork({ position: "before" }, ui), { cancel: true });
	answer = undefined;
	assert.deepEqual(await handlers.session_before_switch({ reason: "new" }, ui), { cancel: true }, "Escape stays");
	assert.equal(asked.length, 3);
	assert.equal(
		await handlers.session_before_switch({ reason: "resume" }, { ...CTX, hasUI: false }),
		undefined,
		"without a UI the switch goes ahead",
	);
	answer = "Yes, end them";
	assert.equal(await handlers.session_before_switch({ reason: "resume" }, ui), undefined);
	await handlers.session_shutdown({ reason: "resume" });
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(messages.length, 0, "the confirmed switch still ends the jobs");
});

test("background job ids do not repeat after /reload", async (t) => {
	const first = setup(t);
	const one = await run(first.tool, { role: "scout", task: "x", background: true }, undefined, undefined, bgCtx().ctx);
	assert.match(text(one), /^Started background job bg1 /);
	await waitFor(() => first.messages.length === 1, "the first answer");
	const reloaded = setup(t, { keepHistory: true });
	const two = await run(
		reloaded.tool,
		{ role: "scout", task: "y", background: true },
		undefined,
		undefined,
		bgCtx().ctx,
	);
	assert.match(text(two), /^Started background job bg2 /);
	await waitFor(() => reloaded.messages.length === 1, "the second answer");
});
