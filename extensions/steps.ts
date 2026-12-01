import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { type ExtensionAPI, type ExtensionContext, getAgentDir, type Theme } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";

type Plan = { steps: string[]; done: number };
type Called = Plan & { heading?: number };
const WIDGET = "steps";
export const MAX_ROWS = 8;
const TOOL = "plan";

const settingsPath = () => join(getAgentDir(), "steps.json");

function parsePlan(value: unknown): Plan | undefined {
	const { steps, done } = (value ?? {}) as Partial<Plan>;
	if (!Array.isArray(steps) || !steps.every((step) => typeof step === "string")) return undefined;
	const lines = steps.map(oneLine);
	return { steps: lines, done: clampDone(Number.isInteger(done) ? (done as number) : 0, lines) };
}

const oneLine = (step: string) =>
	stripVTControlCharacters(step)
		.replace(/[\n\r\t]+/g, " ")
		.replace(/[\x00-\x1f\x7f-\x9f]/g, "")
		.trim();

const clampDone = (done: number, steps: string[]) => Math.max(0, Math.min(done, steps.length));

function readEnabled(): { enabled: boolean; error?: string } {
	let text: string;
	try {
		text = readFileSync(settingsPath(), "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { enabled: true };
		return { enabled: true, error: (err as Error).message };
	}
	try {
		const { enabled } = JSON.parse(text);
		if (typeof enabled === "boolean") return { enabled };
		return { enabled: true, error: `${settingsPath()}: "enabled" is not true or false` };
	} catch (err) {
		return { enabled: true, error: `${settingsPath()}: ${(err as Error).message}` };
	}
}

function writeEnabled(enabled: boolean) {
	mkdirSync(getAgentDir(), { recursive: true });
	writeFileSync(settingsPath(), `${JSON.stringify({ enabled })}\n`);
}

const textOf = (result: { content: { type: string; text?: string }[] }) =>
	result.content.map((part) => (part.type === "text" ? part.text : "")).join(" ");

function headed(plan: Plan, before: number, started: boolean): number | undefined {
	const last = plan.steps.length - 1;
	if (plan.done <= last) return started ? plan.done : undefined;
	return started && before < last ? last : undefined;
}

function heading(called: Called | undefined, theme: Theme, pad: number): string[] {
	const step = called?.heading;
	if (step === undefined || !called?.steps[step]) return [];
	const count = theme.fg("dim", `${step + 1}/${called.steps.length}`);
	return [`${" ".repeat(pad)}${theme.fg("accent", "▸")} ${count} ${theme.bold(called.steps[step])}`];
}

const elapsed = (ms: number) => {
	const seconds = Math.floor(ms / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

export default function (pi: ExtensionAPI) {
	let plan: Plan = { steps: [], done: 0 };
	let running = false;
	let fresh = false;
	let stepStartedAt = Date.now();
	let tick: NodeJS.Timeout | undefined;
	const stopTick = () => {
		clearInterval(tick);
		tick = undefined;
	};
	let enabled = true;
	let ui: ExtensionContext["ui"] | undefined;

	const render = () => {
		if (!ui) return;
		const { steps, done } = plan;
		stopTick();
		if (!enabled || !steps.length || !fresh) return ui.setWidget(WIDGET, undefined);
		ui.setWidget(
			WIDGET,
			(tui, theme) => {
				if (running) {
					tick = setInterval(() => tui.requestRender(), 1000);
					tick.unref();
				}
				return {
					dispose: stopTick,
					invalidate() {},
					render(width: number): string[] {
						const line = (s: string) => truncateToWidth(s, width, theme.fg("dim", "…"));
						const finished = done >= steps.length;
						if (finished && !running) return [line(theme.fg("dim", `✓ ${done}/${steps.length} steps`))];
						if (!running) return [line(theme.fg("dim", `◐ ${done}/${steps.length} · next: ${steps[done]}`))];
						const current = Math.min(done, steps.length - 1);
						const start = Math.max(0, Math.min(current - 2, steps.length - MAX_ROWS));
						const end = Math.min(steps.length, start + MAX_ROWS);
						return steps.slice(start, end).map((step, offset) => {
							const i = start + offset;
							if (offset === 0 && start > 0) return line(theme.fg("dim", `✓ ${start + 1} earlier`));
							if (i === end - 1 && end < steps.length)
								return line(theme.fg("dim", `○ ${steps.length - i} more`));
							if (i < current) return line(theme.fg("dim", `✓ ${step}`));
							if (i > current) return line(theme.fg("dim", `○ ${step}`));
							const timer = theme.fg("dim", ` · ${elapsed(Date.now() - stepStartedAt)}`);
							return line(`${theme.fg("accent", "●")} ${step}${timer}`);
						});
					},
				};
			},
			{ placement: "belowEditor" },
		);
	};

	const restore = (ctx: ExtensionContext) => {
		plan = { steps: [], done: 0 };
		fresh = false;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== TOOL)
				continue;
			plan = parsePlan(entry.message.details) ?? plan;
		}
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		ui = ctx.ui;
		running = false;
		const saved = readEnabled();
		enabled = saved.enabled;
		if (saved.error)
			ctx.ui.notify(`steps: could not read the on/off setting, so steps stay on (${saved.error})`, "warning");
		restore(ctx);
		pi.registerTool({
			name: TOOL,
			defaultActive: enabled,
			label: "Plan",
			description: "Live checklist for the user. `steps` sets the list; `done` is the count of finished steps.",
			promptGuidelines: [
				"For tasks with 3+ steps, call plan only in parallel with another tool call, never alone: set steps (each under 40 characters) with the first action, then update done whenever you start a new step. In your last tool call before the final reply, set done to the number of steps when the work is finished, or to the steps finished when you stop with steps left.",
				"An earlier prompt's plan stays hidden until you call plan again: set new steps for new work, or update done to resume it. Skip plan for prompts unrelated to it.",
				"When the work stops matching the plan (a step dropped, changed, or added), call plan with the corrected steps and done; never leave a step the user would read as false.",
			],
			parameters: Type.Object({
				steps: Type.Optional(Type.Array(Type.String())),
				done: Type.Optional(Type.Integer({ minimum: 0 })),
			}),
			async execute(_id, params) {
				const before = plan.done;
				const pickedUp = !fresh;
				fresh = true;
				if (params.steps) plan = { steps: params.steps.map(oneLine), done: 0 };
				if (params.done !== undefined) plan = { ...plan, done: clampDone(params.done, plan.steps) };
				const started = pickedUp || params.steps !== undefined || plan.done !== before;
				if (started) stepStartedAt = Date.now();
				render();
				const from = params.steps ? -1 : before;
				const details: Called = { ...plan, heading: headed(plan, from, started) };
				return { content: [{ type: "text", text: "ok" }], details };
			},
			renderShell: "self",
			renderCall: (_args, theme, context) => ({
				invalidate() {},
				render(width) {
					const called = context.state.called as Called | undefined;
					const kept = context.state.heading as { called?: Called; width: number; rows: string[] } | undefined;
					if (kept && kept.called === called && kept.width === width) return kept.rows;
					const rows = heading(called, theme, context.outputPad).map((line) =>
						truncateToWidth(line, width, theme.fg("dim", "…")),
					);
					context.state.heading = { called, width, rows };
					return rows;
				},
			}),
			renderResult: (result, _options, theme, context) => {
				const parsed = context.isError ? undefined : parsePlan(result.details);
				context.state.called = parsed && { ...(result.details as Called), ...parsed };
				return new Text(context.isError ? theme.fg("error", `plan failed: ${textOf(result)}`) : "", 0, 0);
			},
		});
	});

	pi.registerCommand("steps", {
		description: "Steps checklist: /steps on | off (all sessions; default on)",
		getArgumentCompletions: (prefix) =>
			["on", "off"].filter((s) => s.startsWith(prefix.trim())).map((s) => ({ value: s, label: s })),
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === "on" || arg === "off") {
				enabled = arg === "on";
				let saveError: string | undefined;
				try {
					writeEnabled(enabled);
				} catch (err) {
					saveError = (err as Error).message;
				}
				if (ui) {
					const others = pi.getActiveTools().filter((name) => name !== TOOL);
					pi.setActiveTools(enabled ? [...others, TOOL] : others);
				}
				render();
				if (saveError)
					return ctx.ui.notify(`steps ${arg} for this session only: not saved (${saveError})`, "error");
			} else if (arg) return ctx.ui.notify("usage: /steps [on|off]", "warning");
			ctx.ui.notify(`steps ${enabled ? "on" : "off"} (open sessions pick it up on /reload)`, "info");
		},
	});

	pi.on("session_shutdown", () => {
		stopTick();
		ui = undefined;
	});

	pi.on("session_tree", (_event, ctx) => {
		restore(ctx);
		render();
	});

	pi.on("message_start", (event) => {
		const { role } = event.message;
		if (role !== "user" && role !== "custom") return;
		fresh = false;
		render();
	});
	pi.on("agent_start", () => {
		if (plan.steps.length && plan.done >= plan.steps.length) plan = { steps: [], done: 0 };
		running = true;
		render();
	});
	pi.on("agent_end", () => {
		running = false;
		render();
	});
}
