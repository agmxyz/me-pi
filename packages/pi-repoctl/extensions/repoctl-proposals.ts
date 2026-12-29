import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { gitSubcommand, pushCommandTargets } from "../approvals.ts";
import { type InspectTask, systemRunner } from "../cli.ts";
import { type Forge, ForgeUnavailable, forgeMergeCommandReason, readBranchRules, tryForge } from "../forge.ts";
import { forgeOf } from "../git.ts";
import { GUARD_CLASSIFY_EVENT, type GuardClassifyQuery } from "../guard-protocol.ts";
import type { Guard } from "./repoctl-guard.ts";
import {
	addProposal,
	commandRunning,
	deliverCommandRun,
	dropProposal,
	endCommandRun,
	type Held,
	KEY,
	PROPOSAL_CAP,
	type Proposal,
	type ProposalVerb,
	type RepoctlSession,
	startCommandRun,
} from "./repoctl-lease.ts";
import {
	ensureAnswerGuard,
	leaseLost,
	openTaskBox,
	type ReloadHook,
	readInspect,
	refuseDrift,
	relayRefusals,
} from "./repoctl-pickers.ts";
import { APPROVE_KEY, asciiOnly, type RunChoice, runOverlay } from "./repoctl-ui.ts";

const PROPOSE_VERBS: readonly Exclude<ProposalVerb, "run">[] = ["drop", "cleanup", "lift", "answer"];

const MAX_RUN_COMMAND = 2000;
const RUN_TIMEOUT = 60_000;
const OUTPUT_CAP = 8 * 1024;
const KILL_GRACE = 1000;

export const PROPOSE_SYNTAX = "propose drop|cleanup|lift|answer <task>, or propose run --command <cmd>";

export const PROPOSE_USAGE = `usage: ${PROPOSE_SYNTAX}`;

export const PROPOSE_RUN_USAGE = "usage: propose run --command <cmd>";

export interface ProposeResult {
	verb: ProposalVerb;
	task: string;
	status: "added" | "duplicate" | "full";
	out: string;
	command?: string;
}

function keptProposal(proposal: Proposal, tasks: Map<string, InspectTask>): boolean {
	if (proposal.verb === "run") return true;
	return tasks.get(proposal.task)?.eligible[proposal.verb] === true;
}

function pruneAgainst(repoctl: Held, tasks: Map<string, InspectTask>): boolean {
	const kept = repoctl.proposals.filter((proposal) => keptProposal(proposal, tasks));
	if (kept.length === repoctl.proposals.length) return false;
	repoctl.proposals.splice(0, repoctl.proposals.length, ...kept);
	return true;
}

export function pruneProposals(session: RepoctlSession, repoctl: Held): boolean {
	if (repoctl.proposals.length === 0) return false;
	const read = readInspect(session, repoctl);
	if (!read.ok) return false;
	return pruneAgainst(repoctl, new Map(read.view.tasks.map((task) => [task.id, task])));
}

export function propose(session: RepoctlSession, repoctl: Held, args: string[]): ProposeResult {
	if (args[0] === "run") return proposeRun(session, repoctl, args.slice(1));
	const [verb, task] = args;
	if (
		args.length !== 2 ||
		!PROPOSE_VERBS.includes(verb as Exclude<ProposalVerb, "run">) ||
		!task ||
		task.startsWith("-")
	) {
		throw new Error(
			`refused: propose takes exactly drop, cleanup, lift or answer and one task, with no flags or extra words, or run --command <cmd>; ${PROPOSE_USAGE}`,
		);
	}
	const choice = verb as Exclude<ProposalVerb, "run">;
	if (leaseLost(session, repoctl))
		throw new Error("refused: this session no longer holds the repoctl lease; nothing was proposed");
	const read = readInspect(session, repoctl);
	if (!read.ok) throw new Error(read.out.startsWith("refused:") ? read.out : `refused: ${read.out}`);
	const tasks = new Map(read.view.tasks.map((found) => [found.id, found]));
	pruneAgainst(repoctl, tasks);
	const found = tasks.get(task);
	if (!found) throw new Error(`refused: there is no task ${task}; add it first`);
	if (!found.eligible[choice]) {
		const count = choice === "lift" ? ` with ${found.failures} failed runs in a row` : "";
		throw new Error(`refused: task ${task} is ${found.state}${count}: ${choice} is not allowed`);
	}
	const status = addProposal(repoctl, choice, task);
	if (status === "duplicate")
		return {
			verb: choice,
			task,
			status,
			out: `task ${task}: the ${choice} is already waiting for the user under ${APPROVE_KEY}; nothing is done until they choose`,
		};
	if (status === "full")
		return {
			verb: choice,
			task,
			status,
			out: `task ${task}: the ${choice} was not proposed because ${PROPOSAL_CAP} proposals already wait for the user under ${APPROVE_KEY}`,
		};
	return {
		verb: choice,
		task,
		status,
		out: `task ${task}: the ${choice} waits for the user under ${APPROVE_KEY}; nothing is done until they choose, and the choice comes to you as a message`,
	};
}

type ParsedRunCommand = { argv: string[] } | { refused: string };

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);

const INTERPRETERS = new Set(["eval", "source", "."]);

const WRAPPERS = new Set([
	"sudo",
	"doas",
	"env",
	"command",
	"builtin",
	"exec",
	"time",
	"nohup",
	"nice",
	"xargs",
	"setsid",
	"timeout",
	"stdbuf",
	"busybox",
]);

const SHELL_KEYWORDS = new Set([
	"!",
	"if",
	"then",
	"elif",
	"else",
	"fi",
	"for",
	"in",
	"while",
	"until",
	"do",
	"done",
	"case",
	"esac",
	"function",
	"select",
	"coproc",
]);

const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

const SCRIPT_RUNTIMES = new Set(["node", "nodejs", "bun", "deno", "tsx", "ts-node"]);

const PACKAGE_RUNNERS = new Set([
	"npx",
	"npm",
	"pnpm",
	"yarn",
	"bunx",
	"npx-cli.js",
	"npm-cli.js",
	"pnpm.cjs",
	"pnpm.js",
	"pnpm.mjs",
	"yarn.js",
	"yarn.cjs",
	"yarn.mjs",
	"bunx.js",
]);

const UNQUOTED_SHELL_SYNTAX = new Set([";", "&", "|", "<", ">", "(", ")", "$", "{", "}", "`"]);

function parseRunCommand(command: string): ParsedRunCommand {
	const argv: string[] = [];
	let word: string | undefined;
	let quote: "'" | '"' | undefined;
	const endWord = () => {
		if (word === undefined) return;
		argv.push(word);
		word = undefined;
	};
	for (let i = 0; i < command.length; i++) {
		const char = command[i]!;
		if (char === "\r" || char === "\n")
			return { refused: "CR and LF are not supported; use one simple command on one line" };
		if (quote === "'") {
			if (char === "'") quote = undefined;
			else word = (word ?? "") + char;
			continue;
		}
		if (quote === '"') {
			if (char === '"') {
				quote = undefined;
				continue;
			}
			if (char === "\\") {
				const next = command[i + 1];
				if (next === '"' || next === "\\") {
					word = (word ?? "") + next;
					i++;
					continue;
				}
			}
			word = (word ?? "") + char;
			continue;
		}
		if (char === " " || char === "\t") {
			endWord();
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			word ??= "";
			continue;
		}
		if (UNQUOTED_SHELL_SYNTAX.has(char))
			return {
				refused: `unquoted shell syntax ${char} is not supported; propose run takes one argv-only simple command`,
			};
		if (char === "\\") return { refused: "backslashes outside quotes are not supported" };
		if (char === "!" && word === undefined) return { refused: "shell negation is not supported" };
		if (char === "#" && word === undefined) return { refused: "shell comments are not supported" };
		word = (word ?? "") + char;
	}
	if (quote) return { refused: "an unclosed quote is not supported" };
	endWord();
	if (argv.length === 0) return { refused: "the command has no argv words" };
	if (argv[0] === "") return { refused: "the command word is empty" };
	if (/^[$`(]/.test(argv[0]!)) return { refused: "an opaque command word is not supported" };
	if (/^[A-Za-z_]\w*=/.test(argv[0]!)) return { refused: "a leading NAME=... assignment is not supported" };
	return { argv };
}

function addExecutableNames(names: Set<string>, path: string): void {
	let current = path;
	const seen = new Set<string>();
	for (let depth = 0; depth < 40; depth++) {
		const name = basename(current);
		if (name) names.add(name);
		if (seen.has(current)) break;
		seen.add(current);
		try {
			if (!lstatSync(current).isSymbolicLink()) break;
			current = absolutePath(dirname(current), readlinkSync(current));
		} catch {
			break;
		}
	}
	try {
		const name = basename(realpathSync.native(path));
		if (name) names.add(name);
	} catch {}
}

function executableNames(program: string, cwd: string): string[] {
	const names = new Set<string>([basename(program)]);
	if (program.includes("/")) {
		addExecutableNames(names, absolutePath(cwd, program));
		return [...names];
	}
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		const path = `${absolutePath(cwd, dir || ".")}${sep}${program}`;
		try {
			if (!statSync(path).isFile()) continue;
			accessSync(path, constants.X_OK);
			addExecutableNames(names, path);
			break;
		} catch {}
	}
	return [...names];
}

function refusedExecutableReason(names: readonly string[], argv: readonly string[]): string | undefined {
	for (const raw of names) {
		const name = raw.toLowerCase();
		if (SHELLS.has(name)) return `running ${name} is refused because propose run never uses a shell`;
		if (INTERPRETERS.has(name)) return `running ${name} is refused because nested scripts cannot be checked`;
		if (WRAPPERS.has(name)) return `running ${name} is refused because propose run runs one simple command directly`;
		if (SHELL_KEYWORDS.has(name)) return `shell keyword ${name} is not a simple command`;
	}
	if (names.some((name) => name.toLowerCase() === "find") && argv.slice(1).some((word) => FIND_EXEC.has(word)))
		return "find with -exec, -execdir, -ok or -okdir is refused because its child command cannot be checked";
	return undefined;
}

const runnerOf = (repoctl: Held) => repoctl.runner ?? systemRunner;

function currentBranch(repoctl: Held): string | undefined {
	const result = runnerOf(repoctl).exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoctl.places.repo });
	if (result.code !== 0) return undefined;
	const branch = result.stdout.trim();
	return branch && branch !== "HEAD" ? branch : undefined;
}

function protectedPush(repoctl: Held, targets: string[]): string | undefined {
	const repo = repoctl.places.repo;
	const defaults = new Set(["main", "master"]);
	let forge: Forge | undefined;
	if (runnerOf(repoctl).exec("git", ["rev-parse", "--git-common-dir"], { cwd: repo }).code === 0) {
		forge = forgeOf(runnerOf(repoctl), repo);
		const remote = tryForge(() => forge!.defaultBranch(repo));
		if (remote instanceof ForgeUnavailable)
			return `a direct git push is refused because the forge default branch could not be read${remote.message ? ` (${remote.message})` : ""}`;
		if (typeof remote === "string" && remote.trim()) defaults.add(remote.trim());
		const symbolic = runnerOf(repoctl).exec("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
			cwd: repo,
		});
		if (symbolic.code === 0) {
			const branch = symbolic.stdout.trim().replace(/^origin\//, "");
			if (branch) defaults.add(branch);
		}
	}
	for (const branch of targets)
		if (defaults.has(branch)) return `a direct git push to default branch ${branch} is refused`;
	if (!forge) return undefined;
	for (const branch of targets) {
		const rules = readBranchRules(forge, repo, branch);
		if (rules instanceof ForgeUnavailable)
			return `a direct git push to branch ${branch} is refused because its forge branch rules could not be read${rules.message ? ` (${rules.message})` : ""}`;
		if (rules?.prOnly) return `a direct git push to PR-only branch ${branch} is refused`;
	}
	return undefined;
}

function pushReason(repoctl: Held, words: string[]): string | undefined {
	const current = currentBranch(repoctl);
	const push = pushCommandTargets(words, current);
	if (!push) return undefined;
	if (push.all) return "a direct git push of every branch is refused";
	const targets = push.targets.map((target) => (target === "@" ? (current ?? "") : target));
	if (targets.some((target) => !target))
		return "a direct git push of the current branch is refused because its branch cannot be read";
	if (targets.some((target) => target.includes("*"))) return "a direct git push with a wildcard refspec is refused";
	return protectedPush(repoctl, [...new Set(targets)]);
}

function absolutePath(cwd: string, value: string): string {
	if (isAbsolute(value)) return value;
	return cwd.endsWith(sep) ? `${cwd}${value}` : `${cwd}${sep}${value}`;
}

function realPathOf(path: string): string | undefined {
	try {
		return realpathSync.native(path);
	} catch {}
	const parent = dirname(path);
	if (parent === path) return undefined;
	const realParent = realPathOf(parent);
	return realParent === undefined ? undefined : join(realParent, basename(path));
}

function stateReference(repoctl: Held, command: string, argv: readonly string[]): string | undefined {
	const stateDir = resolve(repoctl.places.stateDir);
	let real: string | undefined;
	try {
		real = realpathSync.native(stateDir);
	} catch {
		real = undefined;
	}
	const names = [stateDir, repoctl.places.stateDir, ...(real ? [real] : [])];
	const lowerNames = names.map((name) => name.toLowerCase());
	const textual = (value: string): string | undefined => {
		const lower = value.toLowerCase();
		if (lower.includes("events.jsonl")) return "it references events.jsonl";
		if (/(?:^|[^A-Za-z0-9_])(?:REPOCTL_STATE_DIR|XDG_STATE_HOME)(?:[^A-Za-z0-9_]|$)/.test(value))
			return "it references the repoctl state directory";
		if (lowerNames.some((name) => lower.includes(name))) return "it references the repoctl state directory";
		if (/(?:^|[/\s"'=])\.repoctl(?:$|[/\s"'])/i.test(value)) return "it references the repoctl state directory";
		return undefined;
	};
	const rawReason = textual(command);
	if (rawReason) return rawReason;
	const lowerStateDir = stateDir.toLowerCase();
	const lowerReal = real?.toLowerCase();
	const inside = (path: string) => {
		const lower = path.toLowerCase();
		return (
			lower === lowerStateDir ||
			lower.startsWith(`${lowerStateDir}${sep}`) ||
			(lowerReal !== undefined && (lower === lowerReal || lower.startsWith(`${lowerReal}${sep}`)))
		);
	};
	for (const word of argv) {
		const decoded = textual(word);
		if (decoded) return decoded;
		const candidates = new Set<string>();
		const addWithCluster = (value: string) => {
			const trimmed = value.replace(/^[<>@]+/, "");
			if (!trimmed) return;
			candidates.add(trimmed);
			if (trimmed.startsWith("-") && !trimmed.startsWith("--"))
				for (let i = 1; i < trimmed.length; i++) {
					const suffix = trimmed.slice(i).replace(/^[<>@]+/, "");
					if (suffix) candidates.add(suffix);
				}
		};
		addWithCluster(word);
		for (let at = 0; at < word.length; ) {
			const equals = word.indexOf("=", at);
			if (equals < 0) break;
			addWithCluster(word.slice(equals + 1));
			at = equals + 1;
		}
		for (const candidate of candidates) {
			const path = absolutePath(repoctl.places.repo, candidate);
			const actual = realPathOf(path);
			if (inside(path) || (actual !== undefined && inside(actual)))
				return "it references the repoctl state directory";
		}
	}
	return undefined;
}

function repoctlCliReason(text: string): string | undefined {
	const lower = text.toLowerCase();
	if (
		lower.includes("repoctl-cli.mjs") ||
		lower.includes("repoctl_cli") ||
		lower.includes("pi-repoctl/cli.ts") ||
		(lower.includes("cli.ts") && lower.includes("pi-repoctl"))
	)
		return "invoking the repoctl CLI directly is refused (ADR 0009)";
	return undefined;
}

function resolvedCliPathReason(words: readonly string[], cwd: string): string | undefined {
	const candidates = new Set<string>();
	for (const word of words) {
		const cleaned = word.replace(/^--?[\w-]+=/, "");
		if (!cleaned) continue;
		candidates.add(cleaned);
		for (const part of cleaned.split("=")) if (part) candidates.add(part);
		if (cleaned.startsWith("-") && !cleaned.startsWith("--"))
			for (let i = 1; i < cleaned.length; i++) candidates.add(cleaned.slice(i));
	}
	for (const candidate of candidates) {
		const resolved = realPathOf(absolutePath(cwd, candidate));
		if (!resolved) continue;
		const lower = resolved.toLowerCase();
		if (
			lower.endsWith("pi-repoctl/cli.ts") ||
			lower.endsWith("repoctl-cli.mjs") ||
			lower.endsWith("/repoctl-cli") ||
			lower === "repoctl-cli"
		)
			return "invoking the repoctl CLI directly is refused (ADR 0009)";
	}
	return undefined;
}

function packageRunnerReason(words: readonly string[], cwd: string): string | undefined {
	const specIndexes = new Set<number>();
	words.forEach((word, index) => {
		if (/^(?:@agmxyz\/)?pi-repoctl(?:@.+)?$/i.test(word.replace(/^--?[\w-]+=/, ""))) specIndexes.add(index);
	});
	if (specIndexes.size === 0) return undefined;
	const runtime = SCRIPT_RUNTIMES.has(basename(words[0] ?? "").toLowerCase());
	for (let index = 0; index < words.length; index++) {
		if (index > 0 && !runtime) break;
		if (![...specIndexes].some((specIndex) => specIndex !== index)) continue;
		const names = new Set<string>();
		const word = words[index]!;
		for (const candidate of new Set([word, word.replace(/^--?[\w-]+=/, "")])) {
			if (!candidate) continue;
			addExecutableNames(names, absolutePath(cwd, candidate));
		}
		if ([...names].some((name) => PACKAGE_RUNNERS.has(name.toLowerCase())))
			return "invoking the repoctl CLI directly is refused (ADR 0009)";
	}
	return undefined;
}

function repoctlCliCommandReason(
	programNames: readonly string[],
	words: string[],
	cwd: string,
	rawWords: readonly string[] = words,
): string | undefined {
	if (
		programNames.some((name) => {
			const lower = name.toLowerCase();
			return lower === "pi-repoctl" || lower === "repoctl-cli.mjs" || lower === "repoctl-cli";
		})
	)
		return "invoking the repoctl CLI directly is refused (ADR 0009)";
	const resolved = resolvedCliPathReason(rawWords, cwd) ?? resolvedCliPathReason(words, cwd);
	if (resolved) return resolved;
	const runner = packageRunnerReason(words, cwd);
	if (runner) return runner;
	for (const word of words.slice(1)) {
		const cleaned = word.replace(/^--?[\w-]+=/, "").toLowerCase();
		if (
			cleaned.endsWith("repoctl-cli.mjs") ||
			cleaned.endsWith("repoctl-cli") ||
			cleaned.endsWith("pi-repoctl/cli.ts")
		)
			return "invoking the repoctl CLI directly is refused (ADR 0009)";
	}
	return undefined;
}

function firstPositional(words: string[]): string | undefined {
	for (let i = 0; i < words.length; i++) {
		const word = words[i]!;
		if (word === "--") return words[i + 1];
		if (!word.startsWith("-")) return word;
	}
	return undefined;
}

function worktreeRemoveReason(words: string[]): string | undefined {
	const git = gitSubcommand(words);
	if (git?.sub !== "worktree") return undefined;
	return firstPositional(git.args) === "remove" ? "git worktree remove is refused" : undefined;
}

function blockedRunCommand(repoctl: Held, command: string, argv: string[]): string | undefined {
	const state = stateReference(repoctl, command, argv);
	if (state) return state;
	const cli = repoctlCliReason(command);
	if (cli) return cli;
	const names = executableNames(argv[0]!, repoctl.places.repo);
	const refused = refusedExecutableReason(names, argv);
	if (refused) return refused;
	const normalized = [...new Set(names.map((name) => name.toLowerCase()))];
	for (const name of normalized) {
		const words = [name, ...argv.slice(1)];
		const reason =
			repoctlCliCommandReason(names, words, repoctl.places.repo, argv) ??
			forgeMergeCommandReason(words) ??
			worktreeRemoveReason(words) ??
			pushReason(repoctl, words);
		if (reason) return reason;
	}
	return undefined;
}

function runProposalResult(status: "added" | "duplicate" | "full", command: string): ProposeResult {
	if (status === "duplicate")
		return {
			verb: "run",
			task: "",
			command,
			status,
			out: `the command is already waiting for the user under ${APPROVE_KEY}; nothing is done until they choose`,
		};
	if (status === "full")
		return {
			verb: "run",
			task: "",
			command,
			status,
			out: `the command was not proposed because ${PROPOSAL_CAP} proposals already wait for the user under ${APPROVE_KEY}`,
		};
	return {
		verb: "run",
		task: "",
		command,
		status,
		out: `the command waits for the user under ${APPROVE_KEY}; nothing is done until they choose, and the choice comes to you as a message`,
	};
}

function proposeRun(session: RepoctlSession, repoctl: Held, args: string[]): ProposeResult {
	let command: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--command") {
			if (command !== undefined) throw new Error(`refused: propose run takes --command once; ${PROPOSE_RUN_USAGE}`);
			const value = args[i + 1];
			if (value === undefined) throw new Error(`refused: propose run needs --command <cmd>; ${PROPOSE_RUN_USAGE}`);
			if (/^--?(?:reason|cwd|label|command|help|suggestion|words)(?:=|$)/.test(value))
				throw new Error(`refused: propose run needs --command <cmd>; ${PROPOSE_RUN_USAGE}`);
			command = value;
			i++;
		} else if (arg.startsWith("--command=")) {
			if (command !== undefined) throw new Error(`refused: propose run takes --command once; ${PROPOSE_RUN_USAGE}`);
			command = arg.slice("--command=".length);
		} else
			throw new Error(
				`refused: propose run does not take ${arg}; it takes only --command <cmd>, with no other flags or extra words; ${PROPOSE_USAGE}`,
			);
	}
	if (command === undefined) throw new Error(`refused: propose run needs --command <cmd>; ${PROPOSE_USAGE}`);
	if (command.includes("\0"))
		throw new Error("refused: the propose run command holds a NUL character; nothing was proposed");
	if (!command.trim()) throw new Error("refused: the propose run command is empty; nothing was proposed");
	if (command.length > MAX_RUN_COMMAND)
		throw new Error(
			`refused: the propose run command is ${command.length} characters long; at most ${MAX_RUN_COMMAND} are allowed; nothing was proposed`,
		);
	if (leaseLost(session, repoctl))
		throw new Error("refused: this session no longer holds the repoctl lease; nothing was proposed");
	const refusal = runProposalRefusal(repoctl, command);
	if (refusal) throw new Error(`refused: ${refusal}; nothing was proposed`);
	return runProposalResult(addProposal(repoctl, "run", command), command);
}

export function runProposalRefusal(repoctl: Held, command: string): string | undefined {
	if (command.includes("\0")) return "the propose run command holds a NUL character";
	if (!command.trim()) return "the propose run command is empty";
	if (command.length > MAX_RUN_COMMAND)
		return `the propose run command is ${command.length} characters long; at most ${MAX_RUN_COMMAND} are allowed`;
	const parsed = parseRunCommand(command);
	if ("refused" in parsed) return `propose run takes one argv-only simple command: ${parsed.refused}`;
	const blocked = blockedRunCommand(repoctl, command, parsed.argv);
	return blocked ? `propose run cannot queue this command: ${blocked}` : undefined;
}

function mainBranch(repoctl: Held): string {
	const result = runnerOf(repoctl).exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoctl.places.repo });
	return result.code === 0 ? result.stdout.trim() : "";
}

function guardPreview(
	session: RepoctlSession,
	command: string,
	branch: string,
): { unavailable: boolean; risk?: string } {
	let replied = false;
	let risk: string | undefined;
	session.pi.events.emit(GUARD_CLASSIFY_EVENT, {
		command,
		branch,
		reply: (reason) => {
			replied = true;
			if (typeof reason === "string" && reason) risk = reason;
		},
	} satisfies GuardClassifyQuery);
	return replied ? { unavailable: false, risk } : { unavailable: true };
}

interface RunResult {
	code: number;
	output: string;
	truncated: boolean;
	timedOut: boolean;
}

function runCommand(
	argv: readonly string[],
	cwd: string,
	timeout: number,
): { done: Promise<RunResult>; stop: () => void } {
	let stop = () => {};
	const done = new Promise<RunResult>((resolveRun) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let truncated = false;
		let timedOut = false;
		let settled = false;
		let failed = false;
		let child: ReturnType<typeof spawn> | undefined;
		const append = (chunk: Buffer) => {
			const room = OUTPUT_CAP - size;
			if (room <= 0) {
				truncated = true;
				return;
			}
			if (chunk.length > room) {
				chunks.push(chunk.subarray(0, room));
				size += room;
				truncated = true;
				return;
			}
			chunks.push(chunk);
			size += chunk.length;
		};
		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolveRun({ code, output: Buffer.concat(chunks).toString("utf8"), truncated, timedOut });
		};
		stop = () => {
			if (settled) return;
			if (child?.pid) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
				}
			}
			setTimeout(() => finish(124), KILL_GRACE).unref();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, timeout);
		timer.unref();
		try {
			child = spawn(argv[0]!, argv.slice(1), {
				cwd,
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			append(Buffer.from((error as Error).message));
			finish(127);
			return;
		}
		child.stdout?.on("data", (chunk: Buffer) => append(chunk));
		child.stderr?.on("data", (chunk: Buffer) => append(chunk));
		child.on("error", (error) => {
			failed = true;
			append(Buffer.from(error.message));
		});
		child.on("close", (code, signal) => {
			finish(timedOut ? 124 : (code ?? (failed ? 127 : signal ? 128 : 1)));
		});
	});
	return { done, stop };
}

async function openRunProposal(
	session: RepoctlSession,
	repoctl: Held,
	command: string,
	tasks: readonly InspectTask[],
	dialogs: ExtensionUIContext,
	reload?: ReloadHook,
): Promise<void> {
	const { pi } = session;
	const cwd = repoctl.places.repo;
	const notes = tasks
		.filter((task) => task.landing === "none" && task.checkout?.path === cwd && !task.finished)
		.map(
			(task) => `Note: task ${task.id} (landing none, ${task.state}) occupies the main checkout and awaits accept`,
		);
	const parsed = parseRunCommand(command);
	if ("refused" in parsed) {
		dialogs.notify(`/repoctl run: refused: ${parsed.refused}; nothing was run`, "error");
		return;
	}
	const box = runOverlay({ cwd, command, guard: guardPreview(session, command, mainBranch(repoctl)), notes });
	const choice = await dialogs.custom<RunChoice | undefined>(box.create, box.options);
	if (!choice) return;
	if (choice === "decline") {
		if (leaseLost(session, repoctl)) {
			dialogs.notify(
				"/repoctl run: refused: this session no longer holds the repoctl lease; nothing was done",
				"error",
			);
			return;
		}
		if (
			await refuseDrift(
				session,
				dialogs,
				reload,
				"run",
				"the run box is refused and nothing was done",
				undefined,
				true,
			)
		)
			return;
		dropProposal(repoctl, "run", command);
		pi.sendMessage({
			customType: KEY,
			content: "The user declined the proposal to run the command: nothing was done",
			display: true,
		});
		return;
	}
	const relayed = relayRefusals(session, repoctl, dialogs, `run \`${asciiOnly(command)}\``);
	if (leaseLost(session, repoctl)) {
		dialogs.notify("/repoctl run: refused: this session no longer holds the repoctl lease; nothing was run", "error");
		return;
	}
	if (
		await refuseDrift(session, relayed, reload, "run", "the run box is refused and nothing was run", undefined, true)
	)
		return;
	if (commandRunning(cwd)) {
		relayed.notify(
			"/repoctl run: refused: a proposed command is still running in this checkout; wait for it to finish",
			"error",
		);
		return;
	}
	const timeout = session.runTimeout ?? RUN_TIMEOUT;
	dropProposal(repoctl, "run", command);
	deliverCommandRun(session, repoctl);
	const running = runCommand(parsed.argv, cwd, timeout);
	const run = startCommandRun(repoctl, running.stop);
	running.done.then((result) => {
		const content = [
			`The user ran the proposed command in ${asciiOnly(cwd)}: \`${asciiOnly(command)}\` — exit code ${result.code}${result.timedOut ? ` (timed out after ${timeout === RUN_TIMEOUT ? "60 seconds" : `${timeout} ms`})` : ""}`,
			...(result.truncated ? ["Output was truncated at 8 KB."] : []),
			"Output:",
			result.output || "(no output)",
		].join("\n");
		endCommandRun(session, cwd, run, content);
	});
}

export async function openOldestProposal(
	session: RepoctlSession,
	guard: Guard,
	repoctl: Held,
	dialogs: ExtensionUIContext,
	reload?: ReloadHook,
): Promise<void> {
	const { pi } = session;
	if (session.held !== repoctl) return;
	if (session.dialogOpen) return dialogs.notify("another repoctl dialog is open", "warning");
	if (leaseLost(session, repoctl)) {
		const first = repoctl.proposals[0];
		if (first)
			return dialogs.notify(
				`/repoctl ${first.verb}: refused: this session no longer holds the repoctl lease; nothing was done`,
				"error",
			);
		return dialogs.notify("no approval request is waiting", "info");
	}
	const fresh = readInspect(session, repoctl);
	if (!fresh.ok) {
		if (repoctl.proposals.length === 0) return dialogs.notify("no approval request is waiting", "info");
		return dialogs.notify(`the proposal box: ${fresh.out}`, "error");
	}
	const tasks = new Map(fresh.view.tasks.map((task) => [task.id, task]));
	pruneAgainst(repoctl, tasks);
	if (repoctl.proposals.length === 0) return dialogs.notify("no approval request is waiting", "info");
	const next = repoctl.proposals[0]!;
	if (next.verb === "run") {
		if (
			await refuseDrift(
				session,
				dialogs,
				reload,
				"run",
				"the run box is refused and nothing was run",
				undefined,
				true,
			)
		)
			return;
		session.dialogOpen = true;
		try {
			await openRunProposal(session, repoctl, next.command, fresh.view.tasks, dialogs, reload);
		} finally {
			session.dialogOpen = false;
		}
		return;
	}
	const live = tasks.get(next.task);
	if (!live) {
		dropProposal(repoctl, next.verb, next.task);
		return dialogs.notify("no approval request is waiting", "info");
	}
	if (
		await refuseDrift(
			session,
			dialogs,
			reload,
			next.verb,
			`the ${next.verb} box is refused and nothing was done`,
			undefined,
			true,
		)
	)
		return;
	session.dialogOpen = true;
	try {
		if (next.verb === "answer" && !ensureAnswerGuard(guard, repoctl, dialogs)) return;
		await openTaskBox(session, guard, repoctl, next.verb, [live], false, dialogs, reload, {
			followUp: next.verb !== "answer",
			proposal: true,
			beforeExecute: () => {
				dropProposal(repoctl, next.verb, live.id);
			},
			onDecline: async () => {
				if (leaseLost(session, repoctl)) {
					dialogs.notify(
						`/repoctl ${next.verb}: refused: this session no longer holds the repoctl lease; nothing was done`,
						"error",
					);
					return "abort";
				}
				if (
					await refuseDrift(
						session,
						dialogs,
						reload,
						next.verb,
						`the ${next.verb} box is refused and nothing was done`,
						undefined,
						true,
					)
				)
					return "abort";
				dropProposal(repoctl, next.verb, live.id);
				pi.sendMessage({
					customType: KEY,
					content: `The user declined the proposal to ${next.verb} task ${live.id}: nothing was done`,
					display: true,
				});
				return "done";
			},
		});
	} finally {
		session.dialogOpen = false;
	}
}
