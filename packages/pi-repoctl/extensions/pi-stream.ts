import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

export const STREAM_MAX_READ = 8 * 1024 * 1024;
const MAX_TOOL_NAME = 24;
const MAX_TOOL_ARG = 40;

export type ToolCall = { name: string; arg?: string };

export function readLastTool(
	path: string,
	from = 0,
	maxBytes = STREAM_MAX_READ,
	roots: readonly string[] = [],
): { tool?: ToolCall; next: number; skipped?: boolean; rewritten?: boolean } {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { next: 0, rewritten: from > 0 };
		throw err;
	}
	let bytes: Buffer;
	let begin: number;
	let start: number;
	let skipped: boolean;
	let rewritten: boolean;
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new Error("not a regular file");
		rewritten = from > stat.size;
		const resume = rewritten ? 0 : from;
		begin = Math.max(resume, stat.size - maxBytes);
		skipped = begin > resume;
		start = Math.max(0, begin - 1);
		bytes = Buffer.alloc(stat.size - start);
		let read = 0;
		while (read < bytes.length) {
			const n = readSync(fd, bytes, read, bytes.length - read, start + read);
			if (n === 0) break;
			read += n;
		}
		bytes = bytes.subarray(0, read);
	} finally {
		closeSync(fd);
	}
	const first = begin === 0 ? 0 : bytes.indexOf(10) + 1;
	if (begin > 0 && first === 0) return { next: start + bytes.length, skipped, rewritten };
	const end = bytes.lastIndexOf(10) + 1;
	const marker = Buffer.from('"tool_execution_start"');
	for (let at = end ? bytes.lastIndexOf(marker, end - 1) : -1; at !== -1; ) {
		const lineStart = bytes.lastIndexOf(10, at) + 1;
		if (lineStart < first) break;
		const tool = parseToolStart(bytes.subarray(lineStart, bytes.indexOf(10, at)).toString("utf8"), roots);
		if (tool) return { tool, next: start + end, skipped, rewritten };
		if (lineStart === 0) break;
		at = bytes.lastIndexOf(marker, lineStart - 1);
	}
	return { next: start + end, skipped, rewritten };
}

const LEADING_CD = /^\s*cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*/;
const WORKTREE_PREFIX = /\/[^\s'"]*\.worktrees\/[^/\s'"]+\//g;

function stripRoots(value: string, roots: readonly string[]): string {
	let out = value;
	const sorted = [...new Set(roots.map((r) => r.replace(/\/+$/, "")).filter(Boolean))].sort(
		(a, b) => b.length - a.length,
	);
	for (const root of sorted) {
		const prefix = `${root}/`;
		if (out.includes(prefix)) out = out.split(prefix).join("");
	}
	return out.replace(WORKTREE_PREFIX, "");
}

function compactPath(value: string, max: number): string {
	const chars = [...value];
	if (chars.length <= max) return value;
	const tail = chars.slice(-(max - 1)).join("");
	const slash = tail.indexOf("/");
	return `…${slash > 0 && slash < tail.length - 1 ? tail.slice(slash) : tail}`;
}

function compactArg(key: string, value: string, roots: readonly string[]): string {
	if (key === "command") return stripRoots(value.replace(LEADING_CD, ""), roots);
	if (key === "path") return compactPath(stripRoots(value, roots), MAX_TOOL_ARG);
	return value;
}

function parseToolStart(line: string, roots: readonly string[]): ToolCall | undefined {
	let event: { type?: unknown; toolName?: unknown; args?: Record<string, unknown> };
	try {
		event = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (event?.type !== "tool_execution_start" || typeof event.toolName !== "string") return undefined;
	const name = sanitize(event.toolName, MAX_TOOL_NAME);
	if (!name) return undefined;
	const args = event.args && typeof event.args === "object" ? event.args : {};
	const match = (["command", "path", "task", "name"] as const).find((key) => typeof args[key] === "string");
	const arg = match ? sanitize(compactArg(match, args[match] as string, roots), MAX_TOOL_ARG) : undefined;
	return { name, arg: arg || undefined };
}

const ESCAPES = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[ -/]*[0-~]/g;

export function sanitize(text: string, max: number, mark = "…"): string {
	const chars = [
		...text
			.replace(ESCAPES, "")
			.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
			.replace(/\s+/g, " ")
			.trim(),
	];
	return chars.length <= max ? chars.join("") : chars.slice(0, max - mark.length).join("") + mark;
}
