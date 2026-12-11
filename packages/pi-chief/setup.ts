import {
	closeSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	type Stats,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ForgeUnavailable, type MergeMethod, readBranchRules, tryForge } from "./forge.ts";
import { forgeOf, places } from "./git.ts";
import { configPath, DEFAULTED_METHOD, MERGE_DEFAULTS, parseConfig, replacePrivate } from "./store.ts";
import { type ChiefConfig, REMOTE, Refusal, type Runner } from "./types.ts";

export type MethodKey = keyof typeof MERGE_DEFAULTS;

export const METHOD_KEYS = Object.keys(MERGE_DEFAULTS) as MethodKey[];

export interface SetupFacts {
	path: string;
	stamp: string | undefined;
	config: { present: false } | { present: true; settings: ChiefConfig } | { present: true; invalid: string };
	forge: string;
	defaultBranch: string;
	allowed: MergeMethod[] | undefined;
	unchecked: string[];
	envFiles: string[];
}

const stamp = (stat: Stats | undefined) =>
	stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

const stampOf = (path: string) => stamp(statSync(path, { throwIfNoEntry: false }));

const invalid = (path: string, error: Error): Pick<SetupFacts, "stamp" | "config"> => ({
	stamp: stampOf(path),
	config: { present: true, invalid: error.message },
});

function readConfig(path: string): Pick<SetupFacts, "stamp" | "config"> {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { stamp: undefined, config: { present: false } };
		if (code === "ENOTDIR") throw new Refusal(`${dirname(path)} is not a directory`);
		if (code === "EACCES") return invalid(path, error as Error);
		throw error;
	}
	let seen: string | undefined;
	let text: string;
	try {
		seen = stamp(fstatSync(fd));
		text = readFileSync(fd, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EISDIR") return invalid(path, error as Error);
		throw error;
	} finally {
		closeSync(fd);
	}
	try {
		return { stamp: seen, config: { present: true, settings: parseConfig(text) } };
	} catch (error) {
		if (error instanceof Refusal) return { stamp: seen, config: { present: true, invalid: error.message } };
		throw error;
	}
}

const isEnvFile = (name: string) => name === ".env" || name.startsWith(".env.");

const failed = (what: string, result: unknown) =>
	`${what} could not be read${result instanceof ForgeUnavailable ? `: ${result.message}` : ""}`;

export function inspectSetup(runner: Runner, cwd: string): SetupFacts {
	const at = places(runner, cwd);
	const path = configPath(at.dir);
	const base = { path, ...readConfig(path), envFiles: readdirSync(at.repo).filter(isEnvFile).sort() };
	const forge = at.kind === "git" ? forgeOf(runner, at.repo) : undefined;
	const commands = forge && tryForge(() => forge.deliveryCommands(at.repo, REMOTE, "HEAD", "HEAD"));
	if (!forge || !commands || commands instanceof ForgeUnavailable) {
		const why = !forge
			? "a plain directory has no forge"
			: commands instanceof ForgeUnavailable
				? `remote ${REMOTE} could not be read: ${commands.message}`
				: `remote ${REMOTE} is missing or on a host with no adapter`;
		return {
			...base,
			forge: `no forge adapter: ${why}`,
			defaultBranch: "unknown: no forge adapter",
			allowed: undefined,
			unchecked: ["no forge adapter, so the merge methods cannot be checked"],
		};
	}
	const unchecked: string[] = [];
	const branch = tryForge(() => forge.defaultBranch(at.repo));
	const named = typeof branch === "string" && branch.trim() ? branch : undefined;
	if (!named) unchecked.push(`${failed("the default branch", branch)}, so its branch rules were not checked`);
	const methods = tryForge(() => forge.mergeMethods?.(at.repo) ?? null);
	if (!Array.isArray(methods)) unchecked.push(failed("the forge's merge settings", methods));
	const rules = named ? readBranchRules(forge, at.repo, named) : undefined;
	if (named && (rules === null || rules instanceof ForgeUnavailable))
		unchecked.push(failed(`the rules of branch ${named}`, rules));
	const ruled = rules && !(rules instanceof ForgeUnavailable) ? rules.mergeMethods : undefined;
	return {
		...base,
		forge: `${forge.name}, on remote ${REMOTE}`,
		defaultBranch: named ?? "unknown",
		allowed: Array.isArray(methods) ? methods.filter((method) => ruled?.includes(method) ?? true) : undefined,
		unchecked,
	};
}

export type Level = "info" | "warning" | "error";

const worst = (levels: Level[]): Level =>
	levels.includes("error") ? "error" : levels.includes("warning") ? "warning" : "info";

export const fullyChecked = (facts: SetupFacts) => facts.allowed !== undefined && facts.unchecked.length === 0;

function methodLine(facts: SetupFacts, key: MethodKey): { line: string; level: Level } {
	if (facts.config.present && "invalid" in facts.config)
		return { line: `${key}: not checked, config.json is invalid`, level: "error" };
	const settings = facts.config.present && "settings" in facts.config ? facts.config.settings : undefined;
	const method = settings ? settings[key] : MERGE_DEFAULTS[key];
	const defaulted = !settings || settings.defaultedMergeMethods.includes(key);
	const source = defaulted ? DEFAULTED_METHOD : "set in config.json";
	if (!facts.allowed)
		return { line: `${key}: ${method} (${source}): cannot be checked against the forge`, level: "warning" };
	if (!facts.allowed.includes(method))
		return {
			line: `${key}: ${method} (${source}): NOT allowed by the forge, which allows ${facts.allowed.join(", ") || "none"}`,
			level: "error",
		};
	if (!fullyChecked(facts))
		return { line: `${key}: ${method} (${source}): allowed by the forge, not fully checked`, level: "warning" };
	return { line: `${key}: ${method} (${source}): allowed by the forge`, level: defaulted ? "warning" : "info" };
}

export function setupReport(facts: SetupFacts): { text: string; level: Level } {
	const { config: found } = facts;
	const configLine = !found.present
		? { line: `config.json: ${facts.path}: absent`, level: "warning" as Level }
		: "invalid" in found
			? { line: `config.json: ${facts.path}: invalid: ${found.invalid}`, level: "error" as Level }
			: { line: `config.json: ${facts.path}: valid`, level: "info" as Level };
	const where = facts.unchecked.length ? "in the project settings" : `on ${facts.defaultBranch}`;
	const allowedLine = facts.allowed
		? {
				line: `merge methods the forge allows ${where}: ${facts.allowed.join(", ") || "none"}`,
				level: (facts.allowed.length ? "info" : "error") as Level,
			}
		: { line: "merge methods the forge allows: unknown", level: "warning" as Level };
	const rows = [
		configLine,
		{ line: `forge: ${facts.forge}`, level: "info" as Level },
		{ line: `default branch: ${facts.defaultBranch}`, level: "info" as Level },
		allowedLine,
		...facts.unchecked.map((line) => ({ line: `not checked: ${line}`, level: "warning" as Level })),
		...METHOD_KEYS.map((key) => methodLine(facts, key)),
		{
			line: `.env* files (names only, never opened): ${facts.envFiles.join(", ") || "none"}`,
			level: "info" as Level,
		},
	];
	return { text: rows.map(({ line }) => line).join("\n"), level: worst(rows.map(({ level }) => level)) };
}

const ENV_SETUP = {
	setupCommand: 'test -f .env || cp "$CHIEF_MAIN_CHECKOUT/.env" .env',
	contractNotes: ["Never read, print, or edit .env* files."],
};

export function starterConfig(methods: Record<MethodKey, MergeMethod>, envFiles: string[]): string {
	const starter = { ...methods, ...(envFiles.includes(".env") && ENV_SETUP) };
	return `${JSON.stringify(starter, null, 2)}\n`;
}

export function writeStarter(path: string, text: string, seen: string | undefined): void {
	mkdirSync(dirname(dirname(path)), { recursive: true });
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const now = stampOf(path);
	if (now !== seen) {
		const what = now === undefined ? "went away" : seen === undefined ? "appeared" : "changed";
		throw new Refusal(`${path} ${what} while you chose, and was not overwritten; nothing was written`);
	}
	if (seen !== undefined) {
		if (!lstatSync(path, { throwIfNoEntry: false })?.isFile())
			throw new Refusal(`${path} is not a file, and was not replaced; nothing was written`);
		replacePrivate(path, text);
		return;
	}
	try {
		writeFileSync(path, text, { flag: "wx", mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		throw new Refusal(`${path} appeared while you chose, and was not overwritten; nothing was written`);
	}
}

const declinedPath = (dir: string) => join(dir, "setup-hint-declined");

export const setupHintDeclined = (dir: string) => existsSync(declinedPath(dir));

export function declineSetupHint(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(declinedPath(dir), "", { mode: 0o600 });
}

export function configHint(dir: string): string | undefined {
	const path = configPath(dir);
	if (existsSync(path)) return undefined;
	return `chief: there is no config.json at ${path}, so merges use the built-in methods (${METHOD_KEYS.map((key) => `${key} ${MERGE_DEFAULTS[key]}`).join(", ")}); type /chief setup to choose them, or /chief setup --check to inspect`;
}
