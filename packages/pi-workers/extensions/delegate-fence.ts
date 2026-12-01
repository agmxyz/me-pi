import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { HOME } from "./delegate-config.ts";

export function realpathOr(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return path;
	}
}

export function expandHome(path: string): string {
	return path === "~" || path.startsWith("~/") ? join(HOME, path.slice(1)) : path;
}

const HOME_SECRETS = [
	".ssh",
	".gnupg",
	".aws",
	".azure",
	".kube",
	".docker/config.json",
	".config/gh",
	".config/gcloud",
];
const SECRET_PATHS = [...new Set([HOME, realpathOr(HOME)])].flatMap((home) =>
	[...HOME_SECRETS, ".pi/agent/auth.json"].map((p) => join(home, p).toLowerCase()),
);
const SECRET_NAMES =
	/^(?:\.env(?:rc|\..+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)\S*|.+\.(?:pem|key|p12|pfx))$/;
const NOT_SECRET = /\.(?:example|sample|template|pub)$/;
const SECRET_GLOB =
	/(?:^|[/{,*])(?:\.env|\.ssh|\.gnupg|\.aws|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|auth\.json)|\.(?:pem|key|p12|pfx)(?:$|[},])/i;

function isSecretPath(path: string): boolean {
	const lower = path.toLowerCase();
	const name = basename(lower);
	if (SECRET_NAMES.test(name) && !NOT_SECRET.test(name)) return true;
	return SECRET_PATHS.some((p) => lower === p || lower.startsWith(`${p}/`));
}

export function secretPathIn(toolName: string, input: unknown, cwd: string): string | undefined {
	if (!["read", "grep", "find", "ls"].includes(toolName)) return undefined;
	const fields = (input ?? {}) as { path?: unknown; glob?: unknown; pattern?: unknown };
	const glob = toolName === "grep" ? fields.glob : toolName === "find" ? fields.pattern : undefined;
	if (typeof glob === "string" && SECRET_GLOB.test(glob)) return glob;
	if (typeof fields.path !== "string" || !fields.path.trim()) return undefined;
	const absolute = absoluteFrom(fields.path, cwd);
	return [absolute, ...resolvedForms(absolute)].find(isSecretPath);
}

function absoluteFrom(path: string, cwd: string): string {
	const given = expandHome(path.trim().replace(UNICODE_SPACES, " ").replace(/^@/, ""));
	return resolve(cwd, given.startsWith("file://") ? fileURLToPath(given) : given);
}

const GREP_LINE_NUMBER = /:\d+: |-\d+- /g;

const grepPaths = (line: string) => [...line.matchAll(GREP_LINE_NUMBER)].map((m) => line.slice(0, m.index));

export function withholdSecretResults<Part extends { type: string; text?: string }>(
	toolName: string,
	input: unknown,
	content: Part[],
	cwd: string,
): Part[] | undefined {
	if (!["grep", "find", "ls"].includes(toolName)) return undefined;
	const path = (input as { path?: unknown } | undefined)?.path;
	const root = absoluteFrom(typeof path === "string" && path.trim() ? path : ".", cwd);
	const roots = [root, ...resolvedForms(root)];
	const isSecretLine = (line: string) =>
		(toolName === "grep" ? grepPaths(line) : [line]).some(
			(found) => found && roots.some((r) => isSecretPath(resolve(r, found))),
		);
	let withheld = 0;
	const filtered = content.map((part) => {
		if (part.type !== "text" || typeof part.text !== "string") return part;
		const lines = part.text.split("\n");
		const kept = lines.filter((line) => !isSecretLine(line));
		withheld += lines.length - kept.length;
		return { ...part, text: kept.join("\n") };
	});
	if (!withheld) return undefined;
	const note = `[${withheld} result${withheld === 1 ? "" : "s"} withheld as possible secrets]`;
	const last = filtered.findLastIndex((part) => part.type === "text");
	filtered[last] = { ...filtered[last], text: `${filtered[last].text}\n${note}` };
	return filtered;
}

const MAX_LINK_HOPS = 40;

function resolvedForms(absolute: string): string[] {
	try {
		return [realpathSync.native(absolute)];
	} catch {
		const hops: string[] = [];
		let current = absolute;
		for (let i = 0; i < MAX_LINK_HOPS; i++) {
			const next = followFirstLink(current);
			if (next === undefined) break;
			hops.push(next);
			current = next;
		}
		return hops;
	}
}

function followFirstLink(absolute: string): string | undefined {
	const parts = absolute.split(sep).filter(Boolean);
	let prefix: string = sep;
	for (let i = 0; i < parts.length; i++) {
		prefix = join(prefix, parts[i]);
		let target: string;
		try {
			if (!lstatSync(prefix).isSymbolicLink()) continue;
			target = readlinkSync(prefix);
		} catch {
			return undefined;
		}
		return join(resolve(dirname(prefix), target), ...parts.slice(i + 1));
	}
	return undefined;
}

function realTarget(absolute: string): string | undefined {
	let dir = absolute;
	const rest: string[] = [];
	const exists = (p: string) => {
		try {
			return Boolean(lstatSync(p));
		} catch {
			return false;
		}
	};
	while (!exists(dir) && dirname(dir) !== dir) {
		rest.unshift(basename(dir));
		dir = dirname(dir);
	}
	try {
		return join(realpathSync.native(dir), ...rest);
	} catch {
		return undefined;
	}
}

export const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

export function writeTarget(
	path: string,
	cwd: string,
): { given: string; target: string } | { refused: "unexpanded" | "unresolved" } {
	const given = path.replace(UNICODE_SPACES, " ").replace(/^@/, "");
	if (/^(?:~|file:)/i.test(given)) return { refused: "unexpanded" };
	const target = realTarget(resolve(cwd, given));
	return target ? { given, target } : { refused: "unresolved" };
}

export function writeBlockedIn(toolName: string, input: unknown, cwd: string, outDir?: string): string | undefined {
	if (toolName !== "write" && toolName !== "edit") return undefined;
	if (!outDir) return "delegated workers cannot write files without `output: true`";
	const path = (input as { path?: unknown } | undefined)?.path;
	if (typeof path !== "string" || !path) return "no path";
	const at = writeTarget(path, cwd);
	if ("refused" in at)
		return at.refused === "unexpanded"
			? `use an absolute path inside ${outDir}, not ${path}`
			: `${path} cannot be resolved`;
	const { given, target } = at;
	const inside = relative(realpathOr(outDir), target);
	if (notStrictlyInside(inside))
		return isAbsolute(given) ? `${path} is outside ${outDir}` : relativeHint(path, target, outDir, given);
	return undefined;
}

export const notStrictlyInside = (rel: string) => !rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);

function relativeHint(path: string, target: string, outDir: string, given: string): string {
	const suggested = join(outDir, given);
	const hint = notStrictlyInside(relative(outDir, suggested)) ? "" : `; write to ${suggested} instead`;
	return `${path} resolves to ${target}, outside ${outDir}${hint}`;
}
