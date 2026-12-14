import { existsSync, readdirSync, readFileSync } from "node:fs";
import { ForgeUnavailable, type MergeMethod, readBranchRules, tryForge } from "./forge.ts";
import { committedConfig, forgeOf, places } from "./git.ts";
import {
	CONFIG_KEYS,
	type ConfigKey,
	legacyConfigPath,
	legacyMigration,
	type Migration,
	migrationAdvice,
	needsTrust,
	pickMergeMethod,
	replay,
} from "./store.ts";
import { type ChiefConfig, CONFIG_FILE, LIVE_CAP, REMOTE, Refusal, type Runner, type WorkspaceKind } from "./types.ts";

export interface SetupFacts {
	legacy?: { path: string; migration: Migration };
	config:
		| { present: false }
		| { present: true; settings: ChiefConfig; sha256: string; trusted: boolean }
		| { present: true; invalid: string };
	forge: string;
	defaultBranch: string;
	allowed: MergeMethod[] | undefined;
	unchecked: string[];
	envFiles: string[];
}

function legacyConfig(dir: string): SetupFacts["legacy"] {
	const path = legacyConfigPath(dir);
	if (!existsSync(path)) return undefined;
	return { path, migration: legacyMigration(readFileSync(path, "utf8")) };
}

function readConfig(runner: Runner, at: ReturnType<typeof places>): SetupFacts["config"] {
	try {
		const { settings, sha256 } = committedConfig(runner, at.kind, at.repo);
		if (sha256 === undefined) return { present: false };
		return { present: true, settings, sha256, trusted: replay(at.dir).trusted === sha256 };
	} catch (error) {
		if (error instanceof Refusal) return { present: true, invalid: error.message };
		throw error;
	}
}

const isEnvFile = (name: string) => name === ".env" || name.startsWith(".env.");

const failed = (what: string, result: unknown) =>
	`${what} could not be read${result instanceof ForgeUnavailable ? `: ${result.message}` : ""}`;

export function inspectSetup(runner: Runner, cwd: string): SetupFacts {
	const at = places(runner, cwd);
	const base = {
		legacy: legacyConfig(at.dir),
		config: readConfig(runner, at),
		envFiles: readdirSync(at.repo).filter(isEnvFile).sort(),
	};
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

function methodsLine(facts: SetupFacts): { line: string; level: Level } {
	const { allowed } = facts;
	if (!allowed || facts.unchecked.length > 0)
		return {
			line: "merge will use: unknown, as the forge's allowed methods or the default branch's rules are unknown",
			level: "warning",
		};
	const picked = [false, true].map(
		(spec) => `${spec ? "spec" : "task"} PRs ${pickMergeMethod(spec, allowed).method ?? "none"}`,
	);
	return { line: `merge will use: ${picked.join(", ")}, chosen from the forge's allowed methods`, level: "info" };
}

function configRow({ config: found }: SetupFacts): { line: string; level: Level } {
	const where = `${CONFIG_FILE} at HEAD`;
	if (!found.present) return { line: `${where}: absent`, level: "info" };
	if ("invalid" in found) return { line: `${where}: invalid: ${found.invalid}`, level: "error" };
	const trust = !needsTrust(found.settings)
		? "sets neither setup nor autoMerge, so it needs no trust"
		: found.trusted
			? "trusted"
			: "not trusted: launch refuses until you type /chief trust";
	return {
		line: `${where}: valid, sha256 ${found.sha256}, ${trust}`,
		level: needsTrust(found.settings) && !found.trusted ? "warning" : "info",
	};
}

export function setupReport(facts: SetupFacts): { text: string; level: Level } {
	const legacyRows = facts.legacy
		? [
				{
					line: `legacy config: ${facts.legacy.path} is refused; ${migrationAdvice(facts.legacy.path, facts.legacy.migration).trimEnd()}`,
					level: "error" as Level,
				},
			]
		: [];
	const where = facts.unchecked.length ? "in the project settings" : `on ${facts.defaultBranch}`;
	const allowedLine = facts.allowed
		? {
				line: `merge methods the forge allows ${where}: ${facts.allowed.join(", ") || "none"}`,
				level: (facts.allowed.length ? "info" : "error") as Level,
			}
		: { line: "merge methods the forge allows: unknown", level: "warning" as Level };
	const rows = [
		configRow(facts),
		...legacyRows,
		{ line: `forge: ${facts.forge}`, level: "info" as Level },
		{ line: `default branch: ${facts.defaultBranch}`, level: "info" as Level },
		allowedLine,
		...facts.unchecked.map((line) => ({ line: `not checked: ${line}`, level: "warning" as Level })),
		methodsLine(facts),
		{
			line: `.env* files (names only, never opened): ${facts.envFiles.join(", ") || "none"}`,
			level: "info" as Level,
		},
	];
	return { text: rows.map(({ line }) => line).join("\n"), level: worst(rows.map(({ level }) => level)) };
}

const ENV_SETUP = {
	setup: 'test -f .env || cp "$CHIEF_MAIN_CHECKOUT/.env" .env',
	notes: ["Never read, print, or edit .env* files."],
};

export function starterConfig(facts: Pick<SetupFacts, "envFiles" | "legacy">): string {
	if (facts.legacy && "snippet" in facts.legacy.migration) return facts.legacy.migration.snippet;
	const starter = facts.envFiles.includes(".env") ? ENV_SETUP : {};
	return `${JSON.stringify(starter, null, 2)}\n`;
}

const CONFIG_KEY_HELP: Record<ConfigKey, string> = {
	base: "the branch a `pr` task targets when `--base` is omitted; defaults to the forge's default branch",
	setup: "a shell command run in each new worktree before its run starts",
	check: "the repo's check command, quoted in each executor contract",
	notes: "extra lines added to each executor contract as standing rules",
	protect: "glob patterns for paths and bases whose changes or merges wait for your approval",
	autoMerge: "`true` lets a green gated merge into a protected base proceed without asking",
	maxParallel: `the most tasks running at once, from 1 to ${LIVE_CAP}; defaults to ${LIVE_CAP}`,
};

export function configKeyReference(): string {
	return [
		`Optional ${CONFIG_FILE} keys (absent keys use defaults):`,
		...CONFIG_KEYS.map((key) => `- \`${key}\`: ${CONFIG_KEY_HELP[key]}`),
		"- setup runs outside guard, and setup and autoMerge: true require a one-time /chief trust for each version of the file.",
	].join("\n");
}

export const SETUP_INSTRUCTION = `Inspect AGENTS.md, the repo's build and test files, and \`git log\`, then propose a tailored ${CONFIG_FILE} in your reply and explain each suggested key; never write ${CONFIG_FILE}, as the user commits it and runs /chief trust if setup or autoMerge: true is included.`;

export function missingConfigHint(runner: Runner, kind: WorkspaceKind, repo: string): string | undefined {
	if (kind === "plain") return undefined;
	try {
		if (committedConfig(runner, kind, repo).sha256 !== undefined) return undefined;
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		return undefined;
	}
	return `no ${CONFIG_FILE}: defaults in use; /chief setup to tailor`;
}

export function legacyHint(dir: string): string | undefined {
	const legacy = legacyConfig(dir);
	if (!legacy) return undefined;
	return `chief: ${legacy.path} is no longer read, and commands that read the config refuse while it exists; ${migrationAdvice(legacy.path, legacy.migration).trimEnd()}`;
}
