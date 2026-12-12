import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
	Input,
	Key,
	matchesKey,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

const TYPE_MY_OWN = "Type my own";
export const CANCELLED = "cancelled: nothing chosen; ask in your reply";
export const NO_USER = "no interactive user; ask in your reply";

type Option = { label: string; description?: string };
type Question = { id: string; title: string; body?: string; options: Option[] };
type Choice = { id: string; title: string; label: string; typed: boolean; recommended: boolean };

const picked = (choice: Choice) => (choice.typed ? `typed: ${JSON.stringify(choice.label)}` : choice.label);

const transcriptLine = (choice: Choice) =>
	`${choice.title} → ${picked(choice)}${choice.recommended ? " (recommended)" : ""}`;

const textOf = (result: { content: { type: string; text?: string }[] }) =>
	result.content.map((part) => (part.type === "text" ? part.text : "")).join(" ");

function dialog(questions: Question[], tui: TUI, theme: Theme, done: (choices: Choice[] | undefined) => void) {
	const multi = questions.length > 1;
	const submitTab = questions.length;
	const choices = new Map<number, Choice>();
	const input = new Input();
	let tab = 0;
	let index = 0;
	let typing = false;

	const refresh = () => tui.requestRender();
	const answered = () => questions.every((_question, i) => choices.has(i));
	const finish = () => done(questions.map((_question, i) => choices.get(i) as Choice));
	const goTo = (next: number) => {
		tab = next;
		index = 0;
		typing = false;
		input.focused = false;
		input.setValue("");
	};
	const choose = (question: Question, label: string, typed: boolean, recommended: boolean) => {
		choices.set(tab, { id: question.id, title: question.title, label, typed, recommended });
		if (!multi) return finish();
		goTo(tab + 1);
		refresh();
	};

	function handleInput(data: string) {
		if (matchesKey(data, Key.escape)) return done(undefined);
		const question = questions[tab];
		if (typing && question) {
			if (matchesKey(data, Key.enter)) {
				const text = input.getValue().trim();
				if (text) return choose(question, text, true, false);
				typing = false;
				input.focused = false;
				return refresh();
			}
			input.handleInput(data);
			return refresh();
		}
		if (multi && (matchesKey(data, Key.tab) || matchesKey(data, Key.right))) {
			goTo((tab + 1) % (submitTab + 1));
			return refresh();
		}
		if (multi && (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left))) {
			goTo((tab + submitTab) % (submitTab + 1));
			return refresh();
		}
		if (!question) {
			if (matchesKey(data, Key.enter) && answered()) finish();
			return;
		}
		if (matchesKey(data, Key.up)) index = Math.max(0, index - 1);
		else if (matchesKey(data, Key.down)) index = Math.min(question.options.length, index + 1);
		else if (matchesKey(data, Key.enter)) {
			const option = question.options[index];
			if (option) return choose(question, option.label, false, index === 0);
			typing = true;
			input.focused = true;
		} else return;
		refresh();
	}

	function render(width: number): string[] {
		const lines: string[] = [];
		const wrapped = (prefix: string, text: string) => {
			const room = Math.max(1, width - visibleWidth(prefix));
			wrapTextWithAnsi(text, room).forEach((line, i) => {
				lines.push(`${i === 0 ? prefix : " ".repeat(visibleWidth(prefix))}${line}`);
			});
		};
		const rule = theme.fg("accent", "─".repeat(width));
		lines.push(rule);
		if (multi) {
			const tabs = questions.map((question, i) => {
				const text = ` ${choices.has(i) ? "■" : "□"} ${question.title} `;
				if (i === tab) return theme.bg("selectedBg", theme.fg("text", text));
				return theme.fg(choices.has(i) ? "success" : "muted", text);
			});
			const submit = " ✓ Submit ";
			tabs.push(
				tab === submitTab
					? theme.bg("selectedBg", theme.fg("text", submit))
					: theme.fg(answered() ? "success" : "dim", submit),
			);
			lines.push(` ${tabs.join(" ")}`, "");
		}
		const question = questions[tab];
		if (question) {
			wrapped(" ", theme.bold(question.title));
			if (question.body) wrapped(" ", theme.fg("text", question.body));
			lines.push("");
			const rows = [...question.options, { label: TYPE_MY_OWN }];
			rows.forEach((option, i) => {
				const label = `${i + 1}. ${option.label}${i === 0 && question.options.length ? " (recommended)" : ""}`;
				const prefix = i === index ? theme.fg("accent", "> ") : "  ";
				wrapped(prefix, theme.fg(i === index ? "accent" : "text", label));
				if ("description" in option && option.description) wrapped("     ", theme.fg("muted", option.description));
			});
			if (typing) {
				lines.push("");
				for (const line of input.render(Math.max(1, width - 2))) lines.push(` ${line}`);
			}
		} else {
			for (const [i, each] of questions.entries()) {
				const choice = choices.get(i);
				wrapped(" ", choice ? transcriptLine(choice) : theme.fg("warning", `${each.title}: unanswered`));
			}
		}
		lines.push("");
		const help = typing
			? "Enter confirm (empty goes back) • Esc cancel"
			: multi
				? "Tab/←→ switch • ↑↓ select • Enter confirm • Esc cancel"
				: "↑↓ select • Enter confirm • Esc cancel";
		wrapped(" ", theme.fg("dim", help));
		lines.push(rule);
		return lines.map((line) => truncateToWidth(line, width));
	}

	return { render, handleInput, invalidate() {} };
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "choose",
		label: "Choose",
		description:
			'Put one or more closed-option questions to the user in the TUI when picking saves a round trip. They pick with arrow keys and Enter, or type their own; the first option is recommended. Returns the picked label per question, or typed: "<text>".',
		promptGuidelines: [
			"Use `choose` only when the user's next step is a pick from a closed option set you can already enumerate and the picker saves a round trip: recommended option first, a short `title` per question, several questions in one call as tabs. Ask in plain text instead when a missing fact decides the answer, the turn is an open opinion or design discussion, or the user asked for your judgment; never open a picker that restates a recommendation your reply already made.",
		],
		parameters: Type.Object({
			questions: Type.Array(
				Type.Object({
					id: Type.String(),
					title: Type.String({ description: "Short tab label" }),
					body: Type.Optional(Type.String()),
					options: Type.Array(Type.Object({ label: Type.String(), description: Type.Optional(Type.String()) }), {
						description: "Recommended option first; a last 'Type my own' option is always added",
					}),
				}),
				{ minItems: 1 },
			),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (ctx.mode !== "tui") return { content: [{ type: "text", text: NO_USER }], details: undefined };
			if (signal?.aborted) return { content: [{ type: "text", text: CANCELLED }], details: undefined };
			const cancel = new AbortController();
			const choices = await ctx.ui.custom<Choice[] | undefined>((tui, theme, _keybindings, done) => {
				signal?.addEventListener("abort", () => done(undefined), { once: true, signal: cancel.signal });
				return dialog(params.questions, tui, theme, done);
			});
			cancel.abort();
			if (!choices) return { content: [{ type: "text", text: CANCELLED }], details: undefined };
			const text = choices.map((choice) => `${choice.id}: ${picked(choice)}`).join("\n");
			return { content: [{ type: "text", text }], details: { choices } };
		},
		renderResult(result, _options, theme) {
			const choices = (result.details as { choices?: Choice[] } | undefined)?.choices;
			if (!choices) return new Text(theme.fg("warning", textOf(result)), 0, 0);
			return new Text(choices.map(transcriptLine).join("\n"), 0, 0);
		},
	});
}
