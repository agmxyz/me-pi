import { spawnSync } from "node:child_process";
import { lstatSync, readlinkSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const ENV_RUN = "ME_PI_RUN";
export const ENV_JOB_ID = "ME_PI_DELEGATE_JOB_ID";
export const ENV_ATTEMPT = "ME_PI_DELEGATE_ATTEMPT";
export const ENV_UNATTENDED = "ME_PI_UNATTENDED";
export const ENV_GUARD = "ME_PI_GUARD";
export const GUARD_ON = "on";

const isWorkerProcess = (env: NodeJS.ProcessEnv = process.env) => env[ENV_RUN] === "1";

const isUnattended = (env: NodeJS.ProcessEnv = process.env) => env[ENV_UNATTENDED] === "1";

const guardStartsOn = (env: NodeJS.ProcessEnv = process.env) => isWorkerProcess(env) || env[ENV_GUARD] === GUARD_ON;

function workerIdentity(env: NodeJS.ProcessEnv = process.env): { jobId: string; attempt: number } | undefined {
	const jobId = env[ENV_JOB_ID];
	const attempt = Number(env[ENV_ATTEMPT]);
	return jobId && Number.isSafeInteger(attempt) && attempt > 0 ? { jobId, attempt } : undefined;
}

export const GUARD_STOP_EVENT = "me-pi:guard-stop";

export interface GuardState {
	enabled: boolean;
}

export const GUARD_STATE_EVENT = "me-pi:guard-state";

export const GUARD_QUERY_EVENT = "me-pi:guard-query";
export type GuardQuery = (state: GuardState) => void;

export const GUARD_CLASSIFY_EVENT = "me-pi:guard-classify";
export interface GuardClassifyQuery {
	command: string;
	branch: string;
	reply: (reason: string | undefined) => void;
}

export interface GuardStopEvent {
	owner: "guard";
	jobId: string;
	attempt: number;
	toolCallId: string;
	cause: "guard-denial";
	resource: "guard";
	effect: "denied";
}

const SHELL_OPTION = String.raw`(?:--(?:[\w-]+(?:=\S*)?)?|-\w+)`;
const AT_COMMAND = String.raw`(?:^|[;&|(){\x60\n]|\$\(\s*|\b(?:then|do|else)\s+|\b(?:rtk(?:\s+proxy)?|env|command|sudo|xargs|nohup|time|exec)(?:\s+-\S+)*\s+|\beval\s+["']?|\s-exec(?:dir)?\s+|\b(?:ba|z|da|k)?sh\s+(?:${SHELL_OPTION}\s+)*-\w*c\w*\s+["']?)\s*(?:[A-Za-z_]\w*\+?=(?:"[^"]*"|'[^']*'|\S*)\s+)*(?:[\w.~-]*\/)*`;
const GIT_GLOBALS = String.raw`(?:\s+(?:-[Cc]\s+(?:[^\s"']|"[^"]*"|'[^']*')+|--(?:git-dir|work-tree|namespace|super-prefix|exec-path)(?:=\S*|\s+(?:"[^"]*"|'[^']*'|\S+))|--?[\w-]+(?:=\S*)?))*`;
const ARGS = String.raw`(?:[<>]&|&>|>\||[^;&|\n])*`;

const GIT_COMMAND = new RegExp(`(?=${AT_COMMAND}git(${GIT_GLOBALS})\\s+([\\w-]+)(${ARGS}))`, "g");
const RM_COMMAND = new RegExp(`(?=${AT_COMMAND}rm(?![\\w-])(${ARGS}))`, "g");
const MESSAGE_ARG = /(\s(?:-[A-Za-z]*m\s*|--message(?:=|\s+)))("(?:[^"\\]|\\.)*"|'[^']*')/g;
const CD = new RegExp(`${AT_COMMAND}(?:cd|pushd)(?![\\w-])`);
const TEMP_ENTRY = String.raw`[^/*?\s]+(?:/\S*)?$`;
const DISPOSABLE = new RegExp(
	String.raw`^(?:(?:\./)?(?:node_modules|dist|build|out|target|coverage|\.cache|\.next|\.turbo|tmp)(?:/|$)|(?:/private)?/tmp/${TEMP_ENTRY}|/var/folders/[^/*?\s]+/[^/*?\s]+/[^/*?\s]+/${TEMP_ENTRY}|\$\{TMPDIR:\?\}/${TEMP_ENTRY})`,
);
const RELATIVE = /^(?:\.\/)?[A-Za-z0-9_][\w.-]*(?:\/[A-Za-z0-9_][\w.-]*)*\/?$/;
const CHANGES_DIR = /(?<![\w-])(?:cd|pushd|popd|xargs|ssh|tmux|screen|chroot)(?![\w-])|chdir|execdir|\s-C\b/;
const TMPDIR_REF = `\${TMPDIR:?}`;
const NOT_PLAIN = /[^\w\s/.,:@%+&|;>"-]/;
const REBINDS_ENV =
	/TMP|DIR|(?<![\w-])(?:env|sudo|doas|su|runuser|pkexec|export|unset|set|source|declare|local|typeset|readonly|read|readarray|mapfile|printf|getopts|eval|let|builtin|enable|exec|select|trap|alias|fc|history)(?![\w-])|(?:^|[\s;&|(])\.(?![\w./-])/;

function tmpdirMayChange(command: string): boolean {
	const rest = command.replaceAll(TMPDIR_REF, "");
	return NOT_PLAIN.test(rest) || REBINDS_ENV.test(rest.replace(/["']/g, ""));
}

const PUSH_VALUE_OPTIONS = new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"]);
export const PROTECTED_BRANCHES: ReadonlySet<string> = new Set(["main", "master"]);

function gitReadings(args: string): string[][] {
	const raw = args.split(/\s+/).filter(Boolean);
	const cut = raw.flatMap((w, i) => {
		if (REDIRECT.test(w) || (i > 0 && REDIRECT_OPERATOR.test(raw[i - 1]))) return [];
		const at = w.search(/[<>&|]/);
		return at > 0 ? [w.slice(0, at)] : [w];
	});
	const readings = [wordsOf(cut.join(" "))];
	if (/["'\\]/.test(args) && raw.some((w) => /[<>&|]/.test(w))) readings.push(wordsOf(args));
	return readings;
}

function wordsOf(args: string): string[] {
	return args
		.split(/\s+/)
		.map((w) => w.replace(/["'()\x60]/g, ""))
		.filter(Boolean);
}

function hasShort(words: string[], letter: string, long?: string): boolean {
	return words.some((w) => (long !== undefined && w === long) || new RegExp(`^-[A-Za-z]*${letter}[A-Za-z]*$`).test(w));
}

function forced(words: string[]): boolean {
	return hasShort(words, "f") || hasLong(words, "--force");
}

function pushRisk(words: string[], currentBranch: () => string | undefined, elsewhere: boolean): string | undefined {
	if (hasShort(words, "f", "--force") || words.some((w) => w.startsWith("--force-") || /^\+/.test(w)))
		return "force push";
	if (words.includes("--all") || hasLong(words, "--mirror")) return "push to main/master";
	const positional = words.filter((w, i) => !w.startsWith("-") && !PUSH_VALUE_OPTIONS.has(words[i - 1]));
	const hasRepo = words.some((w, i) => w.startsWith("--repo=") || (w === "--repo" && i < words.length - 1));
	const refspecs = hasRepo ? positional : positional.slice(1);
	const targets = refspecs.length
		? refspecs.map((r) => {
				const target = r.split(":").pop() ?? "";
				return target === "@" ? "HEAD" : target;
			})
		: ["HEAD"];
	if (elsewhere && targets.includes("HEAD")) return "push after changing directory or branch (target unknown)";
	const protectedTarget = targets.some((target) => {
		const branch = target === "HEAD" ? currentBranch() : target.replace(/^(?:refs\/)?heads\//, "");
		return branch !== undefined && PROTECTED_BRANCHES.has(branch);
	});
	return protectedTarget ? "push to main/master" : undefined;
}

const EDITOR_OVERRIDE = /(?<![\w-])(?:GIT_SEQUENCE_EDITOR|GIT_EDITOR|VISUAL|EDITOR)\+?=|(?:core|sequence)\.editor/i;
const COMMAND_FILTER = /^--(?:(?:tree|index|msg|env|commit|parent|tag-name)-filter|setup)(?:=|$)/;
const REBASE_EXEC = /^(?:--ex(?:ec?)?(?:=|$)|-[A-Za-z]*x)/;
const REBASE_RESUME = ["--abort", "--continue", "--skip", "--quit"];
const EXEC_ENV =
	/(?<![\w-])(GIT_SSH(?:_COMMAND)?|(?:GIT|SSH)_ASKPASS|GIT_EXTERNAL_DIFF|GIT_PROXY_COMMAND|GIT_EXEC_PATH|GIT_TEMPLATE_DIR|LESS(?:OPEN|CLOSE)|GIT_CONFIG(?:_COUNT|_(?:KEY|VALUE)_\d+|_PARAMETERS|_GLOBAL|_SYSTEM)?)\+?=/;
const EDITOR_ENV = /(?<![\w.-])(?:GIT_SEQUENCE_EDITOR|GIT_EDITOR|VISUAL|EDITOR)\+?=/;
const PAGER_ENV = /(?<![\w-])((?:GIT_)?PAGER)(?:\+=|=(?!(?:cat|'cat'|"cat"|''|"")?(?:[\s;&|)\x60]|$)))/;
const CONFIG_ENV = /(?<![\w-])--config-env(?![\w-])/;
const SAFE_CONFIG_KEYS = [
	"user.*",
	"color.*",
	"advice.*",
	"init.defaultBranch",
	"core.quotePath",
	"core.autocrlf",
	"commit.gpgSign",
	"tag.gpgSign",
	"protocol.version",
	"push.default",
	"push.autoSetupRemote",
	"pull.rebase",
	"pull.ff",
	"safe.directory",
];
const SAFE_CONFIG_KEY = new RegExp(
	`^(?:${SAFE_CONFIG_KEYS.map((k) => k.replaceAll(".", "\\.").replaceAll("*", "[^.]+")).join("|")})$`,
	"i",
);
const PAGER_KEY = /^(?:core\.pager|pager\.[^.]+)$/i;
const CONFIG_OPTION = /(?:^|\s)-c\s+((?:[^\s"']|"[^"]*"|'[^']*')+)/g;
const CLONE_CONFIG_OPTION =
	/(?:^|\s)(?:-[abd-zA-Z]*c\s*|--c(?:o(?:n(?:f(?:i(?:g)?)?)?)?)?(?:=|\s+))((?:[^\s"']|"[^"]*"|'[^']*')+)/g;
const EXEC_PATH = /(?:^|\s)--exec-path(?:=|\s+[^\s;&|])/;
const CONFIG_VALUE_OPTIONS = new Set(["-f", "--file", "--blob", "--type", "--default", "--comment", "--value"]);
const CONFIG_READS = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l", "--show-origin", "--show-scope"]);
const CONFIG_NO_SET = new Set([
	"--unset",
	"--unset-all",
	"--remove-section",
	"--get-color",
	"--get-colorbool",
	"--get-urlmatch",
	"-e",
	"--edit",
]);
const CONFIG_NO_SET_SUBCOMMANDS = new Set(["get", "list", "unset", "remove-section", "edit"]);

function configMayRun(key: string, value: string): boolean {
	if (SAFE_CONFIG_KEY.test(key)) return false;
	return !(PAGER_KEY.test(key) && (value === "cat" || value === ""));
}

function configOptionRisk(text: string, options: RegExp): string | undefined {
	for (const [, option] of text.matchAll(options)) {
		const [key, ...value] = option.replace(/["']/g, "").split("=");
		if (configMayRun(key, value.length ? value.join("=") : "true")) return `git runs a command (-c ${key})`;
	}
	return undefined;
}

function globalsRisk(globals: string): string | undefined {
	return EXEC_PATH.test(globals) ? "git runs a command (--exec-path)" : configOptionRisk(globals, CONFIG_OPTION);
}

function configLeavesValues(words: string[]): boolean {
	if (CONFIG_NO_SET_SUBCOMMANDS.has(words[0])) return true;
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		if (CONFIG_READS.has(w) || CONFIG_NO_SET.has(w)) return true;
		if (CONFIG_VALUE_OPTIONS.has(w)) i++;
		else if (!w.startsWith("-")) return false;
	}
	return false;
}

function configWriteRisk(words: string[]): string | undefined {
	if (configLeavesValues(words)) return undefined;
	if (words[0] === "rename-section" || words.includes("--rename-section"))
		return "git runs a command (git config rename-section)";
	let key: string | undefined;
	const value: string[] = [];
	const rest = words[0] === "set" ? words.slice(1) : words;
	for (let i = 0; i < rest.length; i++) {
		const w = rest[i];
		if (key !== undefined) value.push(w);
		else if (CONFIG_VALUE_OPTIONS.has(w)) i++;
		else if (!w.startsWith("-")) key = w;
	}
	if (key === undefined || !value.length) return undefined;
	return configMayRun(key, value.join(" ")) ? `git runs a command (git config ${key})` : undefined;
}

function hasLong(words: string[], name: string, shortest = 3): boolean {
	return words.some((w) => {
		const option = w.split("=")[0];
		return option.length >= shortest && name.startsWith(option);
	});
}

function gitRunsCommand(sub: string, words: string[]): string | undefined {
	const label = (what: string) => `git runs a command (${what})`;
	switch (sub) {
		case "submodule":
			return words.includes("foreach") ? label("submodule foreach") : undefined;
		case "clone":
		case "fetch":
		case "pull":
		case "ls-remote":
		case "fetch-pack":
			if (sub === "clone" && words.some((w) => /^-[A-Za-z]*u/.test(w))) return label("clone -u");
			if (sub === "clone" && hasLong(words, "--template")) return label("clone --template");
			if (sub === "fetch-pack" && hasLong(words, "--exec")) return label("--exec");
			return hasLong(words, "--upload-pack") ? label("--upload-pack") : undefined;
		case "push":
		case "send-pack":
			if (hasLong(words, "--receive-pack")) return label("--receive-pack");
			return hasLong(words, "--exec") ? label("--exec") : undefined;
		case "archive":
			return hasLong(words, "--exec") ? label("archive --exec") : undefined;
		case "grep":
			return words.some((w) => /^-[A-Za-z]*O/.test(w)) || hasLong(words, "--open-files-in-pager")
				? label("grep --open-files-in-pager")
				: undefined;
		case "difftool":
			return words.some((w) => /^-[A-Za-z]*x/.test(w)) || hasLong(words, "--extcmd")
				? label("difftool --extcmd")
				: undefined;
		case "config":
			return configWriteRisk(words);
		default:
			return undefined;
	}
}

function envRunsCommand(command: string): string | undefined {
	const env = EXEC_ENV.exec(command) ?? PAGER_ENV.exec(command);
	if (env) return `git runs a command (${env[1]})`;
	if (CONFIG_ENV.test(command)) return "git runs a command (--config-env)";
	return EDITOR_ENV.test(command) ? "git runs a command (editor override)" : undefined;
}

function rewriteRunsCommand(sub: string, words: string[], editorOverride: boolean): string | undefined {
	switch (sub) {
		case "commit":
			return editorOverride && words.includes("--amend") ? "history rewrite (editor override)" : undefined;
		case "rebase":
			if (editorOverride) return "history rewrite (editor override)";
			if (REBASE_RESUME.some((w) => words.includes(w))) return undefined;
			return words.some((w) => REBASE_EXEC.test(w)) ? "history rewrite (rebase --exec)" : undefined;
		case "filter-branch":
			return words.some((w) => COMMAND_FILTER.test(w))
				? "history rewrite (filter-branch command filter)"
				: undefined;
		default:
			return undefined;
	}
}

function gitRisk(
	sub: string,
	words: string[],
	currentBranch: () => string | undefined,
	elsewhere: boolean,
	historyRewrites: boolean,
): string | undefined {
	switch (sub) {
		case "push":
			return pushRisk(words, currentBranch, elsewhere);
		case "commit":
			return historyRewrites && words.includes("--amend") ? "history rewrite (commit --amend)" : undefined;
		case "rebase":
			if (REBASE_RESUME.some((w) => words.includes(w))) return undefined;
			return historyRewrites ? "history rewrite (rebase)" : undefined;
		case "filter-branch":
			return historyRewrites ? "history rewrite (filter-branch)" : undefined;
		case "filter-repo":
			return "history rewrite (filter-repo)";
		case "switch":
			return hasShort(words, "f", "--force") || words.includes("--discard-changes")
				? "discard changes (git switch)"
				: undefined;
		case "stash":
			return words[0] === "drop" || words[0] === "clear" ? `git stash ${words[0]}` : undefined;
		case "reset":
			if (hasLong(words, "--hard")) return "git reset --hard";
			return hasLong(words, "--merge", 4) ? "git reset --merge" : undefined;
		case "clean":
			return forced(words) && !hasShort(words, "n", "--dry-run") ? "git clean -f" : undefined;
		case "checkout":
			return words.includes("--") ||
				words.includes(".") ||
				forced(words) ||
				hasShort(words, "p") ||
				hasLong(words, "--patch", 6)
				? "discard changes (git checkout)"
				: undefined;
		case "rm":
			return forced(words) ? "discard changes (git rm -f)" : undefined;
		case "worktree":
			return words[0] === "remove" && forced(words) ? "discard changes (git worktree remove -f)" : undefined;
		case "submodule":
			return words[0] === "deinit" && hasShort(words, "f", "--force")
				? "discard changes (git submodule deinit -f)"
				: undefined;
		case "read-tree":
			return hasLong(words, "--reset", 5) || hasShort(words, "u") ? "discard changes (git read-tree)" : undefined;
		case "checkout-index":
			return forced(words) ? "discard changes (git checkout-index -f)" : undefined;
		case "restore": {
			const staged = hasShort(words, "S", "--staged");
			const worktree = hasShort(words, "W", "--worktree");
			return !staged || worktree ? "discard changes (git restore)" : undefined;
		}
		case "branch":
			return historyRewrites &&
				(hasShort(words, "D") || (hasShort(words, "d", "--delete") && hasShort(words, "f", "--force")))
				? "git branch -D"
				: undefined;
		default:
			return undefined;
	}
}

const TEXT_HEREDOC = /((?:\bcat|\bgit\s[^;&|\n]*?)\s*<<-?\s*(['"]?)(\w+)\2[^\n]*)\n[\s\S]*?\n\t*\3(?=\n|$)/g;
const PLAIN_WORD = String.raw`[\w./~@%+,:-]+`;
const SCRIPT_OPENER = new RegExp(
	String.raw`^\s*(?:(?:cd\s+[\w./~-]+\s*&&\s*)?(?:[\w.~-]*\/)*|((?:${PLAIN_WORD}(?:[ \t]+${PLAIN_WORD})*[ \t]*(?:&&|\|\||;)[ \t]*)+))(?:python3?|node)(?:\s+-)?\s*<<(-?)\s*(['"])(\w+)\3\s*$`,
);
const PREFIX_MAY_REBIND_SCRIPT =
	/(?:^|[\s;&|/,:])(?:python3?|node|alias|hash|builtin|command|enable|function|source|eval|exec|printf|read|readarray|mapfile|declare|typeset|export|local|readonly|getopts|let|if|then|else|elif|do|while|until|for|select|case|coproc)(?![\w.-])|(?:^|[;&|])[ \t]*\.[ \t]|\s(?:-\w*[bBS]|--(?:b|su))/;

function withoutScriptHeredoc(command: string): string {
	if (command.includes("\r")) return command;
	const lines = command.split("\n");
	const opener = SCRIPT_OPENER.exec(lines[0]);
	if (!opener || PREFIX_MAY_REBIND_SCRIPT.test(opener[1] ?? "")) return command;
	const [, , dash, , word] = opener;
	const end = lines.findIndex((line, i) => i > 0 && (dash ? line.replace(/^\t+/, "") : line) === word);
	return end < 0 ? command : [lines[0], ...lines.slice(end + 1)].join("\n");
}

function withoutMessages(command: string): string {
	return withoutScriptHeredoc(command)
		.replace(TEXT_HEREDOC, "$1")
		.replace(MESSAGE_ARG, (arg, flag: string, message: string) =>
			message.startsWith('"') && /\$\(|\x60/.test(message) ? arg : `${flag}""`,
		);
}

const REDIRECT = /^(?:\d*|&)[<>]/;
const REDIRECT_OPERATOR = /^(?:\d*|&)[<>]+[&|]?$/;

function rmArgs(args: string): { recursive: boolean; targets: string[] | undefined } {
	const quoted = /["'\\]/.test(args);
	const raw = args.split(/\s+/).filter(Boolean);
	if (raw.some((w) => /^["'\\]*-/.test(w) && /[<>&|]/.test(w))) return { recursive: true, targets: undefined };
	if ((args.match(/"/g)?.length ?? 0) % 2 || (args.match(/'/g)?.length ?? 0) % 2)
		return { recursive: true, targets: undefined };
	const recursive = hasShort(wordsOf(args), "[rR]", "--recursive");
	const targets: string[] = [];
	for (const [i, w] of raw.entries()) {
		if (REDIRECT.test(w) || (i > 0 && REDIRECT_OPERATOR.test(raw[i - 1]))) continue;
		const cut = w.search(/[<>&|]/);
		if (cut >= 0 && quoted) return { recursive, targets: undefined };
		for (const part of cut > 0 ? [w.slice(0, cut), w] : [w]) {
			const word = part.replace(/["'()\x60]/g, "");
			if (word.startsWith("-") && word.includes("/")) return { recursive, targets: undefined };
			if (word && !word.startsWith("-") && word !== "{}" && word !== "\\") targets.push(word);
		}
	}
	return { recursive, targets };
}

export function classify(
	command: string,
	currentBranch: () => string | undefined = () => undefined,
	{ historyRewrites = true }: { historyRewrites?: boolean } = {},
): string | undefined {
	const tmpdirUnsafe = tmpdirMayChange(command);
	const relativeOk = !tmpdirUnsafe && !CHANGES_DIR.test(command.replace(/"/g, ""));
	command = withoutMessages(command);
	const gitCommands = [...command.matchAll(GIT_COMMAND)];
	const branchMayChange = CD.test(command) || gitCommands.some(([, , sub]) => sub === "checkout" || sub === "switch");
	const editorOverride = EDITOR_OVERRIDE.test(command);
	const envRisk = gitCommands.length ? envRunsCommand(command) : undefined;
	for (const [, globals, sub, args] of gitCommands) {
		const elsewhere = branchMayChange || /(?:^|\s)(?:-C|--git-dir|--work-tree)\b/.test(globals);
		for (const words of gitReadings(args)) {
			const risk =
				rewriteRunsCommand(sub, words, editorOverride) ??
				gitRisk(sub, words, currentBranch, elsewhere, historyRewrites) ??
				gitRunsCommand(sub, words);
			if (risk) return risk;
		}
		const cloneConfig = sub === "clone" ? configOptionRisk(args, CLONE_CONFIG_OPTION) : undefined;
		const risk = globalsRisk(globals) ?? cloneConfig ?? envRisk;
		if (risk) return risk;
	}
	for (const [, args] of command.matchAll(RM_COMMAND)) {
		const { recursive, targets } = rmArgs(args);
		if (!recursive) continue;
		const disposable =
			targets !== undefined &&
			targets.length > 0 &&
			targets.every(
				(t) =>
					(relativeOk && RELATIVE.test(t)) ||
					(DISPOSABLE.test(t) && !/(?:^|\/)\.\.(?:\/|$)/.test(t) && !(t.startsWith(TMPDIR_REF) && tmpdirUnsafe)),
			);
		if (!disposable) return "recursive rm";
	}
	return undefined;
}

const NPM_INSTALL = new RegExp(
	`${AT_COMMAND}npm(?:\\s+--?[\\w-]+(?:=\\S*|\\s+[^-\\s;&|]\\S*)?)*\\s+(?:ci|clean-install|install|i|add)(?![\\w-])(${ARGS})`,
	"g",
);
const LEADING_CD = /^\s*cd\s+([\w./-]+)\s*&&/;
const NPM_ELSEWHERE = /(?:^|\s)(?:--prefix|-C)(?![\w-])/;

function linkTarget(path: string): string | undefined {
	try {
		return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(path) : undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
		throw error;
	}
}

function npmInstallRisk(command: string, cwd: string): string | undefined {
	const plain = withoutMessages(command).replaceAll("\\\n", " ");
	const leading = LEADING_CD.exec(plain);
	const rest = leading ? plain.slice(leading[0].length) : plain;
	const installs = [...rest.matchAll(NPM_INSTALL)];
	if (!installs.length) return undefined;
	const last = installs[installs.length - 1];
	if (CD.test(rest.slice(0, last.index)) || installs.some(([install]) => NPM_ELSEWHERE.test(install)))
		return "npm ci or install after changing directory (node_modules unknown)";
	const link = resolve(cwd, leading?.[1] ?? ".", "node_modules");
	const target = linkTarget(link);
	return target === undefined ? undefined : `npm ci or install through a linked node_modules (${link} -> ${target})`;
}

function branchIn(cwd: string): string | undefined {
	const res = spawnSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" });
	return res.status === 0 ? res.stdout.trim() : undefined;
}

const MODES = [GUARD_ON, "off"];

export default function (pi: ExtensionAPI) {
	let enabled = guardStartsOn();

	pi.events.on(GUARD_QUERY_EVENT, (reply) => {
		if (typeof reply === "function") (reply as GuardQuery)({ enabled });
	});

	pi.events.on(GUARD_CLASSIFY_EVENT, (payload) => {
		const query = payload as Partial<GuardClassifyQuery> | null;
		if (typeof query?.command !== "string" || typeof query.branch !== "string" || typeof query.reply !== "function")
			return;
		const { command, branch, reply } = query;
		reply(classify(command, () => branch, { historyRewrites: false }));
	});

	pi.registerCommand("guard", {
		description: `Dangerous-bash guard: /guard ${MODES.join(" | ")} (current session; default off)`,
		getArgumentCompletions: (prefix) =>
			MODES.filter((s) => s.startsWith(prefix.trim())).map((s) => ({ value: s, label: s })),
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg && !MODES.includes(arg)) return ctx.ui.notify(`usage: /guard [${MODES.join("|")}]`, "warning");
			if (arg === "off" && isUnattended())
				ctx.ui.notify(
					enabled
						? `guard stays on: unattended session (${ENV_UNATTENDED}=1), no one can approve its commands`
						: `/guard off is refused in an unattended session (${ENV_UNATTENDED}=1); guard is off because the session was not started with ${ENV_GUARD}=${GUARD_ON}`,
					"warning",
				);
			else if (arg) enabled = arg === "on";
			if (arg) pi.events.emit(GUARD_STATE_EVENT, { enabled } satisfies GuardState);
			ctx.ui.notify(`guard ${enabled ? "on" : "off"}`, "info");
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!enabled || event.toolName !== "bash") return undefined;
		const command = String((event.input as { command?: unknown }).command ?? "");
		const risk =
			classify(command, () => branchIn(ctx.cwd), { historyRewrites: isWorkerProcess() }) ??
			npmInstallRisk(command, ctx.cwd);
		if (!risk) return undefined;
		const block = (reason: string) => {
			if (isWorkerProcess()) {
				const identity = workerIdentity();
				if (identity && event.toolCallId) {
					const fact: GuardStopEvent = {
						owner: "guard",
						...identity,
						toolCallId: event.toolCallId,
						cause: "guard-denial",
						resource: "guard",
						effect: "denied",
					};
					pi.events.emit(GUARD_STOP_EVENT, fact);
				}
			}
			return { block: true, reason };
		};
		if (isUnattended())
			return block(
				`Blocked (${risk}): unattended session, no one can approve. Take another route or report the command to your supervisor.`,
			);
		if (!ctx.hasUI) return block(`Blocked (${risk}): needs explicit user approval; no UI to confirm.`);
		const ok = await ctx.ui.confirm(`Allow ${risk}?`, command, { signal: ctx.signal });
		if (ctx.signal?.aborted) return block(`Blocked (${risk}): the turn was aborted before approval.`);
		return ok ? undefined : block(`Blocked by user (${risk}).`);
	});
}
