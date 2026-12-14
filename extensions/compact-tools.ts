import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	getCapabilities,
	hyperlink,
	MouseRegion,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { MAX_ROWS } from "./steps.ts";

const FAILED_LINES = 20;
const FAILED_MIN_LINES = 5;
const FAILED_SHOWN = 8;
const FAILED_LINE_ROWS = 2;
const ERROR_LIKE =
	/error|fail|✖|✗|not found|no such|denied|cannot|exception|traceback|fatal|panic|refused|invalid|unexpected/i;
const PASSING =
	/^\s*(?:✔|✓|ok\b|PASS\b)|\b(?:fail(?:ed|ures?|ing)?|errors?)\s*(?:[:=]\s*)?0\b(?![.\d]|\s+\w)|\b0\s+(?:fail|error)/;
const errorLike = (line: string) => ERROR_LIKE.test(line) && !PASSING.test(line);
const COMPARED = /^\s*(?:[-+]\s*)?(?:expected|actual|received|got|want)\b|^E\s/i;
const MIDDLE_CUT_MIN = 8;
const SLOW_MS = 30_000;
type Context = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
type Result = Parameters<NonNullable<ToolRenderers["renderResult"]>>[0];

interface Summary {
	head: string | ((room: number) => string);
	meta?: string[];
	body?: string[];
	place?: string;
	count?: number;
	keep?: boolean;
	silent?: boolean;
	quiet?: boolean;
	unproven?: boolean;
}
type Summarize = (args: any, result: Result | undefined, theme: Theme, context: Context) => Summary;

interface RowState {
	piCall?: Component;
	piResult?: Component;
	result?: Result;
	failed?: boolean;
	durationMs?: number;
	startedAt?: number;
	summary?: Summary;
	headLine?: { key: string; rows: string[] };
	bodyLines?: { key: string; rows: string[] };
	callRows?: number;
	resultRows?: number;
}

interface Call {
	id: string;
	index: number;
	turn: number;
	run: number;
	block: number;
	name: string;
	textAbove: number;
	loaded: boolean;
}
const HERE = ".";
interface Row {
	folded: () => boolean;
	silent: () => boolean;
	head: (width: number) => string[];
	command?: string;
	place: () => string;
	atOnce: () => boolean;
	height: () => number;
}
const transcript = {
	calls: new Map<string, Call>(),
	order: [] as Call[],
	rows: new Map<string, Row>(),
	passed: new Map<string, Set<string>>(),
	failed: new Map<string, Set<string>>(),
	turn: 0,
	block: 0,
	run: 0,
	newest: new Map<number, number>(),
	settled: 0,
	spoken: new Set<number>(),
	textSeen: false,
	textBefore: 0,
	textSoFar: 0,
	shrunk: new Map<string, boolean>(),
	closed: 0,
};
function resetTranscript(): void {
	transcript.calls.clear();
	transcript.newest.clear();
	transcript.spoken.clear();
	transcript.shrunk.clear();
	Object.assign(transcript, { order: [], turn: 0, block: 0, run: 0, settled: 0, textSeen: false });
	Object.assign(transcript, { textBefore: 0, textSoFar: 0, closed: 0 });
}
const NARROW = 40;
const textHeight = (text: unknown) =>
	typeof text === "string" && text.trim()
		? text.split("\n").reduce((rows, line) => rows + 2 + Math.floor(line.length / NARROW), 2)
		: 0;
function startMessage(message: any): void {
	transcript.textBefore = transcript.textSoFar;
	if (message?.role === "user") {
		const said = Array.isArray(message.content) ? message.content.map((block: any) => block.text) : [message.content];
		transcript.textBefore += said.reduce((rows: number, text: unknown) => rows + textHeight(text), 0);
		transcript.textSoFar = transcript.textBefore;
		settle(transcript.turn);
		transcript.run++;
		transcript.block++;
	} else if (message?.role === "assistant") {
		transcript.turn++;
		transcript.textSeen = false;
	}
}
function noteMessage(message: any, loaded = false): void {
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
	let textAbove = transcript.textBefore;
	for (const block of message.content) {
		const text = block.type === "text" && block.text?.trim();
		textAbove += textHeight(block.type === "text" ? block.text : block.thinking);
		transcript.textSoFar = textAbove;
		if (text || block.type === "toolCall") settle(transcript.turn - 1);
		if (text && !transcript.textSeen) {
			if (transcript.newest.get(transcript.run) !== transcript.turn) transcript.spoken.add(transcript.turn - 1);
			transcript.textSeen = true;
			transcript.block++;
		}
		if (block.type !== "toolCall" || transcript.calls.has(block.id)) continue;
		const { turn, run } = transcript;
		const call = {
			id: block.id,
			index: transcript.order.length,
			turn,
			run,
			block: transcript.block,
			name: block.name,
			textAbove,
			loaded,
		};
		transcript.calls.set(block.id, call);
		transcript.order.push(call);
		transcript.newest.set(run, turn);
	}
}
function settle(turn: number): void {
	transcript.settled = Math.max(transcript.settled, turn);
}
function unsettled(toolCallId: string): boolean {
	const call = transcript.calls.get(toolCallId);
	return call !== undefined && call.turn > transcript.settled;
}
const inTranscript = (toolCallId: string) => transcript.calls.has(toolCallId) && !unsettled(toolCallId);
const drawsOwnRow = new Set<string>();
const ownShell = new Set<string>();
const ownCalls = new Map<string, Component>();
const ownLines = new Map<string, { call?: number; result?: number }>();
const PROBE_WIDTH = 80;
function counted(
	inner: Component,
	toolCallId: string,
	part: "call" | "result",
	elsewhere = () => false,
): Component & { inner: Component } {
	ownLines.set(toolCallId, { ...ownLines.get(toolCallId), [part]: inner.render(PROBE_WIDTH).length });
	const drawn = lines(
		(width) => {
			const drawn = inner.render(width);
			ownLines.set(toolCallId, { ...ownLines.get(toolCallId), [part]: drawn.length });
			return elsewhere() ? [] : drawn;
		},
		() => inner.invalidate(),
	);
	return { ...drawn, inner };
}
function carrier(call: Call): Call | undefined {
	let at = call.index;
	while (transcript.order[at - 1]?.turn === call.turn) at--;
	for (; transcript.order[at]?.turn === call.turn; at++)
		if (!ownShell.has(transcript.order[at].name)) return transcript.order[at];
	return undefined;
}
function drawnElsewhere(toolCallId: string): boolean {
	const call = transcript.calls.get(toolCallId);
	return call !== undefined && (call.turn > transcript.closed || carrier(call) !== undefined);
}
function showsOwn(call: Call): boolean {
	const drawn = ownLines.get(call.id);
	if ((drawn?.result ?? 0) > 0) return true;
	return (drawn?.call ?? 0) > 0 && !(ownShell.has(call.name) && drawnElsewhere(call.id));
}
function ownHeight(call: Call): number {
	const drawn = ownLines.get(call.id);
	if (!drawsOwnRow.has(call.name) || !drawn) return Number.POSITIVE_INFINITY;
	const lines = (drawn.call ?? 0) + (drawn.result ?? 0);
	return lines > 0 ? lines + 1 : 0;
}
const placeless = (call: Call) => ownShell.has(call.name) && !showsOwn(call);
function headings(call: Call | undefined, width: number): string[] {
	if (!call || !hasHeading(call)) return [];
	let at = call.index;
	while (transcript.order[at - 1]?.turn === call.turn) at--;
	const drawn: string[] = [];
	for (; transcript.order[at]?.turn === call.turn; at++)
		if (ownShell.has(transcript.order[at].name))
			drawn.push(...(ownCalls.get(transcript.order[at].id)?.render(width) ?? []));
	return drawn;
}
function hasHeading(call: Call): boolean {
	if (call.turn > transcript.closed || carrier(call) !== call) return false;
	let at = call.index;
	while (transcript.order[at - 1]?.turn === call.turn) at--;
	for (; transcript.order[at]?.turn === call.turn; at++)
		if (ownShell.has(transcript.order[at].name) && (ownLines.get(transcript.order[at].id)?.call ?? 0) > 0)
			return true;
	return false;
}
function headed(child: Component, toolCallId: string): Component {
	return lines(
		(width) => [...headings(transcript.calls.get(toolCallId), width), ...child.render(width)],
		() => child.invalidate(),
	);
}
function neighbour(call: Call, step: 1 | -1): Call | undefined {
	let at = call.index + step;
	while (transcript.order[at] && placeless(transcript.order[at])) at += step;
	return transcript.order[at];
}
function overtaken(toolCallId: string): boolean {
	const call = transcript.calls.get(toolCallId);
	if (!call) return false;
	for (let at = call.index + 1; transcript.order[at]?.turn === call.turn; at++) {
		const later = transcript.order[at];
		if (showsOwn(later) || transcript.rows.get(later.id)?.atOnce()) return true;
	}
	return false;
}
function superseded(toolCallId: string): boolean {
	const call = transcript.calls.get(toolCallId);
	if (!call || transcript.spoken.has(call.turn)) return false;
	return call.turn < (transcript.newest.get(call.run) ?? 0);
}
const BELOW_TRANSCRIPT = 14 + MAX_ROWS;
function onScreen(call: Call): boolean {
	let rows = transcript.textSoFar - call.textAbove + BELOW_TRANSCRIPT;
	for (const later of transcript.order.slice(call.index)) {
		if (placeless(later)) continue;
		rows += transcript.rows.get(later.id)?.height() ?? ownHeight(later);
	}
	return rows <= (process.stdout.rows ?? Number.POSITIVE_INFINITY);
}
function passedLater(toolCallId: string): boolean {
	const decided = transcript.shrunk.get(toolCallId);
	if (decided !== undefined) return decided;
	const call = transcript.calls.get(toolCallId);
	const command = transcript.rows.get(toolCallId)?.command;
	if (!call || command === undefined) return false;
	for (const id of transcript.passed.get(command) ?? []) {
		const pass = transcript.calls.get(id);
		if (!pass || pass.index <= call.index) continue;
		transcript.shrunk.set(toolCallId, pass.loaded || onScreen(call));
		return transcript.shrunk.get(toolCallId) === true;
	}
	return false;
}
function failedBefore(toolCallId: string): boolean {
	const call = transcript.calls.get(toolCallId);
	const command = transcript.rows.get(toolCallId)?.command;
	if (!call || command === undefined) return false;
	const indexOf = (id: string) => transcript.calls.get(id)?.index ?? call.index;
	for (const part of proved(command)) {
		const passes = [...(transcript.passed.get(part) ?? [])].map(indexOf);
		for (const id of transcript.failed.get(part) ?? []) {
			const failed = indexOf(id);
			if (failed < call.index && !passes.some((passed) => failed < passed && passed < call.index)) return true;
		}
	}
	return false;
}
function placeNamed(toolCallId: string): string | undefined {
	const call = transcript.calls.get(toolCallId);
	const row = transcript.rows.get(toolCallId);
	if (row?.command === undefined) return undefined;
	const place = row.place();
	if (!call) return place === HERE ? undefined : place;
	for (let at = call.index - 1; at >= 0 && transcript.order[at].run === call.run; at--) {
		const above = transcript.rows.get(transcript.order[at].id);
		if (above?.command === undefined || above.silent()) continue;
		return above.place() === place ? undefined : place;
	}
	return place === HERE ? undefined : place;
}
const foldedRow = (call: Call | undefined) => (call && transcript.rows.get(call.id)?.folded() ? call : undefined);
const joins = (above: Call | undefined, below: Call | undefined): boolean =>
	above !== undefined &&
	below !== undefined &&
	above.block === below.block &&
	foldedRow(above) !== undefined &&
	foldedRow(below) !== undefined &&
	!hasHeading(below);
function foldedRun(call: Call, width: number, tally: (count: number) => string): string[] {
	const run = [call];
	for (let above = neighbour(call, -1); above && joins(above, run[0]); above = neighbour(above, -1))
		run.unshift(above);
	const rows = run.map(({ id }) => transcript.rows.get(id));
	const heading = headings(run[0], width);
	const opensBlock = neighbour(run[0], -1)?.block !== call.block || heading.length > 0;
	const firstKept = rows.findIndex((row) => !row?.silent());
	const leading = opensBlock ? (firstKept < 0 ? rows.length : firstKept) : 0;
	const drawn = rows.flatMap((row) => (row?.silent() ? [] : (row?.head(width) ?? [])));
	return [...heading, ...(leading > 0 ? [tally(leading)] : []), ...drawn];
}

function rowState(context: Context): RowState {
	context.state.compactTools ??= {};
	return context.state.compactTools;
}
const lines = (render: (width: number) => string[], invalidate = () => {}): Component => ({
	invalidate,
	render: (width) => render(width).map((line) => truncateToWidth(line, width, "…")),
});
const cut = (child: Component): Component => {
	const region = new MouseRegion(child, () => undefined);
	return {
		...lines(
			(width) => child.render(width),
			() => child.invalidate(),
		),
		handleMouse: (event) => region.handleMouse(event),
	};
};

const printable = (text: string) =>
	stripVTControlCharacters(text)
		.replace(/\t/g, "   ")
		.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
const exitCode = (output: string[]) => output.at(-1)?.match(/^Command exited with code (\d+)$/)?.[1];
const NO_OUTPUT = "(no output)";
const resultText = (result: Result | undefined) =>
	(result?.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("\n");
const textLines = (text: string) =>
	printable(text)
		.split("\n")
		.filter((line) => line.trim() && line !== NO_OUTPUT);
const outputLines = (result: Result | undefined) => textLines(resultText(result));
function formatDuration(ms: number): string {
	const seconds = ms / 1000;
	return seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}
function shortPath(path: string, cwd: string): string {
	if (path === cwd) return ".";
	if (path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
	const home = process.env.HOME;
	return home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
function filePath(args: any, theme: Theme, cwd: string): string {
	const path = String(args?.path ?? args?.file_path ?? "...");
	const text = theme.fg("accent", printable(shortPath(path, cwd)).replace(/\n/g, " "));
	return getCapabilities().hyperlinks ? hyperlink(text, pathToFileURL(resolve(cwd, path)).href) : text;
}
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const title = (theme: Theme, text: string) => theme.fg("toolTitle", theme.bold(text));

const showsAtOnce = (failed: boolean | undefined, summary: Summary) => failed === true || summary.keep === true;
interface Shown {
	toolName: string;
	args: any;
	startedAt: number;
	result?: Result;
	failed?: boolean;
	durationMs?: number;
	summary?: Summary;
}
interface Run {
	startedAt: number;
	calls: number;
	changed: Set<string>;
	open: Map<string, string>;
	tried: Map<string, string>;
	unproven: Set<string>;
	shown: Map<string, Shown>;
}
const AREA = "compact-tools";
const newRun = (): Run => ({
	startedAt: Date.now(),
	calls: 0,
	changed: new Set(),
	open: new Map(),
	tried: new Map(),
	unproven: new Set(),
	shown: new Map(),
});
const OPEN_WIDTH = 32;
function attempt(toolName: string, args: any): string {
	const target = toolName === "bash" ? sameCommand(args?.command) : (args?.path ?? args?.file_path ?? "");
	return `${toolName} ${target}`;
}
const SEARCH = /^(?:rg|grep|git\s+grep)\s/;
function lookedUpNothing(tried: string, output: string[]): boolean {
	if (tried.startsWith("read ")) return output.some((line) => /ENOENT|no such file/i.test(line));
	if (!tried.startsWith("bash ") || output.length !== 1 || exitCode(output) !== "1") return false;
	let command = tried.slice("bash ".length);
	for (let lead = leadingPlumbing(command); lead; lead = leadingPlumbing(command))
		command = command.slice(lead.length);
	return SEARCH.test(command) && !/[;\n]|&&|\|\|/.test(bareCommand(command)) && changesNothing(command, []);
}
function receipt(run: Run, theme: Theme): string | undefined {
	if (run.calls === 0) return undefined;
	const [tried, ending] = [...run.open].at(-1) ?? [];
	const named = `${middleCut(
		printable(tried ?? "")
			.replace(/^bash /, "")
			.split("\n")[0],
		OPEN_WIDTH,
	)}${ending ? ` · ${ending}` : ""}`;
	const others = run.open.size > 1 ? ` (+${run.open.size - 1} more)` : "";
	const facts = [
		...(run.open.size > 0 ? [theme.fg("error", `✗ open: ${named}${others}`)] : []),
		...(run.changed.size > 0 ? [theme.fg("muted", `${plural(run.changed.size, "file")} changed`)] : []),
		theme.fg("dim", plural(run.calls, "call")),
		theme.fg("dim", formatDuration(Date.now() - run.startedAt)),
	];
	return facts.join(theme.fg("dim", " · "));
}
function liveArea(run: Run, theme: Theme, cwd: string, width: number): string[] {
	const rows: { summary: Summary; call: Shown; context: Context }[] = [];
	for (const [id, call] of [...run.shown].toReversed()) {
		if (drawsOwnRow.has(call.toolName) || inTranscript(id)) continue;
		if (overtaken(id)) continue;
		const context = { cwd, isError: call.failed === true, outputPad: 1, state: { compactTools: call } } as Context;
		const summarize = SUMMARIES[call.toolName] ?? plainSummary(call.toolName);
		const summary = call.summary ?? summarize(call.args, call.result, theme, context);
		if (call.result) call.summary = summary;
		if (call.result && showsAtOnce(call.failed, summary)) continue;
		rows.push({ summary, call, context });
	}
	const newest = rows.find((row) => !row.call.result) ?? rows[0];
	return newest ? headLine(newest.summary, newest.call, theme, newest.context).render(width) : [""];
}

const CD_PREFIX = /^cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;|\n)\s*/;
const RUNNER = /^(?:uv\s+run(?:\s+--[\w-]+)*|npx(?:\s+--?[\w-]+)*|poetry\s+run|bundle\s+exec)\s+/;
function sameCommand(command: unknown): string {
	const { first, rest } = commandLines(
		String(command ?? "")
			.trim()
			.replace(SHELL_OPTIONS, ""),
	);
	return [first.replace(RUNNER, ""), ...rest].join("\n");
}
function commandLines(command: string): { first: string; rest: string[] } {
	const [firstLine, ...rest] = command.split("\n");
	const merged = firstLine.replace(STDERR_MERGE, "");
	return { first: (rest.length === 0 && merged.replace(OUTPUT_CAP, "")) || merged, rest };
}
const MOVES = /^(?:cd|pushd|source|\.|export|git\s+(?:checkout|switch|stash))(?=\s|$)/;
const bareCommand = (command: string) =>
	command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"|\d*>&\d+/g, (held) => "q".repeat(held.length));
function proved(command: string): string[] {
	const bare = bareCommand(command);
	const parts: string[] = [];
	let from = 0;
	for (const match of bare.matchAll(/&&/g)) {
		parts.push(command.slice(from, match.index).trim());
		from = match.index + 2;
	}
	parts.push(command.slice(from).trim());
	const plain = !/[;|\n`]|&(?!&)(?<!&&)|\$\(/.test(bare) && parts.every((part) => part && !MOVES.test(part));
	return parts.length > 1 && plain ? [command, ...parts.map(sameCommand)] : [command];
}
const provesPass = (command: unknown) =>
	/pipefail/.test(String(command)) ||
	!/(?<!\|)\|(?!\|)/.test(String(command).replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "q"));
function sequence(command: string): boolean {
	let rest = command.trim();
	for (let lead = leadingPlumbing(rest); lead; lead = leadingPlumbing(rest)) {
		if (ERREXIT.test(lead)) return false;
		rest = rest.slice(lead.length);
	}
	const statements = bareCommand(rest)
		.split(/[;\n]/)
		.map((statement) => statement.trim())
		.filter(Boolean);
	const errexit = statements.findIndex((statement) => ERREXIT.test(statement));
	const unseen = statements.slice(0, errexit < 0 ? -1 : errexit);
	return unseen.some((statement) => !/^set\s/.test(statement));
}
const ERREXIT = /^set\s+(?:-[a-z]*e|-o\s+errexit)/;
const leadingPlumbing = (command: string) => (command.match(SHELL_OPTIONS) ?? command.match(CD_PREFIX))?.[0];
const SHELL_OPTIONS = /^set\s+[-+][a-z]+(?:\s+pipefail)?\s*(?:&&|;|\n)\s*/;
const STDERR_MERGE = /\s+2>&1(?=\s|$)/g;
const OUTPUT_CAP = /\s*\|\s*(?:tail|head)(?:\s+-n?\s*\d+)?\s*$/;

const CHANGES_NOTHING = new RegExp(
	`^(?:${[
		"rg|grep|ls|cat|head|tail|sed|find|fd(?!.*\\s(?:-[a-zA-Z]*[xX]|--exec(?:-batch)?)\\b)|wc|tree(?!.*\\s-o)|stat|file|which|pwd",
		"echo|printf|sort(?!.*\\s-o)|uniq(?:\\s+-\\w+)*\\s*$|cut|tr|column",
		"jq|nl|du|df|diff|cmp|awk|seq|date|sleep|true|false|ps|pgrep|basename|dirname|realpath|shasum|whoami|uname",
		"cd|test|\\[|exit|break|continue|wait|read|type|env\\s*$|printenv|export|set|xargs\\s+(?:rg|grep|ls|cat|wc|head|tail)",
		"git\\s+(?:status|log|diff|show|rev-parse|rev-list|ls-files|ls-tree|ls-remote|blame|grep|describe|merge-base|merge-tree|cat-file|reflog(?!\\s+(?:expire|delete|drop))|shortlog|check-ignore|config\\s+--get)",
		"git\\s+fetch(?!.*(?:\\s-[a-zA-Z]*[pfPt]|\\s--(?!quiet\\b|no-tags\\b)|\\stag\\s|[:+]))",
		"git\\s+(?:branch|tag|remote|stash\\s+list|worktree\\s+list)(?:\\s+(?:-[arvl]+|--(?:list|show-current|all|remotes|verbose|merged|no-merged|porcelain|sort|format)(?:=\\S+)?))*\\s*$",
		"gh\\s+(?:pr|issue|run|release|repo|workflow|search)\\s+(?:view|list|checks|diff|status|watch|prs|issues|code)",
		"gh\\s+api(?!.*\\s(?:-X|--method|-f|-F|--raw-field|--field|--input))",
		"herdr\\s+(?:pane\\s+(?:read|get|list|current|process-info)|agent\\s+(?:list|get|status|read|wait)|(?:workspace|tab)\\s+list)",
		"npm\\s+(?:test|ls|view|outdated|run\\s+(?:check|test|lint|typecheck))(?!.*\\s(?:-u|--update)\\b)",
		"node\\s+--test|(?:npx\\s+)?tsc(?=.*\\s--noEmit\\b)|npx\\s+(?:vitest|jest)(?!.*\\s(?:-u|--update)\\b)",
		"npx\\s+biome\\s+(?:check|lint)(?!.*--write)",
		"(?:uv\\s+run\\s+(?:--(?:offline|frozen|locked|no-sync|quiet)\\s+)*)?(?:pytest|ruff\\s+(?:check|format\\s+--check)|mypy|pyright)(?!.*\\s--(?:add-noqa|install-types|snapshot-update|createstub))",
		"shellcheck|markdownlint(?:-cli2)?(?!.*\\s-o)|shfmt\\s+-d(?!.*\\s-\\w*w)",
		"cargo\\s+(?:test|check|clippy)|go\\s+(?:test|vet)",
		"[\\w.-]+(?:\\s+[\\w-]+)*\\s+--(?:help|version)\\s*$",
	].join("|")})(?:\\s|$)`,
);
const SHELL_WORD = /^(?:(?:(?:do|then|else|elif|if|while|until|command|time)\b|[!({]|\w+=\S*)\s*)+/;
const RUNS_NOTHING = /^(?:done|fi|do|then|else|[{}()]|for\s+\w+\s+in\b.*|\w+=\S*|#.*)?$/;
const GIT_DIR = /^git\s+-C\s+\S+\s+/;
const MAY_CHANGE =
	/(?<![0-9])>(?!&)(?!\s*\/dev\/null)|[0-9]>(?!&|\s*\/dev\/null)|\s--(?:output|fix)\b|\s-(?:delete|exec\w*|ok\w*|fprint\w*|fls)\b/;
const PROGRAM_CHANGES = /\bawk\b[^|;&\n]*(?:>|\|\s*"|system\(|-i\s+inplace)/;
const SED_ADDRESS = "(?:\\d+|\\$|\\/(?:[^\\/\\\\'\"]|\\\\.)*\\/)";
const SED_PRINTS = new RegExp(
	`\\bsed\\s+(?:-E\\s+)?-nE?\\s+(?:-E\\s+)?(['"]?)(?:${SED_ADDRESS}(?:,${SED_ADDRESS})?p;?)+\\1(?=\\s|$)(?![^|;&\\n]*\\s-)`,
	"g",
);
const SCRATCH =
	/(?:[0-9&]?>>?\s*|\b(?:tee\s+(?:-a\s+)?|mkdir\s+(?:-p\s+)?)(?=\S+\s*(?:[;|&)\n]|$)))(\/(?:private\/)?tmp\/[^\s;|&()<>]+)/g;
const inTemp = (path: string) => `${path}/`.replace(/^\/private\/tmp\//, "/tmp/");
const HERE_DOCUMENT = /<<-?\s*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2(?=\n|$)/;
const INLINE_SCRIPT = /\b(?:python3?|node|ruby|perl)\s+-[ce]\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/;
const READS_SCRIPT = /^(?:python3?|node|ruby|perl)(?:\s+-[A-Za-z]+)*\s+-(?:\s|$)|^cat\s*$/;
const SCRIPT_CHANGES =
	/open\([^)]*,\s*['"][wax+]|\.write\(|write_text|write_bytes|writeFile|appendFile|unlink|rmtree|\.remove\(|rmSync|mkdir|rename|shutil|subprocess|os\.system|child_process|execSync|spawn|requests\.(?:post|put|delete|patch)|method:/;
function takeOut(
	text: string | undefined,
	pattern: RegExp,
	keep: (match: RegExpMatchArray) => string | undefined,
): string | undefined {
	if (text === undefined) return undefined;
	let rest = text;
	for (let match = rest.match(pattern); match; match = rest.match(pattern)) {
		const put = keep(match);
		if (put === undefined) return undefined;
		rest = rest.slice(0, match.index) + put + rest.slice((match.index ?? 0) + match[0].length);
	}
	return rest;
}
function changesNothing(command: string, work: string[]): boolean {
	if (PROGRAM_CHANGES.test(command)) return false;
	if ((command.match(/\bsed\b/g)?.length ?? 0) !== (command.match(SED_PRINTS)?.length ?? 0)) return false;
	const scripts: string[] = [];
	const ran: string[] = [];
	let rest = takeOut(command.replace(/\\\n/g, " "), HERE_DOCUMENT, (match) => {
		scripts.push(match[4]);
		return ` «${scripts.length - 1}»${match[3]}`;
	});
	rest = takeOut(rest, INLINE_SCRIPT, (match) => (SCRIPT_CHANGES.test(match[1] ?? match[2]) ? undefined : "true"));
	rest = takeOut(rest?.replace(/'[^']*'/g, "q"), /\$\(([^()`]*)\)|`([^`]*)`/, (match) => {
		ran.push(match[1] ?? match[2]);
		return "q";
	})?.replace(/"(?:[^"\\]|\\.)*"/g, "q");
	rest = rest?.replace(SCRATCH, (match, path: string) => {
		if (/\.\.|\$/.test(path) || work.some((dir) => inTemp(path).startsWith(inTemp(dir)))) return match;
		return match.includes(">") ? " " : "true";
	});
	if (rest === undefined || /\$\(|`|<<|<\(/.test(rest) || MAY_CHANGE.test(rest)) return false;
	const parts = rest.split(/&&|\|\||[;|\n]|(?<![&>])&(?![&>])/).map((part) =>
		part
			.trim()
			.replace(SHELL_WORD, "")
			.replace(/\s*[)}]+$/, "")
			.replace(GIT_DIR, "git "),
	);
	const harmless = parts.every((part) => {
		const script = part.match(/«(\d+)»/);
		const program = part.replace(/\s*«\d+»/g, "");
		if (script) return READS_SCRIPT.test(program) && !SCRIPT_CHANGES.test(scripts[Number(script[1])]);
		return RUNS_NOTHING.test(program) || CHANGES_NOTHING.test(program);
	});
	return harmless && ran.every((inner) => changesNothing(inner, work));
}

const FILE_REFERENCE = /(?<![\w/.-])((?:\.{0,2}\/)?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.[a-z]{1,5}):(\d+)(?::\d+)?/g;

function outputLine(line: string, theme: Theme, context: Context): string {
	const paint = (text: string) => theme.fg(context.isError && errorLike(line) ? "error" : "toolOutput", text);
	if (!getCapabilities().hyperlinks) return paint(line);
	let linked = "";
	let end = 0;
	for (const match of line.matchAll(FILE_REFERENCE)) {
		const url = `${pathToFileURL(resolve(context.cwd, match[1])).href}#L${match[2]}`;
		linked += paint(line.slice(end, match.index)) + hyperlink(paint(match[0]), url);
		end = match.index + match[0].length;
	}
	return linked + paint(line.slice(end));
}
function middleCut(text: string, room: number): string {
	const over = visibleWidth(text) - room;
	if (over <= 0) return text;
	const chars = [...text];
	const fit = (from: string[], width: number) => {
		let count = 0;
		while (count < from.length && visibleWidth(from.slice(0, count + 1).join("")) <= width) count++;
		return count;
	};
	const right = over < MIDDLE_CUT_MIN ? 0 : fit(chars.toReversed(), Math.floor((room - 1) / 3));
	const end = chars.slice(chars.length - right).join("");
	return `${chars.slice(0, fit(chars, room - 1 - visibleWidth(end))).join("")}…${end}`;
}
function failedTail(output: string[]): string[] {
	const window = output.slice(-FAILED_LINES);
	const first = window.findIndex(errorLike);
	const kept = Math.min(output.length, Math.max(FAILED_MIN_LINES, first < 0 ? 0 : window.length - first));
	const end = output.slice(output.length - kept);
	if (end.length <= FAILED_SHOWN) return end;
	const errors = end.filter(
		(line, index) =>
			(errorLike(line) || COMPARED.test(line)) &&
			end.findLastIndex((other) => other.trim() === line.trim()) === index,
	);
	return errors.slice(-FAILED_SHOWN);
}
function lineRange(args: any): string {
	const offset = typeof args?.offset === "number" ? args.offset : undefined;
	const limit = typeof args?.limit === "number" ? args.limit : undefined;
	if (offset === undefined && limit === undefined) return "";
	const start = offset ?? 1;
	return `:${start}-${limit === undefined ? "" : start + limit - 1}`;
}

const SUMMARIES: Record<string, Summarize> = {
	codemode(_args, result, theme, context) {
		const output = outputLines(result);
		const marker = output.lastIndexOf("Script error:");
		const reason = context.isError ? (marker >= 0 ? output[marker + 1] : output[0]) : undefined;
		const calls = Array.isArray(result?.details?.calls) ? result.details.calls : [];
		const failures = calls.filter((call: any) => call?.status === "error").length;
		return {
			head: `${title(theme, "codemode")}${reason ? theme.fg("error", `: ${reason.trim()}`) : ""}`,
			meta: failures ? [theme.fg("warning", plural(failures, "nested failure"))] : [],
		};
	},
	repoctl(args, result, theme, context) {
		const words = Array.isArray(args?.args) ? args.args.filter((word: unknown) => typeof word === "string") : [];
		const command = words.map((word: string) => printable(word).replace(/\n/g, " ")).join(" ");
		const reason = context.isError ? outputLines(result)[0]?.trim() : undefined;
		return {
			head: `${title(theme, "repoctl")}${command ? ` ${command}` : ""}${reason ? theme.fg("error", `: ${reason}`) : ""}`,
		};
	},
	bash(args, result, theme, context) {
		const whole = String(args?.command ?? "...");
		let command = whole.trim();
		const meta: string[] = [];
		let place: string | undefined;
		let where = context.cwd;
		const options = command.match(SHELL_OPTIONS);
		if (options && command.length > options[0].length) command = command.slice(options[0].length);
		const cd = command.match(CD_PREFIX);
		if (cd && command.length > cd[0].length) {
			command = command.slice(cd[0].length);
			where = cd[1].replace(/^["']|["']$/g, "").replace(/\/$/, "");
			const dir = shortPath(printable(where), context.cwd);
			if (dir !== HERE) place = dir;
		}
		const { first, rest } = commandLines(printable(command));
		const more = rest.length > 0 ? ` +${rest.length} more` : "";
		const head = (room: number) =>
			theme.fg("dim", "$ ") +
			title(theme, middleCut(first, room - 2 - visibleWidth(more))) +
			theme.fg("muted", more);
		if (!result) return { head, meta, place };
		const silent = !context.isError && changesNothing(command, [context.cwd, where]);
		const output = outputLines(result);
		const exit = context.isError ? exitCode(output) : undefined;
		if (exit) output.pop();
		if (exit) meta.push(theme.fg("error", `exit ${exit}`));
		const ms = rowState(context).durationMs ?? 0;
		if (ms >= 1000) meta.push(theme.fg(ms >= SLOW_MS ? "warning" : "muted", formatDuration(ms)));
		if (!context.isError) return { head, meta, place, count: output.length, silent, unproven: sequence(whole) };
		const kept = failedTail(output);
		const body = [
			...(output.length > kept.length
				? [theme.fg("muted", `⋮ ${plural(output.length - kept.length, "more line")}`)]
				: []),
			...kept.map((line) => outputLine(line, theme, context)),
		];
		return { head, meta, place, body, count: output.length, silent };
	},
	read(args, result, theme, context) {
		const head = `${title(theme, "read")} ${filePath(args, theme, context.cwd)}${theme.fg("warning", lineRange(args))}`;
		if (!result) return { head };
		if (context.isError) return { head, body: outputLines(result).map((line) => theme.fg("toolOutput", line)) };
		const blocks = result.content ?? [];
		if (blocks.some((block) => block.type === "image"))
			return { head, meta: [theme.fg("muted", "image")], keep: true };
		const text = resultText(result);
		const count = text
			.replace(/\n+\[[^\n]*\]\s*$/, "")
			.trimEnd()
			.split("\n").length;
		return { head, meta: [theme.fg("muted", plural(count, "line"))], silent: true };
	},
	write(args, _result, theme, context) {
		const content = typeof args?.content === "string" ? args.content.trimEnd() : "";
		const size = content ? [theme.fg("muted", plural(content.split("\n").length, "line"))] : [];
		return { head: `${title(theme, "write")} ${filePath(args, theme, context.cwd)}`, meta: size, keep: true };
	},
	edit(args, result, theme, context) {
		const head = `${title(theme, "edit")} ${filePath(args, theme, context.cwd)}`;
		if (!result) return { head };
		const diff: string[] = typeof result.details?.diff === "string" ? result.details.diff.split("\n") : [];
		const changed = diff.filter((line) => line.startsWith("+") || line.startsWith("-"));
		const added = changed.filter((line) => line.startsWith("+")).length;
		const meta = [
			`${theme.fg("toolDiffAdded", `+${added}`)} ${theme.fg("toolDiffRemoved", `-${changed.length - added}`)}`,
		];
		return { head, meta, keep: true };
	},
};
const PI_DRAWS_FAILURE = new Set(["write", "edit"]);

const plainSummary =
	(toolName: string): Summarize =>
	(args, result, theme, context) => {
		const pairs = Object.entries(args ?? {}).map(
			([key, value]) =>
				`${key}=${typeof value === "string" ? printable(value).split("\n")[0] : JSON.stringify(value)}`,
		);
		const output = outputLines(result);
		return {
			head: `${title(theme, toolName)} ${theme.fg("muted", pairs.join(" "))}`,
			body: context.isError ? output.slice(-FAILED_LINES).map((line) => theme.fg("toolOutput", line)) : [],
			count: output.length,
		};
	};

function glyph(state: RowState, theme: Theme, unproven = false): string {
	if (!state.result) return theme.fg("accent", "●");
	if (state.failed) return theme.fg("error", "✗");
	return unproven ? theme.fg("muted", "?") : theme.fg("success", "✓");
}

function elapsed(state: RowState): string | undefined {
	if (state.result || state.startedAt === undefined) return undefined;
	const seconds = Math.floor((Date.now() - state.startedAt) / 1000);
	if (seconds < 1) return undefined;
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function headLine(summary: Summary, state: RowState, theme: Theme, context: Context): Component {
	return lines((width) => {
		const pad = " ".repeat(context.outputPad);
		const sep = theme.fg("dim", " · ");
		const running = elapsed(state);
		const inner = width - context.outputPad * 2 - 2;
		const unseen = summary.body?.length ? 0 : (summary.count ?? 0);
		const factsIn = (place: string | undefined) =>
			[
				...(unseen > 0 ? [theme.fg("muted", plural(unseen, "line"))] : []),
				...(place ? [theme.fg("muted", `in ${place}`)] : []),
				...(summary.meta ?? []),
				...(running ? [theme.fg("muted", running)] : []),
			].join(sep);
		const headIn = (room: number) =>
			typeof summary.head === "function" ? summary.head(room) : truncateToWidth(summary.head, room, "…");
		const least = Math.max(1, Math.min(8, inner));
		const roomBeside = (meta: string) => Math.max(least, inner - (meta ? visibleWidth(meta) + 3 : 0));
		let meta = factsIn(summary.place);
		if (summary.place && visibleWidth(headIn(inner)) > roomBeside(meta))
			meta = factsIn(startCut(summary.place, Math.max(least, Math.floor(inner / 2) - 3)));
		const head = headIn(roomBeside(meta));
		const line = `${pad}${glyph(state, theme, summary.unproven)} ${head}${meta ? sep : ""}${meta}`;
		return [summary.quiet ? theme.fg("dim", stripVTControlCharacters(line)) : line];
	});
}
function startCut(text: string, room: number): string {
	if (visibleWidth(text) <= room) return text;
	const folders = text.split("/");
	let kept = "";
	for (let at = folders.length - 1; at > 0; at--) {
		const next = `/${folders[at]}${kept}`;
		if (visibleWidth(next) > room - 1) break;
		kept = next;
	}
	if (kept) return `…${kept}`;
	const chars = [...text];
	let from = chars.length;
	while (from > 0 && visibleWidth(chars.slice(from - 1).join("")) <= room - 1) from--;
	return `…${chars.slice(from).join("")}`;
}
function wrapped(line: string, room: number): string[] {
	const rows = wrapTextWithAnsi(line, room);
	if (rows.length <= FAILED_LINE_ROWS) return rows;
	return [...rows.slice(0, FAILED_LINE_ROWS - 1), truncateToWidth(`${rows[FAILED_LINE_ROWS - 1]}…`, room, "…")];
}
function indented(child: Component | string[], state: RowState, theme: Theme, context: Context): Component {
	return lines((width) => {
		const indent = `${" ".repeat(context.outputPad)}${theme.fg(state.failed ? "error" : "dim", "│")} `;
		const room = Math.max(1, width - visibleWidth(indent) - context.outputPad);
		const rows = Array.isArray(child)
			? child.flatMap((line) => (state.failed ? wrapped(line, room) : [truncateToWidth(line, room, "…")]))
			: child.render(room).filter((line) => stripVTControlCharacters(line).trim());
		return rows.map((line) => indent + line);
	});
}
function glyphed(child: Component, state: RowState, theme: Theme, context: Context): Component {
	return lines((width) => {
		const pad = " ".repeat(context.outputPad);
		const rows = child.render(Math.max(1, width - context.outputPad * 2 - 2));
		return rows.map((line, index) => `${pad}${index === 0 ? glyph(state, theme) : " "} ${line}`);
	});
}
function piShell(child: Component, theme: Theme, context: Context, edge: "top" | "bottom"): Component {
	return lines(
		(width) => {
			const background = context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg";
			const pad = " ".repeat(context.outputPad);
			const paint = (line: string) => theme.bg(background, truncateToWidth(line, width, "…", true));
			const rows = child.render(Math.max(1, width - context.outputPad * 2)).map((line) => paint(pad + line));
			return edge === "top" ? [paint(""), ...rows] : [...rows, paint("")];
		},
		() => child.invalidate(),
	);
}

function compactRenderers(
	toolName: string,
	pi: ToolRenderers | undefined,
	summarize: Summarize | undefined,
): ToolRenderers {
	const framed = pi?.renderShell !== "self";
	const showsPi = (context: Context) => context.expanded || (context.isError && PI_DRAWS_FAILURE.has(toolName));
	const fallback = summarize ?? plainSummary(toolName);
	const drawsOwn = !summarize && pi?.renderCall !== undefined;
	if (drawsOwn) drawsOwnRow.add(toolName);
	const summary = (args: any, state: RowState, theme: Theme, context: Context): Summary => {
		if (!state.result) return fallback(args, undefined, theme, context);
		state.summary ??= fallback(args, state.result, theme, context);
		const full = state.summary;
		if (!state.failed || !passedLater(context.toolCallId)) return full;
		return { ...full, body: [], meta: [...(full.meta ?? []), "passed later"], count: 0, quiet: true };
	};
	const held = (args: any, state: RowState, theme: Theme, context: Context): boolean => {
		if (drawsOwn || showsPi(context) || !unsettled(context.toolCallId)) return false;
		if (overtaken(context.toolCallId)) return false;
		return !state.result || !showsAtOnce(state.failed, summary(args, state, theme, context));
	};
	const refresh = (state: RowState) => {
		state.summary = undefined;
		state.headLine = undefined;
		state.bodyLines = undefined;
	};
	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			const state = rowState(context);
			refresh(state);
			state.piCall = pi?.renderCall?.(args, theme, { ...context, lastComponent: state.piCall });
			if (!summarize && state.piCall && !showsPi(context))
				return counted(
					headed(glyphed(state.piCall, state, theme, context), context.toolCallId),
					context.toolCallId,
					"call",
				);
			const id = context.toolCallId;
			const head = (width: number) => {
				const drawn = { ...summary(args, state, theme, context), place: placeNamed(id) };
				if (!state.result) return headLine(drawn, state, theme, context).render(width);
				const key = `${width} ${drawn.body?.length ?? 0} ${drawn.quiet} ${drawn.meta?.length} ${drawn.place}`;
				if (state.headLine?.key !== key)
					state.headLine = { key, rows: headLine(drawn, state, theme, context).render(width) };
				return state.headLine.rows;
			};
			const folded = () =>
				!showsPi(context) &&
				state.result !== undefined &&
				!held(args, state, theme, context) &&
				!state.result.content?.some((block) => block.type === "image") &&
				!summary(args, state, theme, context).body?.length;
			if (summarize || !state.piCall)
				transcript.rows.set(id, {
					head,
					command: toolName === "bash" ? sameCommand((args as any)?.command) : undefined,
					folded,
					silent: () =>
						folded() &&
						superseded(id) &&
						summary(args, state, theme, context).silent === true &&
						!failedBefore(id) &&
						!overtaken(id),
					place: () => summary(args, state, theme, context).place ?? HERE,
					atOnce: () =>
						state.result !== undefined && showsAtOnce(state.failed, summary(args, state, theme, context)),
					height() {
						if (showsPi(context)) return Number.POSITIVE_INFINITY;
						const drawn = (state.callRows ?? 0) + (state.resultRows ?? 0);
						return drawn > 0 ? drawn + 1 : 0;
					},
				});
			if (showsPi(context)) {
				const full =
					state.piCall ??
					lines((width) =>
						wrapTextWithAnsi(
							`${title(theme, toolName)}\n${theme.fg("muted", JSON.stringify(args, null, 2))}`,
							width,
						),
					);
				const shell = framed ? piShell(full, theme, context, "top") : cut(full);
				return context.expanded ? shell : headed(shell, context.toolCallId);
			}
			const tally = (count: number) =>
				`${" ".repeat(context.outputPad)}${theme.fg("dim", `⋮ ${plural(count, "call")}, nothing changed`)}`;
			const call = (width: number) => {
				if (held(args, state, theme, context)) return [];
				const call = foldedRow(transcript.calls.get(id));
				if (!call) return [...headings(transcript.calls.get(id), width), ...head(width)];
				return joins(call, neighbour(call, 1)) ? [] : foldedRun(call, width, tally);
			};
			return lines((width) => {
				const drawn = call(width);
				state.callRows = drawn.length;
				return drawn;
			});
		},
		renderResult(result, options, theme, context) {
			const state = rowState(context);
			const resultDrawn = (drawn: string[]) => {
				state.resultRows = drawn.length;
				if (!summarize)
					ownLines.set(context.toolCallId, { ...ownLines.get(context.toolCallId), result: drawn.length });
				return drawn;
			};
			state.result = options.isPartial ? undefined : result;
			state.failed = context.isError;
			state.durationMs = context.durationMs;
			refresh(state);
			const command = transcript.rows.get(context.toolCallId)?.command;
			if (command !== undefined && state.result && (state.failed || provesPass((context.args as any)?.command))) {
				const ended = state.failed ? transcript.failed : transcript.passed;
				for (const part of state.failed ? [command] : proved(command))
					ended.set(part, (ended.get(part) ?? new Set()).add(context.toolCallId));
			}
			state.piResult = pi?.renderResult?.(result, options, theme, { ...context, lastComponent: state.piResult });
			if (showsPi(context)) {
				const full =
					state.piResult ??
					lines((width) =>
						wrapTextWithAnsi(
							outputLines(result)
								.map((line) => theme.fg("toolOutput", line))
								.join("\n"),
							width,
						),
					);
				return framed ? piShell(full, theme, context, "bottom") : cut(full);
			}
			if (
				state.piResult &&
				(!summarize || (options.isPartial && toolName !== "codemode" && toolName !== "repoctl"))
			) {
				const partial = indented(state.piResult, state, theme, context);
				const hidden = () =>
					held(context.args, state, theme, context) || (summarize !== undefined && overtaken(context.toolCallId));
				return lines((width) => resultDrawn(hidden() ? [] : partial.render(width)));
			}
			const output = (width: number) => {
				if (held(context.args, state, theme, context)) return [];
				const body = summary(context.args, state, theme, context).body ?? [];
				if (body.length === 0) return [];
				const key = `${width} ${body.length}`;
				if (state.bodyLines?.key !== key)
					state.bodyLines = { key, rows: indented(body, state, theme, context).render(width) };
				return state.bodyLines.rows;
			};
			return lines((width) => resultDrawn(output(width)));
		},
	};
}

export default function (pi: ExtensionAPI) {
	const reload = (_event: unknown, ctx: { isIdle(): boolean; sessionManager: { getBranch(): any[] } }) => {
		resetTranscript();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message") continue;
			startMessage(entry.message);
			noteMessage(entry.message, true);
		}
		if (ctx.isIdle()) settle(transcript.turn);
		for (const kept of [transcript.rows, ownCalls, ownLines])
			for (const id of kept.keys()) if (!transcript.calls.has(id)) kept.delete(id);
		transcript.closed = transcript.turn;
		for (const ended of [transcript.passed, transcript.failed])
			for (const [command, ids] of ended) {
				for (const id of ids) if (!transcript.calls.has(id)) ids.delete(id);
				if (ids.size === 0) ended.delete(command);
			}
	};
	pi.on("session_start", reload);
	pi.on("session_tree", reload);
	pi.on("session_compact", reload);
	pi.on("message_start", (event) => startMessage(event.message));
	pi.on("message_update", (event) => noteMessage(event.message));
	pi.on("message_end", (event) => {
		noteMessage(event.message);
		if (event.message?.role === "assistant") transcript.closed = transcript.turn;
	});

	let run = newRun();
	let redraw: (() => void) | undefined;
	let shownArea = false;
	const showLive = (ctx: ExtensionContext) => {
		shownArea = true;
		const shown = run;
		ctx.ui.setWidget(AREA, (tui, theme) => {
			redraw = () => tui.requestRender();
			const clock = setInterval(redraw, 1000).unref();
			return {
				invalidate() {},
				render: (width) => liveArea(shown, theme, ctx.cwd, width),
				dispose() {
					clearInterval(clock);
					redraw = undefined;
				},
			};
		});
	};
	pi.on("agent_start", (_event, ctx) => {
		run = newRun();
		if (ctx.hasUI && shownArea) showLive(ctx);
	});
	pi.on("tool_execution_start", (event, ctx) => {
		run.tried.set(event.toolCallId, attempt(event.toolName, event.args));
		if (event.toolName === "bash" && !provesPass(event.args?.command)) run.unproven.add(event.toolCallId);
		if (event.parentToolCallId) return;
		run.calls++;
		for (const id of run.shown.keys()) if (inTranscript(id)) run.shown.delete(id);
		run.shown.set(event.toolCallId, {
			toolName: event.toolName,
			args: event.args,
			startedAt: Date.now(),
		});
		if (redraw || !ctx.hasUI || drawsOwnRow.has(event.toolName)) return redraw?.();
		showLive(ctx);
	});
	pi.on("tool_execution_end", (event) => {
		const call = run.shown.get(event.toolCallId);
		if (call)
			Object.assign(call, { result: event.result ?? {}, failed: event.isError, durationMs: event.durationMs });
		redraw?.();
		const tried = run.tried.get(event.toolCallId) ?? event.toolCallId;
		if (event.isError) {
			const output = outputLines(event.result);
			const exit = exitCode(output);
			if (event.parentToolCallId) return;
			if (lookedUpNothing(tried, output)) return void run.open.delete(tried);
			run.open.delete(tried);
			run.open.set(tried, exit ? `exit ${exit}` : "");
			return;
		}
		if (!run.unproven.has(event.toolCallId)) {
			const [tool, command] = [tried.slice(0, tried.indexOf(" ")), tried.slice(tried.indexOf(" ") + 1)];
			for (const part of tool === "bash" ? proved(command) : [command]) run.open.delete(`${tool} ${part}`);
		}
		if (event.toolName === "edit" || event.toolName === "write") run.changed.add(tried.slice(tried.indexOf(" ") + 1));
	});
	pi.on("agent_end", (_event, ctx) => {
		settle(transcript.turn);
		if (!ctx.hasUI) return;
		const line = receipt(run, ctx.ui.theme);
		if (!line && !shownArea) return;
		shownArea = true;
		ctx.ui.setWidget(AREA, () => lines(() => [` ${line ?? ""}`]));
	});
	pi.registerToolRenderer((toolName, next) => {
		const renderers = next();
		if (renderers?.renderShell === "self" && !SUMMARIES[toolName]) {
			drawsOwnRow.add(toolName);
			ownShell.add(toolName);
			const own = (context: Context) => ({ ...context, lastComponent: (context.lastComponent as any)?.inner });
			const { renderCall, renderResult } = renderers;
			return {
				...renderers,
				renderCall:
					renderCall &&
					((args, theme, context) => {
						const id = context.toolCallId;
						const drawn = renderCall(args, theme, own(context));
						ownCalls.set(id, drawn);
						return counted(drawn, id, "call", () => !context.expanded && drawnElsewhere(id));
					}),
				renderResult:
					renderResult &&
					((result, options, theme, context) => {
						const id = context.toolCallId;
						const drawn = counted(renderResult(result, options, theme, own(context)), id, "result");
						const call = ownCalls.get(id)?.render(PROBE_WIDTH).length;
						if (call !== undefined) ownLines.set(id, { ...ownLines.get(id), call });
						return drawn;
					}),
			};
		}
		return compactRenderers(toolName, renderers, SUMMARIES[toolName]);
	});
}
