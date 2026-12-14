import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { runDirOf } from "./store.ts";
import { LIVE, type StopCause, type Task } from "./types.ts";

const STREAM_TAIL = 512 * 1024;
const TOOL_HEAD = 60;
const TOOL_NAME = 24;
const COMMAND_LIMIT = 1000;
const OUTPUT_LINES = 40;
const OUTPUT_CHARS = 4000;
const EVENT_LIMIT = 50;
const EVENT_LINE_LIMIT = 500;

const PROGRESS = new Set([
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_end",
]);

type StreamEvent = {
	type?: unknown;
	toolCallId?: unknown;
	toolName?: unknown;
	args?: Record<string, unknown>;
	partialResult?: unknown;
	timestamp?: unknown;
	entry?: { timestamp?: unknown };
};

export const overdue = (task: Task, now: Date) =>
	LIVE.includes(task.state) && now.getTime() - Date.parse(task.since!) > task.deadline * 60_000;

export const snapshotPathOf = (dir: string, id: string, run: number) => join(runDirOf(dir, id, run), "snapshot.md");

function readTail(path: string): { text: string; cut: boolean; written: number } | undefined {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
		const { size, mtimeMs } = stat;
		const start = Math.max(0, size - STREAM_TAIL);
		const bytes = Buffer.alloc(size - start);
		let read = 0;
		while (read < bytes.length) {
			const n = readSync(fd, bytes, read, bytes.length - read, start + read);
			if (n === 0) break;
			read += n;
		}
		return { text: bytes.subarray(0, read).toString("utf8"), cut: start > 0, written: mtimeMs };
	} finally {
		closeSync(fd);
	}
}

function parseEvent(line: string): StreamEvent | undefined {
	try {
		const event = JSON.parse(line);
		return typeof event === "object" && event !== null ? event : undefined;
	} catch {
		return undefined;
	}
}

function stampOf(event: StreamEvent): number | undefined {
	const stamp = event.entry?.timestamp ?? event.timestamp;
	const at = typeof stamp === "string" ? Date.parse(stamp) : Number.NaN;
	return Number.isFinite(at) ? at : undefined;
}

const ESCAPES = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[ -/]*[0-~]/g;

export function plain(text: string, max: number): string {
	const chars = [
		...text
			.replace(ESCAPES, "")
			.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
			.replace(/\s+/g, " ")
			.trim(),
	];
	return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`;
}

function cleanBlock(text: string): string {
	return text
		.replace(ESCAPES, "")
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => line.replace(/[\p{Cc}\p{Cf}]+/gu, " "))
		.join("\n");
}

function toolArgOf(event: StreamEvent): string | undefined {
	const args = event.args && typeof event.args === "object" ? event.args : {};
	const arg = ["command", "path", "task", "name"].map((key) => args[key]).find((value) => typeof value === "string");
	return typeof arg === "string" ? arg : undefined;
}

function toolOf(event: StreamEvent): string {
	const name = (typeof event.toolName === "string" && plain(event.toolName, TOOL_NAME)) || "unknown";
	const arg = toolArgOf(event);
	const head = arg === undefined ? "" : plain(arg.split("\n")[0], TOOL_HEAD);
	return head ? `${name} ${JSON.stringify(head)}` : name;
}

function outputTextOf(partial: unknown): string | undefined {
	if (typeof partial === "string") return partial;
	if (!partial || typeof partial !== "object") return undefined;
	const record = partial as { content?: unknown; text?: unknown };
	if (Array.isArray(record.content)) {
		const texts = record.content
			.filter(
				(item): item is { type?: unknown; text: string } =>
					typeof item === "object" &&
					item !== null &&
					(item as { type?: unknown }).type === "text" &&
					typeof (item as { text?: unknown }).text === "string",
			)
			.map((item) => item.text);
		if (texts.length > 0) return texts.join("\n");
	}
	if (typeof record.text === "string") return record.text;
	return JSON.stringify(partial);
}

function tailOutput(text: string): string {
	const lines = cleanBlock(text).split("\n").slice(-OUTPUT_LINES).join("\n");
	const chars = [...lines];
	return chars.length <= OUTPUT_CHARS ? lines : `…${chars.slice(-(OUTPUT_CHARS - 1)).join("")}`;
}

export function lastProgress(path: string, since: number): { at: number; tool?: string } | undefined {
	const tail = readTail(path);
	if (!tail) return undefined;
	const lines = tail.text.split("\n");
	const unfinished = lines.pop() !== "";
	if (tail.cut) lines.shift();
	const output = new Map<unknown, string>();
	let progressed = unfinished;
	let after: number | undefined;
	let tool: string | undefined;
	for (const line of lines) {
		const event = parseEvent(line);
		if (!event) continue;
		if (event.type === "tool_execution_start") tool = toolOf(event);
		const update = event.type === "tool_execution_update";
		const shown = JSON.stringify(event.partialResult ?? null);
		const newOutput = update && (output.has(event.toolCallId) ? output.get(event.toolCallId) !== shown : !tail.cut);
		if (update) output.set(event.toolCallId, shown);
		if (newOutput || PROGRESS.has(event.type as string)) {
			progressed = true;
			after = undefined;
		} else after ??= stampOf(event);
	}
	if (unfinished) after = undefined;
	const at = !progressed && !tail.cut ? since : (after ?? tail.written);
	return { at: Math.max(at, since), ...(tool && { tool }) };
}

export function stallOf(dir: string, task: Task, now: Date): string | undefined {
	if (!LIVE.includes(task.state)) return undefined;
	const since = Date.parse(task.since!);
	if (now.getTime() - since < task.stall * 60_000) return undefined;
	const progress = lastProgress(join(runDirOf(dir, task.id, task.run), "stream.jsonl"), since);
	if (!progress) return undefined;
	const { at, tool } = progress;
	const minutes = Math.floor((now.getTime() - at) / 60_000);
	if (minutes < task.stall) return undefined;
	return `STALLED: no progress for ${minutes} min; last tool: ${tool ?? "none"}`;
}

export function formatCancelSnapshot(options: {
	task: Task;
	cause: StopCause;
	stall?: string;
	now: Date;
	processTree: string[];
	streamPath: string;
}): string {
	const { task, cause, stall, now, processTree, streamPath } = options;
	const tail = readTail(streamPath);
	const rawLines = tail ? tail.text.split("\n") : [];
	if (tail?.cut) rawLines.shift();
	const nonEmpty = rawLines.filter((line) => line.trim() !== "");
	let lastTool: { id: unknown; name: string; command?: string; ended: boolean; output?: string } | undefined;
	for (const line of nonEmpty) {
		const event = parseEvent(line);
		if (!event) continue;
		if (event.type === "tool_execution_start") {
			const name = (typeof event.toolName === "string" && plain(event.toolName, TOOL_NAME)) || "unknown";
			const arg = toolArgOf(event);
			lastTool = {
				id: event.toolCallId,
				name,
				...(arg !== undefined && { command: plain(arg, COMMAND_LIMIT) }),
				ended: false,
			};
		} else if (event.type === "tool_execution_update" && lastTool && event.toolCallId === lastTool.id) {
			const text = outputTextOf(event.partialResult);
			if (text !== undefined) lastTool.output = text;
		} else if (event.type === "tool_execution_end" && lastTool && event.toolCallId === lastTool.id) {
			lastTool.ended = true;
		}
	}
	const collapsed: string[] = [];
	let updates = 0;
	const flushUpdates = () => {
		if (updates > 0) collapsed.push(`(${updates} message_update events)`);
		updates = 0;
	};
	for (const line of nonEmpty) {
		if (parseEvent(line)?.type === "message_update") {
			updates++;
			continue;
		}
		flushUpdates();
		collapsed.push(line);
	}
	flushUpdates();
	const recent = collapsed.slice(-EVENT_LIMIT).map((line) => plain(line, EVENT_LINE_LIMIT));
	const hungLines = !lastTool
		? ["(no tool started in stream)"]
		: lastTool.ended
			? [`No running tool; last tool ended: ${lastTool.name}${lastTool.command ? ` (${lastTool.command})` : ""}`]
			: [
					`Tool: ${lastTool.name}`,
					...(lastTool.command ? [`Command: ${lastTool.command}`] : []),
					...(lastTool.output !== undefined
						? ["Output tail:", "```text", tailOutput(lastTool.output), "```"]
						: ["Output tail: (no output captured)"]),
				];
	return [
		`# Cancel snapshot: task ${task.id}, run ${task.run}`,
		`Cause: ${cause}`,
		`Captured: ${now.toISOString()}`,
		...(stall ? [`Stall: ${stall}`] : []),
		"",
		"## Process tree",
		...(processTree.length > 0 ? processTree : ["(no live processes recorded)"]),
		"",
		"## Hung command",
		...hungLines,
		"",
		`## Last ${EVENT_LIMIT} stream events`,
		...(recent.length > 0 ? recent : ["(no stream events)"]),
		"",
	].join("\n");
}
