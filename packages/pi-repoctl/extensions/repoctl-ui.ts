import {
	CustomEditor,
	DynamicBorder,
	type ExtensionUIContext,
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
import { answerLines, type StateView } from "../cli.ts";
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
	"ASKED(repoctl)": "waiting on the repoctl",
	REPORTED: "reported",
	FAILED: "failed",
	QUEUED: "queued",
};

const WAITS: Record<string, string> = {
	"ASKED(user)": "asks you a question",
	FAILED: "failed at the retry cap",
};

const QUEUED_URGENCY = 3;

export type RepoctlTask = StateView["tasks"][number];
export type RepoctlRequest = NonNullable<RepoctlTask["request"]>;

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

export function activityRow(task: Pick<RepoctlTask, "id" | "run">, seen: Activity, now: number, pad = 0): string {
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

const stateOf = (task: RepoctlTask) => task.state.replace(/^FAILED\(.*$/, "FAILED");

const stateLabel = (state: string) => LABELS[state] ?? sanitize(state.toLowerCase(), 20);

const waitText = (task: RepoctlTask) => WAITS[stateOf(task)] ?? "waits on you";

const waitsOnKey = (task: RepoctlTask) => task.request !== undefined;

function stageRow(task: RepoctlTask, pad: number, warn: (text: string) => string): string {
	const glyph = task.waitsOnUser || waitsOnKey(task) ? "●" : "·";
	const holding = (task.after ?? []).filter((other) => other.holds).map((other) => sanitize(other.id, MAX_NAME));
	const state = stateOf(task);
	const stage = holding.length
		? `waits for ${holding.join(", ")}`
		: task.waitsOnUser
			? waitText(task)
			: `${stateLabel(state)}${task.pr?.number === undefined ? "" : ` #${task.pr.number}`}`;
	const detail = [stage, task.request && warn(`approval waiting (${APPROVE_KEY})`)];
	return `  ${glyph} ${sanitize(task.id, MAX_NAME).padEnd(pad)}  ${detail.filter(Boolean).join(" · ")}`;
}

export function waitingOnKey(tasks: StateView["tasks"]): RepoctlTask[] {
	return tasks.filter((task) => task.request).sort((a, b) => a.requestOrder! - b.requestOrder!);
}

type ProposalLine = { verb: string; task?: string };

function youLine(tasks: StateView["tasks"], proposals: readonly ProposalLine[] = []): string | undefined {
	const [next, ...more] = waitingOnKey(tasks);
	if (next)
		return `you: approve ${sanitize(next.id, MAX_NAME)} (${APPROVE_KEY})${more.length ? ` +${more.length} more` : ""}`;
	if (proposals.length > 0) {
		const [first, ...rest] = proposals;
		const what =
			first!.verb === "run"
				? "run command"
				: `decide ${sanitize(first!.verb, 20)} ${sanitize(first!.task ?? "", MAX_NAME)}`;
		return `you: ${what} (${APPROVE_KEY})${rest.length ? ` +${rest.length} more` : ""}`;
	}
	const waiting = tasks
		.filter((task) => task.waitsOnUser)
		.map((task) => `${sanitize(task.id, MAX_NAME)} ${waitText(task)}`);
	return waiting.length ? `you: ${waiting.join(" · ")}` : undefined;
}

const urgency = (task: RepoctlTask) =>
	task.waitsOnUser || waitsOnKey(task) ? 0 : task.live ? 1 : stateOf(task) === "QUEUED" ? QUEUED_URGENCY : 2;

function pipelineLines(
	tasks: StateView["tasks"],
	activity: ReadonlyMap<string, Activity>,
	now: number,
	dim: (text: string) => string,
	warn: (text: string) => string,
	proposals: readonly ProposalLine[] = [],
): string[] {
	const done = tasks.filter((task) => task.finished && task.finishedThisGeneration && task.state !== "DROPPED");
	const open = tasks.filter((task) => !task.finished).sort((a, b) => urgency(a) - urgency(b));
	const queued = open.filter((task) => urgency(task) === QUEUED_URGENCY);
	const room = Math.max(0, MAX_ROWS - (open.length - queued.length));
	const cut = queued.length > room ? queued.length - Math.max(0, room - 1) : 0;
	const kept = open.slice(0, open.length - cut);
	const pad = Math.max(0, ...kept.map((task) => sanitize(task.id, MAX_NAME).length));
	const row = (task: RepoctlTask) => {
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
	const you = youLine(tasks, proposals);
	return [
		...groups.flatMap(({ base, rows }) => [
			...(base === undefined ? [] : [`repoctl · ${sanitize(base, MAX_NAME)}`]),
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
	proposals: readonly ProposalLine[] = [],
): string[] {
	return pipelineLines(
		tasks,
		activity,
		now,
		(line) => theme.fg("dim", line),
		(text) => theme.fg("warning", text),
		proposals,
	).map((line) => truncateToWidth(line, width, "…"));
}

export interface Paint {
	border: (text: string) => string;
	label: (text: string) => string;
}

const unpainted = (text: string) => text;
const plain: Paint = { border: unpainted, label: unpainted };

const neonGreen = (text: string) => `\x1b[38;2;57;255;20m${text}\x1b[39m`;
const BORDER_LABEL = "repoctl";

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

class RepoctlEditor extends CustomEditor {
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
		if (!previous) return new RepoctlEditor(tui, editorTheme, keybindings, label);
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
		`repoctl of ${sanitize(repo, MAX_NAME)} (generation ${generation})`,
		guard ? `guard ${guard}` : "no guard loaded",
		expandKey && `${expandKey} for the rules`,
	]
		.filter(Boolean)
		.join(" · ");

export const renderRepoctlMessage: MessageRenderer<{ activation?: Activation }> = (message, options, theme) => {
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
		const head = relayed ? `repoctl: ${relayed[1]}: ${relayed[2]}` : first;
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

export const asciiOnly = (text: string) =>
	text.replace(/[^\x20-\x7e\n]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);

const FACT_LINES = 16;
const FACT_WIDTH = 200;

export function boundedAscii(text: string, width = FACT_WIDTH): string {
	const escaped = asciiOnly(text.replace(/[\r\n\t]+/g, " "));
	return escaped.length <= width ? escaped : `${escaped.slice(0, width - 3)}...`;
}

function factsTitle(title: string, facts: string[]): string {
	const lines = facts.slice(0, FACT_LINES).map((line) => boundedAscii(line));
	if (facts.length > FACT_LINES) lines.push(boundedAscii(`... and ${facts.length - FACT_LINES} more lines`));
	return asciiOnly([boundedAscii(title), ...lines].join("\n"));
}

export type ConfirmationChoice = "yes" | "no" | undefined;

export async function confirmationBox(
	dialogs: Pick<ExtensionUIContext, "select">,
	title: string,
	facts: string[],
	yes: string,
): Promise<ConfirmationChoice> {
	const picked = await dialogs.select(factsTitle(title, facts), ["No", boundedAscii(yes)]);
	if (picked === undefined) return undefined;
	if (picked === "No") return "no";
	return /^Yes\b/i.test(picked) ? "yes" : undefined;
}

export async function answerInputBox(
	dialogs: Pick<ExtensionUIContext, "input">,
	title: string,
	facts: string[],
): Promise<string | undefined> {
	return dialogs.input(factsTitle(title, facts));
}

export type ApprovalChoice = "approve" | "deny" | "note";

const display = (value: string) =>
	JSON.stringify(value).replace(
		/[\u007f-\uffff]/g,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

const displayRaw = (value: string) => display(value).slice(1, -1);

const wrap = (line: string, columns: number) =>
	line === ""
		? [""]
		: Array.from({ length: Math.ceil(line.length / columns) }, (_, i) => line.slice(i * columns, (i + 1) * columns));

function describeApproval(
	task: Pick<RepoctlTask, "id" | "answers">,
	request: RepoctlRequest,
): { maxRows: number; title: string; lines: string[] } {
	const taskId = displayRaw(task.id);
	if (request.merge) {
		return {
			maxRows: MERGE_BOX_ROWS,
			title: `repoctl: ${taskId} wants to merge PR #${request.merge.pr} into ${displayRaw(request.merge.base)}`,
			lines: [
				"Fetched by the script:",
				`Head: ${display(request.merge.head)}`,
				...request.merge.facts.map((fact) => display(fact)),
				"What the repoctl decided on this task:",
				...(task.answers?.length
					? answerLines(task.answers, display).flatMap(({ head, asked, answered }, i) => [
							`Answer ${i + 1} (${head})`,
							...(asked === undefined ? [] : [`Asked: ${asked}`]),
							`Answered: ${answered}`,
						])
					: ["No answer by the repoctl on this task."]),
				"The repoctl's own words:",
				`Review: ${display(request.merge.review)}`,
				`Reason: ${display(request.reason)}`,
			],
		};
	}
	if (request.green) {
		return {
			maxRows: BOX_ROWS,
			title: `repoctl: ${displayRaw(request.target)} want to merge when green`,
			lines: [
				`Action: ${display(request.action)}`,
				"Each task below merges into its base at its gate without a box, pinned to the gated commit, until voided.",
				...request.green.tasks.map(
					({ id, base, head }) => `Task ${display(id)}: PR from ${display(head)} into ${display(base)}`,
				),
				`The user's words, as the repoctl filed them: ${display(request.green.words)}`,
			],
		};
	}
	return {
		maxRows: BOX_ROWS,
		title: `repoctl: ${taskId} wants approval for every later run`,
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

export type RunChoice = "run" | "decline" | undefined;

export interface RunPreview {
	cwd: string;
	command: string;
	guard: { unavailable: boolean; risk?: string };
	notes: string[];
}

export function runOverlay({ cwd, command, guard, notes }: RunPreview) {
	const commandLines = asciiOnly(command).split("\n");
	const lines = [
		`Working directory: ${display(cwd)}`,
		`Command: ${commandLines[0] ?? ""}`,
		...commandLines.slice(1),
		"Guard preview: warnings only, not a clearance check.",
		...(guard.unavailable
			? ["Guard: unavailable"]
			: guard.risk
				? [`Warning: ${display(`guard would block this command (${guard.risk})`)}`]
				: ["Guard: no risk found"]),
		...notes,
	];
	const titleText = "repoctl: run this command?";
	const maxRows = BOX_ROWS;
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
			done: (choice: RunChoice) => void,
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
					const body = lines.flatMap((line) => wrap(line, width));
					const rows = Math.min(maxRows, tui.terminal.rows);
					const framed = rows - title.length - FRAME_ROWS >= 1;
					const heading = framed ? title : [];
					const paged = framed ? body : [...title, ...body];
					page = rows - heading.length - (framed ? FRAME_ROWS : 1);
					total = paged.length;
					if (page < 1) return [truncateToWidth(`${key("Esc")} Later`, width, "…")];
					const hint =
						offset + page < total
							? `${key("space")} More  ${key("Esc")} Later`
							: `${key("r")} Run  ${key("d")} Decline  ${key("Esc")} Later`;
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
					} else if (data === "r") done("run");
					else if (data === "d") done("decline");
				},
				invalidate() {},
			};
		},
	};
}

export function approvalOverlay(task: Pick<RepoctlTask, "id" | "answers">, request: RepoctlRequest) {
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
