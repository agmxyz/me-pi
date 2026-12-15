import "./helpers/test-home.ts";
import assert from "node:assert/strict";
import test from "node:test";

const { bashExitCode, eventField, eventRecord, failedWithoutEffect, toolResultText } = await import(
	"../packages/pi-workers/extensions/delegate-provenance.ts"
);

const text = (...parts: string[]) => ({ content: parts.map((t) => ({ type: "text", text: t })) });

test("eventRecord accepts plain objects only", () => {
	for (const value of [undefined, null, 0, "x", true, [], [{ a: 1 }]]) assert.equal(eventRecord(value), undefined);
	const obj = { a: 1 };
	assert.equal(eventRecord(obj), obj);
});

test("eventField distinguishes present-but-undefined from absent", () => {
	assert.deepEqual(eventField(undefined, "k"), { present: false });
	assert.deepEqual(eventField({}, "k"), { present: false });
	assert.deepEqual(eventField({ k: undefined }, "k"), { present: true, value: undefined });
	assert.deepEqual(eventField({ k: null }, "k"), { present: true, value: null });
	assert.deepEqual(eventField(Object.create({ k: 1 }), "k"), { present: false }, "inherited fields are absent");
});

test("bashExitCode accepts the canonical structuredContent.exit_code", () => {
	assert.equal(bashExitCode({ structuredContent: { exit_code: 0 } }), 0);
	assert.equal(bashExitCode({ structuredContent: { exit_code: 2 } }), 2);
});

test("bashExitCode: aliases alone never authorize an exit code", () => {
	for (const result of [
		{ structuredContent: { exitCode: 1 } },
		{ details: { exit_code: 1 } },
		{ details: { exitCode: 1 } },
		{ exit_code: 1 },
		{ exitCode: 1 },
	])
		assert.equal(bashExitCode(result), undefined);
});

test("bashExitCode: agreeing aliases keep the canonical code; any contradiction vetoes it", () => {
	const agree = {
		structuredContent: { exit_code: 3, exitCode: 3 },
		details: { exit_code: 3, exitCode: 3 },
		exit_code: 3,
		exitCode: 3,
	};
	assert.equal(bashExitCode(agree), 3);
	assert.equal(bashExitCode({ structuredContent: { exit_code: 0 }, details: { exitCode: 1 } }), undefined);
	assert.equal(bashExitCode({ structuredContent: { exit_code: 0 }, exitCode: "0" }), undefined);
});

test("bashExitCode: missing, non-integer, non-object, and non-numeric values", () => {
	for (const value of [undefined, null, "x", 1, []]) assert.equal(bashExitCode(value), undefined);
	assert.equal(bashExitCode({ structuredContent: "nope", details: [] }), undefined);
	assert.equal(bashExitCode({ structuredContent: { exit_code: 1.5 } }), undefined);
	assert.equal(bashExitCode({ structuredContent: { exit_code: Number.NaN } }), undefined);
	assert.equal(
		bashExitCode({
			structuredContent: { exit_code: "1", exitCode: "secret-token" },
			details: { exit_code: true, exitCode: null },
			exit_code: { nested: 1 },
			exitCode: undefined,
		}),
		undefined,
	);
	assert.equal(bashExitCode({ structuredContent: { exit_code: "1234" } }), undefined);
});

test("toolResultText joins text parts and ignores the rest", () => {
	assert.equal(toolResultText(undefined), undefined);
	assert.equal(toolResultText({ content: "x" }), undefined);
	assert.equal(toolResultText({ content: [] }), undefined);
	assert.equal(
		toolResultText({ content: [{ type: "image", data: "x" }, null, { type: "text", text: 1 }] }),
		undefined,
	);
	assert.equal(
		toolResultText({ content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] }),
		"a\nb",
	);
	const long = "x".repeat(100_000);
	assert.equal(toolResultText(text(long)), long, "no truncation at this layer");
});

test("failedWithoutEffect: read-only tools and web reads are replay-safe", () => {
	for (const tool of ["read", "grep", "find", "ls", "Skill", "web_search", "fetch_content", "get_search_content"])
		assert.equal(failedWithoutEffect(tool, undefined), true, tool);
	assert.equal(failedWithoutEffect("bash", undefined), false, "a non-read-only tool remains disqualifying");
});

test("failedWithoutEffect: other failures may have had effects", () => {
	assert.equal(failedWithoutEffect("edit", text("EACCES: permission denied")), false);
	assert.equal(failedWithoutEffect("edit", text("prefix Could not edit file: a.ts")), false, "anchored at start");
	assert.equal(failedWithoutEffect("edit", undefined), false);
	assert.equal(failedWithoutEffect("write", text("Could not edit file: a.ts")), false);
	assert.equal(failedWithoutEffect("bash", text("No changes made to a.ts")), false);
	assert.equal(failedWithoutEffect("Read", text("x")), false, "case-sensitive tool names");
});

test("failedWithoutEffect matches every rejection the installed Pi's edit tool makes before writing", async () => {
	const { createEditToolDefinition } = await import("@earendil-works/pi-coding-agent");
	const file = "/contract/a.ts";
	const run = async (edits: { oldText: string; newText: string }[], accessible = true) => {
		const writes: string[] = [];
		const tool = createEditToolDefinition("/contract", {
			operations: {
				access: async () => {
					if (!accessible) throw Object.assign(new Error("missing"), { code: "ENOENT" });
				},
				readFile: async () => Buffer.from("alpha\nbeta\nbeta\ngamma\n"),
				writeFile: async (path) => {
					writes.push(path);
				},
			},
		});
		const outcome = await tool.execute("c", { path: file, edits }, undefined, undefined, undefined as any).then(
			(result) => ({ rejected: false as const, result }),
			(error: Error) => ({ rejected: true as const, result: text(error.message) }),
		);
		return { ...outcome, writes };
	};
	const edit = (oldText: string, newText = "x") => ({ oldText, newText });
	const rejections: [string, { oldText: string; newText: string }[], boolean?][] = [
		["no edits", []],
		["file not accessible", [edit("alpha")], false],
		["text not found", [edit("delta")]],
		["text not found among edits", [edit("alpha"), edit("delta")]],
		["duplicate match", [edit("beta")]],
		["duplicate match among edits", [edit("alpha"), edit("beta")]],
		["empty oldText", [edit("")]],
		["empty oldText among edits", [edit("alpha"), edit("")]],
		["overlapping edits", [edit("alpha\nbeta\nbeta"), edit("beta\ngamma")]],
		["no change", [edit("alpha", "alpha")]],
		["no change among edits", [edit("alpha", "alpha"), edit("gamma", "gamma")]],
	];
	for (const [name, edits, accessible] of rejections) {
		const { rejected, result, writes } = await run(edits, accessible);
		assert.equal(rejected, true, name);
		assert.deepEqual(writes, [], name);
		assert.equal(failedWithoutEffect("edit", result), true, `${name}: ${toolResultText(result)}`);
	}
	const success = await run([edit("alpha", "omega")]);
	assert.equal(success.rejected, false);
	assert.deepEqual(success.writes, [file]);
	assert.equal(failedWithoutEffect("edit", success.result), false);
});
