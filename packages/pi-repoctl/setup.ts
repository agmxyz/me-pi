import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ForgeUnavailable, type MergeMethod, readBranchRules, tryForge } from "./forge.ts";
import { committedConfig, forgeOf, places } from "./git.ts";
import { CONFIG_KEYS, type ConfigKey, needsTrust, pickMergeMethod, replay } from "./store.ts";
import {
	CONFIG_FILE,
	LIVE_CAP,
	REMOTE,
	Refusal,
	type RepoctlConfig,
	type Runner,
	type WorkspaceKind,
} from "./types.ts";

export interface SetupFacts {
	config:
		| { present: false }
		| { present: true; settings: RepoctlConfig; sha256: string; trusted: boolean }
		| { present: true; invalid: string };
	forge: string;
	defaultBranch: string;
	allowed: MergeMethod[] | undefined;
	unchecked: string[];
	envFiles: string[];
	manifests: string[];
	dependencySetup: string[];
	dependencyNotes: string[];
	dependencyNotices: string[];
	gitignoreWarnings: string[];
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

const NPM_LINK_SETUP = 'test -L node_modules || ln -s "$REPOCTL_MAIN_CHECKOUT/node_modules" node_modules';
const NPM_LINK_NOTE =
	"Treat a linked node_modules as read-only: never run npm ci or npm install in this worktree. Report BLOCKED with any missing dependency.";

function detectDependencies(repo: string, entries: string[], cargoLockCommitted: boolean) {
	const has = (name: string) => entries.includes(name);
	const ordered = (names: string[]) => names.filter(has);
	const manifests = [
		...ordered(["package-lock.json", "pnpm-lock.yaml", "package.json"]),
		...ordered(["uv.lock", "poetry.lock"]),
		...ordered(["Cargo.toml"]),
	];
	const setup: string[] = [];
	const notes: string[] = [];
	const notices: string[] = [];
	const symlinkTargets: string[] = [];
	if (has("pnpm-lock.yaml")) setup.push("pnpm install --frozen-lockfile");
	else if (has("package-lock.json") || has("package.json")) {
		if (statSync(join(repo, "node_modules"), { throwIfNoEntry: false })?.isDirectory()) {
			setup.push(NPM_LINK_SETUP);
			notes.push(NPM_LINK_NOTE);
			symlinkTargets.push("node_modules");
		} else setup.push("test -d node_modules || npm ci");
	}
	if (has("uv.lock")) setup.push("uv sync --frozen");
	if (has("poetry.lock")) setup.push("poetry install --no-root");
	if (has("Cargo.toml")) {
		if (cargoLockCommitted) setup.push("cargo fetch --locked");
		else
			notices.push(
				"Cargo.lock is not committed at HEAD, so no cargo setup recipe is proposed: cargo fetch without a committed Cargo.lock would write Cargo.lock into the fresh worktree, dirtying it unless ignored; commit Cargo.lock to get cargo fetch --locked",
			);
	}
	return { manifests, setup, notes, symlinkTargets, notices };
}

function trailingSlashRule(gitignore: string, target: string): string | undefined {
	for (const raw of gitignore.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#") || line.startsWith("!")) continue;
		const unglobbed = line.startsWith("**/") ? line.slice(3) : line;
		const unrooted = unglobbed.startsWith("/") ? unglobbed.slice(1) : unglobbed;
		if (unrooted === `${target}/`) return line;
	}
	return undefined;
}

function gitignoreWarnings(repo: string, entries: string[], targets: string[]): string[] {
	if (targets.length === 0 || !entries.includes(".gitignore")) return [];
	const gitignore = readFileSync(join(repo, ".gitignore"), "utf8");
	const warnings: string[] = [];
	for (const target of targets) {
		const rule = trailingSlashRule(gitignore, target);
		if (!rule) continue;
		warnings.push(
			`.gitignore pattern ${rule} ignores directories but not symlinks, so the proposed ${target} link is left untracked and setup fails on a dirty worktree; use ${rule.slice(0, -1)} without the trailing slash`,
		);
	}
	return warnings;
}

const failed = (what: string, result: unknown) =>
	`${what} could not be read${result instanceof ForgeUnavailable ? `: ${result.message}` : ""}`;

export function inspectSetup(runner: Runner, cwd: string): SetupFacts {
	const at = places(runner, cwd);
	const entries = readdirSync(at.repo);
	const cargoLockCommitted = entries.includes("Cargo.toml")
		? at.kind === "plain"
			? entries.includes("Cargo.lock")
			: runner.exec("git", ["cat-file", "-e", "HEAD:Cargo.lock"], { cwd: at.repo }).code === 0
		: false;
	const detected = detectDependencies(at.repo, entries, cargoLockCommitted);
	const base = {
		config: readConfig(runner, at),
		envFiles: entries.filter(isEnvFile).sort(),
		manifests: detected.manifests,
		dependencySetup: detected.setup,
		dependencyNotes: detected.notes,
		dependencyNotices: detected.notices,
		gitignoreWarnings: gitignoreWarnings(at.repo, entries, detected.symlinkTargets),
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
			: "not trusted: launch refuses until you type /repoctl trust";
	return {
		line: `${where}: valid, sha256 ${found.sha256}, ${trust}`,
		level: needsTrust(found.settings) && !found.trusted ? "warning" : "info",
	};
}

const ENV_SETUP = {
	setup: 'test -f .env || cp "$REPOCTL_MAIN_CHECKOUT/.env" .env',
	notes: ["Never read, print, or edit .env* files."],
};

function recipes(facts: Pick<SetupFacts, "envFiles" | "dependencySetup" | "dependencyNotes">): {
	setup: string | undefined;
	notes: string[];
} {
	const setup = [...(facts.envFiles.includes(".env") ? [ENV_SETUP.setup] : []), ...facts.dependencySetup];
	const notes = [...(facts.envFiles.includes(".env") ? ENV_SETUP.notes : []), ...facts.dependencyNotes];
	const grouped = setup.map((command) => (setup.length > 1 && command.includes("||") ? `(${command})` : command));
	return { setup: grouped.length ? grouped.join(" && ") : undefined, notes };
}

export function setupReport(facts: SetupFacts): { text: string; level: Level } {
	const where = facts.unchecked.length ? "in the project settings" : `on ${facts.defaultBranch}`;
	const allowedLine = facts.allowed
		? {
				line: `merge methods the forge allows ${where}: ${facts.allowed.join(", ") || "none"}`,
				level: (facts.allowed.length ? "info" : "error") as Level,
			}
		: { line: "merge methods the forge allows: unknown", level: "warning" as Level };
	const rows: { line: string; level: Level }[] = [
		configRow(facts),
		{ line: `forge: ${facts.forge}`, level: "info" },
		{ line: `default branch: ${facts.defaultBranch}`, level: "info" },
		allowedLine,
		...facts.unchecked.map((line) => ({ line: `not checked: ${line}`, level: "warning" as Level })),
		methodsLine(facts),
		{
			line: `.env* files (names only, never opened): ${facts.envFiles.join(", ") || "none"}`,
			level: "info",
		},
	];
	if (facts.manifests.length > 0) {
		rows.push({ line: `dependency manifests at the repo root: ${facts.manifests.join(", ")}`, level: "info" });
		const proposed = recipes(facts);
		if (proposed.setup) rows.push({ line: `proposed setup: ${proposed.setup}`, level: "info" });
		if (proposed.notes.length > 0) rows.push({ line: `proposed notes: ${proposed.notes.join(" ")}`, level: "info" });
		for (const notice of facts.dependencyNotices) rows.push({ line: `dependency notice: ${notice}`, level: "info" });
	}
	for (const warning of facts.gitignoreWarnings) rows.push({ line: `warning: ${warning}`, level: "warning" });
	return { text: rows.map(({ line }) => line).join("\n"), level: worst(rows.map(({ level }) => level)) };
}

export function starterConfig(facts: Pick<SetupFacts, "envFiles" | "dependencySetup" | "dependencyNotes">): string {
	const { setup, notes } = recipes(facts);
	const starter: { setup?: string; notes?: string[] } = {};
	if (setup) starter.setup = setup;
	if (notes.length > 0) starter.notes = notes;
	return `${JSON.stringify(starter, null, 2)}\n`;
}

const CONFIG_KEY_HELP: Record<ConfigKey, string> = {
	base: "the branch a `pr` task targets when `--base` is omitted; defaults to the forge's default branch",
	setup: "a shell command run in each new worktree before its run starts",
	check: "the repo's check command, fallback when fastCheck does not apply and a local check is required",
	fastCheck:
		"a faster local check command on all forge-backed `pr` runs; exact-head CI green verified by `gate` is the full check",
	notes: "extra lines added to each executor contract as standing rules",
	protect: "glob patterns for paths and bases whose changes or merges wait for your approval",
	autoMerge: "`true` lets a green gated merge into a protected base proceed without asking",
	maxParallel: `the most tasks running at once, from 1 to ${LIVE_CAP}; defaults to ${LIVE_CAP}`,
};

export function configKeyReference(): string {
	return [
		`Optional ${CONFIG_FILE} keys (absent keys use defaults):`,
		...CONFIG_KEYS.map((key) => `- \`${key}\`: ${CONFIG_KEY_HELP[key]}`),
		"- setup runs outside guard, and setup and autoMerge: true require a one-time /repoctl trust for each version of the file.",
	].join("\n");
}

export const SETUP_INSTRUCTION = `Inspect AGENTS.md, the repo's build and test files, and \`git log\`, then propose a tailored ${CONFIG_FILE} in your reply and explain each suggested key; never write ${CONFIG_FILE}, as the user commits it and runs /repoctl trust if setup or autoMerge: true is included.`;

export function missingConfigHint(runner: Runner, kind: WorkspaceKind, repo: string): string | undefined {
	if (kind === "plain") return undefined;
	try {
		if (committedConfig(runner, kind, repo).sha256 !== undefined) return undefined;
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		return undefined;
	}
	return `no ${CONFIG_FILE}: defaults in use; /repoctl setup to tailor`;
}
