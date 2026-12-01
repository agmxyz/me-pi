import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isModelRefRegistry, type ModelSet, resolveModelRef } from "./delegate-config.ts";
import { type Persona, shortModel as short } from "./delegate-render.ts";

export interface CallRecord {
	at: number;
	role: string;
	models: string[];
	cost: number;
	ms: number;
	failed: boolean;
}

export interface ActiveWorker {
	index: number;
	model: string;
	thinking: string;
	startedAt: number;
	active: boolean;
	lastTool?: string;
	persona: Persona;
}

export interface ActiveCall {
	role: string;
	models: string[];
	start: number;
	job?: string;
	workers?: ActiveWorker[];
	stage?: "Workers" | "Rebuttal";
}

export interface CommandDeps {
	configPath: () => string;
	loadModelSet: () => ModelSet;
	history: CallRecord[];
	active: Map<string, ActiveCall>;
	cancel: (id: string) => string;
}

const DEPENDENCIES = [
	["Skill", "pi-workers' extensions/skill.ts"],
	["web_search", "pi-web-access"],
	["fetch_content", "pi-web-access"],
	["get_search_content", "pi-web-access"],
];
const SUBCOMMANDS = ["status", "models", "cancel"];

const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;
const clock = (at: number) => new Date(at).toTimeString().slice(0, 5);

function refState(ref: string, ctx: ExtensionCommandContext): string {
	if (!isModelRefRegistry(ctx.modelRegistry)) return "? cannot check (Pi's model registry lacks lookup)";
	const result = resolveModelRef(ref, ctx.modelRegistry);
	if (result.status === "unknown") return "\u2717 unknown model id";
	if (result.status === "ambiguous") return `\u2717 ambiguous: ${result.candidates.join(", ")}; write provider/id`;
	if (!result.usable && result.authed) return `\u2717 not available (logged in to ${result.provider})`;
	if (!result.usable) return `\u2717 not logged in (${result.provider})`;
	return result.model === ref ? "\u2713" : `\u2713 \u2192 ${result.model}`;
}

export function statusLines(pi: ExtensionAPI, ctx: ExtensionCommandContext, deps: CommandDeps): string[] {
	const lines = [`Model pools: ${deps.configPath()}`];
	try {
		const set = deps.loadModelSet();
		for (const [name, pool] of [
			["Scout", set.scout],
			["Worker", set.worker],
		] as const) {
			const models = pool.models.length
				? pool.models
						.map((entry, i) => {
							const state = refState(entry.model, ctx);
							return `${i + 1}. ${entry.model} (${entry.thinking}) ${state}`;
						})
						.join("; ")
				: `main session model (${pool.thinking ?? (name === "Scout" ? "main session thinking, capped at low" : "main session thinking")}, no fallback models)`;
			lines.push(`  ${name} pool: ${models}`);
		}
	} catch (err: any) {
		lines.push(`  \u2717 ${err?.message ?? err}`);
	}

	const tools = new Set(pi.getAllTools().map((t) => t.name));
	const missing = DEPENDENCIES.filter(([name]) => !tools.has(name));
	lines.push(
		missing.length
			? `Tools: missing ${missing.map(([name, from]) => `${name} (${from})`).join(", ")}`
			: "Tools: Skill and the web tools are installed",
	);

	const now = Date.now();
	const active = [...deps.active.values()];
	lines.push(active.length ? `Running (${active.length}):` : "Running: none");
	for (const a of active) {
		lines.push(`  ${a.job ? `${a.job} ` : ""}${a.role}: ${a.models.map(short).join(", ")} ${seconds(now - a.start)}`);
		const workers = a.workers ?? [];
		if (workers.length === 0) continue;
		lines.push(`    Stage: ${a.stage ?? "Workers"}`);
		for (const worker of workers.filter((entry) => entry.active)) {
			const index = workers.length > 1 ? ` ${worker.index}` : "";
			const progress = `    Worker${index}: ${short(worker.model)} @${worker.thinking} ${seconds(now - worker.startedAt)}`;
			lines.push(worker.lastTool ? `${progress} · ${worker.lastTool}` : progress);
		}
	}

	const total = deps.history.reduce((sum, r) => sum + r.cost, 0);
	lines.push(deps.history.length ? `Last ${deps.history.length} calls, $${total.toFixed(4)}:` : "Last calls: none");
	for (const r of [...deps.history].reverse()) {
		const mark = r.failed ? "\u2717" : "\u2713";
		lines.push(
			`  ${clock(r.at)} ${mark} ${r.role} ${r.models.map(short).join(", ")} $${r.cost.toFixed(4)} ${seconds(r.ms)}`,
		);
	}
	return lines;
}

function modelsMessage(ctx: ExtensionCommandContext, deps: CommandDeps): string {
	if (!isModelRefRegistry(ctx.modelRegistry)) throw new Error("Cannot list models: Pi's model registry lacks lookup.");
	if (!ctx.thinkingLevel) throw new Error("Cannot print a config: the session's thinking level is unknown.");
	const available = ctx.modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`);
	const session = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	const first = session && available.includes(session) ? session : undefined;
	const config: ModelSet = {
		version: 3,
		scout: { models: first ? [{ model: first, thinking: "low" }] : [] },
		worker: { models: first ? [{ model: first, thinking: ctx.thinkingLevel }] : [] },
	};
	const candidates = available.filter((model) => model !== first);
	return [
		`Paste this into ${deps.configPath()}, keeping any other keys already there, then run /reload. Nothing is written for you.`,
		first
			? `Each pool starts with the session model, ${first}.`
			: "The session has no available model, so the pools are empty and workers use the session model.",
		candidates.length
			? `Other available models to add as entries: ${candidates.join(", ")}.`
			: "No other available models.",
		JSON.stringify(config, null, 2),
	].join("\n");
}

export function registerDelegateCommand(pi: ExtensionAPI, deps: CommandDeps): void {
	pi.registerCommand("delegate", {
		description: "Delegate workers: status (default), models to print a config to paste, or cancel <id>",
		getArgumentCompletions: (prefix) =>
			SUBCOMMANDS.filter((s) => s.startsWith(prefix.trim())).map((s) => ({ value: s, label: s })),
		handler: async (args, ctx) => {
			const [sub = "status", id] = args.trim().split(/\s+/).filter(Boolean);
			if (sub === "cancel") {
				if (!id) throw new Error("Usage: /delegate cancel <id>, with an id from /delegate status.");
				return ctx.ui.notify(deps.cancel(id), "info");
			}
			if (sub === "status") return ctx.ui.notify(statusLines(pi, ctx, deps).join("\n"), "info");
			if (sub === "models") return ctx.ui.notify(modelsMessage(ctx, deps), "info");
			throw new Error(`Unknown /delegate subcommand "${sub}". Use: ${SUBCOMMANDS.join(", ")}.`);
		},
	});
}
