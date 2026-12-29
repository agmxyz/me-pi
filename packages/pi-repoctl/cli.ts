import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	approveAction,
	holdGreen,
	requestApproval,
	requestGreen,
	requestMerge,
	resolveApprovalRequest,
	validateCommandRequest,
} from "./approvals.ts";
import { validateBriefText } from "./contract.ts";
import { automaticCleanup, cleanupTask, gateTask, gcStreams, mergeTask } from "./delivery.ts";
import {
	branchName,
	changed,
	checkoutChanged,
	cleanupTip,
	cleanupWorktrees,
	commitEvent,
	configRef,
	fetchCut,
	fetchForTask,
	forgeOf,
	look,
	onRemote,
	places,
	remoteDefault,
	remoteGit,
	repoConfig,
	stateDir,
	topOf,
	withRemote,
} from "./git.ts";
import { GUARD_OFF, GUARD_ON } from "./guard-protocol.ts";
import {
	cancelRun,
	identity,
	processes,
	reconcile as reconcileTasks,
	request,
	seenIn,
	startRun,
	wrap,
} from "./process.ts";
import { systemRunner } from "./runner.ts";
import { readCi, renderStatus, type StatusView, stateView, type Where } from "./status.ts";
import {
	carriable,
	comesAfter,
	free,
	GUARD_STATES,
	guard,
	isMinutes,
	isSession,
	isSha256,
	label,
	leaseLabel,
	modelRef,
	needsCommit,
	needsTrust,
	ordered,
	replacePrivate,
	replay,
	requirePlainNoneUnchanged,
	runDirOf,
	SOURCE_LIST,
	writePrivate,
} from "./store.ts";
import {
	ANSWER_CAP,
	type AnswerSource,
	CARRIED,
	type Caller,
	type CiRead,
	CONFIG_FILE,
	FAILURE_CAP,
	FINISHED,
	IDLE,
	isPlainTask,
	LANDINGS,
	type Landing,
	type Lease,
	type Looked,
	ownWorktree,
	type Places,
	REMOTE,
	Refusal,
	type RepoConfig,
	type Repoctl,
	type Result,
	type Runner,
	SOURCE_KINDS,
	type State,
	type StateView,
	type Task,
	UNBORN,
	UNFENCED,
} from "./types.ts";

export { runDirOf, systemRunner, wrap };
export { REPOCTL_CLI } from "./runner.ts";
export { answerLines, whereOf } from "./status.ts";
export type { Caller, CiRead, Result, Runner, StateView, Where };

const CALLER = "--session <id> --generation <n>";

const isCount = (text: string) => /^[1-9]\d*$/.test(text);

function userOnly(caller: Caller, what: string, otherwise: string): void {
	if (caller !== "user")
		throw new Refusal(`${what} is taken only from the user's own command or dialog; ${otherwise}`);
}

function claim(argv: string[], runner: Runner, cwd: string, caller: Caller, session: string): string {
	const usage = "--session <id> claim [--pid <pid>] [--takeover <generation>]";
	let given: { pid?: string; takeover?: string };
	try {
		const options = { pid: { type: "string" as const }, takeover: { type: "string" as const } };
		given = parseArgs({ args: argv, strict: true, allowPositionals: false, options }).values;
		if (given.pid !== undefined && !isCount(given.pid)) throw new Error("--pid must be a process id");
		if (given.takeover !== undefined && !isCount(given.takeover))
			throw new Error("--takeover names the generation of the holder the user confirmed");
	} catch (error) {
		throw new Refusal(`${(error as Error).message}; usage: cli.ts ${usage}`);
	}
	if (given.takeover !== undefined)
		userOnly(caller, "a takeover of the repoctl lease", "the user types `/repoctl` and confirms it");
	const at = places(runner, cwd);
	const holder = identity(runner, given.pid === undefined ? process.pid : Number(given.pid));
	if (holder.start === null)
		throw new Refusal(
			`process ${holder.pid} is not seen running: the repoctl lease is held by a session's running process`,
		);
	let generation = 0;
	let over: Lease | undefined;
	commitEvent(at.dir, runner, UNFENCED, (_tasks, lease) => {
		if (given.takeover !== undefined && !(lease?.held && lease.generation === Number(given.takeover)))
			throw new Refusal(
				`the takeover was confirmed for generation ${given.takeover} of the repoctl lease, which is no longer held: ${leaseLabel(lease)}`,
			);
		if (lease?.held) {
			const table = processes(runner);
			const is = table ? seenIn(table, lease.holder) : "unclear";
			if (is !== "gone") {
				if (given.takeover === undefined)
					throw new Refusal(
						`the repoctl lease is held: ${leaseLabel(lease)}, and its process ${is === "live" ? "is running" : "cannot be told to be gone"}; only the user can confirm a takeover`,
					);
				over = lease;
			}
		}
		generation = (lease?.generation ?? 0) + 1;
		return { type: "lease-claimed", session, generation, holder, ...(over ? { takeover: true as const } : {}) };
	});
	const from = over ? `, taken over from session ${over.session} (generation ${over.generation})` : "";
	return `repoctl lease: session ${session} holds generation ${generation}${from}`;
}

function release(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	if (argv.length > 0)
		throw new Refusal("release takes nothing; usage: cli.ts --session <id> --generation <n> release");
	commitEvent(stateDir(runner, cwd), runner, by, () => ({ type: "lease-released", ...by }));
	return "repoctl lease: free";
}

function guardState(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Repoctl): string {
	const want = GUARD_STATES.find((known) => known === argv[0]);
	if (!want || argv.length !== 1) throw new Refusal(`usage: cli.ts ${CALLER} guard <${GUARD_STATES.join("|")}>`);
	userOnly(
		caller,
		"the guard state of the repoctl's session",
		"it is read from guard in that session: the user types `/guard on` or `/guard off` there",
	);
	commitEvent(stateDir(runner, cwd), runner, by, (_tasks, lease) =>
		lease!.guarded === (want === GUARD_ON) ? undefined : { type: "lease-guard", ...by, guard: want },
	);
	return want === GUARD_OFF
		? "repoctl lease: guard off; a run started from now is unguarded, and a run that is live stays guarded if it started so"
		: "repoctl lease: guard on; a run started from now is guarded, and a run that is live stays unguarded if it started so";
}

function parse(
	argv: string[],
	options: Record<string, "string">,
	usage: string,
	optional: string[] = [],
	repeated: string[] = [],
) {
	try {
		const names = [...Object.keys(options), ...optional];
		const parsed = parseArgs({
			args: argv,
			allowPositionals: true,
			strict: true,
			options: Object.fromEntries([
				...names.map((name) => [name, { type: "string" as const }]),
				...repeated.map((name) => [name, { type: "string" as const, multiple: true }]),
			]) as Record<string, { type: "string"; multiple?: boolean }>,
		});
		const values = parsed.values as Record<string, string | undefined>;
		if (parsed.positionals.length !== 1) throw new Error("expected one task");
		for (const name of Object.keys(options)) if (!values[name]) throw new Error(`--${name} is required`);
		return {
			task: parsed.positionals[0],
			values: values as Record<string, string>,
			given: values,
			lists: parsed.values as Record<string, string[] | undefined>,
		};
	} catch (error) {
		throw new Refusal(`${(error as Error).message}; usage: cli.ts ${usage}`);
	}
}

function prTask(
	runner: Runner,
	cwd: string,
	task: string,
	given: Record<string, string | undefined>,
	issues: string[],
) {
	const bad = issues.find((issue) => !isCount(issue));
	if (bad !== undefined) throw new Refusal(`--issue ${JSON.stringify(bad)} must be an issue number`);
	withRemote(runner, cwd);
	const fallback = remoteDefault(runner, cwd);
	const base = given.base ?? repoConfig(runner, places(runner, cwd)).settings.base ?? fallback;
	const head = given.head ?? task;
	branchName(runner, cwd, base, "base ");
	branchName(runner, cwd, head, "head branch ");
	if (head === base) throw new Refusal(`head branch ${head} is the task's base: a PR needs a branch of its own`);
	if (head === fallback)
		throw new Refusal(
			`head branch ${head} is the default branch of remote ${REMOTE}: a PR needs a branch of its own`,
		);
	if (!onRemote(runner, cwd, base))
		throw new Refusal(
			`base ${base} is not a branch on remote ${REMOTE}; create a spec branch with \`base <name>\` first`,
		);
	const noAdapter = forgeOf(runner, cwd).deliveryCommands(cwd, REMOTE, base, head) === null;
	return { base, head, issues: issues.map(Number), ...(noAdapter && { noAdapter: true as const }) };
}

function base(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	if (argv.length !== 1 || argv[0].startsWith("-")) throw new Refusal("usage: cli.ts base <name>");
	const [name] = argv;
	const { kind, repo, dir } = places(runner, cwd);
	if (kind === "plain") throw new Refusal(`base requires a Git repository; ${repo} is a plain non-Git directory`);
	commitEvent(dir, runner, by, () => undefined);
	branchName(runner, repo, name, "");
	withRemote(runner, repo);
	const from = remoteDefault(runner, repo);
	if (name === from || onRemote(runner, repo, name))
		throw new Refusal(`branch ${name} exists on remote ${REMOTE}; nothing was pushed`);
	remoteGit(runner, repo, ["fetch", "--quiet", REMOTE, `+refs/heads/${from}:refs/remotes/${REMOTE}/${from}`]);
	const tip = remoteGit(runner, repo, ["rev-parse", "--verify", `refs/remotes/${REMOTE}/${from}^{commit}`]).trim();
	const absent = `--force-with-lease=refs/heads/${name}:`;
	remoteGit(runner, repo, ["push", "--quiet", "--no-follow-tags", absent, REMOTE, `${tip}:refs/heads/${name}`]);
	return `branch ${name} is on remote ${REMOTE} at ${tip}, made from ${from}`;
}

const ADD_USAGE =
	"add <task> --landing <landing> --brief <file> [--stall <minutes>] [--base <branch>] [--head <branch>] [--issue <n>]... [--after <task>[,<task>]]...";

function add(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	const { task, values, given, lists } = parse(
		argv,
		{ landing: "string", brief: "string" },
		ADD_USAGE,
		["stall", "base", "head"],
		["issue", "after"],
	);
	const after = [...new Set((lists.after ?? []).flatMap((list) => list.split(",")))];
	const badAfter = after.find((name) => !/^[a-z0-9][a-z0-9-]*$/.test(name));
	if (badAfter !== undefined) throw new Refusal(`--after ${JSON.stringify(badAfter)} must name a task id`);
	const text = given.stall;
	const stall = text === undefined ? undefined : /^\d+$/.test(text) ? Number(text) : Number.NaN;
	if (stall !== undefined && !isMinutes(stall))
		throw new Refusal(`--stall ${JSON.stringify(text)} must be a whole number of minutes above 0`);
	if (!/^[a-z0-9][a-z0-9-]*$/.test(task))
		throw new Refusal(`task id ${JSON.stringify(task)} must match [a-z0-9][a-z0-9-]*`);
	const landing = LANDINGS.find((known) => known === values.landing);
	if (!landing) throw new Refusal(`landing ${values.landing} is not built; built landings: ${LANDINGS.join(", ")}`);
	const prOnly = ["base", "head", "issue"].find((name) => given[name] !== undefined);
	if (landing !== "pr" && prOnly) throw new Refusal(`--${prOnly} is taken only with --landing pr`);
	const at = places(runner, cwd);
	if (at.kind === "plain" && (landing === "branch" || landing === "pr"))
		throw new Refusal(`--landing ${landing} requires a Git repository; ${at.repo} is a plain non-Git directory`);
	const pr = landing === "pr" ? prTask(runner, cwd, task, given, lists.issue ?? []) : undefined;
	if (!existsSync(values.brief)) throw new Refusal(`there is no brief at ${values.brief}`);
	const brief = validateBriefText(readFileSync(values.brief, "utf8"), task, values.brief);
	const { dir } = at;
	commitEvent(dir, runner, by, (tasks) => {
		if (!tasks.has(task)) {
			comesAfter(tasks, task, after);
			mkdirSync(join(dir, "tasks", task), { recursive: true, mode: 0o700 });
			writePrivate(join(dir, "tasks", task, "brief.md"), brief);
		}
		return {
			type: "task-added",
			task,
			landing,
			...pr,
			...(stall === undefined ? {} : { stall }),
			...(after.length ? { after } : {}),
		};
	});
	return `task ${task}: QUEUED${pr?.noAdapter ? `; remote ${REMOTE} has no forge adapter, so the script makes no call to that forge for it and the repoctl accepts it on its report` : ""}`;
}

function brief(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	const { task: id, values } = parse(argv, { brief: "string" }, "brief <task> --brief <file>");
	if (!existsSync(values.brief)) throw new Refusal(`there is no brief at ${values.brief}`);
	const text = validateBriefText(readFileSync(values.brief, "utf8"), id, values.brief);
	const { dir } = places(runner, cwd);
	commitEvent(dir, runner, by, (tasks) => {
		const task = tasks.get(id);
		if (!task) throw new Refusal(`there is no task ${id}; add it first`);
		if (task.state !== "QUEUED" || task.run !== 0)
			throw new Refusal(
				`task ${id} is ${label(task)} at run ${task.run}: its brief can be replaced only while it is QUEUED before its first run`,
			);
		replacePrivate(join(dir, "tasks", id, "brief.md"), text);
		return undefined;
	});
	return `task ${id}: brief replaced; still QUEUED`;
}

function launch(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	const { task: id, values } = parse(argv, { model: "string" }, "launch <task> --model <provider/id>");
	const at = places(runner, cwd);
	let here = at.repo;
	if (at.kind === "git") {
		const top = runner.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
		if (top.code !== 0) throw new Refusal(`${cwd} has no working tree: ${top.stderr.trim()}`);
		here = topOf(top);
	}
	const requested = request(at.dir, runner, by, id, "launch");
	ordered(replay(at.dir).tasks, requested);
	const cut = requested.pr && fetchCut(runner, at.repo, id, requested.pr);
	return startRun(at, runner, forgeOf(runner, cwd), by, id, "launch", ({ task, session, launcher }) => {
		const now = look(runner, here);
		if (typeof now === "string") throw new Refusal(`checkout ${here} cannot be read: ${now}`);
		const reserved = {
			type: "launch" as const,
			task: id,
			run: task.run + 1,
			session,
			model: modelRef(values.model),
			launcher,
			workspace: at.kind,
		};
		if (!ownWorktree(task.landing)) return { ...reserved, checkout: here, as: now.at };
		const checkout = join(realpathSync(at.worktrees), id);
		const branch = task.pr?.head ?? id;
		const refused = (why: string) =>
			new Refusal(
				`task ${id} has landing ${task.landing}, which is given a new worktree and branch, and ${why}; nothing was touched`,
			);
		if (!cut && now.at.commit === UNBORN) throw refused(`${here} has no commit to make them from`);
		if (lstatSync(checkout, { throwIfNoEntry: false })) throw refused(`${checkout} exists already`);
		if (runner.exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: at.repo }).code === 0)
			throw refused(`branch ${branch} exists already`);
		return { ...reserved, checkout, as: { branch, commit: cut || now.at.commit, tree: "" } };
	});
}

function round(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	const { task: id, given } = parse(argv, {}, "round <task> [--message <file>] [--model <provider/id>]", [
		"message",
		"model",
	]);
	const runModel = given.model === undefined ? undefined : modelRef(given.model);
	const at = places(runner, cwd);
	request(at.dir, runner, by, id, "round");
	let message: string | undefined;
	if (given.message !== undefined) {
		if (!existsSync(given.message)) throw new Refusal(`there is no message at ${given.message}`);
		message = readFileSync(given.message, "utf8");
		if (!message.trim()) throw new Refusal(`the message at ${given.message} says nothing`);
		carriable(message, `the message at ${given.message}`);
	}
	return startRun(at, runner, forgeOf(runner, cwd), by, id, "round", ({ task, session, launcher }) => {
		if ((task.state === "REPORTED" || task.state === "GATED") && message === undefined)
			throw new Refusal(
				`task ${id} is ${task.state}: a round on it needs --message <file> saying what the run is to do`,
			);
		const waiting = task.brought.reduce((length, { text }) => length + text.length, 0);
		if (message !== undefined && waiting > 0 && waiting + message.length > 2 * CARRIED)
			throw new Refusal(
				`task ${id} still carries ${waiting} characters no run has reported on, and with this message they pass ${2 * CARRIED}: shorten it, or run \`round ${id}\` without one, which brings them again`,
			);
		return {
			type: "round",
			task: id,
			session,
			launcher,
			...(message === undefined ? {} : { message }),
			...(runModel === undefined ? {} : { runModel }),
		};
	});
}

export function configToTrust(runner: Runner, cwd: string, id: string | undefined): RepoConfig {
	const at = places(runner, cwd);
	if (at.kind === "plain") throw new Refusal(`a plain directory has no ${CONFIG_FILE} to trust`);
	const task = id === undefined ? undefined : replay(at.dir).tasks.get(id);
	if (id !== undefined && !task) throw new Refusal(`there is no task ${id}; add it first`);
	if (task?.pr)
		fetchForTask(runner, at.repo, task.id, task.pr.base, `its ${CONFIG_FILE} cannot be read and nothing was trusted`);
	const config = repoConfig(runner, at, configRef(task));
	if (config.sha256 === undefined) throw new Refusal(`there is no ${CONFIG_FILE} at ${config.ref} to trust`);
	if (!needsTrust(config.settings))
		throw new Refusal(`${CONFIG_FILE} at ${config.ref} sets neither setup nor autoMerge: true, so it needs no trust`);
	return config;
}

const TRUST_USAGE = "trust [<task>] --sha256 <hash>";

function trust(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Repoctl): string {
	let given: { values: { sha256?: string }; positionals: string[] };
	try {
		given = parseArgs({ args: argv, strict: true, allowPositionals: true, options: { sha256: { type: "string" } } });
		if (given.positionals.length > 1 || !isSha256(given.values.sha256)) throw new Error("give the sha256 in hex");
	} catch (error) {
		throw new Refusal(`${(error as Error).message}; usage: cli.ts ${TRUST_USAGE}`);
	}
	userOnly(caller, `trusting ${CONFIG_FILE}`, "the user types `/repoctl trust` and confirms the file it shows");
	const { sha256 } = given.values;
	const config = configToTrust(runner, cwd, given.positionals[0]);
	if (config.sha256 !== sha256)
		throw new Refusal(
			`${CONFIG_FILE} at ${config.ref} is now sha256 ${config.sha256}, not the ${sha256} that was confirmed; nothing was trusted`,
		);
	commitEvent(stateDir(runner, cwd), runner, by, (_tasks, _lease, _attached, trusted) =>
		trusted === sha256 ? undefined : { type: "config-trusted", sha256: sha256! },
	);
	return `${CONFIG_FILE} at ${config.ref} (sha256 ${sha256}) is trusted: its setup runs and its autoMerge applies until the file changes, and it replaces any version trusted before`;
}

const ANSWER_USAGE = `answer <task> [--model <provider/id>] --question <the question> --answer <the answer> --source <${SOURCE_KINDS.join("|")}> --ref <where> | --words <the user's answer>`;

function answer(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Repoctl): string {
	const usage = ANSWER_USAGE;
	const { task: id, given } = parse(argv, {}, usage, ["question", "answer", "source", "ref", "words", "model"]);
	const { words } = given;
	const runModel = given.model === undefined ? undefined : modelRef(given.model);
	const at = places(runner, cwd);
	request(at.dir, runner, by, id, "answer");
	const repoctlParts = [given.question, given.answer, given.source, given.ref];
	if (words !== undefined && repoctlParts.some((part) => part !== undefined))
		throw new Refusal(
			`give either the repoctl's --answer with its --question, --source and --ref, or the user's --words; usage: cli.ts ${usage}`,
		);
	if (words !== undefined) {
		userOnly(
			caller,
			"an answer in the user's words",
			"the user types `/repoctl answer <task> <words>`, and the repoctl answers from a named source with --source and --ref, or escalates",
		);
		const text = words.trim();
		carriable(text, "the user's answer");
		return startRun(at, runner, forgeOf(runner, cwd), by, id, "answer", ({ session, launcher, found }) => ({
			type: "answer",
			task: id,
			session,
			by: "user",
			words: text,
			found,
			launcher,
			...(runModel === undefined ? {} : { runModel }),
		}));
	}
	const question = given.question?.trim();
	const text = given.answer?.trim();
	if (!question || !text)
		throw new Refusal(
			`the repoctl's answer needs --question <the question> and --answer <the answer>; usage: cli.ts ${usage}`,
		);
	carriable(question, "the repoctl's question");
	carriable(text, "the repoctl's answer");
	const source = namedSource(given.source, given.ref?.trim(), at);
	const model =
		process.env.PI_PROVIDER && process.env.PI_MODEL
			? `${process.env.PI_PROVIDER}/${process.env.PI_MODEL}`
			: "unknown";
	return startRun(at, runner, forgeOf(runner, cwd), by, id, "answer", ({ task, session, launcher }) => {
		const count = task.answers.length;
		if (task.state === "ASKED(repoctl)" && count >= ANSWER_CAP)
			throw new Refusal(
				`the repoctl has answered task ${id} ${count} ${count === 1 ? "time" : "times"}, its cap (${ANSWER_CAP}): escalate the question to the user`,
			);
		return {
			type: "answer",
			task: id,
			session,
			by: "repoctl",
			words: text,
			question,
			source,
			model,
			launcher,
			...(runModel === undefined ? {} : { runModel }),
		};
	});
}

function namedSource(kind: string | undefined, ref: string | undefined, at: Places): AnswerSource {
	if (kind === undefined || !ref)
		throw new Refusal(
			`the repoctl answers only from a named source: give --source <${SOURCE_KINDS.join("|")}> and --ref <where>, or escalate the question to the user`,
		);
	const known = SOURCE_KINDS.find((candidate) => candidate === kind);
	if (!known)
		throw new Refusal(
			`${JSON.stringify(kind)} is not a source the repoctl answers from: ${SOURCE_LIST}; escalate the question to the user`,
		);
	carriable(ref, "the source's reference");
	const issue = /^(?:[\w.-]+\/[\w.-]+)?#\d+$/.test(ref);
	const file = (root: string, what: string) => {
		const top = realpathSync(root);
		const path = resolve(top, ref.replace(/:\d+(?:-\d+)?$/, ""));
		if (!existsSync(path)) throw new Refusal(`--ref ${JSON.stringify(ref)} names no file: ${path} does not exist`);
		if (!realpathSync(path).startsWith(`${top}/`)) throw new Refusal(`--ref ${JSON.stringify(ref)} names no ${what}`);
	};
	if (known === "issue" && !issue)
		throw new Refusal(`--ref ${JSON.stringify(ref)} names no issue: give it as #<n> or <owner>/<repo>#<n>`);
	if (known === "repo" || (known === "spec" && !issue)) file(at.repo, `file in the repo ${at.repo}`);
	if (known === "notes") {
		const notes = join(at.dir, "notes");
		if (!existsSync(notes))
			throw new Refusal(`--ref ${JSON.stringify(ref)} names no note: there is no notes area ${notes}`);
		file(notes, `note: a note is a file under ${notes}`);
	}
	return { kind: known, ref };
}

function escalate(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	const { task: id } = parse(argv, {}, "escalate <task>");
	const dir = stateDir(runner, cwd);
	request(dir, runner, by, id, "escalate");
	commitEvent(dir, runner, by, () => ({ type: "escalate", task: id }));
	return `task ${id}: ASKED(user)`;
}

function fileMergeRequest(argv: string[], runner: Runner, cwd: string, by: Repoctl): string {
	const { task: id, values } = parse(argv, { reason: "string" }, "request <task> --merge --reason <reason>");
	return requestMerge(runner, cwd, by, id, values.reason);
}

function fileGreenRequest(argv: string[], runner: Runner, cwd: string, by: Repoctl): string {
	const { task: list, values } = parse(
		argv,
		{ words: "string" },
		"request <task>[,<task>...] --merge-when-green --words <the user's sentence>",
	);
	return requestGreen(runner, cwd, by, list, values.words);
}

function hold(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	const { task: id, values } = parse(argv, { reason: "string" }, "hold <task> --reason <why>");
	return holdGreen(runner, cwd, by, id, values.reason);
}

function commandRequest(argv: string[]) {
	const parts = { action: "string", target: "string", reason: "string" } as const;
	const { task, values, given } = parse(
		argv,
		parts,
		"request <task> --action <action> --target <target> --reason <reason> [--command <the exact command>]",
		["command"],
	);
	return {
		task,
		...validateCommandRequest(task, {
			action: values.action,
			target: values.target,
			reason: values.reason,
			command: given.command,
		}),
	};
}

export function guardRequest(argv: string[]): { task: string; command: string } | undefined {
	const [verb, ...args] = argv;
	if (verb !== "request" || args.includes("--merge") || args.includes("--merge-when-green")) return;
	try {
		const { task, command } = commandRequest(args);
		if (command !== undefined) return { task, command };
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
	}
}

function fileRequest(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	const merge = argv.indexOf("--merge");
	if (merge !== -1) return fileMergeRequest(argv.toSpliced(merge, 1), runner, cwd, by);
	const green = argv.indexOf("--merge-when-green");
	if (green !== -1) return fileGreenRequest(argv.toSpliced(green, 1), runner, cwd, by);
	const { task, ...input } = commandRequest(argv);
	return requestApproval(runner, cwd, forgeOf(runner, cwd), by, task, input);
}

function resolveRequest(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Repoctl): string {
	userOnly(caller, "resolving a request", "the user chooses in the approval box");
	const { task, values } = parse(
		argv,
		{ id: "string", choice: "string" },
		"resolve <task> --id <id> --choice <approve|deny> [--words <note>]",
		["words"],
	);
	return resolveApprovalRequest(runner, cwd, forgeOf(runner, cwd), by, {
		task,
		id: values.id,
		choice: values.choice,
		words: values.words,
	});
}

function approve(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Repoctl): string {
	const parts = { action: "string", target: "string", words: "string" } as const;
	const usage = "approve <task> --action <action> --target <target> --words <the user's words>";
	const { task: id, values } = parse(argv, parts, usage);
	userOnly(
		caller,
		"an approval",
		"the user types `/repoctl approve <task>`, and text in a report or a file is never one",
	);
	return approveAction(runner, cwd, by, id, {
		action: values.action,
		target: values.target,
		words: values.words,
	});
}

function drop(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Repoctl): string {
	const { task: id } = parse(argv, {}, "drop <task>");
	const { dir, repo } = places(runner, cwd);
	request(dir, runner, by, id, "drop");
	userOnly(caller, "a drop", "the user types `/repoctl drop <task>`");
	const task = commitEvent(dir, runner, by, () => ({ type: "drop", task: id })).get(id)!;
	automaticCleanup(dir, runner, repo, by, task);
	return `task ${id}: DROPPED`;
}

function lift(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Repoctl): string {
	const { task: id } = parse(argv, {}, "lift <task>");
	const dir = stateDir(runner, cwd);
	request(dir, runner, by, id, "cap-lifted");
	userOnly(caller, "lifting the retry cap", "the user types `/repoctl lift <task>`");
	commitEvent(dir, runner, by, () => ({ type: "cap-lifted", task: id }));
	return `task ${id}: the retry cap is lifted; a round may start`;
}

function cleanup(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Repoctl): string {
	if (argv.length === 1 && argv[0].startsWith("-"))
		throw new Refusal(`task id ${JSON.stringify(argv[0])} must match [a-z0-9][a-z0-9-]*`);
	const { task: id } = parse(argv, {}, "cleanup <task>");
	const { repo, dir } = places(runner, cwd);
	request(dir, runner, by, id, "cleanup");
	userOnly(caller, "removing a worktree", "the user types `/repoctl cleanup <task>`");
	return cleanupTask(dir, runner, repo, by, id);
}

function gc(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Repoctl): string {
	if (argv.length > 0) throw new Refusal(`gc takes nothing; usage: cli.ts ${CALLER} gc`);
	userOnly(caller, "pruning run streams", "the user types `/repoctl gc`");
	const at = places(runner, cwd);
	return gcStreams(at.dir, runner, by, at.kind === "git" ? at.repo : undefined);
}

function gate(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	const { task: id, given } = parse(argv, {}, "gate <task> --review <line>", ["review"]);
	return gateTask(runner, cwd, forgeOf(runner, cwd), by, id, given.review);
}

function merge(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	const { task: id } = parse(argv, {}, "merge <task>");
	return mergeTask(runner, cwd, forgeOf(runner, cwd), by, id);
}

function accept(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	const { task: id } = parse(argv, {}, "accept <task>");
	const dir = stateDir(runner, cwd);
	request(dir, runner, by, id, "accept");
	let moved: string | undefined;
	const task = commitEvent(dir, runner, by, (tasks) => {
		const task = tasks.get(id)!;
		guard(task, "accept");
		free(tasks, task, task.checkout);
		const now = look(runner, task.checkout!);
		moved = changed(task, now);
		if (moved !== undefined) return checkoutChanged(id, moved, now);
		const { at, changes } = now as Exclude<Looked, string>;
		requirePlainNoneUnchanged(task, at, changes);
		const { base, checkout } = task;
		if (!isPlainTask(task) && task.landing !== "none" && at.commit !== base && base !== UNBORN) {
			const behind = runner.exec("git", ["merge-base", "--is-ancestor", base!, at.commit], { cwd: checkout });
			if (behind.code !== 0)
				throw new Refusal(
					`${needsCommit(task)}: ${at.commit} does not have ${base}, the commit the task was launched at, behind it`,
				);
		}
		return { type: "accept", task: id, found: at };
	}).get(id)!;
	if (moved !== undefined) throw new Refusal(`task ${id} is now ASKED(user), and was not accepted: ${moved}`);
	return isPlainTask(task) ? `task ${id}: ACCEPTED` : `task ${id}: ACCEPTED at commit ${task.accepted}`;
}

function status(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	if (argv.length > 1 || (argv.length === 1 && argv[0].startsWith("-") && !["--all", "--short"].includes(argv[0])))
		throw new Refusal(
			"status takes nothing, --all, --short or a task; usage: cli.ts status [--all | --short | <task>]",
		);
	const view: StatusView =
		argv[0] === "--all"
			? { mode: "all" }
			: argv[0] === "--short"
				? { mode: "short" }
				: argv.length === 1
					? { mode: "task", taskId: argv[0] }
					: { mode: "default" };
	return renderStatus(runner, cwd, forgeOf(runner, cwd), by, view);
}

function state(argv: string[], runner: Runner, cwd: string, at?: Where): string {
	if (argv.length > 0) throw new Refusal("state takes nothing; usage: cli.ts state");
	return JSON.stringify(stateView(runner, cwd, at));
}

export interface InspectCheckout {
	path: string;
	kind: "git" | "plain";
	readable: boolean;
	unreadable?: string;
	branch?: string;
	commit?: string;
	expectedBranch?: string;
	wrongBranch?: boolean;
	clean?: boolean;
	dirtyCount?: number;
	dirtyEntries?: string[];
	ignoredEntries?: string[];
	ignoredError?: string;
	attached: boolean;
	gone?: boolean;
	commitsAhead?: number | null;
}

export interface InspectTask {
	id: string;
	state: string;
	stateCode: State;
	landing: Landing;
	run: number;
	ended: number;
	failures: number;
	finished: boolean;
	waitsOnUser: boolean;
	pr?: { base: string; head: string; number?: number };
	branch?: string;
	base?: string;
	worktree?: "made" | "removed";
	checkout?: InspectCheckout;
	autoCleanPreview: string;
	dropAutoCleanPreview: string;
	dependents: string[];
	eligible: { drop: boolean; lift: boolean; cleanup: boolean; answer: boolean };
	stamp: string;
}

export interface InspectView {
	tasks: InspectTask[];
}

const CLEANUP_STATES: State[] = [
	"ASKED(repoctl)",
	"ASKED(user)",
	"REPORTED",
	"GATED",
	"FAILED",
	"ACCEPTED",
	"DROPPED",
	"MERGED",
];

const INSPECT_IGNORED = [
	"--no-optional-locks",
	"status",
	"--porcelain=v2",
	"--ignored=traditional",
	"--untracked-files=normal",
	"-z",
];

const INSPECT_LISTED = 10;

function inspectCheckout(runner: Runner, repo: string, task: Task, attached: boolean): InspectCheckout | undefined {
	const path = task.checkout;
	if (!path) return undefined;
	const plain = isPlainTask(task);
	const looked = look(runner, path);
	const facts: InspectCheckout = {
		path,
		kind: plain ? "plain" : "git",
		readable: typeof looked !== "string",
		attached,
	};
	if (typeof looked === "string") {
		facts.unreadable = looked;
		facts.gone = task.autoCleanup === "started" && !lstatSync(path, { throwIfNoEntry: false });
		return facts;
	}
	facts.branch = looked.at.branch;
	facts.commit = looked.at.commit;
	if (plain) {
		facts.clean = looked.at.tree === task.launchTree;
		facts.dirtyCount = facts.clean ? 0 : 1;
		facts.dirtyEntries = facts.clean ? [] : ["plain directory contents changed since launch"];
		facts.commitsAhead = null;
		return facts;
	}
	facts.expectedBranch = task.branch;
	facts.wrongBranch = task.branch !== undefined && looked.at.branch !== task.branch;
	facts.clean = looked.changes.length === 0;
	facts.dirtyCount = looked.changes.length;
	facts.dirtyEntries = looked.changes.slice(0, INSPECT_LISTED);
	if (looked.changes.length > INSPECT_LISTED)
		facts.dirtyEntries.push(`... and ${looked.changes.length - INSPECT_LISTED} more`);
	if (attached) {
		const ignored = runner.exec("git", INSPECT_IGNORED, { cwd: path });
		if (ignored.code !== 0) facts.ignoredError = ignored.stderr.trim() || `exit ${ignored.code}`;
		else {
			const entries = ignored.stdout
				.split("\0")
				.flatMap((entry) => (entry.startsWith("! ") ? [`!! ${entry.slice(2)}`] : []));
			facts.ignoredEntries = entries.slice(0, INSPECT_LISTED);
			if (entries.length > INSPECT_LISTED)
				facts.ignoredEntries.push(`... and ${entries.length - INSPECT_LISTED} more`);
		}
	}
	if (task.branch && task.base) {
		const count = runner.exec("git", ["rev-list", "--count", `${task.base}..refs/heads/${task.branch}`, "--"], {
			cwd: repo,
		});
		if (count.code === 0 && /^\d+$/.test(count.stdout.trim())) facts.commitsAhead = Number(count.stdout.trim());
	}
	return facts;
}

function autoCleanPreview(
	runner: Runner,
	repo: string,
	task: Task,
	facts: InspectCheckout | undefined,
	targetState: State,
): string {
	if (!ownWorktree(task.landing) || task.worktree !== "made" || !task.checkout || !task.branch)
		return task.worktree === "removed" || task.autoCleanup === "done"
			? "already removed the worktree and local branch"
			: "no worktree is kept for automatic cleanup";
	if (task.autoCleanup === "done") return "already removed the worktree and local branch";
	if (targetState !== "MERGED" && targetState !== "DROPPED")
		return `no automatic cleanup while the task is ${label(task)}`;
	if (task.noAdapter) return `keeps the worktree: remote ${REMOTE} has no forge adapter`;
	if (targetState === "MERGED" && task.handMerge)
		return "keeps the worktree: a merge recorded by hand is left to the user's cleanup";
	if (targetState === "MERGED" && !task.pr) return "keeps the worktree: the merged PR cannot be read";
	const expected = targetState === "MERGED" ? task.gated?.head : task.base;
	if (!expected || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expected))
		return "keeps the worktree: the expected branch tip cannot be read";
	if (task.checkout === repo) return "keeps the worktree: the task checkout is the main checkout";
	const gone = facts?.gone === true;
	if ((!facts || !facts.readable) && !gone)
		return `keeps the worktree: the worktree cannot be read${facts?.unreadable ? `: ${facts.unreadable}` : ""}`;
	if (!gone && facts?.wrongBranch)
		return `keeps the worktree: the worktree is on branch ${facts.branch}, not on ${task.branch}`;
	if (!gone && (facts?.dirtyCount ?? 0) > 0)
		return `keeps the worktree: the worktree is dirty with ${facts!.dirtyCount} ${facts!.dirtyCount === 1 ? "entry" : "entries"}`;
	if (!gone && facts?.attached && facts.ignoredError)
		return `keeps the worktree: its ignored files could not be listed: ${facts.ignoredError}`;
	if (!gone && facts?.attached && (facts.ignoredEntries?.length ?? 0) > 0)
		return `keeps the worktree: it holds ${facts.ignoredEntries!.length} ignored ${facts.ignoredEntries!.length === 1 ? "entry" : "entries"}`;
	let linked: string[][];
	try {
		linked = cleanupWorktrees(runner, repo);
	} catch (error) {
		if (error instanceof Refusal) return `keeps the worktree: ${error.message}`;
		throw error;
	}
	const registered = linked.find((entry) => entry[0] === `worktree ${task.checkout}`);
	if (!gone && !registered?.includes(`branch refs/heads/${task.branch}`))
		return "keeps the worktree: the worktree is not registered on its branch";
	let tip: string | undefined;
	try {
		tip = cleanupTip(runner, repo, `refs/heads/${task.branch}`);
	} catch (error) {
		if (error instanceof Refusal) return `keeps the worktree: ${error.message}`;
		throw error;
	}
	const mismatch =
		targetState === "DROPPED"
			? "keeps the worktree: the dropped branch tip differs from its base"
			: "keeps the worktree: the local branch tip differs from the merged PR head";
	if (tip !== undefined && tip !== expected) return mismatch;
	if (tip === undefined && !gone) return "keeps the worktree: the local branch tip cannot be read";
	if (!gone && facts?.commit !== expected) return mismatch;
	if (targetState === "MERGED")
		return `removes the worktree and local branch once the forge confirms the merged PR at ${expected.slice(0, 7)}`;
	const ref = `refs/heads/${task.branch}`;
	const shared = runner.exec(
		"git",
		[
			"for-each-ref",
			"--format=%(refname)%00%(symref)",
			`--contains=${expected}`,
			"refs/heads",
			"refs/tags",
			"refs/remotes",
		],
		{ cwd: repo },
	);
	const retained = shared.stdout.split("\n").some((entry) => {
		const [name, symref] = entry.split("\0");
		return name && name !== ref && symref === "";
	});
	if (shared.code !== 0 || shared.stderr.trim() || !retained)
		return "keeps the worktree and local branch: the dropped branch base is not known to be reachable from another ref";
	return gone ? "removes the local branch; the worktree is already gone" : "removes the worktree and local branch";
}

function inspect(argv: string[], runner: Runner, cwd: string, at?: Where): string {
	if (argv.length > 0) throw new Refusal("inspect takes nothing; usage: cli.ts inspect");
	const where = at ?? places(runner, cwd);
	const log = replay(where.dir);
	const all = [...log.tasks.values()];
	const tasks: InspectTask[] = all.map((task) => {
		const checkout = inspectCheckout(runner, where.repo, task, log.attachedCheckouts.has(task.checkout ?? ""));
		const common = !task.mergeIntent && !task.updateIntent;
		const dependents = all
			.filter(
				(other) => other.id !== task.id && !FINISHED.includes(other.state) && (other.after ?? []).includes(task.id),
			)
			.map((other) => other.id)
			.sort();
		return {
			id: task.id,
			state: label(task),
			stateCode: task.state,
			landing: task.landing,
			run: task.run,
			ended: task.endedRun,
			failures: task.failures,
			finished: FINISHED.includes(task.state),
			waitsOnUser: task.state === "ASKED(user)" || (task.state === "FAILED" && task.failures >= 2),
			...(task.pr && {
				pr: {
					base: task.pr.base,
					head: task.pr.head,
					...(task.prNumber !== undefined && { number: task.prNumber }),
				},
			}),
			...(task.branch !== undefined && { branch: task.branch }),
			...(task.base !== undefined && { base: task.base }),
			...(task.worktree !== undefined && { worktree: task.worktree }),
			...(checkout && { checkout }),
			autoCleanPreview: autoCleanPreview(runner, where.repo, task, checkout, task.state),
			dropAutoCleanPreview: autoCleanPreview(runner, where.repo, task, checkout, "DROPPED"),
			dependents,
			eligible: {
				drop: common && IDLE.includes(task.state),
				lift: common && task.state === "FAILED" && task.failures >= FAILURE_CAP,
				cleanup: common && CLEANUP_STATES.includes(task.state) && task.worktree === "made",
				answer: common && task.state === "ASKED(user)",
			},
			stamp: JSON.stringify({ task, checkout }),
		};
	});
	return JSON.stringify({ tasks } satisfies InspectView);
}

function ciRead(argv: string[], runner: Runner, cwd: string): string {
	if (argv.length > 0) throw new Refusal("ci takes nothing; usage: cli.ts ci");
	return JSON.stringify(readCi(runner, cwd, forgeOf(runner, cwd)));
}

function reconcile(_argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	return reconcileTasks(stateDir(runner, cwd), runner, by);
}

function cancel(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Repoctl): string {
	const { task: id } = parse(argv, {}, "cancel <task>");
	return cancelRun(stateDir(runner, cwd), runner, by, id);
}

type Command = (argv: string[], runner: Runner, cwd: string, caller: Caller, by: Repoctl) => string;

const SYNTAX: Record<string, string> = {
	claim: "claim [--pid <pid>] [--takeover <generation>]",
	add: ADD_USAGE,
	brief: "brief <task> --brief <file>",
	status: "status [--all | --short | <task>]",
	reconcile: "reconcile",
	launch: "launch <task> --model <provider/id>",
	cancel: "cancel <task>",
	round: "round <task> [--message <file>] [--model <provider/id>]",
	answer: ANSWER_USAGE,
	escalate: "escalate <task>",
	accept: "accept <task>",
	gate: "gate <task> --review <line>",
	merge: "merge <task>",
	base: "base <name>",
	request:
		"request <task> --merge --reason <reason> | request <task>[,<task>...] --merge-when-green --words <the user's sentence> | request <task> --action <action> --target <target> --reason <reason> [--command <the exact command>]",
	hold: "hold <task> --reason <why>",
	resolve: "resolve <task> --id <id> --choice <approve|deny> [--words <note>]",
	approve: "approve <task> --action <action> --target <target> --words <the user's words>",
	drop: "drop <task>",
	lift: "lift <task>",
	trust: TRUST_USAGE,
	cleanup: "cleanup <task>",
	gc: "gc",
	release: "release",
	guard: `guard <${GUARD_STATES.join("|")}>`,
	state: "state",
	ci: "ci",
	help: "help [command]",
};

const CALLER_OF: Record<string, string> = {
	claim: "--session <id>",
	state: "",
	ci: "",
	help: "",
};

const COMMAND_USAGE: Record<string, string> = Object.fromEntries(
	Object.entries(SYNTAX).map(([command, syntax]) => [
		command,
		["cli.ts", CALLER_OF[command] ?? CALLER, syntax].filter(Boolean).join(" "),
	]),
);

function help(command?: string): string {
	if (command === undefined)
		return [
			`usage: cli.ts ${CALLER} <command> [options], cli.ts help [command], or cli.ts <command> --help`,
			...Object.values(COMMAND_USAGE).map((usage) => `  ${usage}`),
		].join("\n");
	const usage = COMMAND_USAGE[command];
	if (!usage) throw new Refusal(`unknown command ${JSON.stringify(command)}; usage: cli.ts help [command]`);
	return `usage: ${usage}`;
}

export const REPOCTL_COMMANDS = {
	core: ["status", "add", "launch", "round", "gate", "merge", "request", "accept", "answer", "escalate", "cancel"],
	situational: ["base", "brief", "hold", "help"],
} as const;

const REPOCTL_CALLABLE: readonly string[] = [...REPOCTL_COMMANDS.core, ...REPOCTL_COMMANDS.situational];

const REPOCTL_SYNTAX: Record<string, string> = {
	...SYNTAX,
	status: "status [--short | --full | --all | <task>]",
	help: "help [command] | <command> --help",
};

const HELP_FLAGS = ["--help", "-h"];

const SETUP_ONLY_TYPED =
	"setup is the user's: the user types `/repoctl setup` or `/repoctl setup --check` in Pi; it prints a starter .pi/repoctl.json for the user to commit, and writes nothing";

function notRepoctls(command: string): string {
	if (command === "state" || command === "ci")
		return `${command} is the extension's own read; call ["status", "--short"] or ["status", "<task>"]`;
	if (command === "reconcile")
		return 'reconcile is the extension\'s own, run on each poll and by status; call ["status", "--short"]';
	if (command === "drop" || command === "lift" || command === "cleanup")
		return `${command} is the user's: ask the user, who types \`/repoctl ${command} <task>\``;
	if (command === "approve") return "approve is the user's: the user types `/repoctl approve <task>`";
	if (command === "trust")
		return `trust is the user's: ask the user, who types \`/repoctl trust\` (or \`/repoctl trust <task>\`) and confirms the ${CONFIG_FILE} it shows`;
	if (command === "gc") return "gc is the user's: the user types `/repoctl gc`";
	if (command === "setup") return SETUP_ONLY_TYPED;
	if (command === "claim" || command === "release" || command === "guard" || command === "resolve")
		return `${command} is managed automatically by /repoctl or /guard`;
	return `unknown repoctl command ${command}; call ["help"] for repoctl commands`;
}

function repoctlHelp(command?: string): string {
	if (command === undefined)
		return [
			"repoctl commands, given as the repoctl tool's args (the tool adds the session and generation):",
			"core:",
			...REPOCTL_COMMANDS.core.map((name) => `  ${REPOCTL_SYNTAX[name]}`),
			"situational:",
			...REPOCTL_COMMANDS.situational.map((name) => `  ${REPOCTL_SYNTAX[name]}`),
		].join("\n");
	if (!REPOCTL_CALLABLE.includes(command)) throw new Refusal(notRepoctls(command));
	return `usage: ${REPOCTL_SYNTAX[command]}`;
}

export function repoctlFacade(argv: string[]): { code: number; out: string } | undefined {
	const [command = "", ...rest] = argv;
	try {
		if (command === "help" || HELP_FLAGS.includes(command)) {
			if (rest.length === 0) return { code: 0, out: repoctlHelp() };
			if (command !== "help" || rest.length > 1) throw new Refusal(`usage: ${REPOCTL_SYNTAX.help}`);
			return { code: 0, out: repoctlHelp(HELP_FLAGS.includes(rest[0]) ? "help" : rest[0]) };
		}
		if (!REPOCTL_CALLABLE.includes(command)) throw new Refusal(notRepoctls(command));
		if (rest.length === 1 && HELP_FLAGS.includes(rest[0])) return { code: 0, out: repoctlHelp(command) };
		return undefined;
	} catch (error) {
		if (error instanceof Refusal) return { code: 1, out: `refused: ${error.message}` };
		throw error;
	}
}

const COMMANDS: Record<string, Command> = {
	add,
	brief,
	status,
	reconcile,
	launch,
	cancel,
	round,
	answer,
	escalate,
	accept,
	gate,
	merge,
	base,
	request: fileRequest,
	hold,
	resolve: resolveRequest,
	approve,
	drop,
	lift,
	trust,
	cleanup,
	gc,
	release,
	guard: guardState,
};

function callerOf(argv: string[]): { session?: string; generation?: number; rest: string[] } {
	const said: Record<string, string> = {};
	let i = 0;
	for (; argv[i] === "--session" || argv[i] === "--generation"; i += 2) {
		const name = argv[i].slice(2);
		if (argv[i + 1] === undefined || name in said) throw new Refusal(`--${name} takes one value, once`);
		said[name] = argv[i + 1];
	}
	if (said.session !== undefined && !isSession(said.session))
		throw new Refusal(`--session ${JSON.stringify(said.session)} must be a session id with no space in it`);
	if (said.generation !== undefined && !isCount(said.generation))
		throw new Refusal(`--generation ${JSON.stringify(said.generation)} must be a whole number above 0`);
	const generation = said.generation === undefined ? undefined : Number(said.generation);
	return { session: said.session, generation, rest: argv.slice(i) };
}

export function main(
	argv: string[],
	runner: Runner,
	cwd: string,
	caller: Caller = "repoctl",
	at?: Where,
): { code: number; out: string } {
	try {
		const { session, generation, rest: said } = callerOf(argv);
		const [command, ...rest] = said;
		if (command === "help" && rest.length === 1 && HELP_FLAGS.includes(rest[0]))
			return { code: 0, out: help("help") };
		if (command === "help" || command === "--help" || command === "-h") {
			if ((command === "help" && rest.length > 1) || (command !== "help" && rest.length > 0))
				throw new Refusal("usage: cli.ts help [command], cli.ts --help, or cli.ts -h");
			return { code: 0, out: help(command === "help" ? rest[0] : undefined) };
		}
		if (command && Object.hasOwn(COMMAND_USAGE, command) && rest.length === 1 && HELP_FLAGS.includes(rest[0]))
			return { code: 0, out: help(command) };
		if (command === "claim") {
			if (session === undefined || generation !== undefined)
				throw new Refusal("claim takes --session and no --generation: the claim is given its generation");
			return { code: 0, out: claim(rest, runner, cwd, caller, session) };
		}
		if (command === "setup") throw new Refusal(SETUP_ONLY_TYPED);
		if (command === "state") return { code: 0, out: state(rest, runner, cwd, at) };
		if (command === "inspect") return { code: 0, out: inspect(rest, runner, cwd, at) };
		if (command === "ci") return { code: 0, out: ciRead(rest, runner, cwd) };
		const handler = command && Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
		if (!handler)
			return {
				code: 1,
				out: `usage: cli.ts ${CALLER} <claim|${Object.keys(COMMANDS).join("|")}> [options], or cli.ts state, or cli.ts ci`,
			};
		if (session === undefined || generation === undefined)
			throw new Refusal(
				`${command} is the repoctl's: give the session and generation that hold the repoctl lease, as cli.ts ${CALLER} ${command}`,
			);
		if (command === "cleanup" && rest.length > 1) {
			userOnly(caller, "removing a worktree", "the user types `/repoctl cleanup <task>`");
			let code = 0;
			const results = rest.map((id) => {
				try {
					return cleanup([id], runner, cwd, caller, { session, generation });
				} catch (error) {
					const refused = error instanceof Refusal;
					code = Math.max(code, refused ? 1 : 2);
					return `task ${id}: ${refused ? "refused" : "error"}: ${(error as Error).message}`;
				}
			});
			return { code, out: results.join("\n") };
		}
		return { code: 0, out: handler(rest, runner, cwd, caller, { session, generation }) };
	} catch (error) {
		if (error instanceof Refusal) return { code: 1, out: `refused: ${error.message}` };
		return { code: 2, out: `error: ${(error as Error).message}` };
	}
}

export async function cli() {
	if (process.argv[2] === "wrap") await wrap(process.argv.slice(3), systemRunner);
	else {
		const result = main(process.argv.slice(2), systemRunner, process.cwd());
		process.stdout.write(`${result.out}\n`);
		process.exitCode = result.code;
	}
}

if (import.meta.main) await cli();
