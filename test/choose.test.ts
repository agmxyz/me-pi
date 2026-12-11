import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";

const { default: registerChoose, CANCELLED, NO_USER } = await import("../extensions/choose.ts");

const ESC = "\x1b";
const ENTER = "\r";
const DOWN = "\x1b[B";
const TAB = "\t";
const UP = "\x1b[A";

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

function setup() {
	let tool: any;
	registerChoose({
		registerTool: (definition: any) => {
			tool = definition;
		},
	} as any);
	const call = async (questions: any[], keys: string[], mode = "tui") => {
		const screens: string[] = [];
		const ui = {
			custom: (factory: any) =>
				new Promise((resolve, reject) => {
					let closed = false;
					const dialog = factory({ requestRender() {} }, theme, {}, (value: unknown) => {
						closed = true;
						resolve(value);
					});
					screens.push(dialog.render(60).join("\n"));
					for (const key of keys) {
						dialog.handleInput(key);
						screens.push(dialog.render(60).join("\n"));
					}
					if (!closed) reject(new Error("dialog still open after the last key"));
				}),
		};
		const result = await tool.execute("c", { questions }, undefined, undefined, { mode, ui });
		const text = result.content.map((part: any) => part.text).join("\n");
		const transcript = tool
			.renderResult(result, {}, theme)
			.render(200)
			.map((line: string) => line.trimEnd())
			.join("\n");
		return { text, transcript, screens, result };
	};
	return { call, tool: () => tool };
}

const purpose = {
	id: "purpose",
	title: "Purpose",
	body: "What is it for?",
	options: [{ label: "Yes, general", description: "Fits most uses" }, { label: "No, narrow" }],
};
const naming = { id: "naming", title: "Naming", options: [{ label: "short" }, { label: "long" }] };

test("outside the TUI the tool is registered but refuses at call time", async () => {
	const s = setup();
	assert.equal(s.tool().name, "choose");
	for (const mode of ["print", "json", "rpc"]) {
		const { text } = await s.call([purpose], [], mode);
		assert.equal(text, NO_USER);
	}
});

test("the first option renders as recommended and Type my own comes last", async () => {
	const { screens, text, transcript } = await setup().call([purpose], [ENTER]);
	assert.match(screens[0], /> 1\. Yes, general \(recommended\)/);
	assert.match(screens[0], / {2}2\. No, narrow\n/);
	assert.match(screens[0], / {2}3\. Type my own/);
	assert.match(screens[0], /Fits most uses/);
	assert.equal(text, "purpose: Yes, general");
	assert.equal(transcript, "Purpose → Yes, general (recommended)");
});

test("a later option returns its exact label with no recommended mark", async () => {
	const { text, transcript } = await setup().call([purpose], [DOWN, ENTER]);
	assert.equal(text, "purpose: No, narrow");
	assert.equal(transcript, "Purpose → No, narrow");
});

test("Type my own opens a text input and returns the typed text", async () => {
	const { screens, text, transcript } = await setup().call([purpose], [DOWN, DOWN, ENTER, ..."my way", ENTER]);
	assert.match(screens.at(-2) ?? "", /my way/);
	assert.equal(text, 'purpose: typed: "my way"');
	assert.equal(transcript, 'Purpose → typed: "my way"');
});

test("Esc cancels the whole dialog with no partial choices", async () => {
	const single = await setup().call([purpose], [ESC]);
	assert.equal(single.text, CANCELLED);
	assert.equal(single.transcript, CANCELLED);
	const typing = await setup().call([purpose], [DOWN, DOWN, ENTER, ..."abc", ESC]);
	assert.equal(typing.text, CANCELLED);
	const partial = await setup().call([purpose, naming], [ENTER, ESC]);
	assert.equal(partial.text, CANCELLED);
	assert.equal(partial.result.details, undefined);
});

test("several questions render as tabs and return one result per question after Submit", async () => {
	const { screens, text, transcript } = await setup().call(
		[purpose, naming],
		[ENTER, DOWN, DOWN, ENTER, ..."medium", ENTER, ENTER],
	);
	assert.match(screens[0], /□ Purpose .*□ Naming .*✓ Submit/);
	assert.match(screens.at(-2) ?? "", /■ Purpose .*■ Naming .*✓ Submit/);
	assert.equal(text, 'purpose: Yes, general\nnaming: typed: "medium"');
	assert.equal(transcript, 'Purpose → Yes, general (recommended)\nNaming → typed: "medium"');
});

test("Submit waits until every question has a choice", async () => {
	const { screens, text } = await setup().call([purpose, naming], [TAB, TAB, ENTER, TAB, ENTER, ENTER, ENTER]);
	assert.match(screens[3], /Naming: unanswered/);
	assert.equal(text, "purpose: Yes, general\nnaming: short");
});

test("Enter on empty typed text goes back to the options", async () => {
	const { screens, text } = await setup().call([purpose], [DOWN, DOWN, ENTER, ENTER, UP, ENTER]);
	assert.match(screens[3], /empty goes back/);
	assert.doesNotMatch(screens[4], /empty goes back/);
	assert.equal(text, "purpose: No, narrow");
});

test("two questions with the same id keep separate choices", async () => {
	const twin = { ...naming, id: "purpose" };
	const { text } = await setup().call([purpose, twin], [ENTER, DOWN, ENTER, ENTER]);
	assert.equal(text, "purpose: Yes, general\npurpose: long");
});

test("an aborted turn closes the dialog as cancelled", async () => {
	const s = setup();
	const controller = new AbortController();
	let closed: unknown = "open";
	const ui = {
		custom: (factory: any) =>
			new Promise((resolve, reject) => {
				factory({ requestRender() {} }, theme, {}, (value: unknown) => {
					closed = value;
					resolve(value);
				});
				controller.abort();
				if (closed === "open") reject(new Error("dialog still open after abort"));
			}),
	};
	const result = await s
		.tool()
		.execute("c", { questions: [purpose] }, controller.signal, undefined, { mode: "tui", ui });
	assert.equal(closed, undefined);
	assert.equal(result.content[0].text, CANCELLED);
});

test("a turn aborted before the call opens no dialog", async () => {
	const controller = new AbortController();
	controller.abort();
	const ui = {
		custom: () => Promise.reject(new Error("dialog opened")),
	};
	const result = await setup()
		.tool()
		.execute("c", { questions: [purpose] }, controller.signal, undefined, { mode: "tui", ui });
	assert.equal(result.content[0].text, CANCELLED);
});

test("no dialog line is wider than the width it renders at", async () => {
	const long = { id: "x", title: "T".repeat(80), body: "word ".repeat(40), options: [{ label: "L".repeat(90) }] };
	const { screens } = await setup().call([long, naming], [DOWN, ENTER, ..."x".repeat(90), ENTER, ENTER, ESC]);
	for (const screen of screens) for (const line of screen.split("\n")) assert.ok(visibleWidth(line) <= 60, line);
});
