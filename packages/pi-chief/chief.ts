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
	withdrawApproval,
} from "./approvals.ts";
import {
	closingBody,
	contract,
	fallbackDelivery,
	mergeApproved,
	prDelivery,
	type Round,
	reportBefore,
	usableBrief,
} from "./contract.ts";
import { automaticCleanup, cleanupTask, gateTask, mergeTask } from "./delivery.ts";
import { type Forge, ForgeUnavailable, githubForge, readBranchRules } from "./forge.ts";
import {
	alreadyAsked,
	branchName,
	changed,
	checkoutChanged,
	commitEvent as commit,
	detached,
	fetchCut,
	holdsMerges,
	look,
	onRemote,
	places,
	prepareWorktree,
	remoteDefault,
	remoteGit,
	stateDir,
	topOf,
	withRemote,
	worktreePrepared,
} from "./git.ts";
import { GUARD_OFF } from "./guard-protocol.ts";
import { cancelRun, identity, processes, reconcile as reconcileTasks, request, seenIn, wrap } from "./process.ts";
import { systemRunner } from "./runner.ts";
import { readCi, renderStatus, type StatusView, stateView } from "./status.ts";
import {
	acquire,
	carriable,
	comesAfter,
	config,
	free,
	GUARD_STATES,
	guard,
	isDeadline,
	isSession,
	label,
	leaseLabel,
	needsCommit,
	nextSession,
	noSession,
	ordered,
	replay,
	room,
	runDirOf,
	SOURCE_LIST,
	unmade,
	writePrivate,
} from "./store.ts";
import {
	type AnswerSource,
	type Caller,
	type Checkout,
	type Chief,
	type ChiefEvent,
	type CiRead,
	FINISHED,
	Held,
	type Identity,
	LANDINGS,
	type Lease,
	type Looked,
	ownWorktree,
	type Places,
	REMOTE,
	Refusal,
	type Result,
	type Runner,
	SOURCE_KINDS,
	type StateView,
	type Task,
	UNBORN,
	UNFENCED,
	type Unstamped,
} from "./types.ts";

export { runDirOf, systemRunner, wrap };
export { CHIEF_CLI } from "./runner.ts";
export { answerLines } from "./status.ts";
export type { Caller, CiRead, Result, Runner, StateView };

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
		throw new Refusal(`${(error as Error).message}; usage: chief.ts ${usage}`);
	}
	if (given.takeover !== undefined)
		userOnly(caller, "a takeover of the chief lease", "the user types `/chief` and confirms it");
	const at = places(runner, cwd);
	const holder = identity(runner, given.pid === undefined ? process.pid : Number(given.pid));
	if (holder.start === null)
		throw new Refusal(
			`process ${holder.pid} is not seen running: the chief lease is held by a session's running process`,
		);
	let generation = 0;
	let over: Lease | undefined;
	commit(at.dir, runner, UNFENCED, (_tasks, lease) => {
		if (given.takeover !== undefined && !(lease?.held && lease.generation === Number(given.takeover)))
			throw new Refusal(
				`the takeover was confirmed for generation ${given.takeover} of the chief lease, which is no longer held: ${leaseLabel(lease)}`,
			);
		if (lease?.held) {
			const table = processes(runner);
			const is = table ? seenIn(table, lease.holder) : "unclear";
			if (is !== "gone") {
				if (given.takeover === undefined)
					throw new Refusal(
						`the chief lease is held: ${leaseLabel(lease)}, and its process ${is === "live" ? "is running" : "cannot be told to be gone"}; only the user can confirm a takeover`,
					);
				over = lease;
			}
		}
		generation = (lease?.generation ?? 0) + 1;
		return { type: "lease-claimed", session, generation, holder, ...(over ? { takeover: true as const } : {}) };
	});
	const from = over ? `, taken over from session ${over.session} (generation ${over.generation})` : "";
	return `chief lease: session ${session} holds generation ${generation}${from}`;
}

function release(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	if (argv.length > 0)
		throw new Refusal("release takes nothing; usage: chief.ts --session <id> --generation <n> release");
	commit(stateDir(runner, cwd), runner, by, () => ({ type: "lease-released", ...by }));
	return "chief lease: free";
}

function guardState(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	const want = GUARD_STATES.find((known) => known === argv[0]);
	if (!want || argv.length !== 1) throw new Refusal(`usage: chief.ts ${CALLER} guard <${GUARD_STATES.join("|")}>`);
	userOnly(
		caller,
		"the guard state of the chief's session",
		"it is read from guard in that session: the user types `/guard on` or `/guard off` there",
	);
	commit(stateDir(runner, cwd), runner, by, (_tasks, lease) =>
		lease!.unguarded === (want === GUARD_OFF) ? undefined : { type: "lease-guard", ...by, guard: want },
	);
	return want === GUARD_OFF
		? "chief lease: guard off; a run started from now is unguarded, and a run that is live stays guarded if it started so"
		: "chief lease: guard on; a run started from now is guarded, and a run that is live stays unguarded if it started so";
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
		throw new Refusal(`${(error as Error).message}; usage: chief.ts ${usage}`);
	}
}

function checkInPlace(runner: Runner, cwd: string, branch: string): void {
	const rules = readBranchRules(forgeOf(runner), cwd, branch);
	if (rules instanceof ForgeUnavailable)
		throw new Refusal(
			`cannot read branch rules for ${branch}: ${rules.message}; the token may lack permission to read branch protection`,
		);
	if (rules?.prOnly) throw new Refusal(`branch ${branch} requires a PR; use the pr landing`);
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
	const base = given.base ?? fallback;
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
	const noAdapter = forgeOf(runner).deliveryCommands(cwd, REMOTE, base, head) === null;
	return { base, head, issues: issues.map(Number), ...(noAdapter && { noAdapter: true as const }) };
}

function base(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	if (argv.length !== 1 || argv[0].startsWith("-")) throw new Refusal("usage: chief.ts base <name>");
	const [name] = argv;
	const { repo, dir } = places(runner, cwd);
	commit(dir, runner, by, () => undefined);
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

function add(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task, values, given, lists } = parse(
		argv,
		{ landing: "string", brief: "string" },
		"add <task> --landing <landing> --brief <file> [--deadline <minutes>] [--base <branch>] [--head <branch>] [--issue <n>]... [--after <task>[,<task>]]...",
		["deadline", "base", "head"],
		["issue", "after"],
	);
	const after = [...new Set((lists.after ?? []).flatMap((list) => list.split(",")))];
	const badAfter = after.find((name) => !/^[a-z0-9][a-z0-9-]*$/.test(name));
	if (badAfter !== undefined) throw new Refusal(`--after ${JSON.stringify(badAfter)} must name a task id`);
	const deadline =
		given.deadline === undefined ? undefined : /^\d+$/.test(given.deadline) ? Number(given.deadline) : Number.NaN;
	if (deadline !== undefined && !isDeadline(deadline))
		throw new Refusal(`--deadline ${JSON.stringify(given.deadline)} must be a whole number of minutes above 0`);
	if (!/^[a-z0-9][a-z0-9-]*$/.test(task))
		throw new Refusal(`task id ${JSON.stringify(task)} must match [a-z0-9][a-z0-9-]*`);
	const landing = LANDINGS.find((known) => known === values.landing);
	if (!landing) throw new Refusal(`landing ${values.landing} is not built; built landings: ${LANDINGS.join(", ")}`);
	const prOnly = ["base", "head", "issue"].find((name) => given[name] !== undefined);
	if (landing !== "pr" && prOnly) throw new Refusal(`--${prOnly} is taken only with --landing pr`);
	const pr = landing === "pr" ? prTask(runner, cwd, task, given, lists.issue ?? []) : undefined;
	if (landing === "in-place") {
		const now = look(runner, cwd);
		if (typeof now === "string") throw new Refusal(`checkout ${cwd} cannot be read: ${now}`);
		checkInPlace(runner, cwd, now.at.branch);
	}
	if (!existsSync(values.brief)) throw new Refusal(`there is no brief at ${values.brief}`);
	const brief = readFileSync(values.brief, "utf8");
	const dir = stateDir(runner, cwd);
	commit(dir, runner, by, (tasks) => {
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
			...(deadline === undefined ? {} : { deadline }),
			...(after.length ? { after } : {}),
		};
	});
	return `task ${task}: QUEUED${pr?.noAdapter ? `; remote ${REMOTE} has no forge adapter, so the script makes no call to that forge for it and the chief accepts it on its report` : ""}`;
}

const forgeOf = (runner: Runner): Forge => runner.forge ?? githubForge(runner.exec.bind(runner), REMOTE);

function start(
	{ repo, dir }: Pick<Places, "repo" | "dir">,
	runner: Runner,
	by: Chief,
	id: string,
	type: "launch" | "round" | "answer",
	reserve: (run: {
		task: Task;
		tasks: Map<string, Task>;
		session: string;
		launcher: Identity;
		brief: string;
		found?: Checkout;
	}) => Unstamped<ChiefEvent>,
): string {
	const launcher = identity(runner, process.pid);
	let brief = "";
	let afterReport = false;
	let lost: Round["lost"];
	let moved: string | undefined;
	const task = commit(dir, runner, by, (tasks, lease) => {
		brief = usableBrief(dir, id);
		const before = tasks.get(id)!;
		guard(before, type);
		if (type === "launch") ordered(tasks, before);
		room(tasks, before, before.checkout, config(dir).liveCap);
		let now: Looked | undefined;
		if (before.run > 0 && !(unmade(before) && before.state === "FAILED")) {
			free(tasks, before, before.checkout);
			now = look(runner, before.checkout!);
			moved = changed(before, now);
		}
		if (before.broken) lost = { ended: before.broken };
		afterReport = type === "round" && before.state === "REPORTED";
		const found = now === undefined || typeof now === "string" ? undefined : now.at;
		const event = reserve({ task: before, tasks, session: nextSession(before), launcher, brief, found });
		if (event.type === "launch") holdsMerges(runner, repo, tasks, before, event.as.commit);
		if (moved === undefined) return lease?.unguarded ? { ...event, guard: GUARD_OFF } : event;
		if (alreadyAsked(before.finding, before.detail, moved, found)) return undefined;
		return checkoutChanged(id, moved, now!);
	}).get(id)!;
	if (moved !== undefined) throw new Refusal(`task ${id} is now ASKED(user), and no run was started: ${moved}`);
	let pid: number | undefined;
	try {
		const { ciFixCap: cap, contractNotes } = config(dir);
		const defaultBranch = () => remoteDefault(runner, repo);
		const delivery =
			task.pr && !task.noAdapter
				? prDelivery(
						task,
						forgeOf(runner).deliveryCommands(repo, REMOTE, task.pr.base, task.pr.head),
						cap,
						defaultBranch,
					)
				: undefined;
		const closing = task.noAdapter ? closingBody(task.pr!, defaultBranch) : [];
		if (unmade(task)) prepareWorktree(dir, runner, repo, by, task);
		commit(dir, runner, by, (tasks) => {
			const now = tasks.get(id)!;
			if (now.state !== "LAUNCHING" || now.run !== task.run)
				throw new Error(`task ${id} is no longer launching run ${task.run}; nothing was started`);
			const taskDir = join(dir, "tasks", id);
			const runDir = runDirOf(dir, id, task.run);
			mkdirSync(runDir, { recursive: true, mode: 0o700 });
			const scratch = join(taskDir, "scratch");
			mkdirSync(scratch, { recursive: true, mode: 0o700 });
			if (lost) lost.report = reportBefore(dir, id, task.run);
			const round = task.run > 1 ? { brought: task.brought, lost } : undefined;
			const prepared = worktreePrepared(dir, id);
			const merging = now.noAdapter && afterReport ? mergeApproved(now) : undefined;
			const lines = now.noAdapter ? fallbackDelivery(now, closing, cap, merging) : delivery;
			writePrivate(
				join(taskDir, "contract.md"),
				contract(now, brief, join(runDir, "report.md"), scratch, prepared, lines, contractNotes, round, merging),
			);
			pid = runner.startWrapper(dir, id, task.run, task.checkout!);
			return { type: "wrapper-started", task: id, run: task.run, wrapper: identity(runner, pid) };
		});
	} catch (error) {
		const detail = (error as Error).message;
		commit(dir, runner, UNFENCED, (tasks) => {
			const now = tasks.get(id)!;
			if (now.state !== "LAUNCHING" || now.run !== task.run || pid !== undefined) return undefined;
			return { type: "launch-failed", task: id, run: task.run, detail };
		});
		throw error;
	}
	return `task ${id}: LAUNCHING run ${task.run}${task.unguarded ? ", unguarded" : ""} (wrapper pid ${pid})`;
}

function launch(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id, values } = parse(argv, { model: "string" }, "launch <task> --model <provider/id>");
	const at = places(runner, cwd);
	const top = runner.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
	if (top.code !== 0) throw new Refusal(`${cwd} has no working tree: ${top.stderr.trim()}`);
	const here = topOf(top);
	const requested = request(at.dir, runner, by, id, "launch");
	ordered(replay(at.dir).tasks, requested);
	let checkedBranch: string | undefined;
	if (requested.landing === "in-place") {
		const before = look(runner, here);
		if (typeof before === "string") throw new Refusal(`checkout ${here} cannot be read: ${before}`);
		checkedBranch = before.at.branch;
		checkInPlace(runner, here, checkedBranch);
	}
	const cut = requested.pr && fetchCut(runner, at.repo, requested.pr);
	return start(at, runner, by, id, "launch", ({ task, tasks, session, launcher }) => {
		const now = look(runner, here);
		if (typeof now === "string") throw new Refusal(`checkout ${here} cannot be read: ${now}`);
		if (task.landing === "in-place" && now.at.branch !== checkedBranch)
			throw new Refusal(
				`branch changed from ${checkedBranch} to ${now.at.branch} after the forge check; no run started`,
			);
		const reserved = { type: "launch" as const, task: id, run: task.run + 1, session, model: values.model, launcher };
		if (!ownWorktree(task.landing)) return { ...reserved, checkout: here, as: now.at };
		const checkout = join(realpathSync(at.worktrees), id);
		const branch = task.pr?.head ?? id;
		const refused = (why: string) =>
			new Refusal(
				`task ${id} has landing ${task.landing}, which is given a new worktree and branch, and ${why}; nothing was touched`,
			);
		if (!cut && now.at.commit === UNBORN) throw refused(`${here} has no commit to make them from`);
		const pending = cut ? undefined : unacceptedInPlace(tasks, here);
		if (pending)
			throw refused(
				`${here}, the checkout it would be made from, has in-place task ${pending.id} (${label(pending)}), not yet accepted or dropped, whose commits it would take as its base`,
			);
		if (lstatSync(checkout, { throwIfNoEntry: false })) throw refused(`${checkout} exists already`);
		if (runner.exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: at.repo }).code === 0)
			throw refused(`branch ${branch} exists already`);
		return { ...reserved, checkout, as: { branch, commit: cut || now.at.commit, tree: "" } };
	});
}

const unacceptedInPlace = (tasks: Map<string, Task>, checkout: string) =>
	[...tasks.values()].find(
		(other) =>
			other.landing === "in-place" &&
			other.run > 0 &&
			other.checkout === checkout &&
			!FINISHED.includes(other.state),
	);

function round(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id, given } = parse(argv, {}, "round <task> [--message <file>]", ["message"]);
	const at = places(runner, cwd);
	request(at.dir, runner, by, id, "round");
	let message: string | undefined;
	if (given.message !== undefined) {
		if (!existsSync(given.message)) throw new Refusal(`there is no message at ${given.message}`);
		message = readFileSync(given.message, "utf8");
		if (!message.trim()) throw new Refusal(`the message at ${given.message} says nothing`);
		carriable(message, `the message at ${given.message}`);
	}
	return start(at, runner, by, id, "round", ({ task, session, launcher }) => {
		if ((task.state === "REPORTED" || task.state === "GATED") && message === undefined)
			throw new Refusal(
				`task ${id} is ${task.state}: a round on it needs --message <file> saying what the run is to do`,
			);
		return { type: "round", task: id, session, launcher, ...(message === undefined ? {} : { message }) };
	});
}

function answer(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	const usage = `answer <task> --question <the question> --answer <the answer> --source <${SOURCE_KINDS.join("|")}> --ref <where> | --words <the user's answer>`;
	const { task: id, given } = parse(argv, {}, usage, ["question", "answer", "source", "ref", "words"]);
	const { words } = given;
	const at = places(runner, cwd);
	request(at.dir, runner, by, id, "answer");
	const chiefParts = [given.question, given.answer, given.source, given.ref];
	if (words !== undefined && chiefParts.some((part) => part !== undefined))
		throw new Refusal(
			`give either the chief's --answer with its --question, --source and --ref, or the user's --words; usage: chief.ts ${usage}`,
		);
	if (words !== undefined) {
		userOnly(
			caller,
			"an answer in the user's words",
			"the user types `/chief answer <task> <words>`, and the chief answers from a named source with --source and --ref, or escalates",
		);
		const text = words.trim();
		carriable(text, "the user's answer");
		return start(at, runner, by, id, "answer", ({ session, launcher, found }) => ({
			type: "answer",
			task: id,
			session,
			by: "user",
			words: text,
			found,
			launcher,
		}));
	}
	const question = given.question?.trim();
	const text = given.answer?.trim();
	if (!question || !text)
		throw new Refusal(
			`the chief's answer needs --question <the question> and --answer <the answer>; usage: chief.ts ${usage}`,
		);
	carriable(question, "the chief's question");
	carriable(text, "the chief's answer");
	const source = namedSource(given.source, given.ref?.trim(), at);
	const model =
		process.env.PI_PROVIDER && process.env.PI_MODEL
			? `${process.env.PI_PROVIDER}/${process.env.PI_MODEL}`
			: "unknown";
	const cap = config(at.dir).answerCap;
	return start(at, runner, by, id, "answer", ({ task, session, launcher }) => {
		const count = task.answers.length;
		if (task.state === "ASKED(chief)" && count >= cap)
			throw new Refusal(
				`the chief has answered task ${id} ${count} ${count === 1 ? "time" : "times"}, its cap (answerCap ${cap}): escalate the question to the user`,
			);
		return { type: "answer", task: id, session, by: "chief", words: text, question, source, model, launcher };
	});
}

function namedSource(kind: string | undefined, ref: string | undefined, at: Places): AnswerSource {
	if (kind === undefined || !ref)
		throw new Refusal(
			`the chief answers only from a named source: give --source <${SOURCE_KINDS.join("|")}> and --ref <where>, or escalate the question to the user`,
		);
	const known = SOURCE_KINDS.find((candidate) => candidate === kind);
	if (!known)
		throw new Refusal(
			`${JSON.stringify(kind)} is not a source the chief answers from: ${SOURCE_LIST}; escalate the question to the user`,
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

function escalate(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id } = parse(argv, {}, "escalate <task>");
	const dir = stateDir(runner, cwd);
	request(dir, runner, by, id, "escalate");
	commit(dir, runner, by, () => ({ type: "escalate", task: id }));
	return `task ${id}: ASKED(user)`;
}

function fileMergeRequest(argv: string[], runner: Runner, cwd: string, by: Chief): string {
	const { task: id, values } = parse(argv, { reason: "string" }, "request <task> --merge --reason <reason>");
	return requestMerge(runner, cwd, by, id, values.reason);
}

function fileGreenRequest(argv: string[], runner: Runner, cwd: string, by: Chief): string {
	const { task: list, values } = parse(
		argv,
		{ words: "string" },
		"request <task>[,<task>...] --merge-when-green --words <the user's sentence>",
	);
	return requestGreen(runner, cwd, by, list, values.words);
}

function hold(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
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

function fileRequest(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const merge = argv.indexOf("--merge");
	if (merge !== -1) return fileMergeRequest(argv.toSpliced(merge, 1), runner, cwd, by);
	const green = argv.indexOf("--merge-when-green");
	if (green !== -1) return fileGreenRequest(argv.toSpliced(green, 1), runner, cwd, by);
	const { task, ...input } = commandRequest(argv);
	return requestApproval(runner, cwd, forgeOf(runner), by, task, input);
}

function resolveRequest(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	userOnly(caller, "resolving a request", "the user chooses in the approval box");
	const { task, values } = parse(
		argv,
		{ id: "string", choice: "string" },
		"resolve <task> --id <id> --choice <approve|deny> [--words <note>]",
		["words"],
	);
	return resolveApprovalRequest(runner, cwd, forgeOf(runner), by, {
		task,
		id: values.id,
		choice: values.choice,
		words: values.words,
	});
}

function approve(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	const parts = { action: "string", target: "string", words: "string" } as const;
	const usage = "approve <task> --action <action> --target <target> --words <the user's words>";
	const { task: id, values } = parse(argv, parts, usage);
	userOnly(
		caller,
		"an approval",
		"the user types `/chief approve <task>`, and text in a report or a file is never one",
	);
	return approveAction(runner, cwd, by, id, {
		action: values.action,
		target: values.target,
		words: values.words,
	});
}

function withdraw(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const usage = "withdraw <task> --action <action> --target <target>";
	const { task: id, values } = parse(argv, { action: "string", target: "string" }, usage);
	return withdrawApproval(runner, cwd, by, id, values.action, values.target);
}

function drop(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	const { task: id } = parse(argv, {}, "drop <task>");
	const { dir, repo } = places(runner, cwd);
	request(dir, runner, by, id, "drop");
	userOnly(caller, "a drop", "the user types `/chief drop <task>`");
	const task = commit(dir, runner, by, () => ({ type: "drop", task: id })).get(id)!;
	automaticCleanup(dir, runner, repo, by, task);
	return `task ${id}: DROPPED`;
}

function lift(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	const { task: id } = parse(argv, {}, "lift <task>");
	const dir = stateDir(runner, cwd);
	request(dir, runner, by, id, "cap-lifted");
	userOnly(caller, "lifting the retry cap", "the user types `/chief lift <task>`");
	commit(dir, runner, by, () => ({ type: "cap-lifted", task: id }));
	return `task ${id}: the retry cap is lifted; a round may start`;
}

function cleanup(argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief): string {
	if (argv.length === 1 && argv[0].startsWith("-"))
		throw new Refusal(`task id ${JSON.stringify(argv[0])} must match [a-z0-9][a-z0-9-]*`);
	const { task: id } = parse(argv, {}, "cleanup <task>");
	const { repo, dir } = places(runner, cwd);
	request(dir, runner, by, id, "cleanup");
	userOnly(caller, "removing a worktree", "the user types `/chief cleanup <task>`");
	return cleanupTask(dir, runner, repo, by, id);
}

function gate(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id, given } = parse(argv, {}, "gate <task> --review <line>", ["review"]);
	return gateTask(runner, cwd, forgeOf(runner), by, id, given.review);
}

function merge(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id } = parse(argv, {}, "merge <task>");
	return mergeTask(runner, cwd, forgeOf(runner), by, id);
}

function accept(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id } = parse(argv, {}, "accept <task>");
	const dir = stateDir(runner, cwd);
	request(dir, runner, by, id, "accept");
	let moved: string | undefined;
	const task = commit(dir, runner, by, (tasks) => {
		const task = tasks.get(id)!;
		guard(task, "accept");
		free(tasks, task, task.checkout);
		const now = look(runner, task.checkout!);
		moved = changed(task, now);
		if (moved !== undefined) return checkoutChanged(id, moved, now);
		const { at } = now as Exclude<Looked, string>;
		const { base, checkout } = task;
		if (task.landing !== "none" && at.commit !== base && base !== UNBORN) {
			const behind = runner.exec("git", ["merge-base", "--is-ancestor", base!, at.commit], { cwd: checkout });
			if (behind.code !== 0)
				throw new Refusal(
					`${needsCommit(task)}: ${at.commit} does not have ${base}, the commit the task was launched at, behind it`,
				);
		}
		return { type: "accept", task: id, found: at };
	}).get(id)!;
	if (moved !== undefined) throw new Refusal(`task ${id} is now ASKED(user), and was not accepted: ${moved}`);
	return `task ${id}: ACCEPTED at commit ${task.accepted}`;
}

function status(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	if (argv.length > 1 || (argv.length === 1 && argv[0].startsWith("-") && !["--all", "--short"].includes(argv[0])))
		throw new Refusal(
			"status takes nothing, --all, --short or a task; usage: chief.ts status [--all | --short | <task>]",
		);
	const view: StatusView =
		argv[0] === "--all"
			? { mode: "all" }
			: argv[0] === "--short"
				? { mode: "short" }
				: argv.length === 1
					? { mode: "task", taskId: argv[0] }
					: { mode: "default" };
	return renderStatus(runner, cwd, forgeOf(runner), by, view);
}

function state(argv: string[], runner: Runner, cwd: string): string {
	if (argv.length > 0) throw new Refusal("state takes nothing; usage: chief.ts state");
	return JSON.stringify(stateView(runner, cwd));
}

function ciRead(argv: string[], runner: Runner, cwd: string): string {
	if (argv.length > 0) throw new Refusal("ci takes nothing; usage: chief.ts ci");
	return JSON.stringify(readCi(runner, cwd, forgeOf(runner)));
}

function reconcile(_argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	return reconcileTasks(stateDir(runner, cwd), runner, by);
}

function cancel(argv: string[], runner: Runner, cwd: string, _caller: Caller, by: Chief): string {
	const { task: id } = parse(argv, {}, "cancel <task>");
	return cancelRun(stateDir(runner, cwd), runner, by, id);
}

function attach(argv: string[], runner: Runner, cwd: string): string {
	const { task: id } = parse(argv, {}, "attach <task>");
	if (!runner.hasTerminal())
		throw new Refusal(
			`attach opens the session of task ${id} interactively, and this process has no terminal: the user runs \`chief.ts attach ${id}\` in a terminal of their own`,
		);
	const dir = stateDir(runner, cwd);
	if (!existsSync(dir)) throw new Refusal(`there is no task ${id}; add it first`);
	request(dir, runner, UNFENCED, id, "attach", (task, tasks) => {
		const checkout = tasks.get(id)?.checkout;
		return task.id === id || (checkout !== undefined && task.checkout === checkout);
	});
	const holder = identity(runner, process.pid);
	const group = processes(runner)?.get(process.pid)?.pgid;
	if (holder.start === null || group === undefined)
		throw new Refusal(
			`this process is not seen in the process table, so task ${id} could not be told to be attached`,
		);
	let release: () => void;
	mkdirSync(join(dir, "tasks", id), { recursive: true, mode: 0o700 });
	try {
		release = acquire(join(dir, "tasks", id, "run.lock"), 0);
	} catch (error) {
		if (!(error instanceof Held)) throw error;
		throw new Refusal(`a process holds the run lock of task ${id}, as a run of it or another attach does`);
	}
	try {
		const task = commit(dir, runner, UNFENCED, (tasks) => {
			const task = tasks.get(id)!;
			guard(task, "attach");
			if (task.opened === undefined) throw new Refusal(noSession(task));
			free(tasks, task, task.checkout);
			const now = look(runner, task.checkout!);
			if (typeof now === "string")
				throw new Refusal(
					`checkout ${task.checkout} of task ${id} cannot be read: ${now}; its session is opened nowhere else`,
				);
			return { type: "attach", task: id, holder, group };
		}).get(id)!;
		const { opened: session, checkout } = task as Required<Task>;
		let exit: number | undefined;
		let failure: unknown;
		try {
			exit = runner.openSession(session, checkout);
		} catch (error) {
			failure = error;
		}
		let recorded = false;
		const after = commit(dir, runner, UNFENCED, (tasks) => {
			const current = tasks.get(id)!;
			const mine = current.attached?.holder.pid === holder.pid && current.attached.holder.start === holder.start;
			recorded = current.state === "ATTACHED" && mine;
			return recorded ? detached(runner, current) : undefined;
		}).get(id)!;
		if (failure) throw failure;
		if (!recorded)
			throw new Error(
				`the session ${session} of task ${id} is over, and its detach was not this command's to record: the log no longer shows this attach; the task is ${label(after)}`,
			);
		const how = exit === 0 ? "" : `; pi exited with status ${exit}`;
		const found = after.state === "ASKED(user)" && after.finding ? `: ${after.detail}` : "";
		return `task ${id}: detached from session ${session}${how}; the task is ${label(after)}${found}`;
	} finally {
		release();
	}
}

type Command = (argv: string[], runner: Runner, cwd: string, caller: Caller, by: Chief) => string;

const COMMANDS: Record<string, Command> = {
	add,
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
	withdraw,
	drop,
	lift,
	cleanup,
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
	caller: Caller = "chief",
): { code: number; out: string } {
	try {
		const { session, generation, rest: said } = callerOf(argv);
		const [command, ...rest] = said;
		if (command === "claim") {
			if (session === undefined || generation !== undefined)
				throw new Refusal("claim takes --session and no --generation: the claim is given its generation");
			return { code: 0, out: claim(rest, runner, cwd, caller, session) };
		}
		if (command === "state") return { code: 0, out: state(rest, runner, cwd) };
		if (command === "ci") return { code: 0, out: ciRead(rest, runner, cwd) };
		if (command === "attach") {
			if (session !== undefined || generation !== undefined)
				throw new Refusal(
					"attach takes no --session and no --generation: it is the user's, typed at a terminal of their own, whoever is the chief",
				);
			return { code: 0, out: attach(rest, runner, cwd) };
		}
		const handler = command && Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
		if (!handler)
			return {
				code: 1,
				out: `usage: chief.ts ${CALLER} <claim|${Object.keys(COMMANDS).join("|")}> [options], or chief.ts state, or chief.ts ci, or chief.ts attach <task>`,
			};
		if (session === undefined || generation === undefined)
			throw new Refusal(
				`${command} is the chief's: give the session and generation that hold the chief lease, as chief.ts ${CALLER} ${command}`,
			);
		if (command === "cleanup" && rest.length > 1) {
			userOnly(caller, "removing a worktree", "the user types `/chief cleanup <task>`");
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
