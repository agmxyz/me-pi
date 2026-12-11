import {
	CustomEditor,
	DynamicBorder,
	type KeybindingHints,
	type KeybindingsManager,
	type MessageRenderer,
	type Theme,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	type EditorComponent,
	type EditorTheme,
	sliceByColumn,
	stripTerminalSequences,
	Text,
	TruncatedText,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { answerLines, type DecisionView, type StateView } from "../cli.ts";
import { sanitize, type ToolCall } from "./pi-stream.ts";

export const APPROVE_KEY = "ctrl+alt+a";
export const REDRAW_MS = 120;

const MAX_ROWS = 8;
const MAX_NAME = 40;
const BOX_ROWS = 9;
const MERGE_BOX_ROWS = 18;
const FRAME_ROWS = 4;
const QUIET_MS = 60_000;
const PREVIEW_LINES = 6;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const LABELS: Record<string, string> = {
	LAUNCHING: "running",
	RUNNING: "running",
	STOPPING: "stopping",
	"ASKED(chief)": "waiting on the chief",
	ATTACHED: "attached",
	REPORTED: "reported",
	FAILED: "failed",
	QUEUED: "queued",
};

const WAITS: Record<string, string> = {
	"ASKED(user)": "asks you a question",
	FAILED: "failed at the retry cap",
};

const QUEUED_URGENCY = 3;

export type ChiefTask = StateView["tasks"][number];
export type ChiefRequest = NonNullable<ChiefTask["request"]>;

export interface Activity {
	run: number;
	read?: number;
	tool?: ToolCall & { stale?: boolean };
	unknown?: boolean;
	written?: number;
	since?: number;
	error?: string;
}

function age(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

export function activityRow(task: Pick<ChiefTask, "id" | "run">, seen: Activity, now: number, pad = 0): string {
	const tool = seen.error
		? `? stream: ${seen.error}`
		: seen.unknown
			? "?"
			: seen.tool
				? [seen.tool.stale && "?", seen.tool.name, seen.tool.arg].filter(Boolean).join(" ")
				: "starting";
	const quiet = seen.written !== undefined && now - seen.written >= QUIET_MS && `quiet ${age(now - seen.written)}`;
	const since = seen.since !== undefined && age(now - seen.since);
	const glyph = quiet || seen.error || seen.unknown ? "⏵" : SPINNER[Math.floor(now / REDRAW_MS) % SPINNER.length];
	return [`${glyph} ${sanitize(task.id, MAX_NAME).padEnd(pad)}  run ${task.run}`, since, tool, quiet]
		.filter(Boolean)
		.join(" · ");
}

const stateOf = (task: ChiefTask) => task.state.replace(/^FAILED\(.*$/, "FAILED");

const stateLabel = (state: string) => LABELS[state] ?? sanitize(state.toLowerCase(), 20);

const waitText = (task: ChiefTask) => WAITS[stateOf(task)] ?? "waits on you";

const waitsOnKey = (task: ChiefTask) => task.request !== undefined || task.decision !== undefined;

function stageRow(task: ChiefTask, pad: number, warn: (text: string) => string): string {
	const glyph = task.waitsOnUser || waitsOnKey(task) ? "●" : "·";
	const holding = (task.after ?? []).filter((other) => other.holds).map((other) => sanitize(other.id, MAX_NAME));
	const state = stateOf(task);
	const stage = holding.length
		? `waits for ${holding.join(", ")}`
		: task.waitsOnUser
			? waitText(task)
			: `${stateLabel(state)}${task.pr?.number === undefined ? "" : ` #${task.pr.number}`}`;
	const detail = [
		stage,
		task.request && warn(`approval waiting (${APPROVE_KEY})`),
		task.decision && warn(`decision waiting (${APPROVE_KEY})`),
	];
	return `  ${glyph} ${sanitize(task.id, MAX_NAME).padEnd(pad)}  ${detail.filter(Boolean).join(" · ")}`;
}

export type Waiting = { task: ChiefTask; kind: "approval" | "decision" };

export function waitingOnKey(tasks: StateView["tasks"]): Waiting[] {
	const approvals = tasks.flatMap((task) =>
		task.request ? [{ task, kind: "approval" as const, order: task.requestOrder! }] : [],
	);
	const decisions = tasks.flatMap((task) =>
		task.decision ? [{ task, kind: "decision" as const, order: task.decisionOrder! }] : [],
	);
	return [...approvals, ...decisions].sort((a, b) => a.order - b.order).map(({ task, kind }) => ({ task, kind }));
}

function youLine(tasks: StateView["tasks"]): string | undefined {
	const [next, ...more] = waitingOnKey(tasks);
	if (next)
		return `you: ${next.kind === "approval" ? "approve" : "decide"} ${sanitize(next.task.id, MAX_NAME)} (${APPROVE_KEY})${more.length ? ` +${more.length} more` : ""}`;
	const waiting = tasks
		.filter((task) => task.waitsOnUser)
		.map((task) => `${sanitize(task.id, MAX_NAME)} ${waitText(task)}`);
	return waiting.length ? `you: ${waiting.join(" · ")}` : undefined;
}

const urgency = (task: ChiefTask) =>
	task.waitsOnUser || waitsOnKey(task) ? 0 : task.live ? 1 : stateOf(task) === "QUEUED" ? QUEUED_URGENCY : 2;

function pipelineLines(
	tasks: StateView["tasks"],
	activity: ReadonlyMap<string, Activity>,
	now: number,
	dim: (text: string) => string,
	warn: (text: string) => string,
): string[] {
	const done = tasks.filter((task) => task.finished && task.finishedThisGeneration && task.state !== "DROPPED");
	const open = tasks.filter((task) => !task.finished).sort((a, b) => urgency(a) - urgency(b));
	const queued = open.filter((task) => urgency(task) === QUEUED_URGENCY);
	const room = Math.max(0, MAX_ROWS - (open.length - queued.length));
	const cut = queued.length > room ? queued.length - Math.max(0, room - 1) : 0;
	const kept = open.slice(0, open.length - cut);
	const pad = Math.max(0, ...kept.map((task) => sanitize(task.id, MAX_NAME).length));
	const row = (task: ChiefTask) => {
		const seen = task.live && activity.get(task.id);
		return seen ? `  ${activityRow(task, seen, now, pad)}` : stageRow(task, pad, warn);
	};
	const bases = [...new Set(kept.map((task) => task.pr?.base))];
	const named = bases.filter((base) => base !== undefined);
	const groups =
		named.length > 1
			? bases.map((base) => ({ base, rows: kept.filter((task) => task.pr?.base === base) }))
			: [{ base: named[0], rows: kept }];
	const merged = done.every((task) => task.state === "MERGED");
	const you = youLine(tasks);
	return [
		...groups.flatMap(({ base, rows }) => [
			...(base === undefined ? [] : [`chief · ${sanitize(base, MAX_NAME)}`]),
			...rows.map(row),
		]),
		...(cut ? [dim(`  · ${cut} more queued`)] : []),
		...(done.length ? [dim(`  ✓ ${done.length} ${merged ? "merged" : "done"}`)] : []),
		...(you ? [warn(you)] : []),
	];
}

export function renderPipeline(
	tasks: StateView["tasks"],
	activity: ReadonlyMap<string, Activity>,
	now: number,
	width: number,
	theme: Pick<Theme, "fg">,
): string[] {
	return pipelineLines(
		tasks,
		activity,
		now,
		(line) => theme.fg("dim", line),
		(text) => theme.fg("warning", text),
	).map((line) => truncateToWidth(line, width, "…"));
}

export interface Paint {
	border: (text: string) => string;
	label: (text: string) => string;
}

const unpainted = (text: string) => text;
const plain: Paint = { border: unpainted, label: unpainted };

const neonGreen = (text: string) => `\x1b[38;2;57;255;20m${text}\x1b[39m`;
const BORDER_LABEL = "chief";

export function borderLabel(room: number, paint = plain): string | undefined {
	const rest = room - 4 - visibleWidth(BORDER_LABEL);
	if (rest < 1) return undefined;
	return `${paint.border(`─${"─".repeat(rest)} `)}${paint.label(BORDER_LABEL)}${paint.border(" ─")}`;
}

export function labelBorder(line: string, paint = plain): string {
	const shown = stripTerminalSequences(line);
	const width = visibleWidth(shown);
	const trailing = /─*$/.exec(shown)![0].length;
	const room = trailing === width ? width : trailing - 1;
	const label = room > 0 ? borderLabel(room, paint) : undefined;
	return label ? sliceByColumn(line, 0, width - room) + label : line;
}

type Relabel = (line: string, border: (text: string) => string) => string;

export type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

class ChiefEditor extends CustomEditor {
	private readonly label: Relabel;
	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, label: Relabel) {
		super(tui, theme, keybindings, { embedWorkingStatus: true });
		this.label = label;
	}

	render(width: number): string[] {
		const lines = super.render(width);
		if (lines.length > 0) lines[0] = this.label(lines[0], (text) => this.borderColor(text));
		return lines;
	}
}

export function createBadgedEditorFactory(isActive: () => boolean, previous?: EditorFactory): EditorFactory {
	const label: Relabel = (line, border) => (isActive() ? labelBorder(line, { border, label: neonGreen }) : line);
	return (tui, editorTheme, keybindings) => {
		if (!previous) return new ChiefEditor(tui, editorTheme, keybindings, label);
		const editor = previous(tui, editorTheme, keybindings);
		const render = editor.render.bind(editor);
		editor.render = (width) => {
			const lines = [...render(width)];
			if (lines.length > 0) lines[0] = label(lines[0], (text) => editor.borderColor?.(text) ?? text);
			return lines;
		};
		return editor;
	};
}

export interface Activation {
	repo: string;
	generation: number;
	guard?: "on" | "off";
}

const activationLine = ({ repo, generation, guard }: Activation, expandKey: string) =>
	[
		`chief of ${sanitize(repo, MAX_NAME)} (generation ${generation})`,
		guard ? `guard ${guard}` : "no guard loaded",
		expandKey && `${expandKey} for the rules`,
	]
		.filter(Boolean)
		.join(" · ");

export const renderChiefMessage: MessageRenderer<{ activation?: Activation }> = (message, options, theme) => {
	const activation = message.details?.activation;
	const content =
		typeof message.content === "string"
			? message.content
			: message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
	const box = new Box(options.outputPad, 0);
	if (!activation) {
		if (options.expanded) return undefined;
		const [first, ...rest] = stripTerminalSequences(content)
			.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, " ")
			.replace(/(?<=^|[\s`'"(])\/\S*?\.worktrees\//gm, "…/")
			.split("\n");
		const relayed = /^The user typed `([^`]+)`: (.*)$/.exec(first);
		const head = relayed ? `chief: ${relayed[1]}: ${relayed[2]}` : first;
		const hint = rest.length > 0 ? ` (+${rest.length} lines, ${options.keyText("app.tools.expand")})` : "";
		box.addChild({
			render: (width) => {
				const cut = (text: string, room: number) =>
					room <= 0 ? "" : visibleWidth(text) <= room ? text : `${sliceByColumn(text, 0, room - 1, true)}…`;
				const room = width - visibleWidth(hint);
				return [theme.fg("muted", room > 1 ? cut(head, room) + hint : cut(head + hint, width))];
			},
			invalidate() {},
		});
		return box;
	}
	const line = theme.fg("customMessageLabel", activationLine(activation, options.keyText("app.tools.expand")));
	if (!options.expanded) {
		box.addChild(new TruncatedText(line));
		return box;
	}
	box.addChild(new Text(line, 0, 0));
	box.addChild(new Text(content, 0, 0));
	return box;
};

export function renderToolResult(
	result: { content: readonly { type: string; text?: string }[] },
	{ expanded }: Pick<ToolRenderResultOptions, "expanded">,
	theme: Pick<Theme, "fg">,
	context: Pick<KeybindingHints, "keyHint"> & { isError: boolean },
): Text {
	const lines = result.content
		.map((part) => (part.type === "text" ? (part.text ?? "") : ""))
		.join("\n")
		.split("\n");
	const shown = expanded ? lines : lines.slice(0, PREVIEW_LINES);
	const more = lines.length - shown.length;
	const hint =
		more > 0 ? [theme.fg("muted", `… ${more} more lines, ${context.keyHint("app.tools.expand", "to expand")}`)] : [];
	const color = context.isError ? "error" : "toolOutput";
	return new Text([...shown.map((line) => theme.fg(color, line)), ...hint].join("\n"), 0, 0);
}

export type ApprovalChoice = "approve" | "deny" | "note";

const display = (value: string) =>
	JSON.stringify(value).replace(
		/[\u007f-\uffff]/g,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

const displayRaw = (value: string) => display(value).slice(1, -1);

const wrap = (line: string, columns: number) =>
	Array.from({ length: Math.ceil(line.length / columns) }, (_, i) => line.slice(i * columns, (i + 1) * columns));

function describeApproval(
	task: Pick<ChiefTask, "id" | "answers">,
	request: ChiefRequest,
): { maxRows: number; title: string; lines: string[] } {
	const taskId = displayRaw(task.id);
	if (request.merge) {
		return {
			maxRows: MERGE_BOX_ROWS,
			title: `chief: ${taskId} wants to merge PR #${request.merge.pr} into ${displayRaw(request.merge.base)}`,
			lines: [
				"Fetched by the script:",
				`Head: ${display(request.merge.head)}`,
				...request.merge.facts.map((fact) => display(fact)),
				"What the chief decided on this task:",
				...(task.answers?.length
					? answerLines(task.answers, display).flatMap(({ head, asked, answered }, i) => [
							`Answer ${i + 1} (${head})`,
							...(asked === undefined ? [] : [`Asked: ${asked}`]),
							`Answered: ${answered}`,
						])
					: ["No answer by the chief on this task."]),
				"The chief's own words:",
				`Review: ${display(request.merge.review)}`,
				`Reason: ${display(request.reason)}`,
			],
		};
	}
	if (request.green) {
		return {
			maxRows: BOX_ROWS,
			title: `chief: ${displayRaw(request.target)} want to merge when green`,
			lines: [
				`Action: ${display(request.action)}`,
				"Each task below merges into its base at its gate without a box, pinned to the gated commit, until voided.",
				...request.green.tasks.map(
					({ id, base, head }) => `Task ${display(id)}: PR from ${display(head)} into ${display(base)}`,
				),
				`The user's words, as the chief filed them: ${display(request.green.words)}`,
			],
		};
	}
	return {
		maxRows: BOX_ROWS,
		title: `chief: ${taskId} wants approval`,
		lines: [
			`Action: ${display(request.action)}`,
			`Target: ${display(request.target)}`,
			...(request.command === undefined
				? []
				: [`Command: ${display(request.command)}`, "Guard preview: warnings only, not a clearance check."]),
			...(request.warnings ?? []).map((warning) => `Warning: ${display(warning)}`),
			...(request.unchecked === undefined ? [] : [`Not checked: ${display(request.unchecked)}`]),
			`Reason: ${display(request.reason)}`,
		],
	};
}

const DECISION_TITLES: Record<"drop" | "lift" | "cleanup", (task: string) => string> = {
	drop: (task) => `Drop task ${task}?`,
	lift: (task) => `Lift the retry cap of task ${task}?`,
	cleanup: (task) => `Remove the worktree of task ${task}?`,
};

const DECISION_YES: Record<"drop" | "lift" | "cleanup", (task: string) => string> = {
	drop: (task) => `Yes, drop ${task}`,
	lift: (task) => `Yes, lift the retry cap of ${task}`,
	cleanup: (task) => `Yes, remove the worktree of ${task}`,
};

const NO = "No";

const SUGGESTION_CHARS = 240;

const FACT_CHARS = 160;

const MAX_FACTS = 8;

const DECISION_EFFECTS: Record<DecisionView["kind"], string> = {
	drop: "Yes drops the task: no further run starts, and pi-chief removes its worktree and local branch only when nothing would be lost.",
	lift: "Yes lifts the retry cap, so the chief may start another round.",
	cleanup:
		"Yes removes the worktree and keeps its branch; the removal is refused if the worktree holds work in no commit.",
	answer: "Your choice is sent to the task's executor as your answer.",
};

function cut(text: string, room: number, quote: (text: string) => string): string {
	const chars = [...text];
	if (chars.length <= room) return quote(text);
	return `${quote(chars.slice(0, room).join(""))}… (cut: ${chars.length - room} more characters)`;
}

function bounded(facts: string[]): string[] {
	const lines = facts.map((line) =>
		line.length <= FACT_CHARS
			? line
			: `${line.slice(0, FACT_CHARS)}… (cut: ${line.length - FACT_CHARS} more characters)`,
	);
	if (lines.length <= MAX_FACTS) return lines;
	return [...lines.slice(0, MAX_FACTS - 1), `… (cut: ${lines.length - MAX_FACTS + 1} more lines)`];
}

function decisionFacts(view: DecisionView): string[] {
	const { pr, uncommitted, unpushed } = view;
	const changes =
		uncommitted === undefined
			? []
			: typeof uncommitted === "string"
				? [`Uncommitted work: ${displayRaw(uncommitted)}`]
				: uncommitted.length === 0
					? ["Uncommitted work: none"]
					: [
							`Uncommitted work: ${uncommitted.length} ${uncommitted.length === 1 ? "entry" : "entries"}`,
							...uncommitted.map((line) => `  ${displayRaw(line)}`),
						];
	const pushed =
		unpushed === undefined
			? []
			: [
					`Branch ${displayRaw(view.branch!)}: ${typeof unpushed === "string" ? `commits on no remote ${displayRaw(unpushed)}` : `${unpushed} ${unpushed === 1 ? "commit" : "commits"} on no remote`}`,
				];
	return bounded([
		`Task: ${displayRaw(view.task)} (${displayRaw(view.state)}, landing ${view.landing})`,
		...(view.detail === undefined ? [] : [`Found: ${display(view.detail)}`]),
		pr
			? `PR: ${pr.number === undefined ? "not opened" : `#${pr.number}`}, from ${displayRaw(pr.head)} into ${displayRaw(pr.base)}`
			: "PR: none",
		`Worktree: ${view.worktree === undefined ? "none" : displayRaw(view.worktree)}`,
		...pushed,
		...changes,
	]);
}

export const ANSWER_OPTIONS = {
	suggestion: "Answer with the chief's suggestion",
	own: "Type my own",
	escalate: "Escalate",
} as const;

export function decisionBox(view: DecisionView): { title: string; options: string[]; yes?: string } {
	const facts = decisionFacts(view);
	const task = displayRaw(view.task);
	if (view.kind !== "answer") {
		const yes = DECISION_YES[view.kind](task);
		return {
			title: [DECISION_TITLES[view.kind](task), ...facts, DECISION_EFFECTS[view.kind]].join("\n"),
			options: [NO, yes],
			yes,
		};
	}
	const { suggestion, own, escalate } = ANSWER_OPTIONS;
	const title = [
		`Task ${task} asks you a question.`,
		...facts,
		DECISION_EFFECTS.answer,
		`The chief suggests: ${cut(view.suggestion!, SUGGESTION_CHARS, display)}`,
	].join("\n");
	return { title, options: [own, escalate, suggestion] };
}

export function approvalOverlay(task: Pick<ChiefTask, "id" | "answers">, request: ChiefRequest) {
	const { maxRows, title: titleText, lines: bodyLines } = describeApproval(task, request);
	return {
		options: {
			overlay: true as const,
			overlayOptions: {
				anchor: "bottom-center" as const,
				width: "100%" as const,
				maxHeight: maxRows,
			},
		},
		create: (
			tui: Pick<TUI, "terminal" | "requestRender">,
			theme: Pick<Theme, "fg" | "bold">,
			keys: Pick<KeybindingsManager, "matches">,
			done: (choice: ApprovalChoice | undefined) => void,
		): Component & { handleInput(data: string): void } => {
			let offset = 0;
			let total = 0;
			let page = 1;
			let previousWidth = 0;
			let previousRows = 0;
			let previousColumns = 0;
			let rendered = false;
			const rule = new DynamicBorder((text) => theme.fg("borderAccent", text));
			const key = (name: string) => theme.fg("accent", theme.bold(`[${name}]`));
			return {
				render: (width) => {
					if (width !== previousWidth || tui.terminal.rows !== previousRows) offset = 0;
					previousWidth = width;
					previousRows = tui.terminal.rows;
					previousColumns = tui.terminal.columns;
					if (width <= 0) {
						rendered = false;
						return [];
					}
					rendered = true;
					const title = wrap(titleText, width).map((line) => theme.fg("accent", theme.bold(line)));
					const lines = bodyLines.flatMap((line) => wrap(line, width));
					const rows = Math.min(maxRows, tui.terminal.rows);
					const framed = rows - title.length - FRAME_ROWS >= 1;
					const heading = framed ? title : [];
					const paged = framed ? lines : [...title, ...lines];
					page = rows - heading.length - (framed ? FRAME_ROWS : 1);
					total = paged.length;
					if (page < 1) return [truncateToWidth(`${key("Esc")} Later`, width, "…")];
					const hint =
						offset + page < total
							? `${key("space")} More  ${key("Esc")} Later`
							: `${key("a")} Approve  ${key("d")} Deny  ${key("n")} Note  ${key("Esc")} Later`;
					const visible = paged.slice(offset, offset + page);
					const keyRow = truncateToWidth(hint, width, "…");
					if (!framed) return [...visible, keyRow];
					const [border] = rule.render(width);
					return [border, ...heading, ...visible, "", keyRow, border];
				},
				handleInput: (data) => {
					if (keys.matches(data, "tui.select.cancel")) done(undefined);
					else if (!rendered || tui.terminal.rows !== previousRows || tui.terminal.columns !== previousColumns)
						return;
					else if (offset + page < total) {
						if (data === " ") {
							offset += page;
							rendered = false;
							tui.requestRender();
						}
					} else if (data === "a") done("approve");
					else if (data === "d") done("deny");
					else if (data === "n") done("note");
				},
				invalidate() {},
			};
		},
	};
}
