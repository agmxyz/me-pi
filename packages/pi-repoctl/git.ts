import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type Forge, remoteForge } from "./forge.ts";
import {
	commit as commitStore,
	isIdentity,
	label,
	parseConfig,
	refuseDirectoryPattern,
	writePrivate,
} from "./store.ts";
import {
	type Checkout,
	CONFIG_FILE,
	FINISHED,
	type Identity,
	isPlainTask,
	LIVE,
	type Looked,
	type Places,
	type PrFields,
	REMOTE,
	Refusal,
	type RepoConfig,
	type Repoctl,
	type RepoctlEvent,
	type Result,
	type Runner,
	type Task,
	UNTOUCHED,
	UncertainRemoval,
	type Unstamped,
	WRITING,
} from "./types.ts";
import { holds, lookPlain, plainPlaces } from "./workspace.ts";

const STDERR_KEPT = 2000;

export function stderrEnd({ stderr }: Pick<Result, "stderr">): string {
	const said = stderr.trim();
	return said.length <= STDERR_KEPT ? said : `[cut to the last ${STDERR_KEPT} characters] ${said.slice(-STDERR_KEPT)}`;
}

const sameCheckout = (a: Checkout | undefined, b: Checkout | undefined) =>
	a === b || (!!a && !!b && a.branch === b.branch && a.commit === b.commit && a.tree === b.tree);

function hasGitMarker(cwd: string): boolean {
	let current = resolve(cwd);
	for (;;) {
		if (lstatSync(join(current, ".git"), { throwIfNoEntry: false })) return true;
		const parent = dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

export function places(runner: Runner, cwd: string): Places {
	const out = runner.exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd });
	if (out.code !== 0) {
		if (out.code === 128 && !hasGitMarker(cwd)) return plainPlaces(cwd);
		throw new Refusal(`${cwd} is not in a git checkout: ${stderrEnd(out)}`);
	}
	const repo = dirname(out.stdout.trim());
	const worktrees = `${repo}.worktrees`;
	return { kind: "git", repo, worktrees, dir: join(worktrees, ".repoctl") };
}

export const stateDir = (runner: Runner, cwd: string) => places(runner, cwd).dir;

export const configRef = (task: Pick<Task, "pr"> | undefined) =>
	task?.pr ? `refs/remotes/${REMOTE}/${task.pr.base}` : "HEAD";

export function repoConfig(runner: Runner, { kind, repo }: Pick<Places, "kind" | "repo">, ref = "HEAD"): RepoConfig {
	return committedConfig(runner, kind, repo, ref);
}

export function committedConfig(runner: Runner, kind: Places["kind"], repo: string, ref = "HEAD"): RepoConfig {
	const empty: RepoConfig = { ref, settings: parseConfig("{}") };
	if (kind === "plain") return empty;
	if (
		ref !== "HEAD" &&
		runner.exec("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: repo }).code !== 0
	)
		throw new Refusal(`${ref} names no commit, so ${CONFIG_FILE} cannot be read from it`);
	const blob = runner.exec("git", ["rev-parse", "--verify", "--quiet", `${ref}:${CONFIG_FILE}`], { cwd: repo });
	if (blob.code !== 0) return empty;
	const shown = runner.exec("git", ["cat-file", "blob", blob.stdout.trim()], { cwd: repo });
	if (shown.code !== 0) throw new Error(`git could not read ${CONFIG_FILE} at ${ref} of ${repo}: ${stderrEnd(shown)}`);
	const text = shown.stdout;
	try {
		const settings = parseConfig(text);
		refuseDirectoryPatterns(runner, repo, ref, settings.protect);
		return { ref, settings, sha256: createHash("sha256").update(text).digest("hex"), text };
	} catch (error) {
		if (error instanceof Refusal) throw new Refusal(`${error.message} (at ${ref})`);
		throw error;
	}
}

function refuseDirectoryPatterns(runner: Runner, repo: string, ref: string, protect: string[]): void {
	for (const pattern of protect) {
		if (/[*?]/.test(pattern) || protect.includes(`${pattern}/**`)) continue;
		const listed = runner.exec("git", ["--literal-pathspecs", "ls-tree", ref, "--", pattern], { cwd: repo });
		if (listed.code !== 0)
			throw new Refusal(`git could not list ${pattern} at ${ref} of ${repo}: ${stderrEnd(listed)}`);
		if (listed.stdout.split("\t")[0].split(" ")[1] === "tree") refuseDirectoryPattern(pattern);
	}
}

export const forgeOf = (runner: Runner, cwd: string): Forge =>
	runner.forge ?? remoteForge(runner.exec.bind(runner), cwd, REMOTE);

const STATUS = ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"];

const BEFORE_PATH: Record<string, number> = { "1": 8, "2": 9, u: 10, "?": 1 };

export const topOf = (out: Result) => out.stdout.replace(/\n$/, "");

export function look(runner: Runner, checkout: string): Looked {
	const top = runner.exec("git", ["rev-parse", "--show-toplevel"], { cwd: checkout });
	if (top.code !== 0) {
		if (existsSync(checkout)) {
			const common = runner.exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
				cwd: checkout,
			});
			if (common.code === 128 && !hasGitMarker(checkout)) return lookPlain(checkout);
		}
		return existsSync(checkout) ? `git finds no working tree there: ${stderrEnd(top)}` : "the directory is gone";
	}
	if (topOf(top) !== checkout) return `it is no longer the top of a working tree, which is ${topOf(top)}`;
	const out = runner.exec("git", STATUS, { cwd: checkout });
	if (out.code !== 0) return `git status failed there: ${stderrEnd(out)}`;
	const entries = out.stdout.split("\0").filter(Boolean);
	const header = (name: string) => entries.find((line) => line.startsWith(`# branch.${name} `))?.split(" ")[2];
	const [branch, commit] = [header("head"), header("oid")];
	if (!branch || !commit) return "git status named no branch or commit there";
	const changes: string[] = [];
	const seen = createHash("sha256");
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		const fields = entry.split(" ");
		const before = BEFORE_PATH[fields[0]];
		if (before === undefined) continue;
		const path = fields.slice(before).join(" ");
		const from = fields[0] === "2" ? entries[++i] : undefined;
		try {
			seen.update(`${entry}\0${from ?? ""}\0${holds(join(checkout, path))}\0`);
		} catch (error) {
			return `${path}, which git status lists there, could not be read: ${(error as Error).message}`;
		}
		changes.push(`${fields[0] === "?" ? "??" : fields[1]} ${path}${from === undefined ? "" : ` (was ${from})`}`);
	}
	return { at: { branch, commit, tree: changes.length > 0 ? seen.digest("hex") : "" }, changes };
}

export const commitEvent = (
	dir: string,
	runner: Runner,
	by: Repoctl | undefined,
	make: Parameters<typeof commitStore>[3],
) =>
	commitStore(dir, runner, by, make, (checkout) => {
		const now = look(runner, checkout);
		return typeof now === "string" ? undefined : now.at;
	});

export const commitWhileLaunching = (
	dir: string,
	runner: Runner,
	by: Repoctl,
	{ id, run }: Task,
	step: (now: Task) => Unstamped<RepoctlEvent> | undefined,
) =>
	commitEvent(dir, runner, by, (tasks) => {
		const now = tasks.get(id)!;
		if (now.state !== "LAUNCHING" || now.run !== run)
			throw new Error(`task ${id} is no longer launching run ${run}; nothing was started`);
		return step(now);
	});

const LISTED = 20;

const listedLines = (lines: string[]) => [
	...lines.slice(0, LISTED).map((line) => line.slice(0, 300)),
	...(lines.length > LISTED ? [`and ${lines.length - LISTED} more`] : []),
];

export function changed(task: Task, now: Looked): string | undefined {
	const where = `checkout ${task.checkout}`;
	if (typeof now === "string") return `${where} cannot be read: ${now}; ${UNTOUCHED}`;
	const { at } = now;
	const { finding } = task;
	if (!finding) return mismatch(task, now, where);
	if (sameCheckout(at, finding.shown)) return undefined;
	return (
		mismatch(task, now, where) ??
		`${where} is no longer as the user was last shown it: it is as recorded again, on branch ${at.branch} at commit ${at.commit}; ${UNTOUCHED}`
	);
}

function mismatch(task: Task, { at, changes }: Exclude<Looked, string>, where: string): string | undefined {
	const { left } = task;
	const run = `run ${task.endedRun}`;
	if (isPlainTask(task)) {
		if (!left)
			return `what ${run} left in plain directory ${task.checkout} is not known: the directory could not be read when the run's end was recorded; ${UNTOUCHED}`;
		if (at.tree !== left.tree)
			return `the contents of plain directory ${task.checkout} are not as ${run} left them: a change no run of the task explains; ${UNTOUCHED}`;
		return undefined;
	}
	if (at.branch !== task.branch)
		return `${where} is on branch ${at.branch}, not on ${task.branch}, the branch recorded for the task; ${UNTOUCHED}`;
	if (!left)
		return `what ${run} left in ${where} is not known: the checkout could not be read when the run's end was recorded. It is on branch ${at.branch} at commit ${at.commit}, with ${changes.length === 0 ? "a clean tree" : "changes in its tree"}; ${UNTOUCHED}`;
	const unexplained = `a change no run of the task explains; ${UNTOUCHED}`;
	if (at.commit !== left.commit)
		return `${where} is at commit ${at.commit}, and ${run} left it at ${left.commit}: ${unexplained}`;
	if (at.tree === left.tree) return undefined;
	if (changes.length === 0) return `${where} has a clean tree, and ${run} left changes in it: ${unexplained}`;
	return [
		`the tree of ${where} is not as ${run} left it: ${unexplained}. \`git status\` lists:`,
		...listedLines(changes),
	].join("\n");
}

export const checkoutChanged = (id: string, detail: string, now: Looked): Unstamped<RepoctlEvent> => ({
	type: "checkout-changed",
	task: id,
	detail,
	...(typeof now === "string" ? {} : { found: now.at }),
});

export const alreadyAsked = (finding: Task["finding"], detail: string | undefined, moved: string, found?: Checkout) =>
	!!finding && detail === moved && sameCheckout(finding.shown, found);

export function holdsMerges(runner: Runner, repo: string, tasks: Map<string, Task>, task: Task, commit: string): void {
	for (const dependency of (task.after ?? []).map((id) => tasks.get(id)!)) {
		const { mergeCommit } = dependency;
		if (mergeCommit === undefined) continue;
		if (runner.exec("git", ["merge-base", "--is-ancestor", mergeCommit, commit], { cwd: repo }).code !== 0)
			throw new Refusal(
				`task ${task.id} would start from ${commit}, which does not hold merge commit ${mergeCommit} of ${dependency.id} on ${dependency.pr!.base}; nothing was launched`,
			);
	}
}

function remoteExec(runner: Runner, cwd: string, args: string[]): Result {
	const timeout = args[0] === "fetch" || args[0] === "ls-remote" ? runner.remoteReadTimeout : undefined;
	const out = runner.exec("git", args, { cwd, timeout, askFirst: true });
	if (timeout !== undefined && out.code === 124)
		throw new Refusal(
			`git ${args[0]} on remote ${REMOTE} was stopped: it did not finish within ${timeout / 1000} seconds`,
		);
	return out;
}

export function remoteGit(runner: Runner, cwd: string, args: string[]): string {
	const out = remoteExec(runner, cwd, args);
	if (out.code !== 0) throw new Refusal(`git ${args[0]} on remote ${REMOTE} failed: ${stderrEnd(out)}`);
	return out.stdout;
}

export function withRemote(runner: Runner, cwd: string): void {
	const names = remoteGit(runner, cwd, ["remote"]).split("\n");
	if (!names.includes(REMOTE))
		throw new Refusal(
			`landing pr needs remote ${REMOTE}, and this repo has none: add the remote, or use the branch landing`,
		);
}

export function remoteDefault(runner: Runner, cwd: string): string {
	const head = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(
		remoteGit(runner, cwd, ["ls-remote", "--symref", REMOTE, "HEAD"]),
	)?.[1];
	if (!head) throw new Refusal(`remote ${REMOTE} names no default branch`);
	return head;
}

export function onRemote(runner: Runner, cwd: string, branch: string): boolean {
	const args = ["ls-remote", "--exit-code", "--heads", REMOTE, `refs/heads/${branch}`];
	const out = remoteExec(runner, cwd, args);
	if (out.code === 2) return false;
	if (out.code !== 0) throw new Refusal(`git ls-remote on remote ${REMOTE} failed: ${stderrEnd(out)}`);
	return true;
}

export function branchName(runner: Runner, cwd: string, name: string, what: string): void {
	const refused = name.startsWith("-") || name === "HEAD";
	if (refused || runner.exec("git", ["check-ref-format", `refs/heads/${name}`], { cwd }).code !== 0)
		throw new Refusal(`${what}${name} is not a valid branch name`);
}

export function fetchBase(runner: Runner, repo: string, branch: string): string {
	const ref = `refs/remotes/${REMOTE}/${branch}`;
	remoteGit(runner, repo, ["fetch", "--quiet", REMOTE, `+refs/heads/${branch}:${ref}`]);
	return remoteGit(runner, repo, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
}

export function fetchForTask(runner: Runner, repo: string, id: string, branch: string, unless: string): string {
	try {
		return fetchBase(runner, repo, branch);
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		throw new Refusal(
			`task ${id}'s branch ${branch} could not be fetched from ${REMOTE}, so ${unless}; the branch may be deleted on ${REMOTE} or the network down: ${error.message}`,
		);
	}
}

export const fetchCut = (runner: Runner, repo: string, id: string, pr: PrFields): string =>
	fetchForTask(
		runner,
		repo,
		id,
		onRemote(runner, repo, pr.head) ? pr.head : pr.base,
		"no worktree was made and no run was started",
	);

function setupFailure(message: string, output: string | undefined, fallback = ""): Error {
	return new Error(output === undefined ? message : withOutput(message, output, fallback));
}

function withOutput(message: string, output: string, fallback: string): string {
	const fd = openSync(output, "r");
	let tail: string;
	try {
		const size = fstatSync(fd).size;
		const bytes = Buffer.alloc(Math.min(size, 2000));
		readSync(fd, bytes, 0, bytes.length, size - bytes.length);
		tail = bytes.toString("utf8").trim();
	} finally {
		closeSync(fd);
	}
	return `${message}; output ${output}: ${tail || fallback.trim().slice(-2000)}`;
}

const CREATING = "creating\n";
const PENDING = "pending\n";
const PREPARED = "prepared\n";

const markerOf = (dir: string, id: string) => join(dir, "tasks", id, "setup-pending");

function readMarker(dir: string, id: string): string | undefined {
	const marker = markerOf(dir, id);
	return existsSync(marker) ? readFileSync(marker, "utf8") : undefined;
}

type Step = "creation" | "setup";

const recordOf = (dir: string, { id, run }: Task, step: Step) => join(dir, "tasks", id, `${step}-${run}.json`);

export function unfinishedStep(dir: string, id: string): { step: Step; leaders: (Identity | undefined)[] } | undefined {
	const marked = readMarker(dir, id);
	if (marked !== CREATING && marked !== PENDING) return undefined;
	const step = marked === CREATING ? "creation" : "setup";
	const recorded = new RegExp(`^${step}-\\d+\\.json$`);
	const taskDir = join(dir, "tasks", id);
	const leaders = readdirSync(taskDir)
		.filter((name) => recorded.test(name))
		.map((name) => {
			let leader: unknown;
			try {
				leader = JSON.parse(readFileSync(join(taskDir, name), "utf8"));
			} catch {
				return undefined;
			}
			return isIdentity(leader) ? leader : undefined;
		});
	return { step, leaders };
}

function creationArgs(runner: Runner, repo: string, task: Task, marked: string | undefined): string[] | undefined {
	const { checkout, branch, base } = task as Required<Task>;
	const now = look(runner, checkout);
	const setupBegan = marked === PENDING || marked === PREPARED;
	if (typeof now !== "string" && now.at.branch === branch && now.at.commit === base && (setupBegan || !now.at.tree))
		return undefined;
	const other = (what: string) =>
		new Error(
			`${what}, which is not what the launch of task ${task.id} makes (a worktree ${checkout} on branch ${branch} at ${base}, clean); nothing was touched`,
		);
	if (lstatSync(checkout, { throwIfNoEntry: false }))
		throw other(`${checkout} exists${marked === CREATING ? " and its creation never finished" : ""}`);
	const tip = runner.exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo });
	if (tip.code === 0 && tip.stdout.trim() !== base) throw other(`branch ${branch} exists at ${tip.stdout.trim()}`);
	return tip.code === 0 ? [checkout, branch] : ["-b", branch, checkout, base];
}

function createWorktree(dir: string, runner: Runner, repo: string, task: Task, args: string[]): void {
	const { checkout, branch } = task;
	const out = runner.exec("git", ["worktree", "add", ...args], { cwd: repo, record: recordOf(dir, task, "creation") });
	if (out.code !== 0) throw new Error(`git made no worktree ${checkout} on branch ${branch}: ${stderrEnd(out)}`);
}

const COMMAND_TIMEOUT_MS = 900_000;

const taskEnv = (repo: string, task: Task) => ({
	REPOCTL_MAIN_CHECKOUT: repo,
	REPOCTL_TASK: task.id,
	REPOCTL_WORKTREE: task.checkout!,
});

export function worktreePrepared(dir: string, id: string): boolean {
	return readMarker(dir, id) === PREPARED;
}

export function prepareWorktree(
	dir: string,
	runner: Runner,
	repo: string,
	by: Repoctl,
	task: Task,
	setup: string | undefined,
): void {
	const { id } = task;
	const marker = markerOf(dir, id);
	const whileLaunching = (step: (now: Task) => Unstamped<RepoctlEvent> | undefined) =>
		commitWhileLaunching(dir, runner, by, task, step);
	let creation: string[] | undefined;
	whileLaunching((now) => {
		creation = creationArgs(runner, repo, now, readMarker(dir, id));
		mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
		writePrivate(marker, creation ? CREATING : PENDING);
		return undefined;
	});
	if (creation) {
		createWorktree(dir, runner, repo, task, creation);
		whileLaunching(() => {
			writePrivate(marker, PENDING);
			return undefined;
		});
	}
	const output = setup === undefined ? undefined : join(dir, "tasks", id, `setup-${task.run}.log`);
	if (setup !== undefined && output !== undefined) {
		writePrivate(output, "");
		const result = runner.exec("sh", ["-c", setup], {
			cwd: task.checkout,
			env: taskEnv(repo, task),
			timeout: COMMAND_TIMEOUT_MS,
			output,
			record: recordOf(dir, task, "setup"),
		});
		if (result.code !== 0) throw setupFailure(`setup command failed (exit ${result.code})`, output, result.stderr);
	}
	const after = look(runner, task.checkout!);
	if (typeof after === "string") throw setupFailure(`setup checkout cannot be read: ${after}`, output);
	if (after.at.branch !== task.branch || after.at.commit !== task.base)
		throw setupFailure(
			`setup changed the worktree branch or commit: ${after.at.branch} at ${after.at.commit}`,
			output,
		);
	if (after.changes.length)
		throw setupFailure(`setup left the worktree dirty: ${listedLines(after.changes).join(", ")}`, output);
	whileLaunching(() => {
		if (setup !== undefined) writePrivate(marker, PREPARED);
		return { type: "worktree-created", task: id, run: task.run };
	});
}

const IGNORED = [
	"--no-optional-locks",
	"status",
	"--porcelain=v2",
	"--ignored=traditional",
	"--untracked-files=normal",
	"-z",
];

export const NOTHING_REMOVED = "nothing was removed";

export function removableCheckout(runner: Runner, checkout: string, branch: string, attached: boolean) {
	const kept = NOTHING_REMOVED;
	const now = look(runner, checkout);
	if (typeof now === "string") throw new Refusal(`worktree ${checkout} cannot be read: ${now}; ${kept}`);
	if (now.at.branch !== branch)
		throw new Refusal(
			`worktree ${checkout} is on branch ${now.at.branch}, not on ${branch}, the task's branch: commits made there may be on no branch that is kept; ${kept}`,
		);
	let lost = now.changes;
	if (attached) {
		const ignored = runner.exec("git", IGNORED, { cwd: checkout });
		if (ignored.code !== 0)
			throw new Refusal(
				`the ignored files of worktree ${checkout} could not be listed: ${stderrEnd(ignored)}; ${kept}`,
			);
		lost = lost.concat(
			ignored.stdout.split("\0").flatMap((entry) => (entry.startsWith("! ") ? [`!! ${entry.slice(2)}`] : [])),
		);
	}
	if (lost.length > 0)
		throw new Refusal(
			[
				`worktree ${checkout} holds changes or files that are in no commit, which a removal would lose; ${kept}. \`git status --ignored\` lists:`,
				...listedLines(lost),
			].join("\n"),
		);
	return now;
}

export function removeWorktree(runner: Runner, repo: string, checkout: string, before?: Checkout): void {
	const removed = runner.exec("git", ["worktree", "remove", checkout], { cwd: repo });
	if (removed.code === 0) return;
	const said = `git did not remove worktree ${checkout}, and a removal is never forced: ${stderrEnd(removed)}`;
	const after = look(runner, checkout);
	if (before && typeof after !== "string" && sameCheckout(after.at, before))
		throw new Refusal(`${said}; ${NOTHING_REMOVED}`);
	throw new UncertainRemoval(`${said}; what is left of it is not known, and nothing was recorded`);
}

export function cleanupWorktrees(runner: Runner, repo: string): string[][] {
	const listed = runner.exec("git", ["worktree", "list", "--porcelain", "-z"], { cwd: repo });
	if (listed.code !== 0 || !listed.stdout.startsWith("worktree ") || !listed.stdout.endsWith("\0\0"))
		throw new Refusal("git worktrees cannot be listed");
	return listed.stdout
		.slice(0, -2)
		.split("\0\0")
		.map((entry) => entry.split("\0"));
}

export function cleanupTip(runner: Runner, repo: string, ref: string): string | undefined {
	const found = runner.exec("git", ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", ref], {
		cwd: repo,
	});
	if (found.code !== 0 || found.stderr.trim()) throw new Refusal("local branch tip cannot be read");
	const line = found.stdout.split("\n").find((entry) => entry.startsWith(`${ref}\0`));
	if (!line) return undefined;
	const [, tip, symref] = line.split("\0");
	if (!tip || symref !== "") throw new Refusal("local branch tip is not a direct ref");
	return tip;
}

export function originUrl(runner: Runner, repo: string): string | undefined {
	const origin = runner.exec("git", ["config", "--get", "remote.origin.url"], { cwd: repo });
	return origin.code === 0 ? origin.stdout.trim() : undefined;
}

export const originPin = (url: string | undefined) =>
	url === undefined ? undefined : createHash("sha256").update(url).digest("hex");

export const originMoved = (task: Task, runner: Runner, repo: string) =>
	task.gated?.originPin !== originPin(originUrl(runner, repo));

export function fastForwardMainHold(
	runner: Runner,
	repo: string,
	tasks: Map<string, Task>,
	base: string,
): string | undefined {
	const found = look(runner, repo);
	if (typeof found === "string") return `the main checkout cannot be read: ${found}`;
	if (found.at.branch !== base) return `it is on branch ${found.at.branch}, not ${base}`;
	if (found.at.tree !== "") {
		const listed = found.changes.slice(0, 5).join(", ");
		const more = found.changes.length > 5 ? `, and ${found.changes.length - 5} more` : "";
		return `it has uncommitted or untracked entries (${listed}${more})`;
	}
	const active = [...tasks.values()].find(
		(task) => task.checkout === repo && (LIVE.includes(task.state) || WRITING.includes(task.state)),
	);
	if (active) return `a live run of task ${active.id} (${label(active)}) occupies the main checkout`;
	const unaccepted = [...tasks.values()].find(
		(task) => task.landing === "none" && task.checkout === repo && task.run > 0 && !FINISHED.includes(task.state),
	);
	if (unaccepted)
		return `task ${unaccepted.id} (landing none, ${label(unaccepted)}) occupies the main checkout and awaits accept`;
	return undefined;
}

export function fastForwardMain(
	dir: string,
	runner: Runner,
	repo: string,
	by: Repoctl,
	base: string,
	tip: string,
): string | undefined {
	if (!/^[a-f0-9]{40}$/.test(tip)) return `its merge commit ${tip} is not a commit hash fast-forward can reach`;
	const fetched = runner.exec(
		"git",
		[
			"fetch",
			"--no-tags",
			"--refmap=",
			"--no-write-fetch-head",
			REMOTE,
			`+refs/heads/${base}:refs/remotes/${REMOTE}/${base}`,
		],
		{ cwd: repo, timeout: 30_000, askFirst: true },
	);
	if (fetched.code !== 0) return `fetching ${REMOTE}/${base} failed: ${stderrEnd(fetched) || `exit ${fetched.code}`}`;
	let held: string | undefined;
	commitEvent(dir, runner, by, (tasks) => {
		held = fastForwardMainHold(runner, repo, tasks, base);
		if (held !== undefined) return undefined;
		const out = runner.exec("git", ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", tip], {
			cwd: repo,
		});
		if (out.code !== 0) held = `git merge --ff-only did not reach ${tip}: ${stderrEnd(out) || `exit ${out.code}`}`;
		return undefined;
	});
	return held;
}

export function pruneOrigin(runner: Runner, repo: string): { refs: string[] } | { failed: string } {
	const out = runner.exec("git", ["remote", "prune", REMOTE], { cwd: repo, timeout: 30_000, askFirst: true });
	if (out.code !== 0)
		return {
			failed:
				stderrEnd({ stderr: out.stderr.trim().split("\n")[0] }) || `git remote prune ${REMOTE} exited ${out.code}`,
		};
	const pruned = `${out.stdout}\n${out.stderr}`.split("\n").flatMap((line) => {
		const current = /^\s*\*\s+\[pruned\]\s+(\S+)\s*$/.exec(line)?.[1];
		const legacy = /^Pruning\s+(\S+)\s*$/.exec(line)?.[1];
		const ref = current ?? legacy;
		return ref?.startsWith(`${REMOTE}/`) ? [ref] : [];
	});
	return { refs: [...new Set(pruned)] };
}

export function behindCount(runner: Runner, repo: string, base: string, tip: string): number | undefined {
	const count = runner.exec("git", ["rev-list", "--count", `refs/heads/${base}..${tip}`, "--"], { cwd: repo });
	return count.code === 0 ? Number(count.stdout.trim()) : undefined;
}

export function behindBase(runner: Runner, repo: string, base: string, head: string): boolean | undefined {
	const ref = `refs/remotes/${REMOTE}/${base}`;
	const fetched = runner.exec("git", ["fetch", "--no-tags", "--quiet", REMOTE, `+refs/heads/${base}:${ref}`], {
		cwd: repo,
		timeout: 30_000,
		askFirst: true,
	});
	if (fetched.code !== 0) return undefined;
	const contained = runner.exec("git", ["merge-base", "--is-ancestor", ref, head], { cwd: repo });
	return contained.code === 0 ? false : contained.code === 1 ? true : undefined;
}

export function fastForwardTask(dir: string, runner: Runner, repo: string, by: Repoctl, task: Task): Task {
	const { pr, from, to } = task.forward!;
	const branch = task.pr!.head;
	const fetched = runner.exec(
		"git",
		["fetch", "--no-tags", "--quiet", REMOTE, `+refs/heads/${branch}:refs/remotes/${REMOTE}/${branch}`],
		{ cwd: repo, timeout: 30_000, askFirst: true },
	);
	return commitEvent(dir, runner, by, (tasks) => {
		const current = tasks.get(task.id)!;
		if (current.state !== "REPORTED" || current.forward?.to !== to || current.forward.from !== from) return undefined;
		const found = look(runner, current.checkout!);
		let why =
			typeof found === "string"
				? `it cannot be read: ${found}`
				: found.at.branch !== branch
					? `it is on branch ${found.at.branch}, not ${branch}`
					: found.at.tree !== ""
						? "it has changes in its tree"
						: found.at.commit !== from
							? `its tip is ${found.at.commit}, not ${from}, the gated commit`
							: fetched.code !== 0
								? `fetching ${branch} failed: ${stderrEnd(fetched)}`
								: undefined;
		if (why === undefined) {
			const out = runner.exec("git", ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", to], {
				cwd: current.checkout,
			});
			const after = look(runner, current.checkout!);
			if (
				out.code === 0 &&
				typeof after !== "string" &&
				after.at.commit === to &&
				after.at.branch === branch &&
				after.at.tree === ""
			)
				return { type: "worktree-fast-forwarded", task: task.id, found: after.at };
			why = `git merge --ff-only did not reach ${to}: ${stderrEnd(out) || `exit ${out.code}`}`;
		}
		return checkoutChanged(
			task.id,
			`PR #${pr} was updated from ${from} to ${to}; worktree ${current.checkout} was left as it is: ${why}; ${UNTOUCHED}`,
			found,
		);
	}).get(task.id)!;
}

export function checkoutMerged(runner: Runner, task: Task, head: string): boolean {
	if (task.checkout === undefined) return true;
	const found = look(runner, task.checkout);
	if (typeof found === "string" || found.at.tree !== "" || found.at.branch !== task.branch) return false;
	const { commit } = found.at;
	return (
		commit === head ||
		runner.exec("git", ["merge-base", "--is-ancestor", commit, head], { cwd: task.checkout }).code === 0
	);
}

export function landedLine(runner: Runner, repo: string, task: Task): string {
	const head = runner.exec("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: repo });
	if (head.code !== 0) return `landed: unknown, the main checkout ${repo} is on no branch git can name`;
	const branch = head.stdout.trim();
	const cherry = runner.exec("git", ["cherry", branch, task.accepted!, task.base!], { cwd: repo });
	if (cherry.code !== 0)
		return `landed: unknown, git cannot tell: ${stderrEnd({ stderr: cherry.stderr.trim().split("\n")[0] }) || `git cherry exited ${cherry.code}`}`;
	const missing = cherry.stdout.split("\n").some((line) => line.startsWith("+"));
	return `${missing ? "not landed" : "landed"} on branch ${branch}`;
}
