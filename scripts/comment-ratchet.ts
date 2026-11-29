import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";

export const BASELINE_FILE = "comment-baseline.json";
const SCOPE = [
	":(glob)extensions/*.ts",
	":(glob)extensions/lib/*.ts",
	":(glob)packages/pi-workers/extensions/*.ts",
	":(glob)test/*.ts",
	":(glob)test/fixtures/*.ts",
	":(glob)test/helpers/*.ts",
	":(glob)evals/*.ts",
	":(glob)scripts/*.ts",
	":(glob)skills/batch-chief/batch.ts",
	":(glob)skills/chief/chief.ts",
];

export type Comment = { file: string; line: number; endLine: number; start: number; end: number; text: string };
export type Baseline = Record<string, number>;

export function commentsIn(file: string, source: string): Comment[] {
	const result = parseSync(file, source);
	const fatal = result.errors.find((error) => error.severity === "Error");
	if (fatal) throw new Error(`${file}: ${fatal.message}`);
	const lineStarts = [0];
	for (let index = 0; index < source.length; index++) if (source[index] === "\n") lineStarts.push(index + 1);
	const lineOf = (offset: number) => {
		let low = 0;
		let high = lineStarts.length - 1;
		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (lineStarts[middle]! <= offset) low = middle;
			else high = middle - 1;
		}
		return low + 1;
	};
	return result.comments.map((comment) => ({
		file,
		line: lineOf(comment.start),
		endLine: lineOf(comment.end - 1),
		start: comment.start,
		end: comment.end,
		text: source.slice(comment.start, comment.end),
	}));
}

export function scopedFiles(root: string): string[] {
	const listed = execFileSync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...SCOPE],
		{
			cwd: root,
			encoding: "utf8",
		},
	);
	return listed.split("\0").filter(Boolean).sort();
}

export function scan(root: string): Comment[] {
	return scopedFiles(root).flatMap((file) => commentsIn(file, readFileSync(join(root, file), "utf8")));
}

export function countByFile(comments: Comment[]): Baseline {
	const counts: Baseline = {};
	for (const comment of comments) counts[comment.file] = (counts[comment.file] ?? 0) + 1;
	return counts;
}

export function violations(counts: Baseline, baseline: Baseline): string[] {
	const problems: string[] = [];
	for (const file of new Set([...Object.keys(counts), ...Object.keys(baseline)])) {
		const now = counts[file] ?? 0;
		const allowed = baseline[file] ?? 0;
		if (now > allowed) problems.push(`${file}: ${now} comments, baseline allows ${allowed}. Delete the new ones.`);
		if (now < allowed)
			problems.push(`${file}: ${now} comments, baseline says ${allowed}. Run \`npm run comments:update\`.`);
	}
	return problems.sort();
}

export function deleteComments(source: string, comments: Comment[]): string {
	let result = source;
	for (const comment of [...comments].sort((left, right) => right.start - left.start)) {
		const lineStart = result.lastIndexOf("\n", comment.start - 1) + 1;
		const newline = result.indexOf("\n", comment.end);
		const lineEnd = newline === -1 ? result.length : newline;
		const before = result.slice(lineStart, comment.start);
		const after = result.slice(comment.end, lineEnd);
		if (before.trim() === "" && after.trim() === "") {
			result = result.slice(0, lineStart) + result.slice(newline === -1 ? result.length : newline + 1);
		} else if (after.trim() === "") {
			result = result.slice(0, lineStart) + before.trimEnd() + result.slice(lineEnd);
		} else {
			result = result.slice(0, comment.start) + after.trimStart() + result.slice(lineEnd);
		}
	}
	return result;
}

function deleteListed(root: string, comments: Comment[], wanted: string[]): number {
	const keys = new Set(wanted);
	const chosen = comments.filter((comment) => keys.has(`${comment.file}:${comment.line}`));
	for (const comment of chosen) keys.delete(`${comment.file}:${comment.line}`);
	if (keys.size) throw new Error(`no comment starts at: ${[...keys].join(", ")}`);
	const byFile = Map.groupBy(chosen, (comment) => comment.file);
	for (const [file, list] of byFile) {
		const path = join(root, file);
		writeFileSync(path, deleteComments(readFileSync(path, "utf8"), list));
	}
	return chosen.length;
}

function sourceLines(root: string, comments: Comment[]): number {
	const sources = new Map<string, string[]>();
	let shed = 0;
	const seen = new Set<string>();
	for (const comment of comments) {
		if (!sources.has(comment.file))
			sources.set(comment.file, readFileSync(join(root, comment.file), "utf8").split("\n"));
		const lines = sources.get(comment.file)!;
		for (let line = comment.line; line <= comment.endLine; line++) {
			const key = `${comment.file}:${line}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const text = lines[line - 1]!.trim();
			const first = line === comment.line ? comment.text.split("\n")[0]! : text;
			const whole =
				comment.line === comment.endLine
					? text === comment.text.trim()
					: line === comment.line
						? text === first.trim()
						: line < comment.endLine || text.endsWith("*/");
			if (whole) shed++;
		}
	}
	return shed;
}

function main(argv: string[]): number {
	const root = process.cwd();
	const comments = scan(root);
	const counts = countByFile(comments);
	const mode = argv[0] ?? "check";
	if (mode === "update") {
		const sorted = Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
		writeFileSync(join(root, BASELINE_FILE), `${JSON.stringify(sorted, null, "\t")}\n`);
		console.log(`${BASELINE_FILE}: ${comments.length} comments in ${Object.keys(sorted).length} files`);
		return 0;
	}
	if (mode === "list") {
		console.log(JSON.stringify(comments));
		return 0;
	}
	if (mode === "stats") {
		console.log(`${comments.length} comments in ${Object.keys(counts).length} files`);
		console.log(`${sourceLines(root, comments)} comment-only lines`);
		return 0;
	}
	if (mode === "delete") {
		const wanted = JSON.parse(readFileSync(0, "utf8")) as string[];
		console.log(`deleted ${deleteListed(root, comments, wanted)} comments`);
		return 0;
	}
	if (mode !== "check") {
		console.error("usage: comment-ratchet.ts [check|update|list|stats|delete < file-line-list.json]");
		return 2;
	}
	const baseline = JSON.parse(readFileSync(join(root, BASELINE_FILE), "utf8")) as Baseline;
	const problems = violations(counts, baseline);
	for (const problem of problems) console.error(problem);
	return problems.length ? 1 : 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
