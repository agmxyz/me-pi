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
	history: History;
}

export const HISTORY_DEPTH = 200;

const GIT_TIMEOUT = 15_000;

export interface HistoryCommit {
	parents: number;
	subject: string;
	body: string;
	side: { subject: string; body: string }[];
}

export interface HistoryCounts {
	squash: number;
	merge: number;
	specs: string[];
}

export type History = { read: false; why: string } | ({ read: true; ref: string; commits: number } & HistoryCounts);

const mergeRequest = (body: string) => body.match(/See merge request \S*!(\d+)/)?.[1];

const squashedRef = ({ subject, body }: { subject: string; body: string }) => {
	const numbered = subject.match(/\(#(\d+)\)$/)?.[1];
	if (numbered) return `#${numbered}`;
	const request = mergeRequest(body);
	return request && `!${request}`;
};

const mergedRef = ({ subject, body }: { subject: string; body: string }) => {
	const numbered = subject.match(/^Merge pull request #(\d+) /)?.[1] ?? subject.match(/\(#(\d+)\)$/)?.[1];
	if (numbered) return `#${numbered}`;
	const request = mergeRequest(body);
	return request && `!${request}`;
};

export function classifyHistory(commits: HistoryCommit[]): HistoryCounts {
	const counts: HistoryCounts = { squash: 0, merge: 0, specs: [] };
	for (const commit of commits) {
		if (commit.parents < 2) {
			if (squashedRef(commit)) counts.squash++;
			continue;
		}
		const pr = mergedRef(commit);
		if (!pr) continue;
		if (commit.side.some((side) => squashedRef(side))) counts.specs.push(pr);
		else counts.merge++;
	}
	return counts;
}

const BODY_TAIL = 200;

const HISTORY_DEADLINE = 30_000;

const records = (text: string, fields: number) =>
	text
		.split("\0")
		.map((record) => record.replace(/^\n/, "").split("\x1f"))
		.filter((record) => record.length >= fields)
		.map((record) => [...record.slice(0, fields - 1), record.slice(fields - 1).join("\x1f")]);

const gitFailed = (what: string, result: { code: number; stderr: string }) =>
	`${what} failed with exit ${result.code}${result.stderr.trim() ? `: ${result.stderr.trim().split("\n")[0]}` : ""}`;

export function readHistory(runner: Runner, repo: string, branch: string | undefined): History {
	if (!branch) return { read: false, why: "the default branch is unknown" };
	const ref = `refs/remotes/${REMOTE}/${branch}`;
	const name = `${REMOTE}/${branch}`;
	const deadline = Date.now() + HISTORY_DEADLINE;
	const git = (args: string[]) =>
		runner.exec("git", args, { cwd: repo, timeout: Math.max(1, Math.min(GIT_TIMEOUT, deadline - Date.now())) });
	const body = `%<(${BODY_TAIL},ltrunc)%b`;
	const found = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
	if (found.code === 1) return { read: false, why: `${name} is missing` };
	if (found.code !== 0) return { read: false, why: gitFailed("git rev-parse", found) };
	const log = git([
		"log",
		"-z",
		"--no-show-signature",
		"--first-parent",
		`--max-count=${HISTORY_DEPTH}`,
		`--format=%H%x1f%P%x1f%s%x1f${body}`,
		ref,
	]);
	if (log.code !== 0) return { read: false, why: gitFailed("git log", log) };
	const commits: HistoryCommit[] = [];
	for (const [hash, parents, subject, text] of records(log.stdout, 4)) {
		const count = parents.split(" ").filter(Boolean).length;
		let side: HistoryCommit["side"] = [];
		if (count >= 2 && mergedRef({ subject, body: text })) {
			if (Date.now() >= deadline) return { read: false, why: `reading took over ${HISTORY_DEADLINE / 1000} s` };
			const range = `${hash}^1..${hash}^2`;
			const sides = git([
				"log",
				"-z",
				"--no-show-signature",
				"--no-merges",
				`--max-count=${HISTORY_DEPTH}`,
				`--format=%s%x1f${body}`,
				range,
			]);
			if (sides.code !== 0) return { read: false, why: gitFailed(`git log ${range}`, sides) };
			side = records(sides.stdout, 2).map(([s, b]) => ({ subject: s, body: b }));
		}
		commits.push({ parents: count, subject, body: text, side });
	}
	return { read: true, ref: name, commits: commits.length, ...classifyHistory(commits) };
}

export interface Advice {
	method: MergeMethod;
	why: string;
}

export const TASK_SAMPLES = 10;

export const TASK_AGREEMENT = { agree: 4, of: 5 };

function adviseKey(facts: Pick<SetupFacts, "history" | "allowed">, key: MethodKey): Advice | string {
	const { history, allowed } = facts;
	if (!history.read) return "no clear evidence";
	let advice: Advice;
	if (key === "taskMergeMethod") {
		const total = history.squash + history.merge;
		const method: MergeMethod = history.squash >= history.merge ? "squash" : "merge";
		const top = Math.max(history.squash, history.merge);
		if (total < TASK_SAMPLES) return `no clear evidence (${total} task PRs found, ${TASK_SAMPLES} needed)`;
		if (top * TASK_AGREEMENT.of < TASK_AGREEMENT.agree * total)
			return `no clear evidence (${history.squash} squash, ${history.merge} merge of ${total} task PRs)`;
		advice = { method, why: `${top} of ${total} PRs` };
	} else {
		const count = history.specs.length;
		if (count === 0) return "no clear evidence (no spec PR merge found)";
		advice = { method: "merge", why: `${count} spec PR${count === 1 ? "" : "s"}: ${history.specs.join(", ")}` };
	}
	if (allowed && !allowed.includes(advice.method))
		return `no clear evidence (${advice.method} fits ${advice.why}, and the forge does not allow it)`;
	return advice;
}

export function adviseMethods(facts: Pick<SetupFacts, "history" | "allowed">): Partial<Record<MethodKey, Advice>> {
	const advice: Partial<Record<MethodKey, Advice>> = {};
	for (const key of METHOD_KEYS) {
		const found = adviseKey(facts, key);
		if (typeof found !== "string") advice[key] = found;
	}
	return advice;
}

function historyLine(facts: SetupFacts): string {
	const { history } = facts;
	if (!history.read) return `history: not read (${history.why})`;
	const parts = METHOD_KEYS.map((key) => {
		const found = adviseKey(facts, key);
		return typeof found === "string" ? `${key} ${found}` : `${key} ${found.method} (${found.why})`;
	});
	return `history: ${parts.join("; ")}; read from the last ${history.commits} first-parent commits of ${history.ref}; rebase cannot be told from direct pushes`;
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
			history: readHistory(runner, at.repo, undefined),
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
		history: readHistory(runner, at.repo, named),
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
	const advice = adviseMethods(facts)[key];
	const found = forgeVerdict(facts, method, source, defaulted);
	if (!advice || advice.method === method) return { line: `${key}: ${found.line}`, level: found.level };
	return {
		line: `${key}: ${found.line}; history recommends ${advice.method} (${advice.why})`,
		level: found.level === "error" ? "error" : "warning",
	};
}

function forgeVerdict(
	facts: SetupFacts,
	method: MergeMethod,
	source: string,
	defaulted: boolean,
): { line: string; level: Level } {
	if (!facts.allowed) return { line: `${method} (${source}): cannot be checked against the forge`, level: "warning" };
	if (!facts.allowed.includes(method))
		return {
			line: `${method} (${source}): NOT allowed by the forge, which allows ${facts.allowed.join(", ") || "none"}`,
			level: "error",
		};
	if (!fullyChecked(facts))
		return { line: `${method} (${source}): allowed by the forge, not fully checked`, level: "warning" };
	return { line: `${method} (${source}): allowed by the forge`, level: defaulted ? "warning" : "info" };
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
		{ line: historyLine(facts), level: "info" as Level },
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
