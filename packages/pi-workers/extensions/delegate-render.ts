import type { Theme } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Container, Markdown, Spacer, Text, truncateToWidth } from "@earendil-works/pi-tui";

export interface RunView {
	model: string;
	thinking: string;
	web: boolean;
	done: boolean;
	failure?: string;
	round2Failure?: string;
	turns: number;
	cost: number;
	ms: number;
	startedAt?: number;
	lastTool?: string;
	activity?: string[];
	output: string;
	outDir?: string;
	files?: string[];
}

export interface DelegateView {
	stage: "Workers" | "Rebuttal" | "Done";
	web: boolean;
	runs: RunView[];
	footer?: string;
}

export interface ActivityWidgetRow {
	job?: string;
	worker: number;
	workerCount: number;
	model: string;
	thinking: string;
	startedAt: number;
	lastTool?: string;
	stage: "Workers" | "Rebuttal";
}

const stripWidgetControls = (value: string) =>
	value
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();

export function activityWidget(rows: () => readonly ActivityWidgetRow[], theme: Theme): Component {
	return {
		render(width: number): string[] {
			const current = rows();
			if (!current.length) return [];
			const fg: Fg = theme.fg.bind(theme);
			const shown = current.slice(0, 4).map((row) => {
				const job = row.job ? stripWidgetControls(row.job) : "";
				const model = stripWidgetControls(shortModel(row.model));
				const thinking = stripWidgetControls(row.thinking);
				const tool = row.lastTool ? stripWidgetControls(row.lastTool) : "";
				const label = job ? `${fg("accent", row.workerCount > 1 ? `${job}#${row.worker}` : job)} ` : "";
				const elapsed = Math.max(0, Math.floor((Date.now() - row.startedAt) / 1000));
				const stage = row.stage === "Rebuttal" ? fg("warning", " R2") : "";
				const tail = `${fg("dim", `@${thinking} ${elapsed}s`)}${tool ? ` · ${fg("toolTitle", tool)}` : ""}`;
				return `${activeGlyph(fg)} ${label}${fg("accent", model)}${stage} ${tail}`;
			});
			const overflow = current.length - shown.length;
			const lines = [
				...shown,
				...(overflow > 0 ? [fg("dim", `… ${overflow} more worker${overflow === 1 ? "" : "s"}`)] : []),
			];
			return lines.map((line) => truncateToWidth(line, Math.max(1, width)));
		},
		invalidate(): void {},
	};
}

type Fg = (color: any, text: string) => string;
const plain: Fg = (_color, text) => text;
type RenderStatus = { isPartial: boolean; isError: boolean };

function truncationEllipsis(theme: Theme, context?: RenderStatus): string | undefined {
	if (!context) return undefined;
	const background = context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg";
	return theme.bg(background, "...");
}

class Lines implements Component {
	private readonly lines: string[];
	private readonly ellipsis: string | undefined;
	constructor(lines: string[], ellipsis?: string) {
		this.lines = lines;
		this.ellipsis = ellipsis;
	}
	render(width: number): string[] {
		return this.lines.map((line) =>
			truncateToWidth(line.replace(/[\r\n\t]/g, " "), Math.max(1, width), this.ellipsis ?? "..."),
		);
	}
	invalidate(): void {}
}

export const shortModel = (model: string) => model.split("/").pop() ?? model;
const firstLine = (text: string) =>
	text
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l && !l.startsWith("```")) ?? "";
const FALLBACK_LINES = 5;
const plainPreview = (text: string) =>
	firstLine(text)
		.replace(/\*\*|`/g, "")
		.replace(/^#+\s*/, "");

const activeGlyph = (fg: Fg) => fg("warning", "●");

function icon(run: RunView, fg: Fg): string {
	if (!run.done) return activeGlyph(fg);
	return run.failure || run.round2Failure ? fg("error", "✗") : fg("success", "✓");
}

function runHeader(run: RunView, fg: Fg): string {
	const web = run.web ? " web" : "";
	const files = run.files ? ` · ${run.files.length} file${run.files.length === 1 ? "" : "s"}` : "";
	const meta = `@${run.thinking}${web} $${run.cost.toFixed(4)} ${Math.round(run.ms / 1000)}s${files}`;
	return `${icon(run, fg)} ${fg("accent", shortModel(run.model))} ${fg("dim", meta)}`;
}

function problem(run: RunView): string | undefined {
	if (run.failure) return run.failure;
	if (run.round2Failure) return `round 2 failed: ${run.round2Failure} (round-1 answer kept)`;
	return undefined;
}

export function progressLines(view: DelegateView, fg: Fg = plain, expanded = false): string[] {
	const stage = view.stage === "Rebuttal" ? fg("toolTitle", "Rebuttal") : "";
	const web = view.web ? fg("muted", "[web]") : "";
	const header = stage || web ? [[stage, web].filter(Boolean).join(" ")] : [];
	const runs = view.runs.flatMap((r) => {
		const elapsed =
			r.startedAt === undefined
				? Math.floor(r.ms / 1000)
				: Math.max(0, Math.floor((Date.now() - r.startedAt) / 1000));
		const elapsedLabel = !r.done && elapsed > 0 ? ` ${elapsed}s ·` : "";
		const meta = [`@${r.thinking}${elapsedLabel} turn ${r.turns}`, r.cost > 0 ? `$${r.cost.toFixed(4)}` : ""]
			.filter(Boolean)
			.join(" · ");
		const tail = r.lastTool ? ` · ${fg("dim", r.lastTool)}` : "";
		const row = `${icon(r, fg)} ${fg("accent", shortModel(r.model))} ${fg("dim", meta)}${tail}`;
		return [row, ...(expanded ? (r.activity ?? []).map((tool) => fg("dim", `  ${tool}`)) : [])];
	});
	return [...header, ...runs];
}

export function renderCall(args: any, theme: Theme, context?: RenderStatus): Component {
	const fg: Fg = theme.fg.bind(theme);
	const ellipsis = truncationEllipsis(theme, context);
	const runs: any[] = Array.isArray(args?.runs) && args.runs.length ? args.runs : [{}];
	const models = runs
		.map((r) => {
			const model = r?.model ? shortModel(String(r.model)) : "";
			const thinking = r?.thinking ? `@${r.thinking}` : "";
			return model || thinking ? `${model}${thinking}` : "";
		})
		.filter(Boolean)
		.join(", ");
	const badges = [
		args?.web === true && "web",
		args?.rebuttal && "rebuttal",
		args?.output && "output",
		args?.resume && `resume:${args.resume}`,
	].filter(Boolean);
	const role = args?.role && args.role !== "general" ? fg("accent", args.role) : "";
	const task = firstLine(typeof args?.task === "string" ? args.task : "...");
	const line = [
		theme.bold(fg("toolTitle", "delegate")),
		role,
		models && fg("muted", models),
		badges.length ? fg("warning", `[${badges.join(", ")}]`) : "",
		fg("dim", task),
	]
		.filter(Boolean)
		.join(" ");
	return new Lines([line], ellipsis);
}

export function renderHandback(
	text: string,
	details: any,
	blocked: { kept: string[]; more: number },
	options: { expanded: boolean; outputPad: number },
	theme: Theme,
): Component {
	const fg: Fg = theme.fg.bind(theme);
	const [head = "", ...rest] = text.split("\n");
	const old = /^Background delegate job (\S+?)( failed)?:$/.exec(head);
	const job = typeof details?.job === "string" ? details.job : old?.[1];
	const failed = typeof details?.failed === "boolean" ? details.failed : Boolean(old?.[2]);
	const label = fg(failed ? "error" : "toolTitle", `delegate job ${job ?? "?"}${failed ? " failed" : ""}`);
	const box = new Box(options.outputPad, 0);
	box.addChild(new Lines([label]));
	const body = details?.view
		? renderResult({ content: [], details }, { expanded: options.expanded, isPartial: false }, theme)
		: renderResult(
				{ content: [{ type: "text", text: (old ? rest : [head, ...rest]).join("\n").trim() }] },
				{ expanded: options.expanded, isPartial: false },
				theme,
			);
	box.addChild(body);
	if (!options.expanded && blocked.kept.length) {
		const more = blocked.more
			? [fg("dim", `… ${blocked.more} more BLOCKED line${blocked.more === 1 ? "" : "s"}`)]
			: [];
		box.addChild(new Lines([...blocked.kept.map((l) => fg("warning", l)), ...more]));
	}
	return {
		render: (width) => box.render(width).map((line) => truncateToWidth(line, Math.max(1, width), "...")),
		invalidate: () => box.invalidate(),
	};
}

export function renderResult(
	result: { content: { type: string; text?: string }[]; details?: any },
	options: { expanded: boolean; isPartial: boolean },
	theme: Theme,
	context?: RenderStatus,
): Component {
	const fg: Fg = theme.fg.bind(theme);
	const ellipsis = truncationEllipsis(theme, context);
	const view: DelegateView | undefined = result.details?.view;
	if (!view) {
		const lines = result.content
			.map((c) => c.text ?? "")
			.join("\n")
			.split("\n");
		const more = lines.length - FALLBACK_LINES;
		const shown =
			options.expanded || more <= 0 ? lines : [...lines.slice(0, FALLBACK_LINES), `\u2026 (${more} more lines)`];
		return new Text(fg("toolOutput", shown.join("\n")), 0, 0);
	}
	if (options.isPartial || view.stage !== "Done")
		return new Lines(progressLines(view, fg, options.expanded), ellipsis);

	const footer = view.footer ? [fg("dim", view.footer)] : [];
	if (!options.expanded) {
		const lines = view.runs.map((r) => {
			const trouble = problem(r);
			const preview = trouble ? fg("error", trouble) : fg("toolOutput", plainPreview(r.output) || "(empty answer)");
			return `${runHeader(r, fg)} ${preview}`;
		});
		return new Lines([...lines, ...footer], ellipsis);
	}

	const container = new Container();
	const markdown = getMarkdownTheme();
	view.runs.forEach((r, i) => {
		if (i > 0) container.addChild(new Spacer(1));
		container.addChild(new Lines([runHeader(r, fg)], ellipsis));
		const trouble = problem(r);
		if (trouble) container.addChild(new Text(fg("error", trouble), 0, 0));
		if (r.output.trim()) container.addChild(new Markdown(r.output.trim(), 0, 0, markdown));
		if (r.outDir) {
			const files = r.files?.length ? r.files.join(", ") : "none written";
			container.addChild(new Text(fg("muted", `Files in ${r.outDir}: ${files}`), 0, 0));
		}
	});
	if (footer.length) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(footer[0], 0, 0));
	}
	return container;
}
