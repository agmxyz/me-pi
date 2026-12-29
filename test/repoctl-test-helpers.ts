import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { main, REPOCTL_CLI, type Result, systemRunner, wrap } from "../packages/pi-repoctl/cli.ts";
import { githubForge } from "../packages/pi-repoctl/forge.ts";
import { plainPlaces } from "../packages/pi-repoctl/workspace.ts";

export const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "repoctl-test-")));

process.env.HOME = ROOT;

process.env.TMPDIR = ROOT;

process.env.PI_CODING_AGENT_DIR = join(ROOT, "agent");

process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }));

delete process.env.ME_PI_RUN;

delete process.env.ME_PI_GUARD;

delete process.env.PI_PROVIDER;

delete process.env.PI_MODEL;

process.env.FAKE_PI_GUARD = join(import.meta.dirname, "../extensions/guard.ts");

export const SCRIPT = REPOCTL_CLI;

export const SETTLED = [
	{ type: "agent_start" },
	{ type: "message_end", message: { role: "assistant", stopReason: "stop" } },
	{ type: "agent_end" },
	{ type: "agent_settled", aborted: false },
];

const BIN = join(ROOT, "bin");

mkdirSync(BIN);

writeFileSync(
	join(BIN, "pi"),
	`#!${process.execPath}
const { execFileSync, spawn } = require("node:child_process");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.env.FAKE_PI;
const script = JSON.parse(readFileSync(join(dir, "script.json"), "utf8"));
const argv = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
const pgid = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }));
writeFileSync(
	join(dir, "call.json"),
	JSON.stringify({ argv, prompt, cwd: process.cwd(), unattended: process.env.ME_PI_UNATTENDED, guard: process.env.ME_PI_GUARD, stdinIsTTY: !!process.stdin.isTTY, ppid: process.ppid, pgid }),
);
if (script.children) {
	const inGroup = spawn("sleep", ["300"], { stdio: "ignore" });
	const own = spawn("sh", ["-c", "trap '' TERM; sleep 300; :"], { stdio: "ignore", detached: true });
	writeFileSync(join(dir, "children.tmp"), JSON.stringify({ pi: process.pid, inGroup: inGroup.pid, own: own.pid }));
	require("node:fs").renameSync(join(dir, "children.tmp"), join(dir, "children.json"));
}
(async () => {
	let guard;
	if (script.bash) {
		const { default: registerGuard } = await import(process.env.FAKE_PI_GUARD);
		registerGuard({
			on: (name, handler) => {
				if (name === "tool_call") guard = handler;
			},
			registerCommand() {},
			events: { on() {}, emit() {} },
		});
	}
	if (script.sh) execFileSync("sh", ["-c", script.sh], { stdio: "ignore" });
	if (script.waitFor) while (!existsSync(join(dir, script.waitFor))) execFileSync("sleep", ["0.05"]);
	for (const event of script.stream) console.log(JSON.stringify(event));
	const report = /Write your report to \`([^\`]+)\`/.exec(prompt)?.[1];
	if (script.bash) {
		const call = { type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command: script.bash } };
		const denied = await guard(call, { cwd: process.cwd(), hasUI: false });
		if (!denied) execFileSync("sh", ["-c", script.bash], { stdio: "ignore" });
		writeFileSync(report, denied ? ["BLOCKED", script.bash, denied.reason, ""].join("\\n") : "DONE\\nit ran\\n");
	} else if (script.report !== null) writeFileSync(report, script.report);
	if (script.signal) process.kill(process.pid, script.signal);
	process.exitCode = script.exit;
})();
`,
);

chmodSync(join(BIN, "pi"), 0o755);

process.env.PATH = `${BIN}${delimiter}${process.env.PATH}`;

export const BRIEF = "Goal: say hello.\nDone when: the report says hello.\nLanding: none.\nScope: nothing.\n";

let fixtures = 0;

export const CLEAN = { branch: "main", commit: "c0" };

export const AS = { ...CLEAN, tree: "" };

export const START = "Fri Nov 27 10:00:00 2026";

export function fixture({ plain = false }: { plain?: boolean } = {}) {
	const dir = join(ROOT, `f${fixtures++}`);
	const repo = join(dir, "repo");
	const fake = join(dir, "fake-pi");
	mkdirSync(repo, { recursive: true });
	mkdirSync(fake);
	const state = plain ? plainPlaces(repo).dir : join(`${repo}.worktrees`, ".repoctl");
	const wrappers: { dir: string; task: string; run: number; checkout: string }[] = [];
	const procs = new Map<number, { pgid: number; start: string; stat?: string; ppid?: number; command?: string }>([
		[process.pid, { pgid: process.pid, start: START }],
		[1, { pgid: 1, start: "x" }],
		[2, { pgid: 1, start: "y" }],
		[3, { pgid: 3, start: "z" }],
	]);
	const gits: string[] = [];
	const ancestors = new Set(["c0 c1", "c0 c2", "c1 c2"]);
	let now = Date.parse("2026-11-27T10:00:00.000Z");
	const signals: [pid: number, signal: string][] = [];
	let onKill = (_pid: number, _signal: string) => {};
	const ok = (stdout = ""): Result => ({ code: 0, stdout, stderr: "" });
	const checkouts = new Map<
		string,
		{ branch: string; commit: string; changes?: string[]; gone?: boolean; top?: string }
	>();
	const branches = new Map<string, string>();
	const ignored = new Map<string, string[]>();
	const failing: { add?: string; remove?: string; ignored?: string } = {};
	const committed = new Map<string, string>();
	const runner: Runner = {
		forge: {
			...githubForge(systemRunner.exec),
			branchRules: () => null,
			defaultBranch: () => null,
			pullRequest: () => null,
		},
		startWrapper(dir, task, run, checkout) {
			wrappers.push({ dir, task, run, checkout });
			procs.set(4242, { pgid: 4242, start: START });
			return 4242;
		},
		groupExists: (pgid) => [...procs.values()].some((p) => p.pgid === pgid),
		kill(pid, signal) {
			signals.push([pid, signal]);
			onKill(pid, signal);
		},
		sleep: () => {},
		now: () => {
			now += 1000;
			return new Date(now);
		},
		exec(cmd, args, options) {
			const line = [cmd, ...args].join(" ");
			if (cmd === "git") gits.push(line);
			if (line === "git --no-optional-locks status --porcelain=v2 --branch --untracked-files=all -z") {
				const at = checkouts.get(options?.cwd ?? "") ?? CLEAN;
				const entries = [`# branch.oid ${at.commit}`, `# branch.head ${at.branch}`, ...(at.changes ?? [])];
				return ok(entries.map((entry) => `${entry}\0`).join(""));
			}
			if (
				line === "git --no-optional-locks status --porcelain=v2 --ignored=traditional --untracked-files=normal -z"
			) {
				if (failing.ignored) return { code: 1, stdout: "", stderr: failing.ignored };
				return ok((ignored.get(options?.cwd ?? "") ?? []).map((entry) => `${entry}\0`).join(""));
			}
			if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--verify" && args[3].includes(":")) {
				const ref = args[3].slice(0, args[3].indexOf(":"));
				return committed.has(ref) ? ok(`blob ${ref}\n`) : { code: 128, stdout: "", stderr: "" };
			}
			if (cmd === "git" && args[0] === "cat-file" && args[1] === "blob")
				return ok(committed.get(args[2].slice("blob ".length)));
			if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--verify") {
				const tip = branches.get(args[3].replace("refs/heads/", ""));
				return { code: tip === undefined ? 1 : 0, stdout: tip === undefined ? "" : `${tip}\n`, stderr: "" };
			}
			if (cmd === "git" && args[0] === "worktree" && args[1] === "add" && args[2] === "-b" && args.length === 6) {
				if (failing.add) return { code: 128, stdout: "", stderr: failing.add };
				mkdirSync(args[4]);
				branches.set(args[3], args[5]);
				checkouts.set(args[4], { branch: args[3], commit: args[5] });
				return ok();
			}
			if (cmd === "git" && args[0] === "worktree" && args[1] === "add" && args.length === 4) {
				mkdirSync(args[2]);
				checkouts.set(args[2], { branch: args[3], commit: branches.get(args[3])! });
				return ok();
			}
			if (cmd === "git" && args[0] === "worktree" && args[1] === "remove" && args.length === 3) {
				if (failing.remove) return { code: 128, stdout: "", stderr: failing.remove };
				rmSync(args[2], { recursive: true });
				checkouts.set(args[2], { ...CLEAN, gone: true });
				return ok();
			}
			if (cmd === "git" && args[0] === "merge-base")
				return { code: ancestors.has(`${args[2]} ${args[3]}`) ? 0 : 1, stdout: "", stderr: "" };
			if (line === "git remote prune origin") return ok();
			if (line === "git rev-parse --path-format=absolute --git-common-dir")
				return plain ? { code: 128, stdout: "", stderr: "fatal: not a git repository" } : ok(`${repo}/.git\n`);
			if (line === "git rev-parse --show-toplevel") {
				const cwd = options?.cwd ?? repo;
				if (plain) return { code: 128, stdout: "", stderr: "fatal: not a git repository" };
				const unmade = cwd.startsWith(`${repo}.worktrees/`) && !existsSync(cwd);
				if (checkouts.get(cwd)?.gone || unmade)
					return { code: 128, stdout: "", stderr: "fatal: not a git repository" };
				return ok(`${checkouts.get(cwd)?.top ?? cwd}\n`);
			}
			if (line === "ps -A -o pid= -o pgid= -o ppid= -o stat= -o lstart=")
				return ok(
					[...procs]
						.map(([pid, p]) => `${pid} ${p.pgid} ${p.ppid ?? 0} ${p.stat ?? "S"} ${p.start}    \n`)
						.join(""),
				);
			if (line.startsWith("ps -o stat= -o lstart= -p ")) {
				const proc = procs.get(Number(args.at(-1)));
				return proc ? ok(`${proc.stat ?? "S"} ${proc.start}    \n`) : { code: 1, stdout: "", stderr: "" };
			}
			if (line.startsWith("ps -o pid= -o args= -p ")) {
				const pids = args
					.at(-1)!
					.split(",")
					.map(Number)
					.filter((pid) => procs.has(pid));
				return ok(
					pids
						.map((pid) => {
							const command = procs.get(pid)?.command;
							return command ? `${pid} ${command}\n` : "";
						})
						.join(""),
				);
			}
			if (cmd === "ps") return ok(`${procs.get(Number(args.at(-1)))?.start ?? START}\n`);
			return { code: 1, stdout: "", stderr: `fake runner: unexpected ${line}` };
		},
	};
	const asRepoctl = (argv: string[]) => {
		if (!rawLog().includes('"lease-claimed"')) main(["--session", "s", "claim"], runner, repo);
		return ["--session", "s", "--generation", "1", ...argv];
	};
	const run = (...argv: string[]) => main(asRepoctl(argv), runner, repo);
	const runAsUser = (...argv: string[]) => main(asRepoctl(argv), runner, repo, "user");
	const raw = (...argv: string[]) => main(argv, runner, repo);
	function rawLog() {
		return existsSync(join(state, "events.jsonl")) ? readFileSync(join(state, "events.jsonl"), "utf8") : "";
	}
	const log = () =>
		rawLog()
			.split("\n")
			.filter((line) => !line.includes('"type":"lease-'))
			.join("\n");
	const parsed = (text: string) =>
		text
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	const allEvents = () => parsed(rawLog());
	const events = () => parsed(log());
	const brief = join(dir, "brief.md");
	writeFileSync(brief, BRIEF);
	const add = (task: string) => assert.deepEqual(run("add", task, "--landing", "none", "--brief", brief).code, 0);
	const script = (script: {
		stream?: object[];
		report?: string | null;
		exit?: number;
		signal?: string;
		bash?: string;
		sh?: string;
		waitFor?: string;
	}) => {
		process.env.FAKE_PI = fake;
		rmSync(join(fake, "call.json"), { force: true });
		writeFileSync(
			join(fake, "script.json"),
			JSON.stringify({ stream: SETTLED, report: "DONE\nhello\n", exit: 0, ...script }),
		);
	};
	const runWrapper = async () => {
		const { dir, task, run } = wrappers.shift()!;
		process.env.FAKE_PI = fake;
		await wrap([dir, task, String(run)], runner);
	};
	const call = () => JSON.parse(readFileSync(join(fake, "call.json"), "utf8"));
	const seed = (...lines: object[]) => {
		mkdirSync(state, { recursive: true });
		for (const line of lines)
			appendFileSync(
				join(state, "events.jsonl"),
				`${JSON.stringify({ at: "2026-11-27T10:00:00.000Z", ...line })}\n`,
			);
	};
	return {
		repo,
		state,
		fake,
		runner,
		run,
		runAsUser,
		raw,
		log,
		events,
		allEvents,
		add,
		brief,
		script,
		runWrapper,
		call,
		seed,
		wrappers,
		procs,
		signals,
		checkouts,
		gits,
		branches,
		ignored,
		failing,
		worktree: (task: string) => join(`${repo}.worktrees`, task),
		commitConfig: (config: object | string, ref = "HEAD") => {
			const text = typeof config === "string" ? config : `${JSON.stringify(config)}\n`;
			committed.set(ref, text);
			return createHash("sha256").update(text).digest("hex");
		},
		trustConfig(config: object | string, ref = "HEAD") {
			const sha256 = this.commitConfig(config, ref);
			const trusted = runAsUser("trust", `--sha256=${sha256}`);
			assert.equal(trusted.code, 0, trusted.out);
			return sha256;
		},
		checkout: (at: { branch?: string; commit?: string; changes?: string[]; gone?: boolean; top?: string }) => {
			checkouts.set(repo, { ...CLEAN, ...at });
		},
		onKill: (react: (pid: number, signal: string) => void) => {
			onKill = react;
		},
		wait: (minutes: number) => {
			now += minutes * 60_000;
		},
	};
}

export const LAUNCHER = { pid: 3, start: "z" };

export const start = {
	type: "launch",
	run: 1,
	session: "t-1",
	model: "m",
	checkout: "/repo",
	as: AS,
	launcher: LAUNCHER,
};

export const started = { type: "run-started", run: 1, wrapper: { pid: 1, start: "x" }, pi: { pid: 2, start: "y" } };

export const ended = (outcome: object) => ({ type: "run-ended", run: 1, exit: 0, found: AS, ...outcome });

export const reported = [start, started, ended({ outcome: "reported" })];

export const asked = [start, started, ended({ outcome: "asked" })];

export const attached = { type: "attach", holder: LAUNCHER, group: 3 };

export const PROVIDER_ERROR = [
	{ type: "agent_start" },
	{ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "400 invalid request" } },
	{ type: "agent_end" },
	{ type: "agent_settled", aborted: false },
];

const WAIT_MS = 120_000;

export async function waitUntil<T>(
	condition: string,
	read: () => T | Promise<T>,
	met: (value: T) => boolean,
	ms = WAIT_MS,
): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await read();
		if (met(value)) return value;
		if (Date.now() >= deadline)
			throw new assert.AssertionError({
				message: `timed out after ${ms} ms waiting for ${condition}; last seen: ${JSON.stringify(value)}`,
			});
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

export function gitRepo() {
	const dir = join(ROOT, `g${fixtures++}`);
	const repo = join(dir, "repo");
	const fake = join(dir, "fake-pi");
	mkdirSync(repo, { recursive: true });
	mkdirSync(fake);
	const env: NodeJS.ProcessEnv = { ...process.env, FAKE_PI: fake };
	for (const name of Object.keys(env)) if (name.startsWith("GIT_")) delete env[name];
	Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
	assert.equal(spawnSync("git", ["init", "-q", repo], { env }).status, 0);
	const brief = join(dir, "brief.md");
	writeFileSync(brief, BRIEF);
	const raw = (...argv: string[]) =>
		new Promise<{ code: number | null; out: string }>((resolve) => {
			const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SCRIPT, ...argv], {
				cwd: repo,
				env,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let out = "";
			let err = "";
			child.stdout.on("data", (chunk) => {
				out += chunk;
			});
			child.stderr.on("data", (chunk) => {
				err += chunk;
			});
			child.once("close", (code) => resolve({ code, out: `${out}${err}`.trim() }));
		});
	let claim: ReturnType<typeof raw> | undefined;
	const repoctl = async (...argv: string[]) => {
		claim ??= raw("--session", "s", "claim", "--pid", String(process.pid));
		assert.equal((await claim).code, 0);
		return raw("--session", "s", "--generation", "1", ...argv);
	};
	const reported = (task: string) =>
		waitUntil(
			`task ${task} to be REPORTED`,
			() => repoctl("status"),
			(status) => status.out.split("\n").some((line) => line.startsWith(`${task}: REPORTED`)),
		);
	return { repo, fake, brief, repoctl, raw, reported, env, state: join(`${repo}.worktrees`, ".repoctl") };
}

export async function ran(report: string | null, extra: { signal?: string; stream?: object[] } = {}) {
	const f = fixture();
	f.add("t");
	f.script({ report, ...extra });
	assert.equal(f.run("launch", "t", "--model", "provider/model-x").code, 0);
	await f.runWrapper();
	return f;
}

export const lastCall = (f: ReturnType<typeof fixture>) => {
	const { argv, prompt }: { argv: string[]; prompt: string } = f.call();
	return {
		session: argv[argv.indexOf("--session-id") + 1],
		model: argv[argv.indexOf("--model") + 1],
		prompt,
	};
};

export function launched(f: ReturnType<typeof fixture>, ids: string[]) {
	for (const id of ids)
		f.seed(
			{ type: "task-added", task: id, landing: "none" },
			{ ...start, task: id, session: `${id}-1`, checkout: `/elsewhere/${id}` },
		);
}

export function git(g: ReturnType<typeof gitRepo>, ...args: string[]) {
	const out = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
		cwd: g.repo,
		env: g.env,
		encoding: "utf8",
	});
	assert.equal(out.status, 0, `git ${args.join(" ")}: ${out.stderr}`);
	return out.stdout.trim();
}

function branchLaunched() {
	const f = fixture();
	assert.equal(f.run("add", "t", "--landing", "branch", "--brief", f.brief).code, 0);
	f.script({});
	const launched = f.run("launch", "t", "--model", "m");
	assert.equal(launched.code, 0, launched.out);
	return f;
}

export async function branchReported(left: { branch?: string; commit?: string; changes?: string[] } = {}) {
	const f = branchLaunched();
	f.checkouts.set(f.worktree("t"), { branch: "t", commit: "c1", ...left });
	await f.runWrapper();
	f.procs.delete(process.pid);
	return f;
}

export function rulesOf(f: ReturnType<typeof fixture>, id: string) {
	const contract = readFileSync(join(f.state, "tasks", id, "contract.md"), "utf8");
	return contract.slice(contract.indexOf("## Rules"), contract.indexOf("## Report"));
}

export function shown(g: ReturnType<typeof gitRepo>, ...lines: object[]) {
	for (const line of lines)
		appendFileSync(join(g.state, "events.jsonl"), `${JSON.stringify({ at: "2026-11-27T10:00:00.000Z", ...line })}\n`);
}

export const ranAs = (id: string, landing: string, ...after: object[]) => {
	const as = landing === "branch" ? { branch: id, commit: "c0", tree: "" } : AS;
	return [
		{ type: "task-added", task: id, landing },
		{ task: id, ...start, session: `${id}-1`, as },
		...(landing === "branch" ? [{ task: id, type: "worktree-created", run: 1 }] : []),
		{ task: id, ...started },
		{ task: id, ...ended({ outcome: "reported" }), found: as },
		...after.map((e) => ({ task: id, ...e })),
	];
};

export function remoteRepo(options: { remote?: boolean } = {}) {
	const dir = join(ROOT, `r${fixtures++}`);
	const repo = join(dir, "repo");
	const origin = join(dir, "origin.git");
	const other = join(dir, "other");
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const name of Object.keys(env)) if (name.startsWith("GIT_")) delete env[name];
	Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
	const gitIn = (cwd: string, ...args: string[]) => {
		const out = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
			cwd,
			env,
			encoding: "utf8",
		});
		assert.equal(out.status, 0, `git ${args.join(" ")}: ${out.stderr}`);
		return out.stdout.trim();
	};
	mkdirSync(repo, { recursive: true });
	gitIn(repo, "init", "-q", "-b", "main");
	gitIn(repo, "commit", "-q", "--allow-empty", "-m", "base");
	if (options.remote !== false) {
		gitIn(dir, "init", "-q", "--bare", "-b", "main", origin);
		gitIn(repo, "remote", "add", "origin", origin);
		gitIn(repo, "push", "-q", "origin", "main");
		gitIn(dir, "clone", "-q", origin, other);
	}
	const brief = join(dir, "brief.md");
	writeFileSync(brief, BRIEF);
	const forgeCalls: string[] = [];
	const runner: Runner = {
		...systemRunner,
		forge: {
			...githubForge(() => ({ code: 0, stdout: "https://github.com/agmxyz/me-pi.git\n", stderr: "" })),
			defaultBranch: () => {
				forgeCalls.push("defaultBranch");
				return null;
			},
			branchRules: () => null,
			findPullRequest: () => null,
			pullRequest: () => null,
		},
		startWrapper: () => process.pid,
		exec: (cmd, args, opts) => {
			if (cmd !== "git") return systemRunner.exec(cmd, args, opts);
			const out = spawnSync(cmd, args, { cwd: opts?.cwd, env, encoding: "utf8" });
			return { code: out.status ?? 1, stdout: out.stdout, stderr: out.stderr };
		},
	};
	assert.equal(main(["--session", "s", "claim"], runner, repo).code, 0);
	const run = (...args: string[]) => main(["--session", "s", "--generation", "1", ...args], runner, repo);
	const state = join(`${repo}.worktrees`, ".repoctl");
	const events = () =>
		readFileSync(join(state, "events.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((e) => !e.type.startsWith("lease-"));
	const advance = (branch: string, message: string) => {
		gitIn(other, "fetch", "-q", "origin");
		const exists = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], {
			cwd: other,
			env,
		});
		gitIn(other, "checkout", "-q", "-B", branch, exists.status === 0 ? `origin/${branch}` : "origin/main");
		gitIn(other, "commit", "-q", "--allow-empty", "-m", message);
		gitIn(other, "push", "-q", "origin", branch);
		return gitIn(other, "rev-parse", "HEAD");
	};
	const remoteTip = (branch: string) => {
		const out = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
			cwd: origin,
			env,
			encoding: "utf8",
		});
		return out.status === 0 ? out.stdout.trim() : undefined;
	};
	return { dir, repo, origin, brief, runner, run, state, events, gitIn, advance, remoteTip, forgeCalls };
}

export function prContract(r: ReturnType<typeof remoteRepo>) {
	return readFileSync(join(r.state, "tasks/t/contract.md"), "utf8");
}

export function completePrRun(r: ReturnType<typeof remoteRepo>, run: number, report: string, task = "t") {
	const at = "2026-11-27T10:00:00.000Z";
	const worktree = join(`${r.repo}.worktrees`, "t");
	const runDir = join(r.state, `tasks/${task}/runs/${run}`);
	const found = { branch: "t", commit: r.gitIn(worktree, "rev-parse", "HEAD"), tree: "" };
	const event = {
		at,
		task,
		type: "run-started",
		run,
		wrapper: { pid: task === "t" ? 1 : 999_999, start: "x" },
		pi: { pid: 2, start: "y" },
	};
	appendFileSync(join(r.state, "events.jsonl"), `${JSON.stringify(event)}\n`);
	writeFileSync(join(runDir, "stream.jsonl"), SETTLED.map((e) => JSON.stringify(e)).join("\n"));
	writeFileSync(join(runDir, "stderr.log"), "");
	writeFileSync(join(runDir, "checkout.json"), JSON.stringify(found));
	writeFileSync(join(runDir, "report.md"), `${report}\nCI attempts\n`);
	writeFileSync(join(runDir, "exit"), "0\n");
	assert.equal(r.run("reconcile").code, 0);
}

export function legacyAttach(r: { state: string }, task: string) {
	const at = "2026-11-27T10:00:00.000Z";
	for (const line of [
		{ at, task, type: "attach", holder: { pid: 3, start: "z" }, group: 3 },
		{ at, task, type: "detach" },
	])
		appendFileSync(join(r.state, "events.jsonl"), `${JSON.stringify(line)}\n`);
}

export function reportedForGate(base = "main") {
	const r = remoteRepo();
	if (base !== "main") assert.equal(r.run("base", base).code, 0);
	assert.equal(
		r.run("add", "t", "--landing", "pr", "--base", base, "--brief", r.brief, "--issue", "12", "--issue", "13").code,
		0,
	);
	assert.equal(r.run("launch", "t", "--model", "m").code, 0);
	const checkout = join(`${r.repo}.worktrees`, "t");
	r.gitIn(checkout, "commit", "-q", "--allow-empty", "-m", "task change");
	completePrRun(r, 1, "DONE");
	const head = r.gitIn(checkout, "rev-parse", "HEAD");
	const pr: PullRequest = {
		state: "OPEN",
		head,
		headBranch: "t",
		base,
		mergeable: "MERGEABLE",
		title: "feat(repoctl): a gate",
		isCrossRepository: false,
		body: "Closes #12\nCloses #13",
		files: [],
		paths: [],
		mergeCommit: null,
		mergedAt: new Date(r.runner.now().getTime() + 1000).toISOString(),
		checks: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS", attempt: 2 }],
	};
	assert.ok(r.runner.forge);
	Object.assign(r.runner.forge, {
		defaultBranch: () => "main",
		findPullRequest: () => 42,
		pullRequest: () => pr,
		branchRules: () => ({ checks: ["ci"], prOnly: true, upToDate: true }),
	});
	return {
		...r,
		pr,
		checkout,
		head,
		forge: r.runner.forge,
		gate: () => r.run("gate", "t", "--review", "No open findings."),
	};
}

export function readyToMerge(base = "spec") {
	const r = reportedForGate(base);
	r.forge.branchRules = () => ({ prOnly: false, checks: [], upToDate: false });
	Object.assign(r.forge, { mergeMethods: () => ["merge", "squash", "rebase"] });
	assert.equal(r.gate().code, 0);
	return r;
}

export const mergeSha = "a".repeat(40);

export const requestMerge = (r: ReturnType<typeof reportedForGate>) =>
	r.run("request", "t", "--merge", "--reason=Ready for delivery");

export const resolveMerge = (r: ReturnType<typeof reportedForGate>, id: string, caller: "repoctl" | "user" = "user") =>
	main(
		["--session", "s", "--generation", "1", "resolve", "t", `--id=${id}`, "--choice=approve"],
		r.runner,
		r.repo,
		caller,
	);

export function mergeableAfter(base: string) {
	const r = reportedForGate(base);
	r.forge.branchRules = () => ({ prOnly: false, checks: [], upToDate: false });
	Object.assign(r.forge, { mergeMethods: () => ["merge", "squash", "rebase"] });
	return r;
}

export function userCommand(r: ReturnType<typeof remoteRepo>, ...args: string[]) {
	return main(["--session", "s", "--generation", "1", ...args], r.runner, r.repo, "user");
}

export function sourced(answer: string, source = "brief", ref = "Goal: say hello.", question = "which greeting?") {
	return ["--question", question, "--answer", answer, "--source", source, "--ref", ref];
}

export function behindGated(base = "main") {
	const r = base === "main" ? reportedForGate() : readyToMerge(base);
	Object.assign(r.forge, { mergeMethods: () => ["merge", "squash", "rebase"] });
	r.gitIn(r.checkout, "push", "-q", "origin", "t");
	if (base === "main") assert.equal(r.gate().code, 0);
	const baseTip = r.advance(base, "a sibling merged");
	const other = join(r.dir, "other");
	const writes: unknown[][] = [];
	const mergeBaseIn = (task = "t") => {
		r.gitIn(other, "fetch", "-q", "origin");
		r.gitIn(other, "checkout", "-q", "-B", task, `origin/${task}`);
		r.gitIn(other, "merge", "-q", "--no-edit", `origin/${base}`);
		r.gitIn(other, "push", "-q", "origin", task);
		const head = r.gitIn(other, "rev-parse", "HEAD");
		if (task === "t") r.pr.head = head;
		return head;
	};
	r.forge.updateBranch = (...args: unknown[]) => {
		writes.push(args);
		mergeBaseIn();
		return undefined;
	};
	r.forge.mergePullRequest = () => assert.fail("a behind PR on a base requiring it up to date is not merged");
	return { ...r, baseTip, writes, mergeBaseIn, gatedHead: r.head };
}

export const taskState = (r: ReturnType<typeof reportedForGate>) =>
	JSON.parse(main(["state"], r.runner, r.repo).out).tasks[0];
