import { randomUUID } from "node:crypto";
import { DIALOG_WORDS } from "./contract.ts";
import { boxLine, matchingMergePr, taskPullRequest } from "./delivery.ts";
import { type Forge, ForgeUnavailable, readBranchRules } from "./forge.ts";
import { commitEvent, look, originMoved, places, stateDir } from "./git.ts";
import { settle } from "./process.ts";
import { carriable, gatedOn, namesTasks, refuseOverBatch, replay, UNCHECKED } from "./store.ts";
import { type ApprovalRequest, FINISHED, GREEN_ACTION, Refusal, type Repoctl, type Runner } from "./types.ts";

const replacedLine = (pending: ApprovalRequest | undefined) =>
	pending
		? `; replaced the pending request: action ${JSON.stringify(pending.action)} on target ${JSON.stringify(pending.target)}`
		: "";

const isGreenAction = (action: unknown) =>
	typeof action === "string" &&
	action
		.toLowerCase()
		.replace(/[\s_-]+/g, " ")
		.trim() === GREEN_ACTION;

export const GIT_VALUE_OPTIONS = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--config-env",
	"--exec-path",
]);

const PUSH_VALUE_OPTIONS = new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"]);

const WRAPPERS = new Set([
	"sudo",
	"env",
	"command",
	"builtin",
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
	sudo: new Set([
		"-a",
		"-C",
		"-D",
		"-g",
		"-h",
		"-p",
		"-r",
		"-t",
		"-T",
		"-u",
		"-U",
		"--auth-type",
		"--chdir",
		"--close-from",
		"--command-timeout",
		"--group",
		"--host",
		"--login-class",
		"--other-user",
		"--prompt",
		"--chroot",
		"--role",
		"--type",
		"--user",
	]),
	env: new Set(["-u", "-S", "-C", "--unset", "--chdir"]),
	doas: new Set(["-u", "-C"]),
	exec: new Set(["-a"]),
	nice: new Set(["-n", "--adjustment"]),
	timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
	xargs: new Set(["-I", "-n", "-P", "-d", "-L", "-s", "-a", "-E", "-R", "-J"]),
	stdbuf: new Set(["-i", "-o", "-e"]),
};

const SHELL_WHITESPACE = /[ \t\n]/;

function withoutLineContinuations(command: string): string {
	const chars = [...command];
	let out = "";
	let quote: string | undefined;
	let ansi = false;
	let wordStart = true;
	let i = 0;
	while (i < chars.length) {
		const char = chars[i]!;
		if (quote === undefined && char === "#" && wordStart) {
			while (i < chars.length && chars[i] !== "\n") {
				out += chars[i]!;
				i++;
			}
			if (i < chars.length) {
				out += chars[i]!;
				i++;
			}
			wordStart = true;
			continue;
		}
		if (ansi) {
			if (char === "\\") {
				if (chars[i + 1] === "\n") {
					i += 2;
					continue;
				}
				out += char;
				if (i + 1 < chars.length) out += chars[i + 1]!;
				i += 2;
				continue;
			}
			out += char;
			if (char === "'") {
				quote = undefined;
				ansi = false;
			}
			i++;
			continue;
		}
		if (char === "\\" && quote !== "'") {
			if (chars[i + 1] === "\n") {
				i += 2;
				continue;
			}
			out += char;
			if (i + 1 < chars.length) out += chars[i + 1]!;
			i += 2;
			wordStart = false;
			continue;
		}
		if (quote) {
			out += char;
			if (char === quote) quote = undefined;
			i++;
			continue;
		}
		if (char === "$" && chars[i + 1] === "'") {
			out += "$'";
			i += 2;
			quote = "'";
			ansi = true;
			wordStart = false;
			continue;
		}
		if (char === '"' || char === "'") {
			out += char;
			i++;
			quote = char;
			wordStart = false;
			continue;
		}
		out += char;
		i++;
		if (SHELL_WHITESPACE.test(char) || /[;&|()<>]/.test(char)) wordStart = true;
		else wordStart = false;
	}
	return out;
}

function parseShellCommands(command: string, opaque: boolean, substitutions: string[] = []): string[][] {
	const commands: string[][] = [[]];
	let word: string | undefined;
	let quote: string | undefined;
	let ansi = false;
	let escaped = false;
	let comment = false;
	const outer: { quote: string | undefined; closer: string; depth: number; start?: number }[] = [];
	const end = () => {
		if (word !== undefined) commands.at(-1)!.push(word);
		word = undefined;
	};
	const split = () => {
		end();
		commands.push([]);
	};
	const chars = [...withoutLineContinuations(command)];
	for (let i = 0; i < chars.length; i++) {
		const char = chars[i]!;
		if (comment) {
			if (char === "\n") {
				comment = false;
				split();
			}
		} else if (ansi) {
			if (char === "\\") {
				const next = chars[i + 1];
				if (next !== undefined) {
					word = (word ?? "") + next;
					i++;
				}
			} else if (char === "'") {
				quote = undefined;
				ansi = false;
			} else {
				word = (word ?? "") + char;
			}
		} else if (escaped) {
			word = (word ?? "") + char;
			escaped = false;
		} else if (char === "\\" && quote !== "'") {
			escaped = true;
		} else if (
			!opaque &&
			((char === "`" && quote === undefined && outer.at(-1)?.closer === "`") ||
				(char === ")" && quote === undefined && outer.at(-1)?.closer === ")" && outer.at(-1)!.depth === 0))
		) {
			const frame = outer.pop()!;
			if (frame.start !== undefined) substitutions.push(chars.slice(frame.start, i).join(""));
			quote = frame.quote;
			split();
		} else if (!opaque && quote !== "'" && (char === "`" || (char === "$" && chars[i + 1] === "("))) {
			if (char === "$") i++;
			outer.push({ quote, closer: char === "$" ? ")" : "`", depth: 0, start: i + 1 });
			quote = undefined;
			split();
		} else if (quote === undefined && char === "$" && chars[i + 1] === "'") {
			i++;
			word ??= "";
			quote = "'";
			ansi = true;
		} else if (quote) {
			if (char === quote) quote = undefined;
			else word = (word ?? "") + char;
		} else if (char === '"' || char === "'") {
			quote = char;
			word ??= "";
		} else if (char === "#" && word === undefined) comment = true;
		else if ((opaque ? /[;&|\n]/ : /[;&|\n()]/).test(char)) {
			const frame = outer.at(-1);
			if (frame?.closer === ")") frame.depth += char === "(" ? 1 : char === ")" ? -1 : 0;
			split();
		} else if (SHELL_WHITESPACE.test(char)) end();
		else word = (word ?? "") + char;
	}
	end();
	return commands;
}

export function shellCommands(command: string, opaque = false): string[][] {
	return parseShellCommands(command, opaque).map((words) =>
		words.filter((w, i) => !/^\d*[<>]/.test(w) && !/^\d*[<>]+$/.test(words[i - 1] ?? "")),
	);
}

export function shellSubstitutions(command: string): string[] {
	const substitutions: string[] = [];
	parseShellCommands(command, false, substitutions);
	return substitutions;
}

export function shellRedirectTargets(command: string): string[] {
	const targets: string[] = [];
	for (const words of parseShellCommands(command, false)) {
		for (let i = 0; i < words.length; i++) {
			const match = /^\d*(?:<<-|<<<|<<|>>|<>|>\||<|>)(.*)$/.exec(words[i]!);
			if (!match) continue;
			const rest = match[1]!;
			if (rest) {
				targets.push(rest);
				continue;
			}
			const next = words[i + 1];
			if (next !== undefined) {
				targets.push(next);
				i++;
			}
		}
	}
	return targets;
}

export function shellAnsiQuoting(command: string): boolean {
	const chars = [...withoutLineContinuations(command)];
	let wordStart = true;
	let i = 0;
	while (i < chars.length) {
		const char = chars[i]!;
		if (char === "\\") {
			wordStart = false;
			i += 2;
			continue;
		}
		if (char === "'" || char === '"') {
			const quote = char;
			wordStart = false;
			i++;
			while (i < chars.length && chars[i] !== quote) {
				if (quote === '"' && chars[i] === "\\") i++;
				i++;
			}
			i++;
			continue;
		}
		if (char === "#" && wordStart) {
			while (i < chars.length && chars[i] !== "\n") i++;
			wordStart = true;
			continue;
		}
		if (char === "$" && chars[i + 1] === "'") return true;
		if (SHELL_WHITESPACE.test(char) || /[;&|()<>]/.test(char)) wordStart = true;
		else wordStart = false;
		i++;
	}
	return false;
}

export function shellHeredoc(command: string): boolean {
	const chars = [...withoutLineContinuations(command)];
	let wordStart = true;
	let i = 0;
	while (i < chars.length) {
		const char = chars[i]!;
		if (char === "\\") {
			wordStart = false;
			i += 2;
			continue;
		}
		if (char === "'" || char === '"') {
			const quote = char;
			wordStart = false;
			i++;
			while (i < chars.length && chars[i] !== quote) {
				if (quote === '"' && chars[i] === "\\") i++;
				i++;
			}
			i++;
			continue;
		}
		if (char === "#" && wordStart) {
			while (i < chars.length && chars[i] !== "\n") i++;
			wordStart = true;
			continue;
		}
		if (char === "<" && chars[i + 1] === "<") {
			let j = i + 2;
			while (chars[j] === "<") j++;
			if (j - i !== 3) return true;
			i = j;
			wordStart = false;
			continue;
		}
		if (SHELL_WHITESPACE.test(char) || /[;&|()<>]/.test(char)) wordStart = true;
		else wordStart = false;
		i++;
	}
	return false;
}

export function shellBraceExpansions(command: string): string[] {
	const found: string[] = [];
	const chars = [...withoutLineContinuations(command)];
	let wordStart = true;
	let i = 0;
	while (i < chars.length) {
		const char = chars[i]!;
		if (char === "\\") {
			wordStart = false;
			i += 2;
			continue;
		}
		if (char === "'" || char === '"') {
			const quote = char;
			wordStart = false;
			i++;
			while (i < chars.length && chars[i] !== quote) {
				if (quote === '"' && chars[i] === "\\") i++;
				i++;
			}
			i++;
			continue;
		}
		if (char === "#" && wordStart) {
			while (i < chars.length && chars[i] !== "\n") i++;
			wordStart = true;
			continue;
		}
		const parameterExpansion = char === "{" && chars[i - 1] === "$" && chars[i - 2] !== "\\";
		if (char !== "{" || parameterExpansion) {
			if (SHELL_WHITESPACE.test(char) || /[;&|()<>]/.test(char)) wordStart = true;
			else wordStart = false;
			i++;
			continue;
		}
		let depth = 1;
		let innerQuote: string | undefined;
		let escaped = false;
		let comma = false;
		let range = false;
		let j = i + 1;
		for (; j < chars.length; j++) {
			const inner = chars[j]!;
			if (escaped) {
				escaped = false;
				continue;
			}
			if (inner === "\\" && innerQuote !== "'") {
				escaped = true;
				continue;
			}
			if (innerQuote) {
				if (inner === innerQuote) innerQuote = undefined;
				continue;
			}
			if (inner === "'" || inner === '"') {
				innerQuote = inner;
				continue;
			}
			if (SHELL_WHITESPACE.test(inner)) {
				depth = 0;
				break;
			}
			if (inner === "{") depth++;
			else if (inner === "}") {
				depth--;
				if (depth === 0) break;
			} else if (inner === ",") comma = true;
			else if (inner === "." && chars[j + 1] === ".") range = true;
		}
		if (depth !== 0 || (!comma && !range)) {
			wordStart = false;
			i++;
			continue;
		}
		found.push(chars.slice(i, j + 1).join(""));
		wordStart = false;
		i = j + 1;
	}
	return found;
}

export function stripCommandPrefixes(words: string[], stopBefore?: string): string[] {
	let at = 0;
	while (at < words.length) {
		const word = words[at];
		if (/^[A-Za-z_]\w*=/.test(word)) {
			at++;
			continue;
		}
		const name = word.slice(word.lastIndexOf("/") + 1);
		if (name === stopBefore || !WRAPPERS.has(name)) break;
		at++;
		const values = WRAPPER_VALUE_OPTIONS[name];
		while (at < words.length) {
			const option = words[at];
			if (option === "--") {
				at++;
				break;
			}
			if (!option.startsWith("-") || option === "-") break;
			at++;
			if (values?.has(option)) at++;
		}
		if (name === "timeout" && at < words.length && !words[at].startsWith("-")) at++;
		if (name === "env") while (at < words.length && /^[A-Za-z_]\w*=/.test(words[at])) at++;
	}
	return words.slice(at);
}

export function gitSubcommand(words: string[]): { sub: string; args: string[] } | undefined {
	if (!(words[0] === "git" || words[0]?.endsWith("/git"))) return undefined;
	let i = 1;
	while (i < words.length) {
		const word = words[i];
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

export interface PushCommand {
	all: boolean;
	targets: string[];
}

export function pushCommandTargets(words: string[], current: string | undefined): PushCommand | undefined {
	const git = gitSubcommand(stripCommandPrefixes(words));
	if (!git || git.sub !== "push") return undefined;
	const rest = git.args;
	const all = rest.some((word) => word === "--all" || word === "--mirror" || word === "--branches");
	const positional = rest.filter((word, i) => !word.startsWith("-") && !PUSH_VALUE_OPTIONS.has(rest[i - 1]));
	const refspecs = rest.some((word) => word === "--repo" || word.startsWith("--repo="))
		? positional
		: positional.slice(1);
	if (!refspecs.length) return { all, targets: current ? [current] : [] };
	return {
		all,
		targets: refspecs.map((refspec) => {
			const target = (refspec.split(":").pop() ?? "").replace(/^\+/, "").replace(/^refs\/heads\//, "");
			return target === "HEAD" ? (current ?? "") : target;
		}),
	};
}

function pushTargets(command: string, current: string | undefined): string[] {
	return shellCommands(command).flatMap((words) => pushCommandTargets(words, current)?.targets ?? []);
}

function pushWarnings(forge: Forge, repo: string, command: string, current: string | undefined): string[] {
	const warnings: string[] = [];
	for (const branch of new Set(pushTargets(command, current).filter(Boolean))) {
		const rules = readBranchRules(forge, repo, branch);
		if (rules instanceof ForgeUnavailable)
			warnings.push(
				`the forge's rules for branch ${branch} could not be read (${rules.message}): whether a direct push to it is allowed is not known`,
			);
		else if (rules?.prOnly)
			throw new Refusal(
				`branch ${branch} requires a PR, so a direct push to it is refused before the user is asked; the route is the pr landing`,
			);
	}
	return warnings;
}

export interface CommandRequestInput {
	action: string;
	target: string;
	reason: string;
	command?: string;
}

export function validateCommandRequest(task: string, input: CommandRequestInput): CommandRequestInput {
	for (const part of ["action", "target", "reason"] as const) carriable(input[part], `the request's ${part}`);
	if (isGreenAction(input.action))
		throw new Refusal(`a merge-when-green request for task ${task} is the script's, filed with --merge-when-green`);
	const command = input.command?.trim();
	if (input.command !== undefined && !command) throw new Refusal("the request's command cannot be empty");
	if (command !== undefined) carriable(command, "the request's command");
	return { action: input.action, target: input.target, reason: input.reason, command };
}

export function requestMerge(runner: Runner, cwd: string, by: Repoctl, id: string, reason: string): string {
	carriable(reason, "the request's reason");
	const dir = stateDir(runner, cwd);
	settle(dir, runner, by);
	let replaced: ApprovalRequest | undefined;
	commitEvent(dir, runner, by, (tasks) => {
		const task = tasks.get(id);
		if (task?.state !== "GATED" || !task.gated || !task.pr) throw new Refusal(`task ${id} is not gated`);
		if (task.mergeIntent) throw new Refusal(`task ${id} has a pending merge intent; see status`);
		refuseOverBatch(tasks, id);
		replaced = task.request;
		const { pr, head, review, mergeFacts } = task.gated;
		if (!mergeFacts) throw new Refusal(`task ${id} was gated without merge box evidence; round and gate again`);
		return {
			type: "approval-request",
			task: id,
			id: randomUUID(),
			action: "merge",
			target: `PR #${pr}`,
			reason: boxLine(reason.trim()),
			merge: { pr, head, base: task.pr.base, review: boxLine(review), facts: mergeFacts },
		};
	});
	return `task ${id}: merge request filed; no approval was recorded${replacedLine(replaced)}`;
}

export function requestGreen(runner: Runner, cwd: string, by: Repoctl, list: string, rawWords: string): string {
	carriable(rawWords, "the user's words");
	const words = rawWords.trim();
	if (!words) throw new Refusal("the user's words cannot be empty");
	const ids = list.split(",").map((id) => id.trim());
	if (ids.some((id) => !id)) throw new Refusal(`the request names an empty task in ${JSON.stringify(list)}`);
	const twice = ids.find((id, i) => ids.indexOf(id) !== i);
	if (twice !== undefined) throw new Refusal(`the request names task ${twice} twice`);
	const dir = stateDir(runner, cwd);
	settle(dir, runner, by);
	commitEvent(dir, runner, by, (tasks) => {
		const named = ids.map((id) => {
			const task = tasks.get(id);
			if (!task) throw new Refusal(`there is no task ${id}; add it first`);
			if (!task.pr)
				throw new Refusal(`task ${id} has landing ${task.landing}: merge when green is only for pr tasks`);
			if (FINISHED.includes(task.state)) throw new Refusal(`task ${id} is ${task.state}`);
			if (task.held)
				throw new Refusal(
					`task ${id} is held (${JSON.stringify(task.held.reason)}): merge when green never lifts a hold; only the user's approval of the gated commit (request ${id} --merge) merges it`,
				);
			refuseOverBatch(tasks, id);
			if (task.request)
				throw new Refusal(
					`task ${id} has a pending request: action ${JSON.stringify(task.request.action)} on target ${JSON.stringify(task.request.target)}; the user answers it in the box first`,
				);
			return { id, base: task.pr.base, head: task.pr.head };
		});
		return {
			type: "approval-request",
			task: ids[0],
			id: randomUUID(),
			action: GREEN_ACTION,
			target: namesTasks(ids),
			reason: words,
			green: { tasks: named, words },
		};
	});
	return `${namesTasks(ids)}: merge-when-green request filed; no approval was recorded`;
}

export function holdGreen(runner: Runner, cwd: string, by: Repoctl, id: string, rawReason: string): string {
	carriable(rawReason, "the hold's reason");
	const reason = rawReason.trim();
	if (!reason) throw new Refusal("the hold's reason cannot be empty");
	const dir = stateDir(runner, cwd);
	settle(dir, runner, by);
	commitEvent(dir, runner, by, (tasks) => {
		const task = tasks.get(id);
		if (!task) throw new Refusal(`there is no task ${id}; add it first`);
		if (!task.pr) throw new Refusal(`task ${id} has landing ${task.landing}: hold is only for pr tasks`);
		if (FINISHED.includes(task.state)) throw new Refusal(`task ${id} is ${task.state}`);
		if (task.mergeIntent)
			throw new Refusal(`task ${id} has a pending merge intent; see status, and hold it after merge settles it`);
		if (task.held && !task.mergeApproval)
			throw new Refusal(`task ${id} is held already; only the user's approval of the gated commit merges it`);
		return { type: "merge-when-green-voided", task: id, why: "hold", reason, held: true };
	});
	return `task ${id}: held; merge refuses unless the user approves the gated commit in the box`;
}

export function requestApproval(
	runner: Runner,
	cwd: string,
	forge: Forge,
	by: Repoctl,
	task: string,
	input: CommandRequestInput,
): string {
	const { action, target, reason, command } = validateCommandRequest(task, input);
	const { repo, dir } = places(runner, cwd);
	settle(dir, runner, by);
	const known = replay(dir).tasks.get(task);
	if (!known) throw new Refusal(`there is no task ${task}; add it first`);
	const branch = known.branch;
	const forgeWarnings = command === undefined || known.noAdapter ? [] : pushWarnings(forge, repo, command, branch);
	let replaced: ApprovalRequest | undefined;
	commitEvent(dir, runner, by, (tasks, lease) => {
		refuseOverBatch(tasks, task);
		replaced = tasks.get(task)?.request;
		const base = {
			type: "approval-request" as const,
			task,
			id: randomUUID(),
			action: action.trim(),
			target: target.trim(),
			reason: reason.trim(),
		};
		if (command === undefined) return { ...base, unchecked: UNCHECKED };
		if (tasks.get(task)?.branch !== branch)
			throw new Refusal(`task ${task} changed branch while its request was checked; file it again`);
		const risk = lease?.guarded ? runner.classifyCommand?.(command, branch ?? "") : undefined;
		const warnings = [
			...(risk
				? [
						`guard would block this command in the task's next run (${risk}): that run needs guard off in the repoctl's session (/guard off)`,
					]
				: []),
			...forgeWarnings,
		];
		return { ...base, command, ...(warnings.length && { warnings }) };
	});
	return `task ${task}: request filed; no approval was recorded${replacedLine(replaced)}`;
}

export function resolveApprovalRequest(
	runner: Runner,
	cwd: string,
	forge: Forge,
	by: Repoctl,
	input: { task: string; id: string; choice: string; words?: string },
): string {
	const { task, id } = input;
	if (input.choice !== "approve" && input.choice !== "deny") throw new Refusal("the choice is approve or deny");
	const choice = input.choice;
	const note = input.words?.trim();
	if (note !== undefined) carriable(note, "the approval's words");
	if (choice === "approve" && note === "") throw new Refusal("an approval note cannot be empty");
	const { repo, dir } = places(runner, cwd);
	const initial = replay(dir).tasks.get(task);
	const merging = initial?.request?.id === id ? initial.request.merge : undefined;
	const remote =
		merging && choice === "approve"
			? taskPullRequest(forge, repo, initial!.pr!.head, { pinned: merging.pr, attempts: false })
			: undefined;
	let moved = false;
	commitEvent(dir, runner, by, (tasks) => {
		const current = tasks.get(task);
		const pending = current?.request;
		if (!pending || pending.id !== id) throw new Refusal(`request ${id} is no longer pending for task ${task}`);
		if (pending.merge && choice === "approve") {
			if (current?.mergeIntent) throw new Refusal(`task ${task} has a pending merge intent; see status`);
			if (current?.updateIntent) throw new Refusal(`task ${task} has a pending update intent; see status`);
			if (!current || !gatedOn(current, pending.merge))
				throw new Refusal(`task ${task} is no longer gated on the requested commit`);
			if (originMoved(current, runner, repo))
				throw new Refusal(`origin changed since gate for task ${task}; nothing was approved`);
			const found = look(runner, current.checkout!);
			if (
				(typeof found !== "string" && found.at.commit !== pending.merge.head) ||
				(remote && !matchingMergePr(current, remote.pr))
			) {
				moved = true;
				return { type: "head-moved", task };
			}
			if (typeof found === "string" || found.at.branch !== current.pr!.head || remote?.pr.state !== "OPEN")
				throw new Refusal(`cannot verify the open PR and checkout for task ${task}; nothing was approved`);
		}
		return {
			type: "request-resolved",
			task,
			id: pending.id,
			choice,
			action: pending.action,
			target: pending.target,
			words: note ?? (choice === "deny" ? "" : (pending.green?.words ?? DIALOG_WORDS)),
		};
	});
	if (moved) throw new Refusal(`task ${task} no longer matches the gated commit; nothing was approved`);
	return `task ${task}: request ${choice === "approve" ? "approved" : "denied"}`;
}

export function approveAction(
	runner: Runner,
	cwd: string,
	by: Repoctl,
	id: string,
	input: { action: string; target: string; words: string },
): string {
	const [action, target, words] = (["action", "target", "words"] as const).map((part) => {
		carriable(input[part], `the approval's ${part}`);
		return input[part].trim();
	});
	if (isGreenAction(action))
		throw new Refusal(`merge when green is approved only in the user's approval box, for task ${id}`);
	const dir = stateDir(runner, cwd);
	settle(dir, runner, by);
	commitEvent(dir, runner, by, () => ({ type: "approval", task: id, action, target, words }));
	return `task ${id}: the user approved action ${JSON.stringify(action)} on target ${JSON.stringify(target)}; the contract of the task's next run holds it`;
}
