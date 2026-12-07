import "./helpers/test-home.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

initTheme(undefined, false);

const { activityWidget, progressLines, renderCall, renderHandback, renderResult } = await import(
	"../packages/pi-workers/extensions/delegate-render.ts"
);

const theme = { fg: (_color, text) => `\x1b[31m${text}\x1b[39m`, bold: (text) => `\x1b[1m${text}\x1b[22m` };
const bgAnsi = { toolPendingBg: "\x1b[44m", toolSuccessBg: "\x1b[42m", toolErrorBg: "\x1b[41m" };
const toolTheme = {
	...theme,
	bg: (color, text) => `${bgAnsi[color]}${text}\x1b[49m`,
};
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
const draw = (component, width) => component.render(width).map(strip);
function assertFits(component, width) {
	for (const line of component.render(width))
		assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${line}`);
}

const run = (over = {}) => ({
	model: "anthropic/claude-haiku-5-5",
	thinking: "low",
	web: false,
	done: true,
	turns: 2,
	cost: 0.0017,
	ms: 6000,
	output: "First line of the answer.\nSecond line with **detail**.",
	...over,
});
const long = "x".repeat(300);
const FARMER = { emoji: "🧑🏽‍🌾", phrase: "doing honest work" };
const ELF = { emoji: "🧝🏻", phrase: "what do your elf-eyes see?" };

test("worker rows use one-cell status glyphs and no flavor copy", () => {
	const view = {
		stage: "Workers",
		web: false,
		runs: [run({ done: false, lastTool: "read a.ts" }), run({}), run({ failure: "exit 1" })],
	};
	assert.deepEqual(progressLines(view), [
		"● claude-haiku-5-5 @low 6s · turn 2 · $0.0017 · read a.ts",
		"✓ claude-haiku-5-5 @low turn 2 · $0.0017",
		"✗ claude-haiku-5-5 @low turn 2 · $0.0017",
	]);
	assert.doesNotMatch(progressLines(view).join("\n"), /doing honest work|elf-eyes/u);
});

test("running rows use deterministic live elapsed time and omit zero time and cost", (t) => {
	t.mock.method(Date, "now", () => 176_000);
	const view = {
		stage: "Workers",
		web: false,
		runs: [
			run({ done: false, startedAt: 0, turns: 14, cost: 0.3804, lastTool: "read" }),
			run({ done: false, ms: 0, turns: 0, cost: 0 }),
		],
	};
	assert.deepEqual(progressLines(view), [
		"● claude-haiku-5-5 @low 176s · turn 14 · $0.3804 · read",
		"● claude-haiku-5-5 @low turn 0",
	]);
});

test("an active run shows ● with its last tool, whatever the role", () => {
	const view = { stage: "Workers", web: false, runs: [run({ done: false, lastTool: "read" })] };
	assert.deepEqual(
		draw(renderResult({ content: [], details: { view } }, { expanded: false, isPartial: true }, theme), 200),
		["● claude-haiku-5-5 @low 6s · turn 2 · $0.0017 · read"],
	);
});

test("a session entry saved with a persona renders safely and drops the old flavor copy", () => {
	const legacy = (over, persona) => ({ ...run(over), persona });
	const done = {
		stage: "Done",
		web: false,
		runs: [legacy({}, FARMER), legacy({ failure: "exit 1" }, ELF)],
	};
	const result = renderResult({ content: [], details: { view: done } }, { expanded: false, isPartial: false }, theme);
	assert.deepEqual(draw(result, 200), [
		"✓ claude-haiku-5-5 @low $0.0017 6s First line of the answer.",
		"✗ claude-haiku-5-5 @low $0.0017 6s exit 1",
	]);
	const progress = {
		stage: "Workers",
		web: false,
		runs: [legacy({ done: false, lastTool: "read" }, ELF), legacy({ done: false, lastTool: "grep" }, FARMER)],
	};
	const partial = renderResult(
		{ content: [], details: { view: progress } },
		{ expanded: false, isPartial: true },
		theme,
	);
	assert.deepEqual(draw(partial, 200), [
		"● claude-haiku-5-5 @low 6s · turn 2 · $0.0017 · read",
		"● claude-haiku-5-5 @low 6s · turn 2 · $0.0017 · grep",
	]);
	for (const component of [result, partial]) {
		const text = draw(component, 200).join("\n");
		assert.doesNotMatch(text, /\u200d|[🏻🏼🏽🏾🏿]|doing honest work|elf-eyes/u);
		for (let width = 1; width <= 20; width++) assertFits(component, width);
	}
	const expanded = renderResult({ content: [], details: { view: done } }, { expanded: true, isPartial: false }, theme);
	assert.doesNotMatch(draw(expanded, 200).join("\n"), /doing honest work|elf-eyes/u);
});

test("no chef, farmer, or elf emoji and no flavor copy remain in the worker extensions", async () => {
	const { readdir, readFile } = await import("node:fs/promises");
	const dir = new URL("../packages/pi-workers/extensions/", import.meta.url);
	for (const name of await readdir(dir)) {
		const source = await readFile(new URL(name, dir), "utf8");
		assert.doesNotMatch(source, /\u{1F373}|\\u\{1F373\}|time to cook|doing honest work|elf-eyes/iu, name);
	}
	const render = await readFile(new URL("delegate-render.ts", dir), "utf8");
	assert.doesNotMatch(
		render,
		/\u{1F33E}|\\u\{1F33E\}|\u{1F9DD}|\\u\{1F9DD\}|\u200d|\\u200d|[\u{1F3FB}-\u{1F3FF}]|pickPersona|SKIN_TONES|DEFAULT_PERSONA/u,
	);
});

test("the activity widget is compact, bounded, themed, sanitized, and Unicode-width-safe", () => {
	const colors = [];
	const widgetTheme = {
		fg: (color, text) => {
			colors.push(color);
			return `\x1b[31m${text}\x1b[39m`;
		},
	};
	const startedAt = Date.now() - 2500;
	const rows = Array.from({ length: 6 }, (_, index) => ({
		job: "bg1",
		worker: index + 1,
		workerCount: 6,
		model: "anthropic/claude-haiku-5-5",
		thinking: "low",
		startedAt,
		lastTool: index === 0 ? "read" : "grep",
		stage: index === 0 ? "Rebuttal" : "Workers",
	}));
	const component = activityWidget(() => rows, widgetTheme);
	const lines = draw(component, 200);
	assert.equal(lines.length, 5, "at most four workers and an overflow count, no heading");
	assert.match(lines[0], /^● bg1#1 claude-haiku-5-5 R2 @low 2s · read$/);
	assert.ok(lines[3].startsWith("● bg1#4 claude-haiku-5-5 "), "every background worker keeps its job id");
	const withoutElapsed = (line) => line.replace(/@low \d+s/, "@low <elapsed>");
	assert.deepEqual(
		draw(component, 200).map(withoutElapsed),
		lines.map(withoutElapsed),
		"a rerender keeps each worker's row",
	);
	assert.doesNotMatch(lines.join("\n"), /doing honest work|elf-eyes/u);
	assert.equal(lines[4], "… 2 more workers");
	assert.ok(colors.includes("warning") && colors.includes("accent"));
	assert.ok(colors.includes("dim") && colors.includes("toolTitle"));
	for (const width of [1, 2, 8, 14, 20, 40]) assertFits(component, width);
	assert.deepEqual(activityWidget(() => [], widgetTheme).render(80), []);

	const hostile = activityWidget(
		() => [
			{
				...rows[0],
				job: "bg\u001b[31m\nsecond",
				model: "provider/model\u001b[2J",
				lastTool: "read\n",
			},
		],
		widgetTheme,
	);
	const hostileText = draw(hostile, 200).join("\n");
	assert.match(hostileText, /bg second/);
	assert.doesNotMatch(hostileText, /\u001b/);
});

test("a foreground row shows only the model, without a call id, role, or provider", () => {
	const component = activityWidget(
		() => [
			{
				worker: 1,
				workerCount: 1,
				model: "openai-codex/gpt-6-luna",
				thinking: "low",
				startedAt: Date.now(),
				stage: "Workers",
			},
		],
		theme,
	);
	const [row] = draw(component, 90);
	assert.match(row, /^● gpt-6-luna @low/u);
	assert.match(row, /gpt-6-luna @low/);
	assert.doesNotMatch(row, /\/|\bfg\d|general|call_|fc_/, "no provider, call id, or role");
	assert.doesNotMatch(row, /doing honest work|elf-eyes/u);
	assertFits(component, 90);
});

test("the call preview trims default labels and keeps explicit roles, models, thinking, and badges", () => {
	const call = renderCall(
		{
			task: "Find the bug\nwith more lines",
			web: true,
			rebuttal: true,
			output: true,
			runs: [{ model: "anthropic/claude-haiku-5-5", thinking: "low" }, { model: "anthropic/claude-sonnet-5-5" }],
		},
		theme,
	);
	assert.deepEqual(draw(call, 200), [
		"delegate claude-haiku-5-5@low, claude-sonnet-5-5 [web, rebuttal, output] Find the bug",
	]);
	assert.deepEqual(draw(renderCall({ role: "scout", task: "x" }, theme), 200), ["delegate scout x"]);
	assert.deepEqual(draw(renderCall({ role: "reviewer", task: "x" }, theme), 200), ["delegate reviewer x"]);
	assert.deepEqual(draw(renderCall({ role: "general", task: "x" }, theme), 200), ["delegate x"]);
	assert.deepEqual(draw(renderCall({ task: "x", runs: [{ thinking: "high" }] }, theme), 200), ["delegate @high x"]);
	assert.deepEqual(
		draw(
			renderCall(
				{ task: "Re-review the final commit", resume: "w7", runs: [{ model: "kimi/k3.1-pro", thinking: "high" }] },
				theme,
			),
			200,
		),
		["delegate k3.1-pro@high [resume:w7] Re-review the final commit"],
	);
	assert.deepEqual(draw(renderCall({}, theme), 200), ["delegate ..."]);
	for (const width of [10, 40]) assertFits(renderCall({ task: long, runs: [{ model: long }] }, theme), width);
});

test("truncation ellipses retain the pending, success, and error tool backgrounds", () => {
	const statuses = [
		{
			name: "pending",
			background: "toolPendingBg",
			component: () => renderCall({ task: long }, toolTheme, { isPartial: true, isError: false }),
		},
		{
			name: "success",
			background: "toolSuccessBg",
			component: () =>
				renderResult(
					{ content: [], details: { view: { stage: "Done", web: false, runs: [run({ output: long })] } } },
					{ expanded: false, isPartial: false },
					toolTheme,
					{ isPartial: false, isError: false },
				),
		},
		{
			name: "error",
			background: "toolErrorBg",
			component: () =>
				renderResult(
					{ content: [], details: { view: { stage: "Done", web: false, runs: [run({ failure: long })] } } },
					{ expanded: false, isPartial: false },
					toolTheme,
					{ isPartial: false, isError: true },
				),
		},
	];

	for (const { name, background, component: makeComponent } of statuses) {
		const component = makeComponent();
		const width = 80;
		const line = component.render(width)[0];
		assert.ok(line.includes(`\x1b[0m${bgAnsi[background]}...\x1b[49m\x1b[0m`), `${name}: ${JSON.stringify(line)}`);
		for (const bound of [1, 8, 40, width]) assertFits(component, bound);
	}

	const plainTheme = { fg: (_color, text) => text, bold: (text) => text };
	const plainLine = renderCall({ role: "scout", task: long }, plainTheme).render(40)[0];
	assert.equal(strip(plainLine), `delegate scout ${"x".repeat(22)}...`);
	assert.doesNotMatch(plainLine, /\x1b\[(?:41|42|44)m/);
});

test("progress shows the stage and one line per run; the plain text is what non-TUI modes get", () => {
	const view = {
		stage: "Rebuttal",
		web: true,
		runs: [
			run({ done: false, lastTool: "read src/a.ts" }),
			run({ done: false, model: "anthropic/claude-sonnet-5-5", thinking: "off" }),
			run({ failure: "exit 1" }),
			run({}),
		],
	};
	assert.deepEqual(progressLines(view), [
		"Rebuttal [web]",
		"● claude-haiku-5-5 @low 6s · turn 2 · $0.0017 · read src/a.ts",
		"● claude-sonnet-5-5 @off 6s · turn 2 · $0.0017",
		"✗ claude-haiku-5-5 @low turn 2 · $0.0017",
		"✓ claude-haiku-5-5 @low turn 2 · $0.0017",
	]);
	assert.equal(progressLines({ ...view, stage: "Workers" })[0], "[web]");
	assert.doesNotMatch(progressLines(view).join("\n"), /--\*/);
	const partial = renderResult({ content: [], details: { view } }, { expanded: false, isPartial: true }, theme);
	assert.deepEqual(draw(partial, 200), progressLines(view));
	for (const width of [8, 30]) assertFits(partial, width);
});

test("expanded partial progress shows bounded per-run activity while collapsed progress stays compact", () => {
	const view = {
		stage: "Workers",
		web: false,
		runs: [
			run({
				model: "provider/worker-a",
				thinking: "high",
				done: false,
				turns: 1,
				lastTool: "read",
				activity: ["grep", "read"],
				output: "ANSWER_SECRET",
			}),
			run({
				model: "provider/worker-b",
				thinking: "low",
				failure: "exit 1",
				lastTool: "web_search",
				activity: ["web_search"],
			}),
		],
	};
	const collapsed = renderResult({ content: [], details: { view } }, { expanded: false, isPartial: true }, theme);
	assert.deepEqual(draw(collapsed, 200), [
		"● worker-a @high 6s · turn 1 · $0.0017 · read",
		"✗ worker-b @low turn 2 · $0.0017 · web_search",
	]);
	const expanded = renderResult({ content: [], details: { view } }, { expanded: true, isPartial: true }, theme);
	assert.deepEqual(draw(expanded, 200), [
		"● worker-a @high 6s · turn 1 · $0.0017 · read",
		"  grep",
		"  read",
		"✗ worker-b @low turn 2 · $0.0017 · web_search",
		"  web_search",
	]);
	assert.doesNotMatch(draw(expanded, 200).join("\n"), /ANSWER_SECRET/);
	for (const width of [8, 20, 40]) assertFits(expanded, width);

	const unusual = renderResult(
		{
			content: [],
			details: { view: { ...view, runs: [run({ done: false, lastTool: "🚀\nread", activity: ["工具 e\u0301"] })] } },
		},
		{ expanded: true, isPartial: true },
		theme,
	);
	for (const width of [1, 8, 20]) assertFits(unusual, width);
});

test("a collapsed result has one line per run, its first answer line or its problem, and the footer", () => {
	const view = {
		stage: "Done",
		web: true,
		runs: [
			run({ web: true }),
			run({ failure: "stopped: timeout after 300s", output: "partial" }),
			run({ round2Failure: "rate limited" }),
			run({ outDir: "/tmp/out", files: ["a.md (3 B)", "b.md (4 B)"] }),
			run({ output: "" }),
			run({ output: "## **Bold** and `code`\nmore" }),
		],
		footer: "Total: 5 runs, $0.0085.",
	};
	const result = renderResult({ content: [], details: { view } }, { expanded: false, isPartial: false }, theme);
	assert.deepEqual(draw(result, 200), [
		"✓ claude-haiku-5-5 @low web $0.0017 6s First line of the answer.",
		"✗ claude-haiku-5-5 @low $0.0017 6s stopped: timeout after 300s",
		"✗ claude-haiku-5-5 @low $0.0017 6s round 2 failed: rate limited (round-1 answer kept)",
		"✓ claude-haiku-5-5 @low $0.0017 6s · 2 files First line of the answer.",
		"✓ claude-haiku-5-5 @low $0.0017 6s (empty answer)",
		"✓ claude-haiku-5-5 @low $0.0017 6s Bold and code",
		"Total: 5 runs, $0.0085.",
	]);
	for (const width of [12, 50]) assertFits(result, width);
});

test("an expanded result shows each answer as Markdown, its problem, and its files, within the width", () => {
	const view = {
		stage: "Done",
		web: false,
		runs: [
			run({ output: `# Findings\n\n- ${long}` }),
			run({ round2Failure: "rate limited", outDir: `/tmp/${long}`, files: [] }),
		],
		footer: `Round-1 answers: /tmp/${long}`,
	};
	const result = renderResult({ content: [], details: { view } }, { expanded: true, isPartial: false }, theme);
	const text = draw(result, 60).join("\n");
	assert.match(text, /^✓ claude-haiku-5-5 @low \$0\.0017 6s\n/);
	assert.match(text, /Findings/);
	assert.ok(text.includes("x".repeat(40)), "the long answer is wrapped, not cut");
	assert.match(text, /round 2 failed: rate limited \(round-1 answer kept\)/);
	assert.ok(text.replace(/\s/g, "").includes(`Filesin/tmp/${long}:nonewritten`), text);
	assert.match(text, /Round-1 answers:/);
	for (const width of [20, 60]) assertFits(result, width);
});

const none = { kept: [], more: 0 };
const handback = (text, details, expanded = false, blocked = none, outputPad = 0) =>
	renderHandback(text, details, blocked, { expanded, outputPad }, theme);

test("a background handback collapses to its job line and one line per run; expanded shows the full answer", () => {
	const answer = `# Findings\n\n${"- point\n".repeat(40)}`;
	const view = { stage: "Done", web: false, runs: [run({ output: answer })], footer: "Total: $0.0017." };
	const text = `Background delegate job bg3:\n\n${answer}`;
	const collapsed = handback(text, { view });
	assert.deepEqual(
		draw(collapsed, 200).map((l) => l.trimEnd()),
		["delegate job bg3", "✓ claude-haiku-5-5 @low $0.0017 6s Findings", "Total: $0.0017."],
	);
	assertFits(collapsed, 12);
	assert.deepEqual(
		draw(handback(text, { view, job: "bg7", failed: true }, false, none, 2), 200).map((l) => l.trimEnd()),
		["  delegate job bg7 failed", "  ✓ claude-haiku-5-5 @low $0.0017 6s Findings", "  Total: $0.0017."],
	);
	assertFits(handback(text, { view }, false, none, 2), 12);
	const expanded = draw(handback(text, { view }, true), 80);
	assert.equal(expanded.filter((l) => l.includes("point")).length, 40);
	assertFits(handback(text, { view }, true), 30);
});

test("a collapsed handback keeps the BLOCKED lines it is given, counts the rest, and drops them when expanded", () => {
	const output = "Done.\n\n- BLOCKED: step 2: no access\n- BLOCKED: step 3: no key";
	const view = { stage: "Done", web: false, runs: [run({ output })] };
	const blocked = { kept: ["BLOCKED: step 2: no access", `BLOCKED: step 3: ${long}`], more: 2 };
	const collapsed = handback("Background delegate job bg6:\n\nx", { view }, false, blocked);
	assert.deepEqual(
		draw(collapsed, 60)
			.slice(2)
			.map((l) => l.trimEnd()),
		["BLOCKED: step 2: no access", `BLOCKED: step 3: ${"x".repeat(40)}...`, "… 2 more BLOCKED lines"],
	);
	assertFits(collapsed, 20);
	const warn = { ...theme, fg: (color, text) => (color === "warning" ? `<w>${text}</w>` : text) };
	const lines = renderHandback("x", { view }, blocked, { expanded: true, outputPad: 0 }, warn).render(60).map(strip);
	assert.equal(lines.filter((l) => l.includes("BLOCKED: step 2: no access")).length, 1);
	assert.equal(lines.filter((l) => l.includes("BLOCKED: step 3: no key")).length, 1);
	assert.ok(!lines.some((l) => l.includes("<w>") || l.includes("more BLOCKED")), lines.join("\n"));
});

test("a failed handback without a view names the failure and shows its text, capped when collapsed", () => {
	const lines = draw(handback("Background delegate job bg4 failed:\n\n✗ worker died\n1\n2\n3\n4\n5\n6", {}), 200);
	assert.deepEqual(
		lines.map((l) => l.trimEnd()),
		["delegate job bg4 failed", "✗ worker died", "1", "2", "3", "4", "\u2026 (2 more lines)"],
	);
	assert.deepEqual(
		draw(handback("Background delegate job bg5:\n\nplain", undefined), 200).map((l) => l.trimEnd()),
		["delegate job bg5", "plain"],
	);
});

test("results without a view (refused calls, older sessions) show their text", () => {
	const result = renderResult(
		{ content: [{ type: "text", text: "role must be one of general\nsecond" }] },
		{ expanded: false, isPartial: false },
		theme,
	);
	assert.deepEqual(
		draw(result, 200).map((l) => l.trimEnd()),
		["role must be one of general", "second"],
	);
	assertFits(result, 10);

	const lines = ["1", "2", "3", "4", "5", "6", "7", long].join("\n");
	const many = (expanded) =>
		renderResult({ content: [{ type: "text", text: lines }] }, { expanded, isPartial: false }, theme);
	assert.deepEqual(
		draw(many(false), 200).map((l) => l.trimEnd()),
		["1", "2", "3", "4", "5", "\u2026 (3 more lines)"],
	);
	const expanded = draw(many(true), 40).join("");
	assert.ok(expanded.replace(/\s/g, "").endsWith(long), "expanded wraps long lines instead of cutting them");
	assertFits(many(true), 40);
});

test("line breaks inside a single line are flattened; previews skip code fences", () => {
	const view = {
		stage: "Done",
		web: false,
		runs: [run({ failure: "exit 1: first\nsecond\rthird" }), run({ output: "```ts\nconst x = 1;\n```" })],
	};
	const result = renderResult({ content: [], details: { view } }, { expanded: false, isPartial: false }, theme);
	const raw = result.render(200);
	assert.equal(raw.length, 2);
	assert.ok(
		raw.every((l) => !/[\r\n]/.test(l)),
		JSON.stringify(raw),
	);
	assert.deepEqual(draw(result, 200), [
		"\u2717 claude-haiku-5-5 @low $0.0017 6s exit 1: first second third",
		"\u2713 claude-haiku-5-5 @low $0.0017 6s const x = 1;",
	]);
	const progress = renderResult(
		{
			content: [],
			details: { view: { ...view, stage: "Workers", runs: [run({ done: false, lastTool: "grep a\nb" })] } },
		},
		{ expanded: false, isPartial: true },
		theme,
	);
	assert.deepEqual(draw(progress, 200), ["● claude-haiku-5-5 @low 6s · turn 2 · $0.0017 · grep a b"]);
});

test("no delegate row draws a line wider than the terminal at widths 1 to 20", () => {
	const status = { isPartial: false, isError: false };
	const done = (runs, footer = `Total: ${long}`) => ({
		details: { view: { stage: "Done", web: true, runs, footer } },
	});
	const runs = [
		run({ web: true, output: `# ${long}\n\n- ${long}\n\n\`\`\`\n${long}\n\`\`\`` }),
		run({ failure: long }),
		run({ round2Failure: long, outDir: `/tmp/${long}`, files: ["a.md (3 B)"] }),
		run({ done: false, lastTool: long, activity: [long, "read"] }),
	];
	const progress = { details: { view: { stage: "Rebuttal", web: true, runs } } };
	const plainText = { content: [{ type: "text", text: `${long}\n${"line\n".repeat(9)}` }] };
	const blocked = { kept: [`BLOCKED: ${long}`], more: 3 };
	const rows = {
		call: renderCall(
			{ role: "scout", task: long, web: true, rebuttal: true, output: true, runs: [{ model: long }] },
			toolTheme,
			status,
		),
		progress: renderResult({ content: [], ...progress }, { expanded: false, isPartial: true }, toolTheme, status),
		"progress expanded": renderResult(
			{ content: [], ...progress },
			{ expanded: true, isPartial: true },
			toolTheme,
			status,
		),
		collapsed: renderResult({ content: [], ...done(runs) }, { expanded: false, isPartial: false }, toolTheme, status),
		expanded: renderResult({ content: [], ...done(runs) }, { expanded: true, isPartial: false }, toolTheme, status),
		"without a view": renderResult({ content: plainText.content }, { expanded: false, isPartial: false }, toolTheme),
		"without a view expanded": renderResult(
			{ content: plainText.content },
			{ expanded: true, isPartial: false },
			toolTheme,
		),
		handback: handback(
			`Background delegate job bg3:\n\n${long}`,
			{ ...done(runs).details, job: long },
			false,
			blocked,
			2,
		),
		"handback expanded": handback("x", done(runs).details, true, blocked, 2),
		"handback without a view": handback(
			`Background delegate job bg4 failed:\n\n${plainText.content[0].text}`,
			{},
			false,
			blocked,
			2,
		),
		widget: activityWidget(
			() => [
				{
					job: "bg12",
					worker: 1,
					workerCount: 2,
					model: long,
					thinking: "high",
					startedAt: Date.now(),
					lastTool: long,
					stage: "Rebuttal",
				},
			],
			theme,
		),
	};
	for (const [kind, component] of Object.entries(rows)) {
		const over = component.render(20).length > 0 ? [] : ["draws nothing at width 20"];
		for (let width = 1; width <= 20; width++)
			for (const line of component.render(width))
				if (visibleWidth(line) > width) over.push(`${width}: ${strip(line)}`);
		assert.deepEqual(over, [], kind);
	}
});
