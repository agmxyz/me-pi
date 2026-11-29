import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readLastTool, sanitize, type ToolCall } from "./lib/pi-stream.ts";

const KEY = "watch";
const MAX_WATCHES = 3;
const MAX_LABEL = 24;
const INTERVAL_MS = 30_000;
const PS_TIMEOUT_MS = 2_000;

export type Ps = { lstart: string } | "gone" | { error: string };
export type Observation = { ps: Ps; exit?: number };
export type Assessment =
	| { state: "running"; misses: number }
	| { state: "finished"; exit: number }
	| { state: "died" }
	| { state: "unknown"; reason: string; misses: number };

type Watch = {
	label: string;
	pid: number;
	lstart: string;
	since: number;
	progress?: string;
	stream?: string;
	total?: number;
	exitFile?: string;
	state: "running" | "finished" | "died";
	exit?: number;
	endedAt?: number;
	count?: number;
	notified?: boolean;
};
type Dropped = { label: string; dropped: true };
type Live = {
	misses: number;
	missedAtStart?: boolean;
	unknown?: string;
	count?: number;
	mtime?: number;
	progressError?: string;
	tool?: ToolCall & { seenAt?: number; stale?: boolean };
	toolUnknown?: boolean;
	streamRead?: number;
	streamError?: string;
};

export function assess(watch: { lstart: string; misses: number }, observation: Observation): Assessment {
	const { ps, exit } = observation;
	if (typeof ps === "object" && "error" in ps) return { state: "unknown", reason: ps.error, misses: watch.misses };
	if (ps !== "gone" && ps.lstart === watch.lstart) return { state: "running", misses: 0 };
	if (exit !== undefined) return { state: "finished", exit };
	const misses = watch.misses + 1;
	return misses >= 2 ? { state: "died" } : { state: "running", misses };
}

export function runPs(pid: number): Promise<Ps> {
	return new Promise((done) => {
		execFile(
			"ps",
			["-o", "lstart=", "-p", String(pid)],
			{ env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: PS_TIMEOUT_MS },
			(err, stdout, stderr) => {
				const out = stdout.trim();
				if (!err && out) return done({ lstart: out.replace(/\s+/g, " ") });
				const code = (err as (Error & { code?: unknown; killed?: boolean }) | null)?.code;
				if (code === 1 && !out) return done("gone");
				if (err && (err as { killed?: boolean }).killed) return done({ error: "ps timed out" });
				done({ error: (stderr.trim() || err?.message || "ps printed nothing").split("\n")[0] });
			},
		);
	});
}

function readExit(path: string): number | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
	return /^-?\d+$/.test(text.trim()) ? Number(text.trim()) : undefined;
}

function readProgress(path: string): { count: number; mtime: number } | undefined {
	let bytes: Buffer;
	let mtime: number;
	try {
		mtime = statSync(path).mtimeMs;
		bytes = readFileSync(path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
	let count = 0;
	for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, i + 1)) count++;
	return { count, mtime };
}

export function sanitizeLabel(label: string): string {
	return sanitize(label, MAX_LABEL, "");
}

export function duration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

const firstLine = (err: unknown) => (err as Error).message.split("\n")[0];
const ended = (watch: Watch) => watch.state !== "running";
const items = (count: number | undefined, total: number | undefined) =>
	count === undefined ? undefined : total === undefined ? `${count}` : `${count}/${total}`;

function fragment(watch: Watch, live: Live, now: number): string {
	const done = items(watch.count ?? live.count, watch.total);
	if (watch.state === "finished") {
		const glyph = watch.exit === 0 ? "✓" : "✗";
		const age = duration((watch.endedAt ?? now) - watch.since);
		return [`${glyph} ${watch.label} exit ${watch.exit}`, done, age].filter(Boolean).join(" · ");
	}
	if (watch.state === "died") return [`✗ ${watch.label} died, no exit status`, done].filter(Boolean).join(" · ");
	const unknown =
		live.unknown ||
		(live.progressError && `progress: ${live.progressError}`) ||
		(live.streamError && `stream: ${live.streamError}`);
	if (unknown) return `? ${watch.label} unchecked (${unknown})`;
	const last = live.mtime === undefined ? undefined : `last +1 ${duration(now - live.mtime)}`;
	const seen = live.tool?.seenAt;
	const tool = live.toolUnknown
		? ["?"]
		: live.tool && [
				live.tool.stale && "?",
				live.tool.name,
				live.tool.arg,
				seen !== undefined && `${duration(now - seen)} ago`,
			];
	return [
		["⏵", watch.label, done].filter(Boolean).join(" "),
		last,
		tool?.filter(Boolean).join(" "),
		duration(now - watch.since),
	]
		.filter(Boolean)
		.join(" · ");
}

function wakeText(watch: Watch): string {
	const what = watch.state === "finished" ? `finished: exit ${watch.exit}` : "died: no exit status";
	const done = items(watch.count, watch.total);
	const parts = [what, done && `${done} items`, duration((watch.endedAt ?? watch.since) - watch.since)];
	const progress = watch.progress ? ` (progress: ${watch.progress})` : "";
	return `[watch] ${watch.label} ${parts.filter(Boolean).join(", ")}${progress}`;
}

function parseEntry(value: unknown): Watch | Dropped | undefined {
	const data = (value ?? {}) as Partial<Watch & Dropped>;
	if (typeof data.label !== "string") return undefined;
	if (data.dropped === true) return { label: data.label, dropped: true };
	if (!Number.isInteger(data.pid) || typeof data.lstart !== "string" || typeof data.since !== "number")
		return undefined;
	if (data.state !== "running" && data.state !== "finished" && data.state !== "died") return undefined;
	return data as Watch;
}

export function createWatch({ ps = runPs, interval = INTERVAL_MS } = {}) {
	return (pi: ExtensionAPI) => {
		let watches = new Map<string, { watch: Watch; live: Live }>();
		let ui: ExtensionContext["ui"] | undefined;
		let cwd = process.cwd();
		let timer: NodeJS.Timeout | undefined;
		let pending = false;
		let generation = 0;

		const render = () => {
			if (!ui) return;
			const now = Date.now();
			const all = [...watches.values()];
			const ordered = [...all.filter(({ watch }) => ended(watch)), ...all.filter(({ watch }) => !ended(watch))];
			const text = ordered.map(({ watch, live }) => fragment(watch, live, now)).join("  ");
			ui.setStatus(KEY, text || undefined);
		};

		const stopTimer = () => {
			clearInterval(timer);
			timer = undefined;
		};
		const syncTimer = () => {
			const running = [...watches.values()].some(({ watch }) => !ended(watch));
			if (!running) return stopTimer();
			if (timer) return;
			timer = setInterval(() => void check(true), interval);
			timer.unref();
		};

		const readStream = (watch: Watch, live: Live) => {
			if (!watch.stream) return;
			try {
				const { tool, next, skipped, rewritten } = readLastTool(watch.stream, live.streamRead);
				if (rewritten) live.tool = undefined;
				const first = live.streamRead === undefined || rewritten;
				if (tool) live.tool = { ...tool, seenAt: first ? undefined : Date.now() };
				else if (skipped && live.tool) live.tool = { ...live.tool, seenAt: undefined, stale: true };
				if (rewritten || live.tool) live.toolUnknown = undefined;
				if (skipped && !live.tool) live.toolUnknown = true;
				live.streamRead = next;
				live.streamError = undefined;
			} catch (err) {
				live.streamError = firstLine(err);
			}
		};

		const observe = async (watch: Watch, live: Live): Promise<Assessment> => {
			if (watch.progress) {
				try {
					const progress = readProgress(watch.progress);
					live.count = progress?.count;
					live.mtime = progress?.mtime;
					live.progressError = undefined;
				} catch (err) {
					live.progressError = firstLine(err);
				}
			}
			readStream(watch, live);
			const result = await ps(watch.pid);
			const exit = watch.exitFile ? readExit(watch.exitFile) : undefined;
			return assess({ lstart: watch.lstart, misses: live.misses }, { ps: result, exit });
		};

		const check = async (live: boolean) => {
			if (pending) return;
			pending = true;
			const at = generation;
			try {
				for (const [label, entry] of [...watches]) {
					if (ended(entry.watch)) continue;
					let result: Assessment;
					try {
						result = await observe(entry.watch, entry.live);
					} catch (err) {
						result = {
							state: "unknown",
							reason: firstLine(err),
							misses: entry.live.misses,
						};
					}
					if (at !== generation) return;
					if (watches.get(label) !== entry) continue;
					if (result.state === "running" || result.state === "unknown") {
						if (entry.live.misses === 0 && result.misses === 1) entry.live.missedAtStart = !live;
						entry.live.misses = result.misses;
						entry.live.unknown = result.state === "unknown" ? result.reason : undefined;
						continue;
					}
					const watch: Watch = {
						...entry.watch,
						state: result.state,
						exit: result.state === "finished" ? result.exit : undefined,
						endedAt: Date.now(),
						count: entry.live.count,
						notified: true,
					};
					entry.watch = watch;
					pi.appendEntry(KEY, watch);
					const message = { customType: KEY, content: wakeText(watch), display: true };
					const wake = live && !(result.state === "died" && entry.live.missedAtStart);
					if (wake) await pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
					else await pi.sendMessage(message);
				}
			} finally {
				if (at === generation) {
					pending = false;
					render();
					syncTimer();
				}
			}
		};

		const restore = (ctx: ExtensionContext) => {
			watches = new Map();
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type !== "custom" || entry.customType !== KEY) continue;
				const data = parseEntry(entry.data);
				if (!data) continue;
				watches.delete(data.label);
				if ("dropped" in data) continue;
				const live: Live = { misses: 0 };
				watches.set(data.label, { watch: data, live });
			}
			for (const { watch, live } of watches.values()) {
				if (!ended(watch)) readStream(watch, live);
			}
		};

		const drop = (label: string) => {
			watches.delete(label);
			pi.appendEntry(KEY, { label, dropped: true } satisfies Dropped);
		};

		pi.on("session_start", async (_event, ctx) => {
			if (ctx.mode !== "tui") return;
			ui = ctx.ui;
			cwd = ctx.cwd;
			restore(ctx);
			render();
			pi.registerTool({
				name: KEY,
				label: "Watch",
				description:
					"Watch background work: its wrapper shell's pid, optional progress file (one line per item), item total, exit file (the wrapper writes $? there) and stream (a headless Pi run's JSON event stream; its last tool shows in the footer only). Shows in the footer; a message arrives when it ends. `drop: true` removes a watch.",
				promptGuidelines: [
					"After starting long background work, call `watch` once with the wrapper shell's pid and, when it has them, its progress and exit files, and for a headless Pi run (`pi -p --mode json > file`) that file as `stream`. Don't poll it: a message arrives when it ends.",
				],
				parameters: Type.Object({
					label: Type.String(),
					pid: Type.Optional(Type.Integer({ minimum: 1 })),
					progress: Type.Optional(Type.String()),
					stream: Type.Optional(Type.String()),
					total: Type.Optional(Type.Integer({ minimum: 1 })),
					exitFile: Type.Optional(Type.String()),
					drop: Type.Optional(Type.Boolean()),
				}),
				async execute(_id, params) {
					const label = sanitizeLabel(params.label);
					if (!label) throw new Error("watch: label is empty");
					if (params.drop) {
						if (!watches.has(label)) throw new Error(`watch: no watch named ${label}`);
						drop(label);
						render();
						syncTimer();
						return { content: [{ type: "text", text: `dropped ${label}` }], details: undefined };
					}
					if (params.pid === undefined) throw new Error("watch: pid is required (the wrapper shell's pid)");
					const room = () => {
						const existing = watches.get(label);
						if (existing && !ended(existing.watch)) throw new Error(`watch: ${label} is already watched`);
						const others = [...watches.keys()].filter((name) => name !== label);
						if (others.length >= MAX_WATCHES)
							throw new Error(
								`watch: at most ${MAX_WATCHES} watches; drop one first (watch({ label, drop: true }))`,
							);
					};
					room();
					const exitFile = params.exitFile === undefined ? undefined : resolve(cwd, params.exitFile);
					if (exitFile && existsSync(exitFile))
						throw new Error(
							`watch: exit file ${params.exitFile} already exists; remove it before the run starts`,
						);
					const found = await ps(params.pid);
					if (found === "gone") throw new Error(`watch: pid ${params.pid} is not running`);
					if ("error" in found) throw new Error(`watch: could not check pid ${params.pid} (${found.error})`);
					room();
					const watch: Watch = {
						label,
						pid: params.pid,
						lstart: found.lstart,
						since: Date.now(),
						progress: params.progress === undefined ? undefined : resolve(cwd, params.progress),
						stream: params.stream === undefined ? undefined : resolve(cwd, params.stream),
						total: params.total,
						exitFile,
						state: "running",
					};
					watches.delete(label);
					const live: Live = { misses: 0 };
					readStream(watch, live);
					watches.set(label, { watch, live });
					pi.appendEntry(KEY, watch);
					render();
					syncTimer();
					return {
						content: [{ type: "text", text: `watching ${label} (pid ${watch.pid}, started ${found.lstart})` }],
						details: undefined,
					};
				},
			});
			await check(false);
		});

		pi.on("session_shutdown", () => {
			generation++;
			pending = false;
			stopTimer();
			ui = undefined;
		});

		pi.on("session_tree", (_event, ctx) => {
			if (!ui) return;
			restore(ctx);
			render();
			syncTimer();
		});

		pi.on("message_start", (event) => {
			if (!ui || event.message.role !== "user") return;
			const done = [...watches.values()].filter(({ watch }) => ended(watch) && watch.notified);
			if (!done.length) return;
			for (const { watch } of done) drop(watch.label);
			render();
		});
	};
}

export default createWatch();
