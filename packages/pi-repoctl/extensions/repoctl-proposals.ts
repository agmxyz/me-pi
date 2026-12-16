import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { type InspectTask, systemRunner } from "../cli.ts";
import { type Forge, ForgeUnavailable, forgeMergeCommandReason, readBranchRules, tryForge } from "../forge.ts";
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

const WRAPPERS = new Set([
	"sudo",
	"env",
	"command",
	"exec",
	"time",
	"nohup",
	"nice",
	"xargs",
	"doas",
	"setsid",
	"timeout",
	"stdbuf",
]);

const WRAPPER_VALUE_OPTIONS: Record<string, ReadonlySet<string>> = {
	sudo: new Set(["-u", "-g", "-C", "-p", "-r", "-t", "-U", "-h"]),
	env: new Set(["-u", "-S", "-C", "--unset", "--chdir"]),
	nice: new Set(["-n", "--adjustment"]),
	timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
	xargs: new Set(["-I", "-n", "-P", "-d", "-L", "-s", "-a", "-E", "-R", "-J"]),
	stdbuf: new Set(["-i", "-o", "-e"]),
};

const GIT_VALUE_OPTIONS = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--config-env",
	"--exec-path",
]);

const PUSH_VALUE_OPTIONS = new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"]);

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

function shellCommands(command: string): string[][] {
	const commands: string[][] = [[]];
	let word: string | undefined;
	let quote: string | undefined;
	let escaped = false;
	let comment = false;
	const outer: { quote: string | undefined; closer: string; depth: number }[] = [];
	const end = () => {
		if (word !== undefined) commands.at(-1)!.push(word);
		word = undefined;
	};
	const split = () => {
		end();
		commands.push([]);
	};
	const chars = [...command];
	for (let i = 0; i < chars.length; i++) {
		const char = chars[i]!;
		if (comment) {
			if (char === "\n") {
				comment = false;
				split();
			}
		} else if (escaped) {
			word = (word ?? "") + char;
			escaped = false;
		} else if (char === "\\" && quote !== "'") escaped = true;
		else if (
			(char === "`" && quote === undefined && outer.at(-1)?.closer === "`") ||
			(char === ")" && quote === undefined && outer.at(-1)?.closer === ")" && outer.at(-1)!.depth === 0)
		) {
			quote = outer.pop()!.quote;
			split();
		} else if (quote !== "'" && (char === "`" || (char === "$" && chars[i + 1] === "("))) {
			if (char === "$") i++;
			outer.push({ quote, closer: char === "$" ? ")" : "`", depth: 0 });
			quote = undefined;
			split();
		} else if (quote) {
			if (char === quote) quote = undefined;
			else word = (word ?? "") + char;
		} else if (char === '"' || char === "'") {
			quote = char;
			word ??= "";
		} else if (char === "#" && word === undefined) comment = true;
		else if (/[;&|\n()]/.test(char)) {
			const frame = outer.at(-1);
			if (frame?.closer === ")") frame.depth += char === "(" ? 1 : char === ")" ? -1 : 0;
			split();
		} else if (/\s/.test(char)) end();
		else word = (word ?? "") + char;
	}
	end();
	return commands.filter((words) => words.length > 0);
}

function withoutRedirects(words: string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < words.length; i++) {
		const word = words[i]!;
		if (/^(?:\d*|&)[<>]/.test(word)) {
			if (/^(?:\d*|&)[<>]+$/.test(word)) i++;
			continue;
		}
		out.push(word);
	}
	return out;
}

function stripPrefixes(words: string[]): string[] {
	let at = 0;
	while (at < words.length) {
		const word = words[at]!;
		if (/^[A-Za-z_]\w*=/.test(word)) {
			at++;
			continue;
		}
		const name = basename(word);
		if (!WRAPPERS.has(name)) break;
		at++;
		const values = WRAPPER_VALUE_OPTIONS[name];
		while (at < words.length) {
			const option = words[at]!;
			if (option === "--") {
				at++;
				break;
			}
			if (!option.startsWith("-") || option === "-") break;
			at++;
			if (values?.has(option)) at++;
		}
		if (name === "timeout" && at < words.length && !words[at]!.startsWith("-")) at++;
		if (name === "env") while (at < words.length && /^[A-Za-z_]\w*=/.test(words[at]!)) at++;
	}
	return words.slice(at);
}

function nestedScript(words: string[]): string | undefined {
	const name = basename(words[0] ?? "");
	if (SHELLS.has(name)) {
		for (let i = 1; i < words.length; i++) {
			const word = words[i]!;
			if (word === "--") return undefined;
			if (word === "-c" || (/^-[A-Za-z]*c[A-Za-z]*$/.test(word) && !word.startsWith("--")))
				return words.slice(i + 1).join(" ") || undefined;
			if (!word.startsWith("-")) return undefined;
			if (["-o", "-O", "--rcfile", "--init-file"].includes(word)) i++;
		}
		return undefined;
	}
	if (name === "eval") return words.slice(1).join(" ") || undefined;
	return undefined;
}

function gitCommand(words: string[]): { sub: string; args: string[] } | undefined {
	if (basename(words[0] ?? "") !== "git") return undefined;
	let i = 1;
	while (i < words.length) {
		const word = words[i]!;
		if (word === "--") {
			i++;
			break;
		}
		if (!word.startsWith("-")) break;
		i++;
		if (GIT_VALUE_OPTIONS.has(word)) i++;
	}
	const sub = words[i];
	return sub ? { sub, args: words.slice(i + 1) } : undefined;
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
		if (!(rules instanceof ForgeUnavailable) && rules?.prOnly)
			return `a direct git push to PR-only branch ${branch} is refused`;
	}
	return undefined;
}

function pushReason(repoctl: Held, words: string[]): string | undefined {
	const git = gitCommand(words);
	if (!git || git.sub !== "push") return undefined;
	let all = false;
	const positionals: string[] = [];
	for (let i = 0; i < git.args.length; i++) {
		const word = git.args[i]!;
		if (word === "--all" || word === "--mirror" || word === "--branches") all = true;
		if (word.startsWith("-")) {
			if (PUSH_VALUE_OPTIONS.has(word)) i++;
			continue;
		}
		positionals.push(word);
	}
	if (all) return "a direct git push of every branch is refused";
	const hasRepo = git.args.some((word) => word === "--repo" || word.startsWith("--repo="));
	const refspecs = hasRepo ? positionals : positionals.slice(1);
	const targets: string[] = [];
	let current = refspecs.length === 0;
	for (const refspec of refspecs) {
		const colon = refspec.indexOf(":");
		const rawTarget = colon >= 0 ? refspec.slice(colon + 1) : refspec;
		const target = rawTarget.replace(/^\+/, "").replace(/^refs\/heads\//, "");
		if (!target || target === "HEAD" || target === "@") current = true;
		else if (target.includes("*")) return "a direct git push with a wildcard refspec is refused";
		else targets.push(target);
	}
	if (current) {
		const branch = currentBranch(repoctl);
		if (!branch) return "a direct git push of the current branch is refused because its branch cannot be read";
		targets.push(branch);
	}
	if (targets.length === 0) return undefined;
	return protectedPush(repoctl, [...new Set(targets)]);
}

function stateReference(repoctl: Held, text: string): string | undefined {
	if (text.toLowerCase().includes("events.jsonl")) return "it references events.jsonl";
	const stateDir = resolve(repoctl.places.stateDir);
	let real: string | undefined;
	try {
		real = realpathSync(stateDir);
	} catch {
		real = undefined;
	}
	if (/(?:^|[^A-Za-z0-9_])(?:REPOCTL_STATE_DIR|XDG_STATE_HOME)(?:[^A-Za-z0-9_]|$)/.test(text))
		return "it references the repoctl state directory";
	if (text.includes(stateDir) || text.includes(repoctl.places.stateDir) || (real && text.includes(real)))
		return "it references the repoctl state directory";
	if (/(?:^|[/\s"'=])\.repoctl(?:$|[/\s"'])/.test(text)) return "it references the repoctl state directory";
	for (const raw of shellCommands(text).flat()) {
		const word = raw.replace(/^[A-Za-z_]\w*=/, "");
		for (const part of word.split("=")) {
			const candidate = part.replace(/^[<>]+/, "");
			if (!candidate || candidate.startsWith("-")) continue;
			const path = resolve(repoctl.places.repo, candidate);
			if (
				path === stateDir ||
				path.startsWith(`${stateDir}${sep}`) ||
				(real && (path === real || path.startsWith(`${real}${sep}`)))
			)
				return "it references the repoctl state directory";
		}
	}
	return undefined;
}

function repoctlCliReason(text: string): string | undefined {
	if (text.includes("repoctl-cli.mjs") || text.includes("REPOCTL_CLI") || text.includes("pi-repoctl/cli.ts"))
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
	const git = gitCommand(words);
	if (git?.sub !== "worktree") return undefined;
	return firstPositional(git.args) === "remove" ? "git worktree remove is refused" : undefined;
}

function scanShell(repoctl: Held, text: string, depth: number): string | undefined {
	if (depth > 8) return undefined;
	for (const rawWords of shellCommands(text)) {
		const words = stripPrefixes(withoutRedirects(rawWords));
		if (words.length === 0) continue;
		const nested = nestedScript(words);
		if (nested !== undefined) {
			const state = stateReference(repoctl, nested);
			if (state) return state;
			const cli = repoctlCliReason(nested);
			if (cli) return cli;
			const inner = scanShell(repoctl, nested, depth + 1);
			if (inner) return inner;
			continue;
		}
		const reason =
			repoctlCliCommandReason(words) ??
			forgeMergeCommandReason(words) ??
			worktreeRemoveReason(words) ??
			pushReason(repoctl, words);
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

function runCommand(command: string, cwd: string): Promise<RunResult> {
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
		}, RUN_TIMEOUT);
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
	dropProposal(repoctl, "run", command);
	inFlight.add(cwd);
	runCommand(command, cwd)
		.then((result) => {
			const content = [
				`The user ran the proposed command in ${asciiOnly(cwd)}: \`${asciiOnly(command)}\` — exit code ${result.code}${result.timedOut ? " (timed out after 60 seconds)" : ""}`,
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
