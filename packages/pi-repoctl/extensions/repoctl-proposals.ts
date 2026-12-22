import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
	gitSubcommand,
	pushCommandTargets,
	shellAnsiQuoting,
	shellBraceExpansions,
	shellCommands,
	shellHeredoc,
	shellRedirectTargets,
	shellSubstitutions,
	stripCommandPrefixes,
} from "../approvals.ts";
import { type InspectTask, systemRunner } from "../cli.ts";
import {
	type Forge,
	ForgeUnavailable,
	forgeMergeCommandReason,
	readBranchRules,
	shellWord,
	tryForge,
} from "../forge.ts";
import { forgeOf } from "../git.ts";
import { GUARD_CLASSIFY_EVENT, type GuardClassifyQuery } from "../guard-protocol.ts";
import type { Guard } from "./repoctl-guard.ts";
import {
	ANSWERED,
	addProposal,
	dropProposal,
	type Held,
	KEY,
	PROPOSAL_CAP,
	type Proposal,
	type ProposalVerb,
	type RepoctlSession,
} from "./repoctl-lease.ts";
import {
	ensureAnswerGuard,
	leaseLost,
	openTaskBox,
	type ReloadHook,
	readInspect,
	refuseDrift,
} from "./repoctl-pickers.ts";
import { APPROVE_KEY, asciiOnly, type RunChoice, runOverlay } from "./repoctl-ui.ts";

const PROPOSE_VERBS: readonly Exclude<ProposalVerb, "run">[] = ["drop", "cleanup", "lift", "answer"];

const MAX_RUN_COMMAND = 2000;
const RUN_TIMEOUT = 60_000;
const OUTPUT_CAP = 8 * 1024;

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
	if (!found.eligible[choice]) throw new Error(`refused: task ${task} is ${found.state}: ${choice} is not allowed`);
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

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

const SHELL_INTERPRETERS = new Set([...SHELLS, "eval", "source", "."]);

const OPAQUE_ARGUMENT_ALLOWED = new Set(["echo", "printf"]);

const SHELL_RESERVED = new Set([
	"if",
	"then",
	"elif",
	"else",
	"fi",
	"for",
	"while",
	"until",
	"do",
	"done",
	"case",
	"esac",
	"{",
	"}",
	"!",
	"coproc",
]);

function stripReserved(words: string[]): string[] {
	let at = 0;
	while (at < words.length && SHELL_RESERVED.has(words[at]!)) at++;
	return words.slice(at);
}

function commandWords(words: string[]): string[] {
	let current = words;
	for (;;) {
		const next = stripCommandPrefixes(stripReserved(current));
		if (next.length === current.length) return next;
		current = next;
	}
}

function uninspectableShell(words: string[]): string | undefined {
	const name = basename(words[0] ?? "");
	if (!SHELL_INTERPRETERS.has(name)) return undefined;
	return `running ${name} without an inspectable script is refused`;
}

function opaqueCommandWord(words: string[]): string | undefined {
	const word = words[0] ?? "";
	if (!/[$`]/.test(word) && !word.startsWith("(")) return undefined;
	return "a command word that is a variable expansion or substitution cannot be checked and is refused";
}

function nestedScript(words: string[]): string | undefined {
	const name = basename(words[0] ?? "");
	if (SHELLS.has(name)) {
		for (let i = 1; i < words.length; i++) {
			const word = words[i]!;
			if (word === "--") return undefined;
			if (word === "-c" || (/^-[A-Za-z]*c[A-Za-z]*$/.test(word) && !word.startsWith("--"))) {
				const script = words.slice(i + 1);
				while (script[0] === "--") script.shift();
				return script.join(" ") || undefined;
			}
			if (!word.startsWith("-")) return undefined;
			if (["-o", "-O", "--rcfile", "--init-file"].includes(word)) i++;
		}
		return undefined;
	}
	if (name === "eval") return words.slice(1).join(" ") || undefined;
	return undefined;
}

type EnvSplitResult = { script: string } | { refused: string };

function joinEnvSplit(split: string, trailing: string[]): string {
	return [split, ...trailing.map(shellWord)].join(" ");
}

function envSplitScript(words: string[]): EnvSplitResult | undefined {
	let current = words;
	for (let depth = 0; ; depth++) {
		if (depth > 8) return { refused: "the command nests env prefixes too deeply to check safely" };
		const reserved = stripReserved(current);
		const rest = stripCommandPrefixes(reserved, "env");
		const word = rest[0];
		if (!word) return undefined;
		if (basename(word) !== "env") {
			if (rest.length === reserved.length) return undefined;
			current = rest;
			continue;
		}
		let next: string | undefined;
		let nextIndex = -1;
		let afterDoubleDash = false;
		for (let i = 1; i < rest.length; i++) {
			const option = rest[i]!;
			if (afterDoubleDash) {
				if (/^[A-Za-z_]\w*=/.test(option)) continue;
				next = option;
				nextIndex = i;
				break;
			}
			if (option === "-S" || option === "--split-string") {
				const split = rest[i + 1];
				if (split === undefined) return undefined;
				return { script: joinEnvSplit(split, rest.slice(i + 2)) };
			}
			if (option.startsWith("-S") && option.length > 2)
				return { script: joinEnvSplit(option.slice(2), rest.slice(i + 1)) };
			if (option.startsWith("--split-string="))
				return { script: joinEnvSplit(option.slice("--split-string=".length), rest.slice(i + 1)) };
			if (option === "--") {
				afterDoubleDash = true;
				continue;
			}
			if (option === "-u" || option === "-C" || option === "--unset" || option === "--chdir") {
				i++;
				continue;
			}
			if (option.startsWith("-") && option !== "-") continue;
			if (/^[A-Za-z_]\w*=/.test(option)) continue;
			next = option;
			nextIndex = i;
			break;
		}
		if (next === undefined) return undefined;
		current = rest.slice(nextIndex);
	}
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
	let unreadableDefault: string | undefined;
	if (runnerOf(repoctl).exec("git", ["rev-parse", "--git-common-dir"], { cwd: repo }).code === 0) {
		forge = forgeOf(runnerOf(repoctl), repo);
		const remote = tryForge(() => forge!.defaultBranch(repo));
		if (remote instanceof ForgeUnavailable)
			unreadableDefault = `a direct git push is refused because the forge default branch could not be read${remote.message ? ` (${remote.message})` : ""}`;
		else if (typeof remote === "string" && remote.trim()) defaults.add(remote.trim());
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
	if (unreadableDefault) return unreadableDefault;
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

function stateReference(repoctl: Held, text: string): string | undefined {
	const stateDir = resolve(repoctl.places.stateDir);
	let real: string | undefined;
	try {
		real = realpathSync(stateDir);
	} catch {
		real = undefined;
	}
	const names = [stateDir, repoctl.places.stateDir, ...(real ? [real] : [])];
	const textual = (value: string): string | undefined => {
		if (value.toLowerCase().includes("events.jsonl")) return "it references events.jsonl";
		if (/(?:^|[^A-Za-z0-9_])(?:REPOCTL_STATE_DIR|XDG_STATE_HOME)(?:[^A-Za-z0-9_]|$)/.test(value))
			return "it references the repoctl state directory";
		if (names.some((name) => value.includes(name))) return "it references the repoctl state directory";
		if (/(?:^|[/\s"'=])\.repoctl(?:$|[/\s"'])/.test(value)) return "it references the repoctl state directory";
		return undefined;
	};
	const rawReason = textual(text);
	if (rawReason) return rawReason;
	const inside = (path: string) =>
		path === stateDir ||
		path.startsWith(`${stateDir}${sep}`) ||
		(real !== undefined && (path === real || path.startsWith(`${real}${sep}`)));
	for (const raw of shellCommands(text).flat()) {
		const decoded = textual(raw);
		if (decoded) return decoded;
		const word = raw.replace(/^[A-Za-z_]\w*=/, "");
		for (const part of word.split("=")) {
			const candidate = part.replace(/^[<>]+/, "");
			if (!candidate || candidate.startsWith("-")) continue;
			const path = resolve(repoctl.places.repo, candidate);
			let actual: string | undefined;
			try {
				actual = realpathSync(path);
			} catch {
				actual = undefined;
			}
			if (inside(path) || (actual !== undefined && inside(actual)))
				return "it references the repoctl state directory";
		}
	}
	for (const target of shellRedirectTargets(text)) {
		const decoded = textual(target);
		if (decoded) return decoded;
		const path = resolve(repoctl.places.repo, target);
		let actual: string | undefined;
		try {
			actual = realpathSync(path);
		} catch {
			actual = undefined;
		}
		if (inside(path) || (actual !== undefined && inside(actual))) return "it references the repoctl state directory";
	}
	return undefined;
}

function repoctlCliReason(text: string): string | undefined {
	if (
		text.includes("repoctl-cli.mjs") ||
		text.includes("REPOCTL_CLI") ||
		text.includes("pi-repoctl/cli.ts") ||
		(text.includes("cli.ts") && text.includes("pi-repoctl"))
	)
		return "invoking the repoctl CLI directly is refused (ADR 0009)";
	return undefined;
}

function repoctlCliCommandReason(words: string[]): string | undefined {
	const name = basename(words[0] ?? "");
	if (name === "pi-repoctl" || name === "repoctl-cli.mjs" || name === "repoctl-cli")
		return "invoking the repoctl CLI directly is refused (ADR 0009)";
	if (
		["npx", "npm", "pnpm", "yarn", "bunx"].includes(name) &&
		words.slice(1).some((word) => word === "pi-repoctl" || word === "@agmxyz/pi-repoctl")
	)
		return "invoking the repoctl CLI directly is refused (ADR 0009)";
	for (const word of words.slice(1)) {
		const cleaned = word.replace(/^--?[\w-]+=/, "");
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

function opaqueCommandReason(text: string, depth = 0): string | undefined {
	if (depth > 8) return "the command nests substitutions too deeply to check safely";
	for (const rawWords of shellCommands(text, true)) {
		if (rawWords.length === 0) continue;
		const words = commandWords(rawWords);
		if (words.length === 0) continue;
		const reason = opaqueCommandWord(words);
		if (reason) return reason;
		if (!OPAQUE_ARGUMENT_ALLOWED.has(basename(words[0] ?? "")) && words.slice(1).some((word) => /[$`]/.test(word)))
			return "an argument of the command holds a variable expansion or substitution that cannot be checked and is refused";
	}
	for (const substitution of shellSubstitutions(text)) {
		const reason = opaqueCommandReason(substitution, depth + 1);
		if (reason) return reason;
	}
	return undefined;
}

function scanScript(repoctl: Held, script: string, depth: number): string | undefined {
	const state = stateReference(repoctl, script);
	if (state) return state;
	const cli = repoctlCliReason(script);
	if (cli) return cli;
	return scanShell(repoctl, script, depth + 1);
}

function findExecCommands(words: string[]): string[][] {
	if (basename(words[0] ?? "") !== "find") return [];
	const commands: string[][] = [];
	for (let i = 1; i < words.length; i++) {
		if (!["-exec", "-execdir", "-ok", "-okdir"].includes(words[i]!)) continue;
		let end = i + 1;
		while (end < words.length && words[end] !== ";" && words[end] !== "+") end++;
		commands.push(words.slice(i + 1, end));
		i = end;
	}
	return commands;
}

function xargsReason(words: string[]): string | undefined {
	const before = stripCommandPrefixes(words, "xargs");
	if (basename(before[0] ?? "") === "xargs") return "xargs input injection cannot be checked and is refused";
	let at = 0;
	while (at < words.length && /^[A-Za-z_]\w*=/.test(words[at]!)) at++;
	const leading = words.slice(at);
	if (
		stripCommandPrefixes(leading).length < leading.length &&
		leading.slice(1).some((word) => basename(word) === "xargs")
	)
		return "xargs input injection cannot be checked and is refused";
	return undefined;
}

function scanWords(repoctl: Held, rawWords: string[], depth: number): string | undefined {
	if (depth > 8) return "the command nests shells too deeply to check safely";
	const reserved = stripReserved(rawWords);
	if (reserved.length === 0) return undefined;
	const xargs = xargsReason(reserved);
	if (xargs) return xargs;
	const split = envSplitScript(reserved);
	if (split !== undefined) {
		if ("refused" in split) return split.refused;
		return scanScript(repoctl, split.script, depth);
	}
	const words = commandWords(reserved);
	if (words.length === 0) return undefined;
	const opaqueWord = opaqueCommandWord(words);
	if (opaqueWord) return opaqueWord;
	const nested = nestedScript(words);
	if (nested !== undefined) return scanScript(repoctl, nested, depth);
	const shell = uninspectableShell(words);
	if (shell) return shell;
	const reason =
		repoctlCliCommandReason(words) ??
		forgeMergeCommandReason(words) ??
		worktreeRemoveReason(words) ??
		pushReason(repoctl, words);
	if (reason) return reason;
	for (const exec of findExecCommands(words)) {
		const inner = scanWords(repoctl, exec, depth + 1);
		if (inner) return inner;
	}
	return undefined;
}

function syntaxReason(text: string, depth = 0): string | undefined {
	if (depth > 8) return "the command nests shells too deeply to check safely";
	if (shellAnsiQuoting(text)) return "shell ANSI-C quoting cannot be checked and is refused";
	if (shellHeredoc(text)) return "shell heredoc redirection cannot be checked and is refused";
	const expansions = shellBraceExpansions(text);
	if (expansions.length) return `shell brace expansion (${expansions.join(", ")}) cannot be checked and is refused`;
	for (const substitution of shellSubstitutions(text)) {
		const reason = syntaxReason(substitution, depth + 1);
		if (reason) return reason;
	}
	return undefined;
}

function scanShell(repoctl: Held, text: string, depth: number): string | undefined {
	if (depth > 8) return "the command nests shells too deeply to check safely";
	const syntax = syntaxReason(text);
	if (syntax) return syntax;
	const opaque = opaqueCommandReason(text);
	if (opaque) return opaque;
	for (const rawWords of shellCommands(text)) {
		const reason = scanWords(repoctl, rawWords, depth);
		if (reason) return reason;
	}
	return undefined;
}

function blockedRunCommand(repoctl: Held, command: string): string | undefined {
	return stateReference(repoctl, command) ?? repoctlCliReason(command) ?? scanShell(repoctl, command, 0);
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
	const blocked = blockedRunCommand(repoctl, command);
	if (blocked) throw new Error(`refused: propose run cannot queue this command: ${blocked}; nothing was proposed`);
	return runProposalResult(addProposal(repoctl, "run", command), command);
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

function runCommand(command: string, cwd: string, timeout: number): Promise<RunResult> {
	return new Promise((resolveRun) => {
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
		const timer = setTimeout(() => {
			timedOut = true;
			if (child?.pid) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
				}
			} else child?.kill("SIGKILL");
		}, timeout);
		timer.unref();
		try {
			child = spawn("/bin/sh", ["-c", command], {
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
}

const inFlight = new Set<string>();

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
		if (await refuseDrift(session, dialogs, reload, "run", "the run box is refused and nothing was done")) return;
		dropProposal(repoctl, "run", command);
		pi.sendMessage({
			customType: KEY,
			content: "The user declined the proposal to run the command: nothing was done",
			display: true,
		});
		return;
	}
	if (leaseLost(session, repoctl)) {
		dialogs.notify("/repoctl run: refused: this session no longer holds the repoctl lease; nothing was run", "error");
		return;
	}
	if (await refuseDrift(session, dialogs, reload, "run", "the run box is refused and nothing was run")) return;
	if (inFlight.has(cwd)) {
		dialogs.notify(
			"/repoctl run: refused: a proposed command is still running in this checkout; wait for it to finish",
			"error",
		);
		return;
	}
	const timeout = session.runTimeout ?? RUN_TIMEOUT;
	dropProposal(repoctl, "run", command);
	inFlight.add(cwd);
	runCommand(command, cwd, timeout)
		.then((result) => {
			const content = [
				`The user ran the proposed command in ${asciiOnly(cwd)}: \`${asciiOnly(command)}\` — exit code ${result.code}${result.timedOut ? ` (timed out after ${timeout === RUN_TIMEOUT ? "60 seconds" : `${timeout} ms`})` : ""}`,
				...(result.truncated ? ["Output was truncated at 8 KB."] : []),
				"Output:",
				result.output || "(no output)",
			].join("\n");
			pi.sendMessage({ customType: KEY, content, display: true }, ANSWERED);
		})
		.finally(() => {
			inFlight.delete(cwd);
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
		if (await refuseDrift(session, dialogs, reload, "run", "the run box is refused and nothing was run")) return;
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
		await refuseDrift(session, dialogs, reload, next.verb, `the ${next.verb} box is refused and nothing was done`, {
			idle: `open the ${next.verb} box again`,
			busy: `open the ${next.verb} box again`,
		})
	)
		return;
	session.dialogOpen = true;
	try {
		if (next.verb === "answer" && !ensureAnswerGuard(guard, repoctl, dialogs)) return;
		await openTaskBox(session, guard, repoctl, next.verb, [live], false, dialogs, reload, {
			followUp: next.verb !== "answer",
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
