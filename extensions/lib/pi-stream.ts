// Reading a headless Pi run's JSON event stream (`pi -p --mode json > stream.jsonl`): its last tool call, from a
// bounded tail. Shared by `watch` (footer) and `chief` (widget); not an extension: Pi loads only the files the root
// package lists. What it returns is taken from the stream, so its callers show it and never put it in a message or
// an entry.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/**
 * The most of a stream one check reads. A stream is mostly `message_update` lines, each repeating the whole
 * partial message (up to a few 100 KB), and one long turn can put over 2 MB between two tool calls. A check reads
 * only what was appended since the previous one, and at most this much of the file's end.
 */
export const STREAM_MAX_READ = 8 * 1024 * 1024;
const MAX_TOOL_NAME = 24;
const MAX_TOOL_ARG = 40;

/** A tool call read from a stream: display text only. */
export type ToolCall = { name: string; arg?: string };

/**
 * The last `tool_execution_start` in a Pi JSON event stream from byte `from` on, reading at most `maxBytes` of the
 * file's end. Also `next`, where the following read starts (the start of a half-written last line), and `skipped`
 * when the cap left bytes after `from` unread, and `rewritten` when the file is shorter than `from`. No tool when the file is missing or the bytes hold none. A line cut
 * by the read's start, a half-written last line and a line that is not JSON are skipped. Only the tool's name and
 * one short argument are kept, sanitised and capped. Anything but a regular file throws.
 */
export function readLastTool(
	path: string,
	from = 0,
	maxBytes = STREAM_MAX_READ,
): { tool?: ToolCall; next: number; skipped?: boolean; rewritten?: boolean } {
	let fd: number;
	try {
		// Non-blocking, so a FIFO given as the stream cannot hang the check; only a regular file is read.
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
		// A stream that shrank was rewritten: read it again from its end.
		rewritten = from > stat.size;
		const resume = rewritten ? 0 : from;
		begin = Math.max(resume, stat.size - maxBytes);
		skipped = begin > resume;
		// One byte before `begin` tells whether the first line starts exactly there.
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
	// Complete lines only: from the first line that starts in the bytes read to the last newline.
	const first = begin === 0 ? 0 : bytes.indexOf(10) + 1;
	// One line longer than the read, cut at both ends: nothing to parse, and the next read starts after it.
	if (begin > 0 && first === 0) return { next: start + bytes.length, skipped, rewritten };
	const end = bytes.lastIndexOf(10) + 1;
	const marker = Buffer.from('"tool_execution_start"');
	for (let at = end ? bytes.lastIndexOf(marker, end - 1) : -1; at !== -1; ) {
		const lineStart = bytes.lastIndexOf(10, at) + 1;
		if (lineStart < first) break;
		const tool = parseToolStart(bytes.subarray(lineStart, bytes.indexOf(10, at)).toString("utf8"));
		if (tool) return { tool, next: start + end, skipped, rewritten };
		if (lineStart === 0) break;
		at = bytes.lastIndexOf(marker, lineStart - 1);
	}
	return { next: start + end, skipped, rewritten };
}

function parseToolStart(line: string): ToolCall | undefined {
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
	const raw = ["command", "path", "task", "name"].map((key) => args[key]).find((v) => typeof v === "string");
	const arg = typeof raw === "string" ? sanitize(raw, MAX_TOOL_ARG) : undefined;
	return { name, arg: arg || undefined };
}

// Terminal escape sequences, matched by their ECMA-48 shape: CSI (`ESC [` or C1 CSI, parameters, a final byte),
// OSC (`ESC ]` up to BEL or `ESC \`), and other `ESC` sequences. Node's `stripVTControlCharacters` is not used:
// its pattern differs across versions (Node 22 reads `ESC[31mswe BEL` as one sequence and eats "swe").
const ESCAPES = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[ -/]*[0-~]/g;

/** Strip ANSI codes, control and format characters (bidi, zero-width) and newlines; cap at `max`, marking a cut. */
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
