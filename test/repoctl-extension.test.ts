import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "repoctl-extension-test-")));
process.env.HOME = ROOT;
process.env.TMPDIR = ROOT;
process.env.PI_CODING_AGENT_DIR = join(ROOT, "agent");
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }));
for (const name of ["ME_PI_UNATTENDED", "ME_PI_RUN", "ME_PI_GUARD"]) delete process.env[name];

const { createRepoctl, inPiRunner, reconcileInChild } = await import("../packages/pi-repoctl/extensions/repoctl.ts");
const { activityRow, approvalOverlay, borderLabel, labelBorder } = await import(
	"../packages/pi-repoctl/extensions/repoctl-ui.ts"
);
const { main, systemRunner, whereOf } = await import("../packages/pi-repoctl/cli.ts");
const { ForgeUnavailable } = await import("../packages/pi-repoctl/forge.ts");
const { CONFIG_KEYS } = await import("../packages/pi-repoctl/store.ts");
const { watchDrift } = await import("../packages/pi-repoctl/extensions/repoctl-drift.ts");
const { default: registerGuard } = await import("../extensions/guard.ts");

const INTERVAL = 1000;
const ENTER = "\r";
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });

let repos = 0;

function repository() {
	const repo = join(ROOT, `r${repos++}`, "repo");
	mkdirSync(repo, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	git(repo, "commit", "-q", "--allow-empty", "-m", "first");
	const worktrees = `${repo}.worktrees`;
	const worktree = join(worktrees, "wt");
	git(repo, "worktree", "add", "-q", "-b", "wt", worktree);
	const state = join(worktrees, ".repoctl");
	const events = () =>
		readFileSync(join(state, "events.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
	const seedAt = (minutes: number, ...lines: object[]) => {
		const at = ago(minutes);
		mkdirSync(state, { recursive: true });
		for (const line of lines) appendFileSync(join(state, "events.jsonl"), `${JSON.stringify({ at, ...line })}\n`);
		return at;
	};
	const seed = (...lines: object[]) => seedAt(0, ...lines);
	const commit = git(repo, "rev-parse", "HEAD").trim();
	const launch = (task: string, checkout: string, branch: string, launcher: object = GONE) => [
		{ type: "task-added", task, landing: "none" },
		{
			type: "launch",
			task,
			run: 1,
			session: `${task}-1`,
			model: "m",
			checkout,
			as: { branch, commit, tree: "" },
			launcher,
		},
	];
	return { repo, worktrees, worktree, state, notes: join(state, "notes"), events, seed, seedAt, ago, launch };
}

const GONE = { pid: 2 ** 22 - 3, start: "Thu Jan  1 00:00:00 1970" };
const ps = systemRunner.exec("ps", ["-o", "lstart=", "-p", String(process.pid)], {
	env: { TZ: "UTC", LC_ALL: "C" },
});
const LIVE = { pid: process.pid, start: ps.stdout.trim() };

type Answer = { code: number; out: string };

function session(
	id: string,
	cwd: string,
	{
		mode = "tui",
		guard = false,
		runner = systemRunner,
		where = (cwd: string) => whereOf(runner, cwd),
		reconcile = async (argv: string[], cwd: string): Promise<Answer> => main(argv, systemRunner, cwd),
		drifted = (): string[] => [],
		runTimeout = undefined as number | undefined,
		defaults = false,
	} = {},
) {
	const handlers: Record<string, ((event: any, ctx: any) => unknown)[]> = {};
	const commands: Record<
		string,
		{
			handler: (args: string, ctx: any) => Promise<void>;
			getArgumentCompletions?: (prefix: string) => unknown;
		}
	> = {};
	const tools: Record<string, any> = {};
	const shortcuts: Record<string, { handler: (ctx: any) => Promise<void> }> = {};
	const sent: { message: any; options: any }[] = [];
	const notes: { text: string; type: string }[] = [];
	const calls: string[] = [];
	const entries: unknown[] = [];
	let widget: ((tui: any, theme: any) => { render(width: number): string[] }) | undefined;
	let redraws = 0;
	let editor: ((tui: any, theme: any, keybindings: any) => { render(width: number): string[] }) | undefined;
	const statuses = new Map<string, string>();
	const renderers: Record<string, (message: any, options: any, theme: any) => any> = {};
	const dialogs: { kind: string; title: string; message?: string }[] = [];
	const scripts: string[][] = [];
	let reloads = 0;
	const self = {
		idle: true,
		fail: undefined as string | undefined,
		view: (out: string) => out,
		colors: false,
		beforeReconcile: () => {},
		confirm: (): boolean => false,
		inputs: [] as (string | undefined)[],
		selects: [] as (string | undefined)[],
		keys: [] as string[],
		boxes: [] as string[][],
		frames: [] as string[][],
		boxOptions: [] as unknown[],
		steps: [] as { key: string; width: number; rows: number; render?: boolean }[],
		beforeKey: () => {},
		inputOpen: undefined as Promise<unknown> | undefined,
		beforeSelect: (): unknown => undefined,
		beforeInput: (): unknown => undefined,
		model: { provider: "some-provider", id: "model-x" } as { provider: string; id: string } | undefined,
	};
	const asUser: string[][] = [];
	const theme = {
		fg: (color: string, text: string) => (self.colors ? `<${color}>${text}</>` : text),
		bold: (text: string) => (self.colors ? `**${text}**` : text),
	};
	const failing = (argv: string[]) =>
		self.fail && argv.includes(self.fail) ? { code: 2, out: "error: boom" } : undefined;
	const pi = {
		on: (event: string, handler: any) => {
			handlers[event] ??= [];
			handlers[event].push(handler);
		},
		registerShortcut: (key: string, options: any) => {
			shortcuts[key] = options;
		},
		registerCommand: (name: string, options: any) => {
			commands[name] = options;
		},
		registerTool: (definition: any) => {
			tools[definition.name] = definition;
		},
		sendMessage: (message: any, options: any) => {
			sent.push({ message, options });
		},
		registerMessageRenderer: (customType: string, renderer: any) => {
			renderers[customType] = renderer;
		},
		appendEntry: (customType: string, data: unknown) => {
			entries.push({ customType, data });
		},
		events: createEventBus(),
	} as any;
	if (guard) registerGuard(pi);
	createRepoctl({
		interval: INTERVAL,
		runTimeout,
		call: defaults
			? undefined
			: (argv, cwd, caller, at) => {
					calls.push(argv.at(-1) === String(process.pid) ? "claim" : argv.at(-1)!);
					if (caller === "user") asUser.push(argv);
					const answer = failing(argv) ?? main(argv, runner, cwd, caller, at);
					return argv.at(-1) === "state" && answer.code === 0 ? { ...answer, out: self.view(answer.out) } : answer;
				},
		reconcile: async (argv, cwd) => {
			calls.push("reconcile (child)");
			self.beforeReconcile();
			return failing(argv) ?? reconcile(argv, cwd);
		},
		where,
		runScript: (argv, cwd, signal, guardCheck) => {
			scripts.push(argv);
			return reconcileInChild(argv, cwd, 0, signal, guardCheck);
		},
		drifted,
		runner: defaults ? undefined : runner,
	})(pi);
	const ctx = {
		mode,
		cwd,
		isIdle: () => self.idle,
		ui: {
			notify: (text: string, type: string) => notes.push({ text, type }),
			setWidget: (key: string, content: typeof widget, options?: object) => {
				assert.equal(key, "repoctl-activity");
				if (content) assert.deepEqual(options, { placement: "aboveEditor" });
				widget = content;
			},
			setStatus: (key: string, text: string | undefined) => {
				assert.equal(key, "repoctl");
				if (text === undefined) statuses.delete(key);
				else statuses.set(key, text);
			},
			getEditorComponent: () => editor,
			setEditorComponent: (factory: typeof editor) => {
				editor = factory;
			},
			theme,
			confirm: async (title: string, message: string) => {
				dialogs.push({ kind: "confirm", title, message });
				return self.confirm();
			},
			custom: async (factory: any, options: any) =>
				new Promise((resolve) => {
					self.boxOptions.push(options);
					const terminal = { rows: 40, columns: 120 };
					let open = true;
					const component = factory(
						{ terminal, requestRender() {} },
						theme,
						{ matches: (data: string, key: string) => data === "\x1b" && key === "tui.select.cancel" },
						(value: unknown) => {
							open = false;
							resolve(value);
						},
					);
					self.boxes.push(component.render(120));
					self.beforeKey();
					if (self.steps.length) {
						for (const step of self.steps) {
							terminal.rows = step.rows;
							terminal.columns = step.width;
							if (step.render !== false) {
								const frame = component.render(step.width);
								assert.ok(frame.length <= Math.min(9, step.rows), `${frame.length} lines in ${step.rows} rows`);
								for (const line of frame) assert.ok(visibleWidth(line) <= step.width, line);
								self.frames.push(frame);
							}
							component.handleInput(step.key);
						}
					} else
						while (open) {
							component.handleInput(self.keys.shift() ?? "\x1b");
							if (open) component.render(120);
						}
				}),
			input: async (title: string, message?: string) => {
				dialogs.push({ kind: "input", title, message });
				self.beforeInput();
				await self.inputOpen;
				return self.inputs.shift();
			},
			select: async (title: string, options: string[]) => {
				dialogs.push({ kind: "select", title, message: options.join(" ") });
				self.beforeSelect();
				const picked = self.selects.shift();
				if (picked === ENTER) return options[0];
				return options.find((option) => option.startsWith(`${picked}: `)) ?? picked;
			},
		},
		sessionManager: { getSessionId: () => id },
		reload: async () => {
			reloads++;
			await fire("session_shutdown", { reason: "reload" });
		},
		get model() {
			return self.model;
		},
	};
	const fire = async (event: string, payload: any = {}) => {
		let result: unknown;
		for (const handler of handlers[event] ?? []) result = (await handler(payload, ctx)) ?? result;
		return result;
	};
	return Object.assign(self, {
		repoctl: (args = "") => commands.repoctl.handler(args, ctx),
		completions: (prefix: string) => commands.repoctl.getArgumentCompletions?.(prefix) as any,
		shortcut: (key: string) => shortcuts[key].handler(ctx),
		guard: (args = "") => commands.guard.handler(args, ctx),
		beginRun: () => fire("before_agent_start"),
		start: (reason = "startup") => fire("session_start", { reason }),
		reloads: () => reloads,
		shutdown: (reason = "quit") => fire("session_shutdown", { reason }),
		tool: (toolName: string, path: unknown) => fire("tool_call", { toolName, input: { path, content: "" } }) as any,
		tools,
		repoctlTool: (args: string[], signal?: AbortSignal) =>
			tools.repoctl.execute("call", { args }, signal, undefined, ctx),
		sent,
		notes,
		calls,
		scripts,
		entries,
		widget: (width = 200) =>
			widget?.({ requestRender: () => redraws++ }, theme)
				.render(width)
				.map((line) => line.replace(/^( *)[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /, "$1⠿ ")),
		redraws: () => redraws,
		editor: () => editor,
		setEditor: (factory: typeof editor) => {
			editor = factory;
		},
		drawEditor: (width = 80) => editor?.(TUI_STUB, EDITOR_THEME, {}).render(width),
		makeEditor: () => editor?.(TUI_STUB, EDITOR_THEME, {}) as any,
		status: () => statuses.get("repoctl"),
		drawMessage: (index: number, expanded = false, width = 200, look = PLAIN) => {
			const { message } = sent[index];
			const options = { expanded, outputPad: 0, keyText: () => "ctrl+o", keyHint: () => "" };
			const lines: string[] | undefined = renderers[message.customType]?.(message, options, look)?.render(width);
			return lines?.map((line) => line.trimEnd());
		},
		dialogs,
		asUser,
		wakes: () => sent.filter(({ options }) => options?.triggerTurn),
	});
}

const RULE = "─".repeat(120);
const body = (frame: string[]) => frame.filter((line) => !/^─*$/.test(line) && !line.startsWith("["));
const keyRow = (frame: string[]) => frame.find((line) => line.startsWith("["));

const COLORS = {
	fg: (color: string, text: string) => `<${color}>${text}</>`,
	bg: (_color: string, text: string) => text,
};
const PLAIN = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text };
const TUI_STUB = { terminal: { rows: 40, columns: 80 }, requestRender() {} };
const EDITOR_THEME = {
	borderColor: (text: string) => text,
	selectList: {
		selectedPrefix: (text: string) => text,
		selectedText: (text: string) => text,
		description: (text: string) => text,
		scrollInfo: (text: string) => text,
		noMatch: (text: string) => text,
	},
};

async function tick(t: { mock: { timers: { tick(ms: number): void } } }, looks = 1) {
	for (let i = 0; i < looks; i++) {
		t.mock.timers.tick(INTERVAL);
		for (let j = 0; j < 10; j++) await new Promise((resolve) => setImmediate(resolve));
	}
}

async function waitFor(check: () => boolean) {
	for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.ok(check());
}

const script = (cwd: string, ...argv: string[]) => main(argv, systemRunner, cwd);
const leaseOf = (cwd: string) => JSON.parse(script(cwd, "state").out).lease;

test("/repoctl claims the lease for the session, by Pi's process, and tells it how to call the script", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	assert.deepEqual(leaseOf(r.repo), { session: "a", generation: 1, pid: process.pid, process: "live" });
	assert.deepEqual(a.notes, [
		{ text: "repoctl lease: session a holds generation 1", type: "info" },
		{ text: "no .pi/repoctl.json: defaults in use; /repoctl setup to tailor", type: "info" },
	]);
	assert.equal(a.sent.length, 1);
	assert.equal(a.sent[0].options, undefined);
	assert.match(
		a.sent[0].message.content,
		/^Run the repoctl's script through the `repoctl` tool, with the command and its options as `args`: it adds this session and generation itself; read `status --short` now/m,
	);
	assert.doesNotMatch(a.sent[0].message.content, /--session|--generation/);
	const skill = /^Read (\S+SKILL\.md) now, before anything else/m.exec(a.sent[0].message.content)![1];
	assert.match(readFileSync(skill, "utf8"), /^name: repoctl$/m);
	assert.doesNotMatch(a.sent[0].message.content, /attach/);
	assert.deepEqual(script(r.repo, "--session", "a", "--generation", "1", "status"), { code: 0, out: "no tasks" });

	await a.repoctl();
	assert.equal(r.events().length, 1);
	assert.match(a.notes.at(-1)!.text, /^this session is the repoctl of .*repo \(generation 1\)$/);
	assert.deepEqual(a.sent[1], a.sent[0], "and is told again what it was told");
	const launch = (said: string) => said.split("\n").find((line) => line.startsWith("`launch <task> --model"));
	assert.equal(
		launch(a.sent[0].message.content),
		"`launch <task> --model <provider/id>` names the executor's model: this session's is `some-provider/model-x`, which an executor uses unless the brief or the user names another.",
	);
	a.model = { provider: "other", id: "model-y" };
	await a.repoctl();
	assert.match(launch(a.sent[2].message.content)!, /this session's is `other\/model-y`,/);
	a.model = undefined;
	await a.repoctl();
	assert.equal(
		launch(a.sent[3].message.content),
		"`launch <task> --model <provider/id>` names the executor's model, and this session has none to give: ask the user which model to pass.",
	);
	await a.shutdown();
});

test("/repoctl is refused in a run that is not interactive, and claims nothing", async () => {
	for (const mode of ["print", "json", "rpc"]) {
		const r = repository();
		const a = session("a", r.repo, { mode });
		await assert.rejects(a.repoctl(), /\/repoctl is refused: only an interactive session can be the repoctl/, mode);
		assert.equal(existsSync(r.state), false, `${mode}: no state was created`);
		await a.start();
		await a.shutdown();
		assert.deepEqual(a.notes, []);
	}
});

test("/repoctl is refused while another live session holds the lease, from the repo or a worktree", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	for (const cwd of [r.repo, r.worktree]) {
		const b = session("b", cwd);
		await b.repoctl();
		assert.equal(b.notes.length, 1);
		assert.equal(b.notes[0].type, "error");
		assert.match(
			b.notes[0].text,
			/^\/repoctl: refused: the repoctl lease is held: session a holds it \(generation 1, pid \d+\), and its process is running; only the user can confirm a takeover$/,
		);
		assert.deepEqual(
			b.dialogs.map((d) => d.kind),
			["confirm"],
		);
		assert.deepEqual(b.asUser, []);
		assert.equal(await b.tool("write", join(r.repo, "x")), undefined);
		await tick(t, 3);
		assert.deepEqual(b.sent, []);
		await b.shutdown();
		assert.equal(leaseOf(r.repo).session, "a");
	}
	assert.equal(r.events().length, 1, "one claim");
	await a.shutdown();
});

test("/repoctl is refused where the repo's git directory is not in its main checkout, and claims nothing", async () => {
	const dir = join(ROOT, "apart");
	const checkout = join(dir, "checkout");
	mkdirSync(checkout, { recursive: true });
	mkdirSync(join(dir, "elsewhere"));
	git(checkout, "init", "-q", "-b", "main", "--separate-git-dir", join(dir, "elsewhere", "store.git"));
	const a = session("a", checkout);
	await a.repoctl();
	assert.equal(a.notes.length, 1);
	assert.match(a.notes[0].text, /^\/repoctl: refused: .*elsewhere is not this repo's main checkout/);
	assert.equal(existsSync(join(dir, "elsewhere.worktrees")), false, "nothing was claimed");
	assert.deepEqual(a.sent, []);
});

test("/repoctl activates in a plain directory and fences repo and state writes but not notes", async () => {
	const dir = join(ROOT, "plain");
	mkdirSync(dir);
	const stateRoot = join(ROOT, "plain-state");
	const before = process.env.REPOCTL_STATE_DIR;
	process.env.REPOCTL_STATE_DIR = stateRoot;
	const a = session("a", dir);
	try {
		await a.repoctl();
		assert.match(a.notes[0].text, /^repoctl lease: session a holds generation 1$/);
		assert.equal(a.sent.length, 1);
		assert.match(a.sent[0].message.content, new RegExp(`This session is the repoctl of ${dir}`));
		const view = JSON.parse(script(dir, "state").out);
		assert.equal(view.kind, "plain");
		assert.equal(view.repo, realpathSync(dir));
		assert.equal(view.worktrees, view.stateDir);
		assert.ok(view.stateDir.startsWith(`${stateRoot}/`));
		assert.equal(await a.tool("write", join(view.notes, "note.md")), undefined);
		assert.equal((await a.tool("write", join(dir, "repo-file"))).block, true);
		assert.equal((await a.tool("write", join(view.stateDir, "state-file"))).block, true);
		assert.equal(a.notes.length, 1, "a plain directory runs with no .pi/repoctl.json, so no hint");
		await a.start();
		assert.equal(a.notes.length, 1, "and a session started there shows no notice");
		assert.equal(existsSync(join(dir, ".repoctl")), false);
		await a.shutdown();
	} finally {
		if (before === undefined) delete process.env.REPOCTL_STATE_DIR;
		else process.env.REPOCTL_STATE_DIR = before;
	}
});

test("/repoctl hints once at /repoctl setup when .pi/repoctl.json is absent, without a dialog, and stays quiet when it is present", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const absent = setupRepo({ env: false });
	const a = session("a", absent.repo, { runner: absent.runner });
	await a.repoctl();
	assert.deepEqual(a.notes.at(-1), {
		text: "no .pi/repoctl.json: defaults in use; /repoctl setup to tailor",
		type: "info",
	});
	assert.deepEqual(a.dialogs, []);
	assert.equal(a.notes.filter((note) => note.text.includes("/repoctl setup to tailor")).length, 1);
	await a.repoctl();
	await a.shutdown();

	const present = setupRepo({ env: false });
	present.commitConfig({ check: "make check" });
	const b = session("b", present.repo, { runner: present.runner });
	await b.repoctl();
	assert.doesNotMatch(JSON.stringify(b.notes), /no \.pi\/repoctl\.json:/);
	await b.shutdown();
});

test("the repoctl's lease is released when its session ends, and a lease left by a session that is gone is reclaimed", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	await a.shutdown();
	assert.equal(leaseOf(r.repo), undefined);
	assert.equal(a.sent.length, 1, "an ordinary quit adds no lease notice");
	assert.deepEqual(
		r.events().map((e) => e.type),
		["lease-claimed", "lease-released"],
	);
	await a.shutdown();
	assert.equal(r.events().length, 2);

	r.seed({ type: "lease-claimed", session: "dead", generation: 2, holder: GONE });
	const b = session("b", r.repo);
	await b.repoctl();
	assert.deepEqual(leaseOf(r.repo), { session: "b", generation: 3, pid: process.pid, process: "live" });
	await b.shutdown();
});

test("reload keeps the lease, and the reloaded extension of the same session takes it up again with no takeover", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	await a.shutdown("reload");
	assert.deepEqual(leaseOf(r.repo), { session: "a", generation: 1, pid: process.pid, process: "live" });
	assert.equal(a.editor(), undefined, "the old runtime takes its badge down");
	assert.equal(await a.tool("write", join(r.repo, "x")), undefined, "and fences nothing");
	assert.equal(a.sent.length, 1, "and adds no notice");

	const reloaded = session("a", r.repo);
	await reloaded.start("reload");
	assert.deepEqual(leaseOf(r.repo), { session: "a", generation: 1, pid: process.pid, process: "live" });
	assert.deepEqual(reloaded.dialogs, [], "no takeover is asked");
	assert.deepEqual(reloaded.notes, [{ text: "repoctl lease: session a holds generation 1 still", type: "info" }]);
	assert.match(reloaded.sent[0].message.content, /^This session is the repoctl of .*repo \(generation 1\)\./);
	assert.deepEqual(reloaded.wakes(), []);
	assert.ok(reloaded.tools.repoctl, "the repoctl tool is registered again");
	assert.ok(reloaded.editor(), "the badge is shown again");
	assert.equal((await reloaded.tool("write", join(r.repo, "x"))).block, true);
	assert.deepEqual((await reloaded.repoctlTool(["status", "--short"])).content[0].text, "no tasks");
	assert.deepEqual(
		r.events().map((e) => e.type),
		["lease-claimed"],
	);

	await reloaded.shutdown("quit");
	assert.equal(leaseOf(r.repo), undefined, "quit still releases it");
});

test("new, resume, fork and quit release the lease, and only a reload start of the same session takes one up", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	for (const reason of ["quit", "new", "resume", "fork"]) {
		const r = repository();
		const a = session("a", r.repo);
		await a.repoctl();
		await a.shutdown(reason);
		assert.equal(leaseOf(r.repo), undefined, reason);
		const next = session("a", r.repo);
		await next.start("reload");
		assert.equal(leaseOf(r.repo), undefined, `${reason}: a released lease is not claimed on start`);
		assert.equal(next.tools.repoctl, undefined, reason);
	}
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	await a.shutdown("reload");
	for (const [id, reason] of [
		["a", "startup"],
		["a", "resume"],
		["b", "reload"],
	]) {
		const other = session(id, r.repo);
		await other.start(reason);
		assert.equal(other.tools.repoctl, undefined, `${id} ${reason} takes up no lease`);
		assert.equal(other.editor(), undefined, `${id} ${reason}`);
	}
	assert.deepEqual(leaseOf(r.repo), { session: "a", generation: 1, pid: process.pid, process: "live" });
	const back = session("a", r.repo);
	await back.start("reload");
	assert.ok(back.tools.repoctl);
	await back.shutdown();
	assert.equal(leaseOf(r.repo), undefined);
});

test("a reload start whose lease changes hands before the re-bind claims nothing and opens no dialog", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	await a.shutdown("reload");
	const reloaded = session("a", r.repo);
	let reads = 0;
	reloaded.view = (out) => {
		reads++;
		if (reads === 1)
			assert.equal(
				main(
					["--session", "b", "claim", "--pid", String(process.pid), "--takeover", "1"],
					systemRunner,
					r.repo,
					"user",
				).code,
				0,
			);
		return out;
	};
	reloaded.confirm = () => true;
	await reloaded.start("reload");
	assert.ok(reads > 1, "activate read the state again");
	assert.equal(reloaded.calls.includes("claim"), false);
	assert.deepEqual(reloaded.dialogs, []);
	assert.deepEqual(reloaded.asUser, []);
	assert.equal(reloaded.tools.repoctl, undefined);
	assert.deepEqual(reloaded.sent, []);
	assert.equal(reloaded.notes.length, 1);
	assert.equal(reloaded.notes[0].type, "warning");
	assert.match(
		reloaded.notes[0].text,
		/^repoctl: this session no longer holds the repoctl lease of .*repo; it was not taken up again after the reload, and this session may edit again$/,
	);
	assert.deepEqual(leaseOf(r.repo), { session: "b", generation: 2, pid: process.pid, process: "live" });
});

test("a typed /guard on drifted pi-repoctl code records nothing and names the files", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	let changed: string[] = [];
	const a = session("a", r.repo, { guard: true, drifted: () => changed });
	await a.repoctl();
	const recorded = a.asUser.length;
	const events = r.events().length;
	changed = ["extensions/repoctl-guard.ts"];
	await a.guard("on");
	assert.equal(a.asUser.length, recorded, "no guard call");
	assert.equal(r.events().length, events);
	assert.equal((await a.tool("bash", undefined)).block, true, "an unrecorded guard on blocks bash");
	await tick(t, 2);
	assert.equal(a.asUser.length, recorded, "the poll's retry records nothing on drifted code either");
	assert.deepEqual(
		a.notes.filter((note) => note.type === "error"),
		[
			{
				text: "pi-repoctl changed on disk since this session loaded it (extensions/repoctl-guard.ts): guard on was not recorded for the runs this session starts; until it is, this session runs no bash and no repoctl tool and takes no /repoctl answer, so it starts no run unguarded; type /reload, then /guard on again",
				type: "error",
			},
		],
	);
	await a.shutdown();
});

test("a typed /repoctl command on drifted pi-repoctl code runs nothing, reloads, keeps the lease and names the files", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	let changed: string[] = [];
	const a = session("a", r.repo, { drifted: () => changed });
	await a.repoctl();
	const before = r.events().length;
	changed = ["extensions/repoctl-commands.ts", "forge.ts"];
	for (const typed of ["drop t", "approve t", "cleanup t", "answer t go on", "setup", "setup --check", ""]) {
		const sent = a.sent.length;
		const reloads = a.reloads();
		await a.repoctl(typed);
		assert.equal(a.reloads(), reloads + 1, `/repoctl ${typed} reloads`);
		const line = `/repoctl${typed ? ` ${typed}` : ""}`;
		assert.equal(
			a.sent[sent].message.content,
			`pi-repoctl changed on disk since this session loaded it (extensions/repoctl-commands.ts, forge.ts): \`${line}\` was not run; Pi is asked to reload pi-repoctl, and once it has, type \`${line}\` again.`,
		);
		assert.equal(a.sent[sent].options, undefined);
	}
	assert.deepEqual(a.asUser, []);
	assert.deepEqual(a.dialogs, [], "no dialog of the stale code opened");
	assert.equal(r.events().length, before, "nothing was recorded");
	assert.deepEqual(leaseOf(r.repo), { session: "a", generation: 1, pid: process.pid, process: "live" });
	assert.equal(a.editor(), undefined, "the stale runtime is shut down");
	await tick(t, 3);
	assert.equal(a.calls.filter((call) => call === "reconcile (child)").length, 0, "and looks no more");

	const reloaded = session("a", r.repo);
	await reloaded.start("reload");
	assert.deepEqual(reloaded.dialogs, []);
	assert.ok(reloaded.tools.repoctl);
	await reloaded.repoctl("drop t");
	assert.equal(reloaded.notes.at(-1)!.type, "info", reloaded.notes.at(-1)!.text);
	assert.deepEqual(
		reloaded.asUser.map((argv) => argv.slice(4)),
		[["drop", "t"]],
	);
	assert.equal(r.events().at(-1).type, "drop");
	await reloaded.shutdown();
});

test("a typed /repoctl on drifted code while a response runs neither runs nor reloads, and says to /reload", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	let changed: string[] = [];
	const a = session("a", r.repo, { drifted: () => changed });
	await a.repoctl();
	changed = ["store.ts"];
	a.idle = false;
	await a.repoctl("drop t");
	assert.equal(a.reloads(), 0);
	assert.deepEqual(a.notes.at(-1), {
		text: "pi-repoctl changed on disk since this session loaded it (store.ts): `/repoctl drop t` was not run; type /reload once the response finishes, then `/repoctl drop t` again",
		type: "error",
	});
	assert.deepEqual(a.asUser, []);
	await a.shutdown();
});

test("the poll warns once per changed-file set when pi-repoctl drifts on disk, and again when the set changes", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	let changed: string[] = [];
	const a = session("a", r.repo, { drifted: () => changed });
	await a.repoctl();
	const driftNotes = () => a.notes.filter((note) => note.text.startsWith("pi-repoctl changed on disk"));
	assert.deepEqual(driftNotes(), []);
	changed = ["extensions/repoctl.ts"];
	await tick(t);
	assert.deepEqual(driftNotes(), [
		{
			text: "pi-repoctl changed on disk since this session loaded it (extensions/repoctl.ts); type /reload (or /repoctl approve to reload when idle) before approving or opening a proposal with ctrl+alt+a",
			type: "warning",
		},
	]);
	await tick(t, 3);
	assert.equal(driftNotes().length, 1, "the same changed files are not notified again");
	changed = ["store.ts", "extensions/repoctl-commands.ts"];
	await tick(t);
	assert.deepEqual(driftNotes().slice(1), [
		{
			text: "pi-repoctl changed on disk since this session loaded it (extensions/repoctl-commands.ts, store.ts); type /reload (or /repoctl approve to reload when idle) before approving or opening a proposal with ctrl+alt+a",
			type: "warning",
		},
	]);
	await tick(t, 2);
	assert.equal(driftNotes().length, 2, "the new set is notified once");
	changed = ["extensions/repoctl.ts", "extensions/repoctl-commands.ts"];
	await tick(t);
	assert.equal(
		driftNotes().at(-1)!.text,
		"pi-repoctl changed on disk since this session loaded it (extensions/repoctl-commands.ts, extensions/repoctl.ts); type /reload (or /repoctl approve to reload when idle) before approving or opening a proposal with ctrl+alt+a",
	);
	await a.shutdown();
});

test("mid-box drift on /repoctl approve reloads when idle and resolves nothing", async (t) => {
	const { r, request } = boxRequest(t);
	let changed: string[] = [];
	const a = session("a", r.repo, { drifted: () => changed });
	await a.repoctl();
	request();
	const sent = a.sent.length;
	a.keys = [" ", "a"];
	a.beforeKey = () => {
		changed = ["extensions/repoctl-commands.ts"];
	};
	await a.repoctl("approve");
	assert.equal(a.reloads(), 1, "idle /repoctl approve reloads after mid-box drift");
	assert.deepEqual(a.sent.slice(sent), [
		{
			message: {
				customType: "repoctl",
				content:
					"pi-repoctl changed on disk since this session loaded it (extensions/repoctl-commands.ts): the approval box is refused and nothing was approved or denied; Pi is asked to reload pi-repoctl, and once it has, open it again.",
				display: true,
			},
			options: undefined,
		},
	]);
	assert.deepEqual(a.asUser, [], "nothing was resolved");
	assert.equal(
		r.events().some((event) => event.type === "request-resolved"),
		false,
	);
	assert.ok(JSON.parse(script(r.repo, "state").out).tasks[0].request, "the request still waits");
	await a.shutdown();
});

test("mid-box drift on /repoctl approve while busy notifies /reload, does not reload, and resolves nothing", async (t) => {
	const { r, request } = boxRequest(t);
	let changed: string[] = [];
	const a = session("a", r.repo, { drifted: () => changed });
	await a.repoctl();
	request();
	const sent = a.sent.length;
	a.idle = false;
	a.keys = [" ", "a"];
	a.beforeKey = () => {
		changed = ["extensions/repoctl-commands.ts"];
	};
	await a.repoctl("approve t");
	assert.equal(a.reloads(), 0, "busy /repoctl approve does not reload");
	assert.equal(a.sent.length, sent, "nothing was sent to the repoctl");
	assert.deepEqual(a.notes.at(-1), {
		text: "pi-repoctl changed on disk since this session loaded it (extensions/repoctl-commands.ts): the approval box is refused and nothing was approved or denied; type /reload once the response finishes, then open it again",
		type: "error",
	});
	assert.deepEqual(a.asUser, [], "nothing was resolved");
	assert.equal(
		r.events().some((event) => event.type === "request-resolved"),
		false,
	);
	assert.ok(JSON.parse(script(r.repo, "state").out).tasks[0].request, "the request still waits");
	await a.shutdown();
});

test("the approval shortcut on drifted code refuses before opening and before resolving, without reloading, naming /reload and /repoctl approve", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	let changed: string[] = [];
	const a = session("a", r.repo, { drifted: () => changed });
	await a.repoctl();
	const request = () =>
		script(
			r.repo,
			"--session",
			"a",
			"--generation",
			"1",
			"request",
			"t",
			"--action=publish",
			"--target=artifact",
			"--reason=needed",
		);
	assert.equal(request().code, 0);
	const refusal = {
		text: "pi-repoctl changed on disk since this session loaded it (extensions/repoctl-ui.ts): the approval box is refused and nothing was approved or denied; type /reload, then open it again (or /repoctl approve, which auto-reloads when idle)",
		type: "error",
	};
	changed = ["extensions/repoctl-ui.ts"];
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual(a.boxes, [], "no box opened");
	assert.deepEqual(a.notes.at(-1), refusal);
	assert.equal(a.reloads(), 0, "the shortcut cannot reload");

	changed = [];
	a.keys = ["a"];
	a.beforeKey = () => {
		changed = ["extensions/repoctl-ui.ts"];
	};
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.boxes.length, 1);
	assert.deepEqual(a.notes.at(-1), refusal);
	assert.equal(a.reloads(), 0, "the shortcut cannot reload mid-box");
	assert.deepEqual(a.asUser, [], "the choice made in the stale box is not resolved");
	assert.ok(JSON.parse(script(r.repo, "state").out).tasks[0].request, "the request still waits");
	await a.shutdown();
});

test("watchDrift names each top-level and extensions .ts file whose size or mtime changed, appeared or went", () => {
	const root = mkdtempSync(join(ROOT, "drift-"));
	mkdirSync(join(root, "extensions"));
	mkdirSync(join(root, "docs"));
	for (const file of ["forge.ts", "cli.ts", "extensions/repoctl.ts", "repoctl-cli.mjs", "docs/notes.ts"])
		writeFileSync(join(root, file), "x");
	const drifted = watchDrift(root);
	assert.deepEqual(drifted(), []);
	utimesSync(join(root, "forge.ts"), new Date(0), new Date(0));
	writeFileSync(join(root, "extensions/repoctl.ts"), "xy");
	writeFileSync(join(root, "extensions/new.ts"), "x");
	rmSync(join(root, "cli.ts"));
	writeFileSync(join(root, "repoctl-cli.mjs"), "changed");
	writeFileSync(join(root, "docs/notes.ts"), "changed");
	assert.deepEqual(drifted(), ["cli.ts", "extensions/new.ts", "extensions/repoctl.ts", "forge.ts"]);
	assert.deepEqual(watchDrift()(), [], "the installed package is unchanged since it was loaded");
});

test("when a run ends the repoctl receives one short status wake", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	await tick(t);
	assert.deepEqual(a.wakes(), [], "no run, no wake");

	r.seed(...r.launch("t", r.repo, "main"));
	await tick(t);
	assert.equal(r.events().at(-1).type, "launch-failed");
	const wakes = a.wakes();
	assert.equal(wakes.length, 1);
	assert.deepEqual(wakes[0].options, { triggerTurn: true });
	const { content, customType, display } = wakes[0].message;
	assert.deepEqual([customType, display], ["repoctl", true]);
	assert.equal(content, "repoctl: status changed; call the `repoctl` tool with `status --short`.");
	assert.doesNotMatch(content, /\bt\b|launch|FAILED|run 1/);
	assert.match(
		(await a.repoctlTool(["status", "--full"])).content[0].text,
		/^t: FAILED\(launch\) \(landing none, run 1, model m\)/,
	);

	await tick(t, 5);
	assert.equal(a.wakes().length, 1);

	r.seed({ type: "task-added", task: "u", landing: "none" }, { type: "task-added", task: "v", landing: "none" });
	await tick(t);
	assert.equal(a.wakes().length, 1, "a task with no run over wakes nobody");
	r.seed(...r.launch("w", r.worktree, "wt").slice(0, 1));
	r.seed(r.launch("u", r.repo, "main")[1], r.launch("v", r.worktree, "wt")[1]);
	await tick(t);
	assert.equal(a.wakes().length, 2);
	assert.equal(a.wakes()[1].message.content, content);
	await a.shutdown();
	await tick(t, 3);
	assert.equal(a.wakes().length, 2, "a session that ended is not woken");
});

test("a stalled run wakes the repoctl once and shows one warning toast, however long it stays stalled", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	r.seedAt(20, ...r.launch("hung", r.worktree, "wt", LIVE));
	const runDir = join(r.state, "tasks/hung/runs/1");
	mkdirSync(runDir, { recursive: true });
	const stream = join(runDir, "stream.jsonl");
	const start = { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "sleep 9999" } };
	writeFileSync(stream, `${JSON.stringify(start)}\n`);
	const written = new Date(Date.now() - 10 * 60_000);
	utimesSync(stream, written, written);
	await tick(t);
	assert.deepEqual(a.wakes(), [], "10 minutes without progress is not stalled");
	const state = () => JSON.parse(script(r.repo, "state").out).tasks.find((task: any) => task.id === "hung");
	assert.equal(state().stalled, false);
	const later = new Date(Date.now() - 16 * 60_000);
	utimesSync(stream, later, later);
	assert.equal(state().stalled, 'STALLED: no progress for 16 min; last tool: bash "sleep 9999"');
	await tick(t, 3);
	assert.equal(a.wakes().length, 1, "one wake for the run, however long it stays stalled");
	assert.equal(
		a.wakes()[0].message.content,
		"repoctl: status changed; call the `repoctl` tool with `status --short`.",
	);
	const toasts = a.notes.filter((note) => note.text.includes("STALLED"));
	assert.deepEqual(toasts, [
		{
			text: 'task hung run 1 STALLED: no progress for 16 min; last tool: bash "sleep 9999"; nothing was stopped',
			type: "warning",
		},
	]);
	await a.shutdown();
});

test("a run that ended before /repoctl wakes nobody, and one past its deadline wakes the repoctl once", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "lease-claimed", session: "old", generation: 1, holder: GONE });
	r.seed(...r.launch("done", r.worktree, "wt"), { type: "launch-failed", task: "done", run: 1, detail: "x" });
	r.seedAt(91, ...r.launch("slow", r.repo, "main", LIVE));
	const a = session("a", r.repo);
	await a.repoctl();
	await tick(t, 3);
	assert.deepEqual(a.wakes(), [], "what was so at the claim is not news: the new repoctl is told to read status");
	assert.match(a.sent[0].message.content, /read `status --short` now/);

	const at = r.seedAt(89, ...r.launch("late", r.worktree, "wt", LIVE));
	await tick(t);
	assert.deepEqual(a.wakes(), [], "not past its deadline yet");
	const state = () => JSON.parse(script(r.repo, "state").out).tasks.find((task: any) => task.id === "late");
	assert.equal(state().overdue, false);
	const log = readFileSync(join(r.state, "events.jsonl"), "utf8").replaceAll(at, r.ago(91));
	writeFileSync(join(r.state, "events.jsonl"), log);
	assert.equal(state().overdue, true);
	await tick(t, 3);
	assert.equal(a.wakes().length, 1, "one wake for the run, however long it stays overdue");
	assert.equal(
		a.wakes()[0].message.content,
		"repoctl: status changed; call the `repoctl` tool with `status --short`.",
	);
	await a.shutdown();
});

test("a due quota cooldown wakes once per task and run, but a cooldown already due at claim wakes nobody", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const past = new Date(Date.now() - 1000).toISOString();
	const future = new Date(Date.now() + 60_000).toISOString();
	const startRun = (task: string, run = 1) => ({
		type: "run-started",
		task,
		run,
		wrapper: GONE,
		pi: GONE,
	});
	const quota = (task: string, run: number, resumeAfter: string) => ({
		type: "run-ended",
		task,
		run,
		exit: 0,
		outcome: "failed",
		reason: "provider",
		detail: "quota exceeded",
		resumeAfter,
	});
	r.seed(...r.launch("old", r.worktree, "wt"), startRun("old"), quota("old", 1, past));
	r.seed(...r.launch("t", r.worktree, "wt"), startRun("t"), quota("t", 1, future));
	const a = session("a", r.repo);
	await a.repoctl();
	await tick(t, 3);
	assert.deepEqual(a.wakes(), [], "both failures predate the claim, and only one cooldown is due");
	const log = readFileSync(join(r.state, "events.jsonl"), "utf8").replaceAll(future, past);
	writeFileSync(join(r.state, "events.jsonl"), log);
	await tick(t, 3);
	assert.equal(a.wakes().length, 1, "the newly due run wakes once");
	const nextFuture = new Date(Date.now() + 120_000).toISOString();
	r.seed({ type: "round", task: "t", session: "t-2", launcher: GONE }, startRun("t", 2), quota("t", 2, nextFuture));
	await tick(t, 3);
	assert.equal(a.wakes().length, 2, "the new run's end wakes once before its cooldown is due");
	writeFileSync(
		join(r.state, "events.jsonl"),
		readFileSync(join(r.state, "events.jsonl"), "utf8").replaceAll(nextFuture, past),
	);
	await tick(t, 3);
	assert.equal(a.wakes().length, 3, "the new run's due cooldown has its own one wake");
	await a.shutdown();
});

test("a session that no longer holds the lease receives no wake, and its end releases nothing", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	r.seed({ type: "lease-claimed", session: "b", generation: 2, holder: LIVE, takeover: true });
	r.seed(...r.launch("t", r.repo, "main"), { type: "launch-failed", task: "t", run: 1, detail: "x" });
	const before = r.events();
	await tick(t);
	assert.deepEqual(a.wakes(), []);
	assert.deepEqual(a.notes.at(-1), {
		text: `repoctl: this session no longer holds the repoctl lease of ${r.repo}; it is not woken and may edit again`,
		type: "warning",
	});
	await tick(t, 5);
	assert.equal(a.notes.length, 3, "said once");
	assert.equal(await a.tool("write", join(r.repo, "x")), undefined);
	await a.shutdown();
	assert.deepEqual(r.events(), before, "the displaced session recorded nothing");
	assert.equal(leaseOf(r.repo).session, "b");
});

test("a session displaced between two looks is not woken by a run that ended in between", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	r.seed(...r.launch("t", r.repo, "main"));
	r.seed({ type: "lease-claimed", session: "b", generation: 2, holder: LIVE, takeover: true });
	const before = r.events();
	await tick(t);
	assert.deepEqual(a.wakes(), []);
	assert.deepEqual(r.events(), before, "the run's end is the new repoctl's to record");

	const r2 = repository();
	const c = session("c", r2.repo);
	await c.repoctl();
	r2.seed({ type: "lease-claimed", session: "d", generation: 2, holder: LIVE, takeover: true });
	await c.shutdown();
	assert.deepEqual(leaseOf(r2.repo), { session: "d", generation: 2, pid: process.pid, process: "live" });
	assert.equal(r2.events().length, 2);
});

test("a look that fails is shown once and tried again", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	appendFileSync(join(r.state, "events.jsonl"), '{"type":"nonsense","task":"zz"}\n');
	await tick(t, 3);
	assert.equal(a.notes.length, 3);
	assert.equal(a.notes[2].type, "error");
	assert.match(a.notes[2].text, /^repoctl: the look for ended runs failed: error: .*events\.jsonl:2 holds an event/);
	assert.deepEqual(a.wakes(), []);
	const [claim] = readFileSync(join(r.state, "events.jsonl"), "utf8").split("\n");
	writeFileSync(join(r.state, "events.jsonl"), `${claim}\n`);
	r.seed(...r.launch("t", r.repo, "main"));
	await tick(t);
	assert.equal(a.wakes().length, 1);
	await a.shutdown();
});

test("while repoctl, edit and write are blocked under the repo and its worktrees directory, except the notes area", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const outside = join(ROOT, "outside");
	mkdirSync(outside, { recursive: true });
	symlinkSync(r.repo, join(outside, "to-repo"));
	symlinkSync(r.notes, join(outside, "to-notes"));
	const home = join(ROOT, "home-file");

	const a = session("a", r.repo);
	for (const tool of ["edit", "write"])
		assert.equal(
			await a.tool(tool, join(r.repo, "x")),
			undefined,
			"a session that is not the repoctl is not blocked",
		);
	await a.repoctl();
	assert.equal(existsSync(r.notes), false);
	assert.equal(await a.tool("write", join(r.notes, "memory.md")), undefined);
	mkdirSync(r.notes);

	const allowed = [
		join(r.notes, "memory.md"),
		join(r.notes, "deep", "er", "memory.md"),
		r.notes,
		join(outside, "x"),
		join(outside, "to-notes", "x"),
		home,
		`${r.repo}-other/x`,
		`${r.worktrees}-other/x`,
		`../${"repo.worktrees"}/.repoctl/notes/x`,
	];
	const refused: [path: string, under: string][] = [
		[join(r.repo, "x"), r.repo],
		[r.repo, r.repo],
		["x", r.repo],
		["./deep/x", r.repo],
		["@x", r.repo],
		[join(r.repo, ".git", "config"), r.repo],
		[join(outside, "to-repo", "x"), r.repo],
		[join(r.worktree, "x"), r.worktrees],
		[join(r.worktrees, "new-worktree", "x"), r.worktrees],
		["../repo.worktrees/wt/x", r.worktrees],
		[join(r.state, "events.jsonl"), r.worktrees],
		[join(r.state, "tasks", "t", "brief.md"), r.worktrees],
		[`${r.notes}-other/x`, r.worktrees],
		[join(r.notes, "..", "events.jsonl"), r.worktrees],
		[join(r.notes, "..", "..", "..", "repo", "x"), r.repo],
	];
	for (const tool of ["edit", "write"]) {
		for (const path of allowed) assert.equal(await a.tool(tool, path), undefined, `${tool} ${path}`);
		for (const [path, under] of refused)
			assert.deepEqual(
				await a.tool(tool, path),
				{
					block: true,
					reason: `the repoctl does not edit the repo: ${path} is under ${under}. Write only under ${r.notes}; a change to the repo is a task's.`,
				},
				`${tool} ${path}`,
			);
	}
	symlinkSync(r.repo, join(r.notes, "link"));
	assert.equal((await a.tool("write", join(r.notes, "link", "x"))).block, true);
	for (const path of ["~/home-file", "~", `file://${join(r.repo, "x")}`, `file://${join(outside, "x")}`])
		assert.match(
			(await a.tool("edit", path)).reason,
			/^the repoctl does not edit the repo: give \S+ as an absolute path: `~` and `file:` are not expanded here\. /,
			path,
		);
	const shouted = join(r.repo.slice(0, -4), "REPO");
	if (existsSync(shouted)) assert.equal((await a.tool("write", join(shouted, "x"))).block, true);
	symlinkSync(join(ROOT, "nowhere", "at", "all"), join(outside, "dangling"));
	assert.match(
		(await a.tool("write", join(outside, "dangling"))).reason,
		/dangling cannot be resolved, so it cannot be told to be outside/,
	);
	assert.equal(await a.tool("read", join(r.repo, "x")), undefined);
	assert.equal(await a.tool("bash", join(r.repo, "x")), undefined);
	assert.equal(await a.tool("write", undefined), undefined);

	const r2 = repository();
	const b = session("b", r2.worktree);
	await b.repoctl();
	assert.equal((await b.tool("edit", "x")).reason.includes(`x is under ${r2.worktrees}`), true);
	assert.equal((await b.tool("edit", join(r2.repo, "x"))).block, true);
	assert.equal(await b.tool("edit", join(r2.notes, "x")), undefined);

	await a.shutdown();
	await b.shutdown();
	assert.equal(await a.tool("write", join(r.repo, "x")), undefined);

	const r3 = repository();
	mkdirSync(r3.state, { recursive: true });
	symlinkSync(r3.repo, r3.notes);
	const c = session("c", r3.repo);
	await c.repoctl();
	for (const path of [join(r3.repo, "x"), join(r3.notes, "x"), "x"])
		assert.match((await c.tool("write", path)).reason, / is under .*repo\. /, path);
	await c.shutdown();
});

test("another interactive session in the repo or a worktree shows one line naming the repoctl, and the task writing there", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const before = session("early", r.repo);
	await before.start();
	assert.deepEqual(before.notes, [], "no repoctl, no run: no line");
	assert.equal(existsSync(r.state), false, "and reading made no state");

	const a = session("a", r.repo);
	await a.repoctl();
	const repoctl = `repoctl: session a (pid ${process.pid}) is the repoctl of ${r.repo}`;
	for (const cwd of [r.repo, r.worktree]) {
		const b = session("b", cwd);
		await b.start();
		assert.deepEqual(b.notes, [{ text: repoctl, type: "info" }], cwd);
		assert.deepEqual(b.sent, [], "a line for the user, nothing for the model");
	}
	assert.deepEqual(
		a.notes.map((note) => note.text),
		["repoctl lease: session a holds generation 1", "no .pi/repoctl.json: defaults in use; /repoctl setup to tailor"],
	);
	await a.start();
	assert.equal(a.notes.length, 2);
	for (const mode of ["print", "json", "rpc"]) {
		const c = session("c", r.repo, { mode });
		await c.start();
		assert.deepEqual(c.notes, [], mode);
	}

	r.seed(...r.launch("fix-it", r.worktree, "wt", LIVE));
	const inWorktree = session("b", r.worktree);
	await inWorktree.start();
	assert.deepEqual(inWorktree.notes, [{ text: `${repoctl}; task fix-it is writing in this checkout`, type: "info" }]);
	const sub = join(r.worktree, "sub");
	mkdirSync(sub);
	const inSub = session("b", sub);
	await inSub.start();
	assert.equal(
		inSub.notes[0].text,
		`${repoctl}; task fix-it is writing in this checkout`,
		"from a directory of it too",
	);
	const inRepo = session("b", r.repo);
	await inRepo.start();
	assert.deepEqual(inRepo.notes, [{ text: repoctl, type: "info" }]);

	const events = r.events().length;
	await a.shutdown();
	const later = session("b", r.worktree);
	await later.start();
	assert.deepEqual(later.notes, [
		{ text: `repoctl: ${r.repo} has no repoctl; task fix-it is writing in this checkout`, type: "info" },
	]);
	assert.equal(r.events().length, events + 1, "the notice recorded nothing: only the release is new");
	r.seed({ type: "launch-failed", task: "fix-it", run: 1, detail: "x" });
	const after = session("b", r.worktree);
	await after.start();
	assert.deepEqual(after.notes, []);

	r.seed({ type: "lease-claimed", session: "dead", generation: 2, holder: GONE });
	const last = session("b", r.repo);
	await last.start();
	assert.deepEqual(last.notes, []);
});

test("state reads the log for a session that is not the repoctl, and records nothing", () => {
	const r = repository();
	assert.deepEqual(JSON.parse(script(r.worktree, "state").out), {
		kind: "git",
		repo: r.repo,
		worktrees: r.worktrees,
		stateDir: r.state,
		notes: r.notes,
		tasks: [],
	});
	assert.equal(existsSync(r.state), false);
	assert.deepEqual(script(r.repo, "state", "x"), {
		code: 1,
		out: "refused: state takes nothing; usage: cli.ts state",
	});
	assert.equal(script(r.repo, "--session", "a", "claim", "--pid", String(process.pid)).code, 0);
	r.seed(...r.launch("t", r.worktree, "wt", LIVE), { type: "task-added", task: "q", landing: "none" });
	const before = r.events();
	const tasks = [
		{
			id: "t",
			branch: "wt",
			state: "LAUNCHING",
			run: 1,
			ended: 0,
			live: true,
			overdue: false,
			stalled: false,
			writing: true,
		},
		{ id: "q", state: "QUEUED", run: 0, ended: 0, live: false, overdue: false, stalled: false, writing: false },
	].map((task) => ({
		...task,
		finished: false,
		waitsOnUser: false,
		finishedThisGeneration: false,
		waitsForCi: false,
		eligible: { drop: task.id === "q", lift: false, cleanup: false, answer: false },
		landing: "none",
	}));
	const lease = { session: "a", generation: 1, pid: process.pid, process: "live" };
	for (const caller of [[], ["--session", "zz", "--generation", "9"]])
		assert.deepEqual(JSON.parse(script(r.worktree, ...caller, "state").out).tasks, tasks);
	assert.deepEqual(JSON.parse(script(r.repo, "state").out), {
		kind: "git",
		repo: r.repo,
		worktrees: r.worktrees,
		stateDir: r.state,
		notes: r.notes,
		lease,
		tasks: tasks.map((task) => ({ ...task, writing: false })),
	});
	assert.deepEqual(r.events(), before);
	appendFileSync(join(r.state, "events.jsonl"), '{"type":"task-added","task":"half"');
	const log = readFileSync(join(r.state, "events.jsonl"), "utf8");
	assert.deepEqual(JSON.parse(script(r.worktree, "state").out).tasks, tasks);
	assert.equal(readFileSync(join(r.state, "events.jsonl"), "utf8"), log);
	writeFileSync(join(r.state, "events.jsonl"), log.slice(0, log.lastIndexOf("\n") + 1));
	appendFileSync(join(r.state, "events.jsonl"), '{"type":"nonsense","task":"zz"}\n');
	assert.equal(script(r.repo, "state").code, 2);
});

test("state waits for no lock: it answers while another process holds the repo lock", async () => {
	const r = repository();
	assert.equal(script(r.repo, "--session", "a", "claim", "--pid", String(process.pid)).code, 0);
	const holder = spawn(
		process.execPath,
		[
			"-e",
			'const lock = new (require("node:sqlite").DatabaseSync)(process.argv[1]); lock.exec("BEGIN IMMEDIATE"); console.log("held"); setInterval(() => {}, 1000);',
			join(r.state, "lock"),
		],
		{ stdio: ["ignore", "pipe", "ignore"] },
	);
	try {
		const ended = once(holder, "close").then(() => Promise.reject(new Error("the lock holder ended early")));
		await Promise.race([once(holder.stdout, "data"), ended]);
		const began = Date.now();
		const b = session("b", r.repo);
		await b.start();
		assert.match(b.notes[0].text, /^repoctl: session a /);
		assert.equal(JSON.parse(script(r.repo, "state").out).lease.session, "a");
		assert.ok(Date.now() - began < 5000, "nothing waited for the lock");
	} finally {
		holder.kill("SIGKILL");
	}
});

test("a wake is sent only between turns, so none waits in a queue past a takeover", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	a.idle = false;
	r.seed(...r.launch("t", r.repo, "main"));
	await tick(t, 3);
	assert.equal(r.events().at(-1).type, "launch-failed", "the run's end is recorded meanwhile");
	assert.deepEqual(a.wakes(), [], "in the middle of a turn nothing is sent");
	a.idle = true;
	await tick(t, 3);
	assert.equal(a.wakes().length, 1);

	a.idle = false;
	r.seed(...r.launch("u", r.worktree, "wt"));
	await tick(t);
	r.seed({ type: "lease-claimed", session: "b", generation: 2, holder: LIVE, takeover: true });
	a.idle = true;
	await tick(t, 3);
	assert.equal(a.wakes().length, 1);
	assert.match(a.notes.at(-1)!.text, /no longer holds the repoctl lease/);
});

const CI_LOOKS = 6;

function updatedTask(r: ReturnType<typeof repository>, task: string) {
	const gated = gatedTask(r, task);
	const head = (gated.at(-1) as { gate: { head: string } }).gate.head;
	return [
		...gated,
		{ type: "update-intent", task, intent: { id: "u1", pr: 42, head } },
		{ type: "head-moved", task, update: "u1", to: "2".repeat(40) },
	];
}

function ciSession(r: ReturnType<typeof repository>) {
	const forge = { reads: 0, ci: "pending", head: "2".repeat(40), fail: false };
	const a = session("a", r.repo, {
		reconcile: async (argv, cwd) => {
			if (argv[0] !== "ci") return main(argv, systemRunner, cwd);
			forge.reads++;
			if (forge.fail) return { code: 2, out: "error: timed out" };
			const waiting = JSON.parse(script(cwd, "state").out).tasks.filter((task: any) => task.waitsForCi);
			const reads = waiting.map((task: any) => ({
				task: task.id,
				head: forge.head,
				ci: forge.ci,
				finished: forge.ci === "passed" || forge.ci === "failed",
			}));
			return { code: 0, out: JSON.stringify(reads) };
		},
	});
	return { a, forge };
}

test("after the script updated a pr task, the repoctl is woken once with the status wake when CI passed on its new head", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	const { a, forge } = ciSession(r);
	await a.repoctl();
	forge.ci = "passed";
	await tick(t, CI_LOOKS);
	assert.equal(forge.reads, 1);
	await tick(t);
	const wakes = a.wakes();
	assert.equal(wakes.length, 1);
	assert.deepEqual(wakes[0].options, { triggerTurn: true });
	assert.equal(wakes[0].message.content, "repoctl: status changed; call the `repoctl` tool with `status --short`.");
	assert.doesNotMatch(wakes[0].message.content, /\bt\b|42|passed|failed|2222/);
	await a.shutdown();
});

test("while CI is pending on the updated head the repoctl is not woken, and the forge is read once per six looks", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	const { a, forge } = ciSession(r);
	await a.repoctl();
	await tick(t, CI_LOOKS * 3);
	assert.equal(forge.reads, 3);
	assert.deepEqual(a.wakes(), []);
	assert.deepEqual(r.events().slice(-1)[0].type, "lease-claimed", "the read records nothing");
	await a.shutdown();
});

test("CI that finished on one head wakes the repoctl once however many looks read it, and a new head wakes it again", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	const { a, forge } = ciSession(r);
	await a.repoctl();
	forge.ci = "passed";
	await tick(t, CI_LOOKS * 4);
	assert.equal(forge.reads, 4);
	assert.equal(a.wakes().length, 1);
	forge.head = "3".repeat(40);
	await tick(t, CI_LOOKS + 1);
	assert.equal(a.wakes().length, 2);
	await tick(t, CI_LOOKS * 2);
	assert.equal(a.wakes().length, 2);
	await a.shutdown();
});

test("no task waits for CI: the look makes no forge read, a gated task waits for none, and an update starts the reads", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...gatedTask(r, "g"));
	const { a, forge } = ciSession(r);
	await a.repoctl();
	await tick(t, CI_LOOKS * 3);
	assert.equal(forge.reads, 0);
	assert.equal(a.calls.includes("reconcile (child)"), false);
	assert.deepEqual(a.wakes(), []);
	const head = r.events().find((e) => e.type === "gate").gate.head;
	r.seed(
		{ type: "update-intent", task: "g", intent: { id: "u1", pr: 42, head } },
		{ type: "head-moved", task: "g", update: "u1", to: "2".repeat(40) },
	);
	await tick(t, CI_LOOKS);
	assert.equal(forge.reads, 1);
	await a.shutdown();
});

test("CI that finishes while the repoctl is busy wakes it at the first look after its turn, once", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	const { a, forge } = ciSession(r);
	await a.repoctl();
	a.idle = false;
	forge.ci = "passed";
	await tick(t, CI_LOOKS * 2);
	assert.deepEqual(a.wakes(), []);
	a.idle = true;
	await tick(t);
	assert.equal(a.wakes().length, 1);
	await tick(t, CI_LOOKS * 2);
	assert.equal(a.wakes().length, 1);
	await a.shutdown();
});

test("CI that finished on an earlier update the repoctl gated in the meantime wakes nobody after a later update", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	const { a, forge } = ciSession(r);
	await a.repoctl();
	a.idle = false;
	forge.ci = "passed";
	await tick(t, CI_LOOKS);
	assert.equal(forge.reads, 1);
	const first = "2".repeat(40);
	r.seed(
		{ type: "gate", task: "t", gate: { pr: 42, head: first, review: "ok", facts: [], mergeFacts: [] } },
		{ type: "update-intent", task: "t", intent: { id: "u2", pr: 42, head: first } },
		{ type: "head-moved", task: "t", update: "u2", to: "3".repeat(40) },
	);
	forge.ci = "pending";
	forge.head = "3".repeat(40);
	a.idle = true;
	await tick(t, CI_LOOKS - 1);
	assert.deepEqual(a.wakes(), []);
	await tick(t, CI_LOOKS);
	assert.equal(forge.reads, 2);
	assert.deepEqual(a.wakes(), []);
	forge.ci = "passed";
	await tick(t, CI_LOOKS + 1);
	assert.equal(a.wakes().length, 1);
	await a.shutdown();
});

test("a CI read that fails wakes nobody, shows nothing, keeps the look going, and is tried at the next slower look", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	const { a, forge } = ciSession(r);
	await a.repoctl();
	forge.ci = "passed";
	forge.fail = true;
	const notes = a.notes.length;
	await tick(t, CI_LOOKS * 2);
	assert.equal(forge.reads, 2);
	assert.deepEqual(a.wakes(), []);
	assert.equal(a.notes.length, notes);
	assert.ok(a.widget(), "the widget is still drawn");
	forge.fail = false;
	await tick(t, CI_LOOKS + 1);
	assert.equal(forge.reads, 3);
	assert.equal(a.wakes().length, 1);
	await a.shutdown();
});

test("a CI read the forge cannot answer keeps a finished head that waits for the repoctl's turn", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	let ci = "passed";
	const a = session("a", r.repo, {
		reconcile: async (argv, cwd) =>
			argv[0] === "ci"
				? {
						code: 0,
						out: JSON.stringify([
							ci === "unavailable"
								? { task: "t", ci, finished: false }
								: { task: "t", head: "2".repeat(40), ci, finished: true },
						]),
					}
				: main(argv, systemRunner, cwd),
	});
	await a.repoctl();
	a.idle = false;
	await tick(t, CI_LOOKS);
	ci = "unavailable";
	await tick(t, CI_LOOKS);
	a.idle = true;
	await tick(t);
	assert.equal(a.wakes().length, 1);
	await a.shutdown();
});

test("a CI answer the extension cannot read is shown as the look's error, and wakes nobody", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	const a = session("a", r.repo, {
		reconcile: async (argv, cwd) => (argv[0] === "ci" ? { code: 0, out: "not json" } : main(argv, systemRunner, cwd)),
	});
	await a.repoctl();
	await tick(t, CI_LOOKS + 1);
	assert.deepEqual(a.wakes(), []);
	assert.equal(a.notes.at(-1)!.type, "error");
	assert.match(a.notes.at(-1)!.text, /^repoctl: the look for ended runs failed: .*JSON/);
	await a.shutdown();
});

test("a CI read that hangs does not hold up the five-second look", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	let reads = 0;
	const a = session("a", r.repo, {
		reconcile: async (argv, cwd) => {
			if (argv[0] !== "ci") return main(argv, systemRunner, cwd);
			reads++;
			return new Promise<Answer>(() => {});
		},
	});
	await a.repoctl();
	await tick(t, CI_LOOKS * 3);
	assert.equal(reads, 1, "one read at a time");
	assert.equal(a.calls.filter((call) => call === "state").length >= CI_LOOKS * 3, true);
	await a.shutdown();
});

test("a session displaced while a look reconciles is not woken", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	r.seed(...r.launch("t", r.repo, "main"));
	a.beforeReconcile = () =>
		r.seed({ type: "lease-claimed", session: "b", generation: 2, holder: LIVE, takeover: true });
	const before = r.events().length;
	await tick(t);
	assert.deepEqual(a.calls.slice(-3), ["state", "reconcile (child)", "state"]);
	assert.deepEqual(a.wakes(), []);
	assert.equal(r.events().length, before + 1, "only the takeover: the displaced session's reconcile recorded nothing");
	assert.match(a.notes.at(-1)!.text, /no longer holds the repoctl lease/);
});

test("/repoctl whose places lookup throws claims no lease and leaves the session not the repoctl", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, {
		where: () => {
			throw new Error("places unreadable");
		},
	});
	await assert.rejects(a.repoctl(), /places unreadable/);
	assert.equal(leaseOf(r.repo), undefined, "no lease is left claimed");
	assert.equal(a.calls.includes("claim"), false);
	assert.equal(a.tools.repoctl, undefined);
	await tick(t, 2);
	assert.deepEqual(a.wakes(), []);
	await a.shutdown();
	assert.equal(leaseOf(r.repo), undefined);
});

test("a look and a repoctl tool return by the repoctl reuse its places and read only the lease holder's pid", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const spawned: string[] = [];
	const runner = {
		...systemRunner,
		exec: (cmd: string, args: string[], options?: Parameters<typeof systemRunner.exec>[2]) => {
			spawned.push([cmd, ...args].join(" "));
			return systemRunner.exec(cmd, args, options);
		},
	};
	const a = session("a", r.repo, { runner });
	await a.repoctl();
	spawned.length = 0;
	await tick(t, 2);
	const holder = `ps -o stat= -o lstart= -p ${process.pid}`;
	assert.deepEqual(spawned, [holder, holder], "each look is one single-pid read and no git");
	spawned.length = 0;
	await a.repoctlTool(["status"]);
	assert.deepEqual(spawned, [holder], "the tool's in-process read after the script is one single-pid read");
	assert.equal(a.wakes().length, 0);
	r.seed(...r.launch("t", r.worktree, "wt", LIVE));
	spawned.length = 0;
	await tick(t);
	assert.deepEqual(a.calls.slice(-3), ["state", "reconcile (child)", "state"]);
	assert.deepEqual(spawned, [holder, holder], "a look around a reconcile reads the holder twice and runs no git");
	await a.shutdown();
});

test("state read with the repoctl's cached places is the cold read, from the main checkout, a worktree and a plain directory", () => {
	const r = repository();
	r.seed({ type: "lease-claimed", session: "b", generation: 1, holder: LIVE }, ...r.launch("t", r.worktree, "wt"));
	const at = whereOf(systemRunner, r.repo);
	assert.deepEqual(main(["state"], systemRunner, r.repo, "repoctl", at), main(["state"], systemRunner, r.repo));
	const read = main(["state"], systemRunner, r.worktree);
	assert.equal(read.code, 0, read.out);
	const cold = JSON.parse(read.out);
	assert.equal(cold.tasks[0].writing, true);
	assert.deepEqual(
		JSON.parse(main(["state"], systemRunner, r.worktree, "repoctl", whereOf(systemRunner, r.worktree)).out),
		cold,
	);
	assert.equal(JSON.parse(main(["state"], systemRunner, r.repo, "repoctl", at).out).tasks[0].writing, false);

	const plain = join(ROOT, `plain${repos++}`);
	mkdirSync(plain);
	assert.equal(main(["--session", "p", "claim", "--pid", String(process.pid)], systemRunner, plain).code, 0);
	const plainAt = whereOf(systemRunner, plain);
	assert.equal(plainAt.kind, "plain");
	assert.deepEqual(main(["state"], systemRunner, plain, "repoctl", plainAt), main(["state"], systemRunner, plain));
});

test("a look reconciles in a process of its own, and only while a run is live", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, { reconcile: reconcileInChild });
	await a.repoctl();
	await tick(t, 2);
	assert.equal(a.calls.includes("reconcile (child)"), false, "with no run live a look is one reading");
	r.seed(...r.launch("t", r.repo, "main"));
	t.mock.timers.tick(INTERVAL);
	for (let i = 0; i < 400 && a.wakes().length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 25));
	assert.equal(r.events().at(-1).type, "launch-failed", "recorded by the script run as a process");
	assert.equal(a.wakes().length, 1);
	assert.deepEqual(await reconcileInChild(["--session", "zz", "--generation", "9", "reconcile"], r.repo), {
		code: 1,
		out:
			"refused: session zz (generation 9) does not hold the repoctl lease: session a holds it (generation 1, pid " +
			`${process.pid})`,
	});
	await a.shutdown();
});

test("a session that ends while its look reconciles is not woken, and releases its lease", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const pending = Promise.withResolvers<Answer>();
	const a = session("a", r.worktree, { reconcile: () => pending.promise });
	await a.repoctl();
	r.seed(...r.launch("t", r.repo, "main"), { type: "launch-failed", task: "t", run: 1, detail: "x" });
	r.seed(...r.launch("u", r.repo, "main", LIVE));
	await tick(t, 3);
	assert.equal(a.calls.filter((call) => call === "reconcile (child)").length, 1, "one look at a time");
	git(r.repo, "worktree", "remove", r.worktree);
	await a.shutdown();
	assert.equal(leaseOf(r.repo), undefined);
	pending.resolve({ code: 0, out: "nothing to reconcile" });
	await tick(t, 2);
	assert.deepEqual(a.wakes(), [], "the look that was under way sends nothing");
});

test("the look's reconcile tells the script's refusal from a process that failed or hung", async () => {
	const r = repository();
	const lease = ["--session", "zz", "--generation", "9"];
	assert.match((await reconcileInChild([...lease, "reconcile"], r.repo)).out, /^refused: session zz /);
	const usage = await reconcileInChild(["no-such-command"], r.repo);
	assert.equal(usage.code, 2);
	assert.match(usage.out, /^usage: cli\.ts /);
	assert.equal((await reconcileInChild([...lease, "reconcile"], join(ROOT, "no-such-directory"))).code, 2);
	assert.equal((await reconcileInChild([...lease, "reconcile"], ROOT)).code, 1);
	assert.equal(script(r.repo, "--session", "a", "claim", "--pid", String(process.pid)).code, 0);
	const holder = spawn(
		process.execPath,
		[
			"-e",
			'const lock = new (require("node:sqlite").DatabaseSync)(process.argv[1]); lock.exec("BEGIN IMMEDIATE"); console.log("held"); setInterval(() => {}, 1000);',
			join(r.state, "lock"),
		],
		{ stdio: ["ignore", "pipe", "ignore"] },
	);
	try {
		const ended = once(holder, "close").then(() => Promise.reject(new Error("the lock holder ended early")));
		await Promise.race([once(holder.stdout, "data"), ended]);
		const hung = await reconcileInChild(["--session", "a", "--generation", "1", "reconcile"], r.repo, 1500);
		assert.equal(hung.code, 2);
	} finally {
		holder.kill("SIGKILL");
	}
});

test("a reconcile that fails is shown, wakes nobody, and is tried again", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	r.seed(...r.launch("t", r.repo, "main"));
	a.fail = "reconcile";
	await tick(t, 3);
	assert.deepEqual(a.notes.slice(2), [
		{ text: "repoctl: the look for ended runs failed: error: boom", type: "error" },
	]);
	assert.deepEqual(a.wakes(), []);
	a.fail = undefined;
	await tick(t);
	assert.equal(a.wakes().length, 1);
	await a.shutdown();
});

test("/repoctl that cannot read the state claims nothing, and a session start that cannot says so", async () => {
	const r = repository();
	const a = session("a", r.repo);
	a.fail = "state";
	await assert.rejects(a.repoctl(), /error: boom/);
	assert.equal(existsSync(r.state), false, "nothing was claimed");
	assert.deepEqual(a.sent, []);
	assert.equal(await a.tool("write", join(r.repo, "x")), undefined);
	await assert.rejects(a.start(), /error: boom/);
	await a.shutdown();
	assert.equal(existsSync(r.state), false);
});

test("a release that fails leaves the lease with the session, which /repoctl takes up again", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	a.fail = "release";
	await assert.rejects(
		a.shutdown(),
		/^Error: repoctl: the lease of .*repo was not released \(error: boom\); \/repoctl in this session takes it up again$/,
	);
	a.fail = undefined;
	assert.equal(leaseOf(r.repo).session, "a", "still held, by a process that is running");
	await a.repoctl();
	assert.equal(r.events().length, 1);
	assert.equal(a.notes.at(-2)!.text, "repoctl lease: session a holds generation 1 still");
	assert.equal(a.notes.at(-1)!.text, "no .pi/repoctl.json: defaults in use; /repoctl setup to tailor");
	assert.equal((await a.tool("write", join(r.repo, "x"))).block, true);
	assert.deepEqual(script(r.repo, "--session", "a", "--generation", "1", "status"), { code: 0, out: "no tasks" });
	const b = session("b", r.repo);
	await b.repoctl();
	assert.match(b.notes[0].text, /^\/repoctl: refused: the repoctl lease is held/);
	await a.shutdown();
	assert.equal(leaseOf(r.repo), undefined);
});

test("/repoctl over a live holder asks the user, and takes the lease over only when they confirm", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const b = session("b", r.worktree);
	b.confirm = () => true;
	await b.repoctl();
	assert.equal(b.dialogs.length, 1);
	assert.equal(b.dialogs[0].title, `Take over as the repoctl of ${r.repo}?`);
	assert.match(
		b.dialogs[0].message!,
		/^Session a \(generation 1, pid \d+\) holds the repoctl lease, and its process is running\./,
	);
	assert.deepEqual(b.asUser, [["--session", "b", "claim", "--pid", String(process.pid), "--takeover", "1"]]);
	assert.deepEqual(b.notes.at(-2), {
		text: "repoctl lease: session b holds generation 2, taken over from session a (generation 1)",
		type: "info",
	});
	assert.equal(r.events().at(-1).takeover, true);
	assert.equal((await b.tool("write", join(r.repo, "x"))).block, true, "the new repoctl is the repoctl");
	await tick(t);
	assert.match(a.notes.at(-1)!.text, /no longer holds the repoctl lease/);
	await a.shutdown();
	assert.equal(leaseOf(r.repo).session, "b");
	await b.shutdown();
});

test("a takeover confirmed for a holder that another session has replaced since is refused", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const b = session("b", r.repo);
	b.confirm = () => {
		r.seed({ type: "lease-claimed", session: "c", generation: 2, holder: LIVE, takeover: true });
		return true;
	};
	await b.repoctl();
	assert.deepEqual(b.notes.at(-1), {
		text: `/repoctl: refused: the takeover was confirmed for generation 1 of the repoctl lease, which is no longer held: session c holds it (generation 2, pid ${process.pid})`,
		type: "error",
	});
	assert.equal(leaseOf(r.repo).session, "c");
	assert.equal(await b.tool("write", join(r.repo, "x")), undefined, "b is no repoctl");
	await a.shutdown();
});

test("the request box is drawn over the bottom of the screen, never the transcript's middle, framed by Pi's border, with its title and keys in the theme's colours", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"t",
		"--action=publish",
		"--target=artifact",
		"--reason=needed",
	);
	a.colors = true;
	a.keys = ["\x1b"];
	await a.repoctl("approve t");
	assert.deepEqual(
		a.boxOptions,
		[{ overlay: true, overlayOptions: { anchor: "bottom-center", width: "100%", maxHeight: 9 } }],
		"an overlay stays on the screen, so a key never approves rows the footer pushed out of view",
	);
	const rule = `<borderAccent>${RULE}</>`;
	const key = (name: string) => `<accent>**[${name}]**</>`;
	assert.deepEqual(a.boxes[0], [
		rule,
		"<accent>**repoctl: t wants approval for every later run**</>",
		'Action: "publish"',
		'Target: "artifact"',
		'Not checked: "the request carries no command, so whether it can run was not checked"',
		'Reason: "needed"',
		"",
		`${key("a")} Approve  ${key("d")} Deny  ${key("n")} Note  ${key("Esc")} Later`,
		rule,
	]);
	assert.ok(JSON.parse(script(r.repo, "state").out).tasks[0].request);
	assert.equal(
		r.events().some((event) => event.type === "request-resolved"),
		false,
	);
	await a.shutdown();
});

test("a waiting request notifies once and the user opens the box to approve its stored target", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"t",
		"--action=publish",
		"--target=artifact",
		"--reason=needed",
	);
	a.keys = [" ", "a"];
	await tick(t);
	assert.equal(a.status(), undefined);
	assert.match(a.widget()!.join("\n"), /approval waiting \(ctrl\+alt\+a\)/);
	assert.equal(a.boxes.length, 0);
	assert.match(a.notes.at(-1)!.text, /t.*\/repoctl approve/);
	await a.repoctl("approve");
	assert.equal(a.boxes.length, 1);
	const resolution = r.events().find((event) => event.type === "request-resolved");
	assert.equal(resolution.action, "publish");
	assert.equal(resolution.target, "artifact");
	assert.equal(resolution.choice, "approve");
	await a.shutdown();
});

test("unrendered pages and a resize cannot accept queued approval keys", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"t",
		"--action=publish",
		`--target=${"x".repeat(100)}`,
		"--reason=needed",
	);
	a.steps = [
		{ key: " ", width: 20, rows: 3 },
		...Array.from({ length: 30 }, () => ({ key: " ", width: 20, rows: 3, render: false })),
		{ key: "a", width: 20, rows: 3, render: false },
		{ key: "a", width: 120, rows: 40, render: false },
		{ key: "a", width: 120, rows: 1 },
		{ key: " ", width: 120, rows: 40 },
		{ key: "a", width: 60, rows: 40, render: false },
		{ key: "\x1b", width: 120, rows: 40 },
	];
	await a.repoctl("approve t");
	assert.equal(
		r.events().some((event) => event.type === "request-resolved"),
		false,
	);
	await a.shutdown();
});

test("a zero-width approval box renders nothing and rejects blind approval keys", () => {
	const results: unknown[] = [];
	const box = approvalOverlay(
		{ id: "t" },
		{ id: "r1", action: "publish", target: "artifact", reason: "needed", at: "2026-01-01T00:00:00.000Z" },
	);
	const terminal = { rows: 40, columns: 0 };
	const component = box.create(
		{ terminal, requestRender() {} },
		{ fg: (_color: string, text: string) => text, bold: (text: string) => text },
		{ matches: (data: string, key: string) => data === "\x1b" && key === "tui.select.cancel" },
		(choice) => results.push(choice),
	);
	assert.deepEqual(component.render(0), []);
	for (const key of ["a", "d", "n"]) component.handleInput(key);
	assert.deepEqual(results, []);
	terminal.columns = 120;
	assert.ok(component.render(120).length > 0);
	terminal.columns = 0;
	assert.deepEqual(component.render(0), []);
	for (const key of ["a", "d", "n"]) component.handleInput(key);
	assert.deepEqual(results, []);
	component.handleInput("\x1b");
	assert.deepEqual(results, [undefined]);
});

test("resizing a paged request resets review before approval", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"t",
		"--action=publish",
		`--target=${"x".repeat(100)}`,
		"--reason=needed",
	);
	a.steps = [
		{ key: " ", width: 15, rows: 5 },
		{ key: "a", width: 80, rows: 5 },
		{ key: "\x1b", width: 80, rows: 5 },
	];
	await a.repoctl("approve t");
	assert.equal(
		r.events().some((event) => event.type === "request-resolved"),
		false,
	);
	assert.match(body(a.frames[1])[0], /repoctl: t wants approval/);
	await a.shutdown();
});

test("a long request is paged to its end before one key approves exactly its stored action and target", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	const target = `${"x".repeat(300)} -important-end`;
	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"t",
		"--action=publish",
		`--target=${target}`,
		"--reason=needed",
	);
	a.steps = [
		{ key: "a", width: 120, rows: 40 },
		{ key: " ", width: 120, rows: 40, render: false },
		{ key: "a", width: 120, rows: 40 },
	];
	await a.repoctl("approve t");
	assert.equal(keyRow(a.frames[0]), "[space] More  [Esc] Later");
	assert.equal(keyRow(a.frames[1]), "[a] Approve  [d] Deny  [n] Note  [Esc] Later");
	for (const frame of a.frames) assert.equal(body(frame)[0], "repoctl: t wants approval for every later run");
	assert.equal(
		a.frames.flatMap((frame) => body(frame).slice(1)).join(""),
		`Action: "publish"Target: ${JSON.stringify(target)}Not checked: "the request carries no command, so whether it can run was not checked"Reason: "needed"`,
	);
	const resolution = r.events().find((event) => event.type === "request-resolved");
	assert.deepEqual([resolution.choice, resolution.action, resolution.target], ["approve", "publish", target]);
	await a.shutdown();
});

test("request pages preserve spaces and fit a short terminal", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	const target = "alpha  beta gamma  delta ".repeat(3).trim();
	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"t",
		"--action=publish",
		`--target=${target}`,
		"--reason=needed",
	);
	a.steps = [
		...Array.from({ length: 20 }, () => ({ key: " ", width: 12, rows: 3 })),
		{ key: "\x1b", width: 12, rows: 3 },
	];
	await a.repoctl("approve t");
	for (const frame of a.frames) assert.ok(frame.length <= 3);
	const pages = a.frames.flatMap(body).join("");
	assert.ok(pages.includes(JSON.stringify(target)));
	assert.equal(
		r.events().some((event) => event.type === "request-resolved"),
		false,
	);
	await a.shutdown();
});

test("a stale box redraws its replacement before accepting another key", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	const request = (action: string) =>
		script(
			r.repo,
			"--session",
			"a",
			"--generation",
			"1",
			"request",
			"t",
			`--action=${action}`,
			"--target=artifact",
			"--reason=needed",
		);
	request("old");
	a.beforeKey = () => {
		a.beforeKey = () => {};
		request("new");
	};
	a.keys = [" ", "a", "\x1b"];
	await a.repoctl("approve t");
	assert.equal(a.boxes.length, 2);
	assert.match(a.boxes[0].join(" "), /old/);
	assert.match(a.boxes[1].join(" "), /new/);
	assert.equal(
		r.events().some((event) => event.type === "request-resolved"),
		false,
	);
	await a.shutdown();
});

test("multiple waiting requests notify once each and never open a box", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" }, { type: "task-added", task: "u", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	for (const id of ["t", "u"])
		script(
			r.repo,
			"--session",
			"a",
			"--generation",
			"1",
			"request",
			id,
			"--action=publish",
			"--target=artifact",
			"--reason=needed",
		);
	await tick(t, 4);
	assert.equal(a.boxes.length, 0);
	assert.equal(a.status(), undefined);
	assert.match(a.widget()!.at(-1)!, /you: approve t \(ctrl\+alt\+a\) \+1 more/);
	assert.deepEqual(
		a.notes.filter((note) => note.text.includes("requests approval")).map((note) => note.type),
		["warning", "warning"],
	);
	await a.shutdown();
});

test("approve without a task and the shortcut open the oldest pending request", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" }, { type: "task-added", task: "u", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	for (const id of ["u", "t"])
		script(
			r.repo,
			"--session",
			"a",
			"--generation",
			"1",
			"request",
			id,
			"--action=publish",
			"--target=artifact",
			"--reason=needed",
		);
	a.keys = ["\x1b", "\x1b"];
	let opened: Promise<void> | undefined;
	a.beforeKey = () => {
		a.beforeKey = () => {};
		opened = a.shortcut("ctrl+alt+a");
	};
	await a.repoctl("approve");
	await opened;
	assert.equal(a.boxes.length, 1);
	assert.equal(a.notes.at(-1)!.text, "another repoctl dialog is open");
	await a.shortcut("ctrl+alt+a");
	assert.match(a.boxes[0].join(""), /repoctl: u wants approval/);
	assert.match(a.boxes[1].join(""), /repoctl: u wants approval/);
	await a.shutdown();
});

test("the box escapes control, bidi and other non-ASCII characters of a request", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"t",
		"--action=publish",
		"--target=\u202e\x1b[2J日本\nend",
		"--reason=needed",
	);
	await a.repoctl("approve t");
	assert.equal(body(a.boxes[0])[2], 'Target: "\\u202e\\u001b[2J\\u65e5\\u672c\\nend"');
	for (const line of body(a.boxes[0])) assert.match(line, /^[\x20-\x7e]*$/);
	await a.shutdown();
});

test("a box opened by a repoctl that loses its lease cannot record a choice", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"t",
		"--action=publish",
		"--target=artifact",
		"--reason=needed",
	);
	a.beforeKey = () => r.seed({ type: "lease-claimed", session: "b", generation: 2, holder: LIVE, takeover: true });
	a.keys = [" ", "a"];
	await a.repoctl("approve t");
	assert.equal(
		r.events().some((event) => event.type === "request-resolved"),
		false,
	);
	await a.shutdown();
});

function boxRequest(t: { mock: { timers: { enable(options: object): void } } }) {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const request = () =>
		assert.equal(
			script(
				r.repo,
				"--session",
				"a",
				"--generation",
				"1",
				"request",
				"t",
				"--action=publish",
				"--target=artifact",
				"--reason=needed",
			).code,
			0,
		);
	return { r, request };
}

const ANSWERED = { triggerTurn: true, deliverAs: "followUp" };

test("approving in the box sends the repoctl the script's answer and starts a turn", async (t) => {
	const { r, request } = boxRequest(t);
	const a = session("a", r.repo);
	await a.repoctl();
	request();
	const sent = a.sent.length;
	a.keys = [" ", "a"];
	const notes = a.notes.length;
	await a.repoctl("approve t");
	assert.equal(a.notes.length, notes, "the answer is sent as a message, not notified again");
	assert.deepEqual(a.sent.slice(sent), [
		{
			message: {
				customType: "repoctl",
				content: "The user answered the approval box of task t: task t: request approved",
				display: true,
			},
			options: ANSWERED,
		},
	]);
	const afterApprove = a.sent.length;
	request();
	a.keys = [" ", "d"];
	await a.repoctl("approve t");
	assert.deepEqual(
		a.sent.slice(afterApprove).map(({ message, options }) => [message.content, options]),
		[["The user answered the approval box of task t: task t: request denied", ANSWERED]],
	);
	const afterDeny = a.sent.length;
	request();
	a.keys = [" ", "n"];
	a.inputs = ["ship it, then tell me"];
	await a.repoctl("approve t");
	assert.equal(r.events().at(-1).words, "ship it, then tell me");
	assert.deepEqual(
		a.sent.slice(afterDeny).map(({ message, options }) => [message.content, options]),
		[["The user answered the approval box of task t: task t: request approved", ANSWERED]],
	);
	await a.shutdown();
});

test("a box left with Escape, an empty note or a failed answer sends the repoctl nothing, and only the answer recorded later does", async (t) => {
	const { r, request } = boxRequest(t);
	const a = session("a", r.repo);
	await a.repoctl();
	request();
	const sent = a.sent.length;
	a.keys = ["\x1b"];
	await a.repoctl("approve t");
	a.keys = [" ", "n"];
	a.inputs = ["  "];
	await a.repoctl("approve t");
	a.fail = "resolve";
	a.keys = [" ", "a"];
	await assert.rejects(a.repoctl("approve t"), /error: boom/);
	a.fail = undefined;
	assert.equal(
		r.events().some((event) => event.type === "request-resolved"),
		false,
	);
	assert.ok(JSON.parse(script(r.repo, "state").out).tasks[0].request);
	a.keys = [" ", "a"];
	await a.repoctl("approve t");
	assert.deepEqual(
		a.sent.slice(sent).map(({ message, options }) => [message.content, options]),
		[["The user answered the approval box of task t: task t: request approved", ANSWERED]],
	);
	await a.shutdown();
});

test("an answer given while the repoctl is in a turn is sent at once as a follow-up, which Pi delivers after that turn, and never again", async (t) => {
	const { r, request } = boxRequest(t);
	const a = session("a", r.repo);
	await a.repoctl();
	request();
	const sent = a.sent.length;
	a.idle = false;
	a.keys = [" ", "a"];
	await a.repoctl("approve t");
	const answered = [["The user answered the approval box of task t: task t: request approved", ANSWERED]];
	assert.deepEqual(
		a.sent.slice(sent).map(({ message, options }) => [message.content, options]),
		answered,
	);
	await tick(t, 2);
	a.idle = true;
	await tick(t, 2);
	assert.deepEqual(
		a.sent.slice(sent).map(({ message, options }) => [message.content, options]),
		answered,
	);
	await a.shutdown();
});

test("what only the user may do succeeds when the user types it after /repoctl, and is refused when the script is called any other way", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const failed = (run: number) => ({ type: "launch-failed", task: "t", run, detail: "x" });
	r.seed(...r.launch("t", r.repo, "main"), failed(1));
	r.seed({ type: "round", task: "t", session: "t-2", launcher: GONE }, failed(2));
	r.seed({ type: "task-added", task: "q", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl("drop q");
	assert.match(a.notes.at(-1)!.text, /^this session is not the repoctl: type \/repoctl first; usage: /);
	assert.deepEqual(a.calls, []);
	await a.repoctl();
	const as = ["--session", "a", "--generation", "1"];
	const types = () => r.events().map((e) => e.type);
	const before = types();

	const approve = ["approve", "t", "--action=git branch -D", "--target=branch old-spike", "--words=yes, delete it"];
	for (const argv of [approve, ["drop", "q"], ["lift", "t"]])
		assert.match(
			script(r.repo, ...as, ...argv).out,
			/^refused: .* is taken only from the user's own command or dialog; the user types `\/repoctl /,
		);
	assert.deepEqual(types(), before);

	a.inputs = ["git branch -D", " branch old-spike ", "yes, delete it"];
	const notes = a.notes.length;
	await a.repoctl("approve t");
	assert.deepEqual(
		a.dialogs.map((d) => [d.kind, d.title, d.message === undefined]),
		[
			["input", "Approve for task t: the action (one command or operation, such as `git branch -D`)", true],
			["input", "Approve for task t: the target (the one thing it acts on, such as `branch old-spike`)", true],
			["input", "Approve for task t: the words (your approval, in your own words)", true],
		],
	);
	assert.deepEqual(a.asUser, [[...as, ...approve]]);
	const { at: _at, ...approval } = r.events().at(-1);
	assert.deepEqual(approval, {
		type: "approval",
		task: "t",
		action: "git branch -D",
		target: "branch old-spike",
		words: "yes, delete it",
	});
	assert.equal(a.notes.length, notes, "the result is sent as a message, not notified again");
	assert.match(
		a.sent.at(-1)!.message.content,
		/^The user typed `\/repoctl approve t`: task t: the user approved action/,
	);
	assert.deepEqual(a.sent.at(-1)!.options, ANSWERED);

	a.inputs = ["git clean", undefined];
	await a.repoctl("approve t");
	assert.deepEqual(a.notes.at(-1), {
		text: "/repoctl approve: no target was given, and nothing was approved",
		type: "warning",
	});
	assert.equal(a.asUser.length, 1);

	await a.repoctl("lift t");
	assert.equal(
		a.sent.at(-1)!.message.content,
		"The user typed `/repoctl lift t`: task t: the retry cap is lifted; a round may start",
	);
	await a.repoctl("drop q");
	assert.equal(a.sent.at(-1)!.message.content, "The user typed `/repoctl drop q`: task q: DROPPED");
	assert.equal(a.notes.length, notes + 1, "only the refused approval was notified");
	assert.deepEqual(types().slice(before.length), ["approval", "cap-lifted", "drop"]);
	await a.repoctl("drop q");
	assert.deepEqual(a.notes.at(-1), {
		text: "/repoctl drop: refused: task q is DROPPED: drop is not allowed; allowed commands: none",
		type: "error",
	});

	a.fail = "lift";
	await a.repoctl("lift t");
	a.fail = undefined;
	assert.deepEqual(a.notes.at(-1), {
		text: "/repoctl lift: the script failed, and may or may not have recorded it; read `status` before typing it again: error: boom",
		type: "error",
	});

	await a.repoctl("answer t  use the --old flag,  please");
	assert.deepEqual(a.asUser.at(-1), [...as, "answer", "t", "--words=use the --old flag,  please"]);
	assert.match(a.notes.at(-1)!.text, /^\/repoctl answer: refused: task t is FAILED\(launch\): answer is not allowed/);

	const calls = a.asUser.length;
	await a.repoctl("approve");
	assert.equal(a.notes.at(-1)!.text, "no approval request is waiting");
	for (const args of ["drop q now", "claim --takeover 1", "accept t", "status"]) {
		await a.repoctl(args);
		assert.match(a.notes.at(-1)!.text, /^usage: \/repoctl, \/repoctl setup \[--check\], or as the repoctl: /, args);
	}
	assert.equal(a.asUser.length, calls);
	await a.shutdown();
});

test("cleanup removes ignored dependency, build, symlink and env files while keeping the branch", async () => {
	const r = repository();
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	r.seed(
		{ type: "task-added", task: "t", landing: "branch" },
		{
			type: "launch",
			task: "t",
			run: 1,
			session: "t-1",
			model: "m",
			checkout: r.worktree,
			as: { branch: "wt", commit, tree: "" },
			launcher: GONE,
		},
		{ type: "worktree-created", task: "t", run: 1 },
	);
	const a = session("a", r.repo);
	await a.repoctl();
	writeFileSync(join(r.worktree, ".gitignore"), "node_modules/\ndist/\nlink\n.env\n");
	git(r.worktree, "add", ".gitignore");
	git(r.worktree, "commit", "-qm", "ignore outputs");
	mkdirSync(join(r.worktree, "node_modules"));
	mkdirSync(join(r.worktree, "dist"));
	writeFileSync(join(r.worktree, "dist", "output"), "output");
	symlinkSync("dist", join(r.worktree, "link"));
	writeFileSync(join(r.worktree, ".env"), "local");
	const head = git(r.repo, "rev-parse", "wt").trim();
	await a.repoctl("cleanup t");
	assert.equal(existsSync(r.worktree), false);
	assert.equal(git(r.repo, "rev-parse", "wt").trim(), head);
	await a.shutdown();
});

test("cleanup refuses and names a modified tracked file in a real worktree", async () => {
	const r = repository();
	writeFileSync(join(r.worktree, "tracked"), "before");
	git(r.worktree, "add", "tracked");
	git(r.worktree, "commit", "-qm", "tracked");
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	r.seed(
		{ type: "task-added", task: "t", landing: "branch" },
		{
			type: "launch",
			task: "t",
			run: 1,
			session: "t-1",
			model: "m",
			checkout: r.worktree,
			as: { branch: "wt", commit, tree: "" },
			launcher: GONE,
		},
		{ type: "worktree-created", task: "t", run: 1 },
	);
	writeFileSync(join(r.worktree, "tracked"), "after");
	const a = session("a", r.repo);
	await a.repoctl();
	await a.repoctl("cleanup t");
	assert.match(a.notes.at(-1)!.text, /tracked/);
	assert.equal(readFileSync(join(r.worktree, "tracked"), "utf8"), "after");
	await a.shutdown();
});

test("cleanup after a user attached refuses and names an ignored file", async () => {
	const r = repository();
	writeFileSync(join(r.worktree, ".gitignore"), "cache\n");
	git(r.worktree, "add", ".gitignore");
	git(r.worktree, "commit", "-qm", "ignore cache");
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	const found = { branch: "wt", commit: git(r.worktree, "rev-parse", "HEAD").trim(), tree: "" };
	r.seed(
		{ type: "task-added", task: "t", landing: "branch" },
		{
			type: "launch",
			task: "t",
			run: 1,
			session: "t-1",
			model: "m",
			checkout: r.worktree,
			as: { branch: "wt", commit, tree: "" },
			launcher: GONE,
		},
		{ type: "worktree-created", task: "t", run: 1 },
		{ type: "run-started", task: "t", run: 1, wrapper: GONE, pi: GONE },
		{ type: "run-ended", task: "t", run: 1, exit: 0, found, outcome: "reported" },
		{ type: "attach", task: "t", holder: GONE, group: 42 },
		{ type: "detach", task: "t" },
	);
	writeFileSync(join(r.worktree, "cache"), "user file");
	const a = session("a", r.repo);
	await a.repoctl();
	await a.repoctl("cleanup t");
	assert.match(a.notes.at(-1)!.text, /!! cache/);
	assert.equal(existsSync(join(r.worktree, "cache")), true);
	await a.shutdown();
});

test("cleanup protects ignored files after another task attached to the same worktree", async () => {
	const r = repository();
	writeFileSync(join(r.worktree, ".gitignore"), "cache\n");
	git(r.worktree, "add", ".gitignore");
	git(r.worktree, "commit", "-qm", "ignore cache");
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	const found = { branch: "wt", commit: git(r.worktree, "rev-parse", "HEAD").trim(), tree: "" };
	r.seed(
		{ type: "task-added", task: "owner", landing: "branch" },
		{
			type: "launch",
			task: "owner",
			run: 1,
			session: "owner-1",
			model: "m",
			checkout: r.worktree,
			as: { branch: "wt", commit, tree: "" },
			launcher: GONE,
		},
		{ type: "worktree-created", task: "owner", run: 1 },
		{ type: "launch-failed", task: "owner", run: 1, detail: "no pi", found },
		{ type: "task-added", task: "guest", landing: "none" },
		{
			type: "launch",
			task: "guest",
			run: 1,
			session: "guest-1",
			model: "m",
			checkout: r.worktree,
			as: found,
			launcher: GONE,
		},
		{ type: "run-started", task: "guest", run: 1, wrapper: GONE, pi: GONE },
		{ type: "run-ended", task: "guest", run: 1, exit: 0, found, outcome: "reported" },
		{ type: "attach", task: "guest", holder: GONE, group: 42 },
		{ type: "detach", task: "guest" },
	);
	writeFileSync(join(r.worktree, "cache"), "user file");
	const a = session("a", r.repo);
	await a.repoctl();
	await a.repoctl("cleanup owner");
	assert.match(a.notes.at(-1)!.text, /!! cache/);
	assert.equal(existsSync(join(r.worktree, "cache")), true);
	await a.shutdown();
});

test("cleanup reports all refused tasks and rejects option-like task names", async () => {
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const result = main(
		["--session", "a", "--generation", "1", "cleanup", "missing", "-bad"],
		systemRunner,
		r.repo,
		"user",
	);
	assert.equal(result.code, 1);
	assert.match(result.out, /task missing: refused:[\s\S]*task -bad: refused: task id "-bad"/);
	await a.repoctl("cleanup missing -bad");
	assert.equal(a.notes.at(-1)!.type, "error");
	assert.match(a.sent.at(-1)!.message.content, /task missing:[\s\S]*task -bad:/);
	assert.doesNotMatch(a.notes.at(-1)!.text, /task missing:/, "the result is shown once, in the message");
	await a.shutdown();
});

test("cleanup reports an unexpected task error and continues with later tasks", async () => {
	const r = repository();
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	for (const [id, branch, checkout] of [
		["one", "wt", r.worktree],
		["two", "two", join(r.worktrees, "two")],
		["three", "three", join(r.worktrees, "three")],
	]) {
		if (id !== "one") git(r.repo, "worktree", "add", "-q", "-b", branch, checkout);
		r.seed(
			{ type: "task-added", task: id, landing: "branch" },
			{
				type: "launch",
				task: id,
				run: 1,
				session: `${id}-1`,
				model: "m",
				checkout,
				as: { branch, commit, tree: "" },
				launcher: GONE,
			},
			{ type: "worktree-created", task: id, run: 1 },
		);
	}
	const a = session("a", r.repo);
	await a.repoctl();
	const runner = {
		...systemRunner,
		exec: (...args: Parameters<typeof systemRunner.exec>) => {
			if (args[1][0] === "worktree" && args[1][1] === "remove" && args[1][2] === join(r.worktrees, "two"))
				throw new Error("injected failure");
			return systemRunner.exec(...args);
		},
	};
	const result = main(
		["--session", "a", "--generation", "1", "cleanup", "one", "two", "three"],
		runner,
		r.repo,
		"user",
	);
	assert.equal(result.code, 2);
	assert.match(result.out, /task one:[\s\S]*task two: error: injected failure[\s\S]*task three:/);
	assert.equal(existsSync(r.worktree), false);
	assert.equal(existsSync(join(r.worktrees, "two")), true);
	assert.equal(existsSync(join(r.worktrees, "three")), false);
	await a.shutdown();
});

test("/repoctl cleanup handles three worktrees and reports a refusal without stopping", async () => {
	const r = repository();
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	for (const [id, branch, checkout] of [
		["one", "wt", r.worktree],
		["two", "two", join(r.worktrees, "two")],
		["three", "three", join(r.worktrees, "three")],
	]) {
		if (id !== "one") git(r.repo, "worktree", "add", "-q", "-b", branch, checkout);
		r.seed(
			{ type: "task-added", task: id, landing: "branch" },
			{
				type: "launch",
				task: id,
				run: 1,
				session: `${id}-1`,
				model: "m",
				checkout,
				as: { branch, commit, tree: "" },
				launcher: GONE,
			},
			{ type: "worktree-created", task: id, run: 1 },
		);
	}
	writeFileSync(join(r.worktrees, "two", "notes"), "untracked");
	const a = session("a", r.repo);
	await a.repoctl();
	const refused = main(
		["--session", "a", "--generation", "1", "cleanup", "one", "two", "three"],
		systemRunner,
		r.repo,
	);
	assert.equal(refused.code, 1);
	assert.equal(existsSync(r.worktree), true);
	await a.repoctl("cleanup one two three");
	assert.equal(a.notes.at(-1)!.type, "error");
	assert.match(
		a.sent.at(-1)!.message.content,
		/The user typed `\/repoctl cleanup one two three`:[\s\S]*task one:[\s\S]*task two:[\s\S]*task three:/,
	);
	assert.equal(existsSync(r.worktree), false);
	assert.equal(existsSync(join(r.worktrees, "two", "notes")), true);
	assert.equal(existsSync(join(r.worktrees, "three")), false);
	assert.match(a.sent.at(-1)!.message.content, /task one:[\s\S]*task two:[\s\S]*notes[\s\S]*task three:/);
	assert.doesNotMatch(a.notes.at(-1)!.text, /task one:/, "the result is shown once, in the message");
	await a.shutdown();
});

test("/repoctl cleanup, typed by the user, refuses untracked files and keeps the branch", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	r.seed(
		{ type: "task-added", task: "t", landing: "branch" },
		{
			type: "launch",
			task: "t",
			run: 1,
			session: "t-1",
			model: "m",
			checkout: r.worktree,
			as: { branch: "wt", commit, tree: "" },
			launcher: GONE,
		},
		{ type: "worktree-created", task: "t", run: 1 },
	);
	const a = session("a", r.repo);
	await a.repoctl();
	const as = ["--session", "a", "--generation", "1"];
	assert.match(script(r.repo, ...as, "status").out, /^t: FAILED\(launch\) \(landing branch, run 1, model m\)/);
	const types = () => r.events().map((e) => e.type);
	const before = types();

	assert.equal(
		script(r.repo, ...as, "cleanup", "t").out,
		"refused: removing a worktree is taken only from the user's own command or dialog; the user types `/repoctl cleanup <task>`",
	);

	writeFileSync(join(r.worktree, ".gitignore"), "cache/\n");
	git(r.worktree, "add", ".gitignore");
	git(r.worktree, "commit", "-q", "-m", "work");
	const head = git(r.repo, "rev-parse", "wt").trim();
	mkdirSync(join(r.worktree, "cache"));
	writeFileSync(join(r.worktree, "cache/big"), "x");
	git(r.repo, "config", "status.showUntrackedFiles", "no");
	writeFileSync(join(r.worktree, "notes.txt"), "x");
	await a.repoctl("cleanup t");
	assert.equal(a.notes.at(-1)!.type, "error");
	assert.match(
		a.notes.at(-1)!.text,
		/^\/repoctl cleanup: refused: worktree .* which a removal would lose; nothing was removed\. `git status --ignored` lists:\n\?\? notes\.txt$/,
	);
	assert.equal(readFileSync(join(r.worktree, "cache/big"), "utf8"), "x", "nothing was removed");
	assert.deepEqual(types(), before);
	rmSync(join(r.worktree, "notes.txt"));
	const notes = a.notes.length;
	await a.repoctl("cleanup t");
	assert.deepEqual(a.asUser.at(-1), [...as, "cleanup", "t"]);
	assert.equal(
		a.sent.at(-1)!.message.content,
		`The user typed \`/repoctl cleanup t\`: task t: worktree ${r.worktree} is removed, and branch wt is kept; the task is now ASKED(user)`,
	);
	assert.equal(a.notes.length, notes, "the result is shown once, in the message");
	assert.equal(existsSync(r.worktree), false);
	assert.equal(git(r.repo, "rev-parse", "wt").trim(), head, "the branch and its commit are kept");
	assert.doesNotMatch(git(r.repo, "worktree", "list"), /\/wt /);
	assert.deepEqual(types().slice(before.length), ["cleanup"]);
	assert.match(
		script(r.repo, ...as, "status").out,
		/^t: ASKED\(user\) \(landing branch, run 1, model m\)\n {2}worktree .* was removed by the user's cleanup, and branch wt was kept/,
	);
	await a.shutdown();
});

test("the repoctl's lease records the guard state of its session: as it is at /repoctl, and after every /guard the user types", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const guards = () =>
		r
			.events()
			.filter((e) => e.type === "lease-guard")
			.map(({ at: _at, type: _type, ...e }) => e);
	const told = (s: ReturnType<typeof session>) =>
		s.sent[0].message.content.split("\n").find((line: string) => /^Guard is/.test(line));

	const a = session("a", r.repo, { guard: true });
	await a.repoctl();
	const as = ["--session", "a", "--generation", "1"];
	assert.deepEqual(a.asUser, [[...as, "guard", "off"]]);
	assert.deepEqual(guards(), []);
	assert.equal(leaseOf(r.repo).guarded, undefined);
	assert.match(
		told(a),
		/^Guard is off in this session: the runs you start now are unguarded, and a live run keeps the state it started with\.$/,
	);
	assert.deepEqual(a.notes, [
		{ text: "repoctl lease: session a holds generation 1", type: "info" },
		{ text: "no .pi/repoctl.json: defaults in use; /repoctl setup to tailor", type: "info" },
	]);

	assert.match(
		script(r.repo, ...as, "guard", "on").out,
		/^refused: the guard state of the repoctl's session is taken/,
	);

	await a.guard("on");
	assert.deepEqual(a.asUser.at(-1), [...as, "guard", "on"]);
	assert.deepEqual(guards(), [{ session: "a", generation: 1, guard: "on" }]);
	assert.equal(leaseOf(r.repo).guarded, true);
	assert.equal(
		a.sent.at(-1)!.message.content,
		"The user typed `/guard on`: repoctl lease: guard on; a run started from now is guarded, and a run that is live stays unguarded if it started so",
	);
	assert.equal(a.sent.at(-1)!.options, undefined);
	await a.repoctl();
	assert.match(a.sent.at(-1)!.message.content, /^Guard is on in this session: the runs you start now are guarded,/m);
	const calls = a.asUser.length;
	await a.guard("");
	await a.guard("maybe");
	assert.equal(a.asUser.length, calls);
	await a.guard("off");
	assert.deepEqual(guards().at(-1), { session: "a", generation: 1, guard: "off" });
	assert.equal(leaseOf(r.repo).guarded, undefined);

	const other = session("other", r.worktree, { guard: true });
	await other.guard("on");
	assert.deepEqual(other.calls, []);
	assert.equal(guards().length, 2);
	await a.shutdown();

	await other.repoctl();
	assert.deepEqual(other.asUser, [["--session", "other", "--generation", "2", "guard", "on"]]);
	assert.deepEqual(guards().at(-1), { session: "other", generation: 2, guard: "on" });
	assert.equal(leaseOf(r.repo).guarded, true);
	assert.match(told(other), /^Guard is on in this session: /);
	await other.shutdown();

	process.env.ME_PI_GUARD = "on";
	t.after(() => delete process.env.ME_PI_GUARD);
	const started = session("started", r.repo, { guard: true });
	delete process.env.ME_PI_GUARD;
	await started.repoctl();
	assert.deepEqual(guards().at(-1), { session: "started", generation: 3, guard: "on" });
	await started.shutdown();
});

test("a repoctl session that loads no guard records no guard state, and is told so; one displaced is told its /guard was not recorded", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	assert.deepEqual(a.asUser, []);
	assert.equal(r.events().length, 1, "only the claim");
	assert.equal(leaseOf(r.repo).guarded, undefined);
	assert.match(
		a.sent[0].message.content,
		/^No guard is loaded in this session, so none is recorded for a run: runs start unguarded\.$/m,
	);
	await a.shutdown();

	const b = session("b", r.repo, { guard: true });
	await b.repoctl();
	const c = session("c", r.worktree, { guard: true });
	c.confirm = () => true;
	await c.repoctl();
	const before = r.events().length;
	const sent = b.sent.length;
	await b.guard("off");
	assert.equal(r.events().length, before);
	assert.equal(b.sent.length, sent);
	assert.deepEqual(b.notes.at(-2), {
		text:
			"repoctl: guard off was not recorded for the runs this session starts, and is tried again: refused: session b (generation 2) does not hold the repoctl lease: session c holds it (generation 3, pid " +
			`${process.pid})`,
		type: "error",
	});
	assert.equal(leaseOf(r.repo).guarded, undefined);
	await c.shutdown();
	await b.shutdown();
});

test("a /guard on the lease could not record is tried again at every look, and until it is recorded the repoctl runs no bash and no repoctl tool, takes no /repoctl answer and is not woken", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, { guard: true });
	await a.repoctl();
	assert.equal(leaseOf(r.repo).guarded, undefined);
	assert.equal(await a.tool("bash", undefined), undefined, "with the lease as the session is, bash runs");
	assert.equal(await a.tool("repoctl", undefined), undefined, "with the lease as the session is, repoctl runs");

	a.fail = "guard";
	const sent = a.sent.length;
	await a.guard("on");
	assert.equal(leaseOf(r.repo).guarded, undefined);
	assert.equal(a.sent.length, sent, "the session is not told of a state that was not recorded");
	assert.deepEqual(a.notes.at(-2), {
		text: "repoctl: guard on was not recorded for the runs this session starts, and is tried again; until it is, this session runs no bash and no repoctl tool and takes no /repoctl answer, so it starts no run unguarded: error: boom",
		type: "error",
	});
	for (const name of ["bash", "repoctl"]) {
		const blocked = await a.tool(name, undefined);
		assert.equal(blocked.block, true, name);
		assert.match(
			blocked.reason,
			/^the repoctl runs no bash and no repoctl tool until the lease of .* records that guard is on in this session/,
			name,
		);
	}
	const as = ["--session", "a", "--generation", "1"];
	const tries = () => a.asUser.filter((argv) => argv.at(-2) === "guard" && argv.at(-1) === "on").length;
	const first = tries();
	await a.repoctl("answer t go on");
	assert.equal(tries(), first + 1);
	assert.deepEqual(a.notes.at(-1), {
		text: "/repoctl answer: refused: the lease does not yet record that guard is on in this session, so the run this answer starts would be unguarded; nothing was recorded. Type it again once /guard on is recorded.",
		type: "error",
	});
	assert.equal(
		a.asUser.some((argv) => argv.includes("answer")),
		false,
	);
	r.seed(...r.launch("t", r.repo, "main"));
	const notes = a.notes.length;
	await tick(t);
	assert.equal(tries(), first + 2, "the look asked the script again");
	assert.equal(leaseOf(r.repo).guarded, undefined);
	for (const name of ["bash", "repoctl"]) assert.equal((await a.tool(name, undefined)).block, true, name);
	assert.equal(a.notes.length, notes);
	assert.equal(r.events().at(-1).type, "launch-failed", "the look still recorded what became of the run");
	assert.deepEqual(a.wakes(), []);

	a.fail = undefined;
	await tick(t);
	assert.equal(leaseOf(r.repo).guarded, true);
	assert.equal(r.events().at(-1).guard, "on");
	assert.equal(await a.tool("bash", undefined), undefined);
	assert.equal(await a.tool("repoctl", undefined), undefined);
	assert.equal(a.wakes().length, 1);
	await a.repoctl("answer t go on");
	assert.deepEqual(a.asUser.at(-1), [...as, "answer", "t", "--words=go on"]);
	assert.match(a.notes.at(-1)!.text, /^\/repoctl answer: refused: task t is FAILED\(launch\): answer is not allowed/);

	a.fail = "guard";
	await a.guard("off");
	assert.equal(leaseOf(r.repo).guarded, true);
	assert.equal(await a.tool("bash", undefined), undefined);
	assert.equal(await a.tool("repoctl", undefined), undefined);
	a.fail = undefined;
	await tick(t);
	assert.equal(leaseOf(r.repo).guarded, undefined);
	await a.shutdown();
});

const toolLine = (toolName: string, args: object) =>
	`${JSON.stringify({ type: "tool_execution_start", toolCallId: "c", toolName, args })}\n`;

function stream(r: ReturnType<typeof repository>, task: string, run = 1) {
	const dir = join(r.state, "tasks", task, "runs", String(run));
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "stream.jsonl");
	appendFileSync(path, "");
	return { path, add: (text: string) => appendFileSync(path, text) };
}

test("the repoctl's widget shows one row per unfinished task, a live one with its last tool, and follows the streams", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	await tick(t);
	assert.equal(a.widget(), undefined, "no live task, no widget");

	const now = Date.now();
	t.mock.method(Date, "now", () => now);
	r.seed(...r.launch("alpha", r.repo, "main", LIVE), ...r.launch("beta", r.worktree, "wt", LIVE));
	r.seed({ type: "task-added", task: "q", landing: "none" });
	for (const id of ["f1", "f2"])
		r.seed(...r.launch(id, join(r.repo, id), "main"), { type: "launch-failed", task: id, run: 1, detail: "x" });
	const alpha = stream(r, "alpha");
	alpha.add(toolLine("read", { path: "src/a.ts" }));
	alpha.add('{"type":"message_update"}\n');
	alpha.add(toolLine("bash", { command: "npm test" }));
	stream(r, "beta");
	await tick(t);
	assert.deepEqual(a.widget(), [
		"  ⠿ alpha  run 1 · 0s · bash npm test",
		"  ⠿ beta   run 1 · 0s · starting",
		"  · f1     failed",
		"  · f2     failed",
		"  · q      queued",
	]);

	alpha.add('{"type":"message_update"}\n');
	await tick(t);
	assert.match(a.widget()![0], / · bash npm test$/);
	alpha.add(toolLine("edit", { path: "src/b.ts" }));
	stream(r, "beta").add(toolLine("write", { path: "\u001b[31mred\u0007.md" }));
	await tick(t);
	assert.deepEqual(a.widget()!.slice(0, 2), [
		"  ⠿ alpha  run 1 · 0s · edit src/b.ts",
		"  ⠿ beta   run 1 · 0s · write red .md",
	]);
	const drawn = a.redraws();
	t.mock.timers.tick(120);
	assert.equal(a.redraws(), drawn + 1, "the redraw timer draws the rows again every 120 ms, for the spinners");
	t.mock.timers.tick(1080);
	assert.equal(a.redraws(), drawn + 10, "and only then: ten times in 1.2 s");

	const old = new Date(Date.now() - 150_000);
	utimesSync(alpha.path, old, old);
	await tick(t);
	assert.match(a.widget()![0], /^ {2}⏵ alpha {2}run 1 · 0s · edit src\/b\.ts · quiet 2m$/);
	assert.doesNotMatch(a.widget()![1], /quiet/);

	for (const line of a.widget(16)!) assert.ok(visibleWidth(line) <= 16, line);

	r.seed({ type: "launch-failed", task: "alpha", run: 1, detail: "x" });
	await tick(t);
	assert.deepEqual(a.widget()!.slice(0, 2), ["  ⠿ beta   run 1 · 0s · write red .md", "  · alpha  failed"]);
	r.seed({ type: "launch-failed", task: "beta", run: 1, detail: "x" });
	await tick(t);
	assert.equal(a.widget()![1], "  · beta   failed", "a failed task is unfinished, so the pipeline stays");
	assert.equal(a.wakes().length, 3, "f1 and f2 at one look, then alpha, then beta");
	for (const task of ["alpha", "beta", "q", "f1", "f2"]) r.seed({ type: "drop", task });
	await tick(t);
	assert.equal(a.widget(), undefined);
	const gone = a.redraws();
	await tick(t, 2);
	assert.equal(a.redraws(), gone, "the redraw timer stopped with the widget");
	await a.shutdown();
});

test("the widget never cuts a live run, and a run it reads again starts from nothing", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	for (const id of ["t5", "t6", "t1", "t2", "t3", "t4"]) {
		r.seed(...r.launch(id, join(r.repo, id), "main", LIVE));
		if (id === "t5" || id === "t6")
			r.seed({ type: "run-started", task: id, run: 1, wrapper: LIVE, pi: LIVE }, { type: "cancel", task: id });
	}
	await tick(t);
	assert.deepEqual(a.widget(), [
		"  ⠿ t5  run 1 · starting",
		"  ⠿ t6  run 1 · starting",
		"  ⠿ t1  run 1 · starting",
		"  ⠿ t2  run 1 · starting",
		"  ⠿ t3  run 1 · starting",
		"  ⠿ t4  run 1 · starting",
	]);
	const s = stream(r, "t5");
	s.add(toolLine("bash", { command: "a long command that is longer" }));
	await tick(t);
	assert.match(a.widget()![0], /^ {2}⠿ t5 {2}run 1 · \d+s · bash a long command that is longer$/);
	writeFileSync(s.path, '{"type":"message_update"}\n');
	await tick(t);
	assert.match(a.widget()![0], / · starting$/);
	mkdirSync(join(r.state, "tasks", "t6", "runs"), { recursive: true });
	writeFileSync(join(r.state, "tasks", "t6", "runs", "1"), "");
	r.seed({ type: "launch-failed", task: "t1", run: 1, detail: "x" });
	await tick(t);
	assert.match(a.widget()![1], /^ {2}⏵ t6 {2}run 1 · \d+s · \? stream: ENOTDIR: not a directory/);
	assert.equal(a.wakes().length, 1);
	await a.shutdown();
	assert.equal(a.widget(), undefined, "shutdown removes the widget");
});

test("the widget reads a bounded tail of a stream, and no half-written line", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	r.seed(...r.launch("t", r.repo, "main", LIVE));
	const s = stream(r, "t");
	s.add(toolLine("bash", { command: "early" }));
	const filler = `${JSON.stringify({ type: "message_update", text: "x".repeat(1 << 20) })}\n`;
	for (let i = 0; i < 9; i++) s.add(filler);
	await tick(t);
	assert.match(a.widget()![0], /^ {2}⏵ t {2}run 1 · \d+s · \?$/);

	s.add(toolLine("read", { path: "x.ts" }).slice(0, 40));
	await tick(t);
	assert.match(a.widget()![0], / · \?$/);
	s.add(toolLine("read", { path: "x.ts" }).slice(40));
	await tick(t);
	assert.match(a.widget()![0], / · read x\.ts$/);

	for (let i = 0; i < 9; i++) s.add(filler);
	await tick(t);
	assert.match(a.widget()![0], / · \? read x\.ts$/);
	await a.shutdown();
});

test("what a stream says goes to the widget only, and the wake stays as it was", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const MARKER = "MARKER-7f3c9";
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	r.seed(...r.launch("t", r.repo, "main", LIVE), ...r.launch("u", r.worktree, "wt", LIVE));
	stream(r, "t").add(toolLine("bash", { command: `echo ${MARKER}` }));
	stream(r, "u").add(toolLine(`tool${MARKER}`, { path: MARKER }));
	await tick(t, 2);
	assert.ok(a.widget()!.some((line) => line.includes(`echo ${MARKER}`)));
	r.seed({ type: "launch-failed", task: "t", run: 1, detail: "x" });
	await tick(t);
	assert.equal(a.wakes().length, 1);
	assert.equal(
		a.wakes()[0].message.content,
		"repoctl: status changed; call the `repoctl` tool with `status --short`.",
	);
	await a.repoctl("drop zz");
	await a.shutdown();
	const said = JSON.stringify([a.sent, a.notes, a.entries]);
	assert.doesNotMatch(said, new RegExp(MARKER));
	assert.deepEqual(a.entries, []);
});

test("the widget goes when the lease is lost, and comes at the first look of a repoctl that reclaims", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "lease-claimed", session: "old", generation: 1, holder: GONE });
	r.seed(...r.launch("t", r.repo, "main", LIVE));
	stream(r, "t").add(toolLine("bash", { command: "npm run check" }));
	const a = session("a", r.repo);
	await a.repoctl();
	assert.equal(a.widget(), undefined);
	await tick(t);
	assert.match(a.widget()![0], /^ {2}⠿ t {2}run 1 · \d+s · bash npm run check$/);

	r.seed({ type: "lease-claimed", session: "b", generation: 3, holder: LIVE, takeover: true });
	await tick(t);
	assert.equal(a.widget(), undefined);
	assert.match(a.notes.at(-1)!.text, /no longer holds the repoctl lease/);
	await a.shutdown();
});

function gatedTask(r: ReturnType<typeof repository>, task: string) {
	const head = git(r.worktree, "rev-parse", "HEAD").trim();
	const found = { branch: "wt", commit: head, tree: "" };
	return [
		{ type: "task-added", task, landing: "pr", base: "main", head: "wt", issues: [] },
		{
			type: "launch",
			task,
			run: 1,
			session: `${task}-1`,
			model: "m",
			checkout: r.worktree,
			as: found,
			launcher: GONE,
		},
		{ type: "worktree-created", task, run: 1 },
		{ type: "run-started", task, run: 1, wrapper: GONE, pi: GONE },
		{ type: "run-ended", task, run: 1, exit: 0, found, outcome: "reported" },
		{ type: "gate", task, gate: { pr: 42, head, review: "ok", facts: [], mergeFacts: [] } },
	];
}

const ended = (r: ReturnType<typeof repository>, task: string, outcome: object) => {
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	return [
		...r.launch(task, join(r.repo, task), task),
		{ type: "run-started", task, run: 1, wrapper: GONE, pi: GONE },
		{ type: "run-ended", task, run: 1, exit: 0, found: { branch: task, commit, tree: "" }, ...outcome },
	];
};

test("the pipeline draws a queued task with what it waits for, a running one with its run, age and last tool, a reported one and a gated one, under one heading, and omits the you line when nothing waits on the user", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(
		...r.launch("dep", r.repo, "main", LIVE),
		{ type: "run-started", task: "dep", run: 1, wrapper: LIVE, pi: LIVE },
		{ type: "task-added", task: "q", landing: "none", after: ["dep"] },
		...ended(r, "rep", { outcome: "reported" }),
		...gatedTask(r, "gat"),
	);
	stream(r, "dep").add(toolLine("bash", { command: "npm run check" }));
	const a = session("a", r.repo);
	await a.repoctl();
	await tick(t);
	const drawn = a.widget()!;
	assert.match(drawn[1], /^ {2}⠿ dep {2}run 1 · \d+s · bash npm run check$/);
	assert.deepEqual(
		[drawn[0], ...drawn.slice(2)],
		["repoctl · main", "  · rep  reported", "  · gat  gated #42", "  · q    waits for dep"],
	);
	await a.shutdown();
});

test("the pipeline draws a gated task with a merge request, an ASKED(user) task, one failed at the retry cap and one merged in this generation, and the you line names the approval to give first", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const head = git(r.worktree, "rev-parse", "HEAD").trim();
	const failed = (run: number) => ({ type: "launch-failed", task: "cap", run, detail: "x" });
	r.seed(
		...gatedTask(r, "mrq"),
		{
			type: "approval-request",
			task: "mrq",
			id: "merge",
			action: "merge",
			target: "PR #42",
			reason: "ship",
			merge: { pr: 42, base: "main", head, review: "ok", facts: [] },
		},
		...ended(r, "ask", { outcome: "asked" }),
		{ type: "escalate", task: "ask" },
		...r.launch("cap", r.repo, "main"),
		failed(1),
		{ type: "round", task: "cap", session: "cap-2", launcher: GONE },
		failed(2),
		...gatedTask(r, "mrg"),
		...gatedTask(r, "old"),
		{ type: "merge-intent", task: "old", intent: { id: "o", pr: 42, head, method: "merge" } },
		{ type: "merged", task: "old", intentId: "o", mergeCommit: head },
	);
	const a = session("a", r.repo);
	await a.repoctl();
	r.seed(
		{ type: "merge-intent", task: "mrg", intent: { id: "i", pr: 42, head, method: "merge" } },
		{ type: "merged", task: "mrg", intentId: "i", mergeCommit: head },
	);
	await tick(t);
	assert.deepEqual(a.widget(), [
		"repoctl · main",
		"  ● mrq  gated #42 · approval waiting (ctrl+alt+a)",
		"  ● ask  asks you a question",
		"  ● cap  failed at the retry cap",
		"  ✓ 1 merged",
		"you: approve mrq (ctrl+alt+a)",
	]);
	await a.shutdown();
});

test("with more tasks than the cap, the pipeline cuts only queued rows, into one more queued row", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	for (const task of ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"])
		r.seed({ type: "task-added", task, landing: "none" });
	r.seed({ type: "approval-request", task: "t9", id: "r", action: "publish", target: "artifact", reason: "needed" });
	r.seed(...ended(r, "ask", { outcome: "asked" }), { type: "escalate", task: "ask" });
	const a = session("a", r.repo);
	await a.repoctl();
	await tick(t);
	assert.deepEqual(a.widget(), [
		"  ● t9   queued · approval waiting (ctrl+alt+a)",
		"  ● ask  asks you a question",
		"  · t1   queued",
		"  · t2   queued",
		"  · t3   queued",
		"  · t4   queued",
		"  · t5   queued",
		"  · 3 more queued",
		"you: approve t9 (ctrl+alt+a)",
	]);
	await a.shutdown();
});

test("on two bases, the pipeline groups its rows under a heading per base, draws a pr task that waits on the user without its pull request number, and folds the cut queued rows", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...ended(r, "ask", { outcome: "asked" }), { type: "escalate", task: "ask" });
	r.seed({ type: "task-added", task: "dev", landing: "pr", base: "dev", head: "dev", issues: [] });
	for (const task of ["t1", "t2", "t3", "t4", "t5", "t6"]) r.seed({ type: "task-added", task, landing: "none" });
	r.seed(
		...gatedTask(r, "mwt"),
		{ type: "round", task: "mwt", session: "mwt-2", launcher: GONE },
		{ type: "run-started", task: "mwt", run: 2, wrapper: GONE, pi: GONE },
		{
			type: "run-ended",
			task: "mwt",
			run: 2,
			exit: 0,
			found: { branch: "wt", commit: "c", tree: "" },
			outcome: "asked",
		},
		{ type: "escalate", task: "mwt" },
		...gatedTask(r, "gat"),
	);
	const a = session("a", r.repo);
	await a.repoctl();
	await tick(t);
	assert.deepEqual(a.widget(), [
		"  ● ask  asks you a question",
		"  · t1   queued",
		"  · t2   queued",
		"  · t3   queued",
		"repoctl · main",
		"  ● mwt  asks you a question",
		"  · gat  gated #42",
		"repoctl · dev",
		"  · dev  queued",
		"  · 3 more queued",
		"you: ask asks you a question · mwt asks you a question",
	]);
	await a.shutdown();
});

const merged = (r: ReturnType<typeof repository>, task: string) => {
	const head = git(r.worktree, "rev-parse", "HEAD").trim();
	return [
		{ type: "merge-intent", task, intent: { id: task, pr: 42, head, method: "merge" } },
		{ type: "merged", task, intentId: task, mergeCommit: head },
	];
};

const mergeRequest = (r: ReturnType<typeof repository>, task: string) => ({
	type: "approval-request",
	task,
	id: task,
	action: "merge",
	target: "PR #42",
	reason: "ship",
	merge: { pr: 42, base: "main", head: git(r.worktree, "rev-parse", "HEAD").trim(), review: "ok", facts: [] },
});

test("with more finished tasks than the cap, the pipeline draws the approval, the live run and the queued task, and folds the finished ones into one merged row", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const done = Array.from({ length: 21 }, (_, i) => `m${String(i + 1).padStart(2, "0")}`);
	for (const task of done) r.seed(...gatedTask(r, task));
	r.seed(
		...r.launch("live", r.repo, "main", LIVE),
		{ type: "run-started", task: "live", run: 1, wrapper: LIVE, pi: LIVE },
		{ type: "task-added", task: "q", landing: "none", after: ["live"] },
		...gatedTask(r, "mrq"),
		mergeRequest(r, "mrq"),
	);
	stream(r, "live");
	const a = session("a", r.repo);
	await a.repoctl();
	for (const task of done) r.seed(...merged(r, task));
	await tick(t);
	const drawn = a.widget()!;
	assert.match(drawn[2], /^ {2}⠿ live {2}run 1 · \d+s · starting$/);
	assert.deepEqual(
		[...drawn.slice(0, 2), ...drawn.slice(3)],
		[
			"repoctl · main",
			"  ● mrq   gated #42 · approval waiting (ctrl+alt+a)",
			"  · q     waits for live",
			"  ✓ 21 merged",
			"you: approve mrq (ctrl+alt+a)",
		],
	);
	await a.shutdown();
});

test("the pipeline orders what waits on the user, then live runs, then reported and queued tasks, then the finished ones as one done row when not all merged", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(
		{ type: "task-added", task: "q", landing: "none" },
		...ended(r, "rep", { outcome: "reported" }),
		...r.launch("live", r.repo, "main", LIVE),
		{ type: "run-started", task: "live", run: 1, wrapper: LIVE, pi: LIVE },
		...ended(r, "acc", { outcome: "reported" }),
		...gatedTask(r, "mrg"),
		...ended(r, "ask", { outcome: "asked" }),
		{ type: "escalate", task: "ask" },
	);
	stream(r, "live");
	const a = session("a", r.repo);
	await a.repoctl();
	r.seed(
		{
			type: "accept",
			task: "acc",
			found: { branch: "acc", commit: git(r.repo, "rev-parse", "HEAD").trim(), tree: "" },
		},
		...merged(r, "mrg"),
	);
	await tick(t);
	assert.deepEqual(a.widget(), [
		"  ● ask   asks you a question",
		"  ⠿ live  run 1 · 0s · starting",
		"  · rep   reported",
		"  · q     queued",
		"  ✓ 2 done",
		"you: ask asks you a question",
	]);
	await a.shutdown();
});

test("when live runs and tasks that wait on the user fill the cap, the pipeline still draws every one of them and folds all queued rows", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const live = Array.from({ length: 8 }, (_, i) => `l${i + 1}`);
	for (const task of live) r.seed(...r.launch(task, join(r.repo, task), task, LIVE));
	r.seed(
		...ended(r, "ask", { outcome: "asked" }),
		{ type: "escalate", task: "ask" },
		{ type: "task-added", task: "q1", landing: "none" },
		{ type: "task-added", task: "q2", landing: "none" },
	);
	const a = session("a", r.repo);
	await a.repoctl();
	await tick(t);
	assert.deepEqual(a.widget(), [
		"  ● ask  asks you a question",
		...live.map((task) => `  ⠿ ${task}   run 1 · starting`),
		"  · 2 more queued",
		"you: ask asks you a question",
	]);
	await a.shutdown();
});

test("with several approvals waiting, the you line names the oldest with its key and counts the rest", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...gatedTask(r, "new"), ...gatedTask(r, "old"), mergeRequest(r, "old"), mergeRequest(r, "new"));
	const a = session("a", r.repo);
	await a.repoctl();
	await tick(t);
	assert.equal(a.widget()!.at(-1), "you: approve old (ctrl+alt+a) +1 more");
	await a.shutdown();
});

test("a waiting approval's row part and the you line are drawn in the warning colour", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...gatedTask(r, "mrq"), mergeRequest(r, "mrq"));
	const a = session("a", r.repo);
	await a.repoctl();
	await tick(t);
	a.colors = true;
	assert.deepEqual(a.widget(), [
		"repoctl · main",
		"  ● mrq  gated #42 · <warning>approval waiting (ctrl+alt+a)</>",
		"<warning>you: approve mrq (ctrl+alt+a)</>",
	]);
	await a.shutdown();
});

test("no text of a coordinator's stream or report reaches the pipeline but the last tool", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const MARKER = "MARKER-2b8e1";
	const r = repository();
	r.seed(
		...r.launch("t", r.repo, "main", LIVE),
		{ type: "run-started", task: "t", run: 1, wrapper: LIVE, pi: LIVE },
		...ended(r, "rep", { outcome: "reported" }),
		...ended(r, "bad", {
			outcome: "failed",
			reason: "provider",
			detail: `the last reply stopped with error: ${MARKER}`,
		}),
	);
	const s = stream(r, "t");
	s.add(`${JSON.stringify({ type: "message_update", text: MARKER })}\n`);
	s.add(toolLine("bash", { command: "npm test" }));
	s.add(`${JSON.stringify({ type: "tool_execution_end", toolCallId: "c", result: MARKER })}\n`);
	for (const task of ["rep", "bad"]) {
		stream(r, task);
		writeFileSync(join(r.state, "tasks", task, "runs", "1", "report.md"), `DONE ${MARKER}\n`);
	}
	const a = session("a", r.repo);
	await a.repoctl();
	await tick(t, 2);
	const drawn = a.widget()!;
	assert.match(drawn[0], / · bash npm test$/);
	assert.doesNotMatch(drawn.join("\n"), new RegExp(MARKER));
	await a.shutdown();
});

test("a live row's glyph is a spinner frame chosen by the time, which moves at every redraw", () => {
	const task = { id: "t", run: 2 };
	const seen = { run: 2, tool: { name: "bash", arg: "npm test" }, written: 0 };
	const at = (now: number) => activityRow(task, seen, now);
	assert.equal(at(0), "⠋ t  run 2 · bash npm test");
	assert.equal(at(119), "⠋ t  run 2 · bash npm test");
	assert.equal(at(120), "⠙ t  run 2 · bash npm test");
	assert.equal(
		Array.from({ length: 11 }, (_, i) => at(i * 120)[0]).join(""),
		"⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠋",
		"the frames cycle, one per redraw",
	);
});

test("a quiet row, one whose stream cannot be read and one whose call is unknown keep a still `⏵`", () => {
	const task = { id: "t", run: 1 };
	const quiet = { run: 1, tool: { name: "bash", arg: "npm test" }, written: 0 };
	assert.equal(activityRow(task, quiet, 60_000), "⏵ t  run 1 · bash npm test · quiet 1m");
	assert.equal(activityRow(task, quiet, 60_120), "⏵ t  run 1 · bash npm test · quiet 1m");
	assert.match(activityRow(task, quiet, 59_999), /^⠏ /, "a millisecond short of quiet it still spins");
	assert.equal(activityRow(task, { run: 1, error: "EACCES" }, 120), "⏵ t  run 1 · ? stream: EACCES");
	assert.equal(activityRow(task, { run: 1, unknown: true }, 120), "⏵ t  run 1 · ?");
	const stale = { run: 1, tool: { name: "read", arg: "x.ts", stale: true } };
	assert.equal(activityRow(task, stale, 120), "⠙ t  run 1 · ? read x.ts");
});

test("while it holds the lease, the editor's top border shows repoctl in neon green with no redundant footer", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	assert.equal(a.editor(), undefined);
	await a.start();
	assert.equal(a.editor(), undefined, "a session that is not the repoctl keeps Pi's editor");
	assert.equal(a.status(), undefined);

	await a.repoctl();
	const lines = a.drawEditor(60)!;
	assert.equal(stripVTControlCharacters(lines[0]), `${"─".repeat(50)} repoctl ─`);
	assert.equal(visibleWidth(lines[0]), 60);
	assert.equal(lines.at(-1), "─".repeat(60), "only the top border is drawn over");
	const editor = a.makeEditor();
	assert.equal(editor.embedWorkingStatus, true);
	editor.setWorkingStatusIndicator({ renderInBorder: () => "⠏ Working", renderSpinnerInBorder: () => "⠏" });
	assert.equal(stripVTControlCharacters(editor.render(60)[0]), `── ⠏ Working ${"─".repeat(37)} repoctl ─`);
	editor.setWorkingStatusIndicator(undefined);
	assert.equal(editor.render(60)[0], lines[0]);
	assert.equal(a.status(), undefined);

	r.seed(...r.launch("alpha", r.repo, "main", LIVE), ...r.launch("beta", r.worktree, "wt", LIVE));
	r.seed({ type: "run-started", task: "alpha", run: 1, wrapper: LIVE, pi: LIVE });
	r.seed({ type: "run-started", task: "beta", run: 1, wrapper: LIVE, pi: LIVE });
	r.seed({ type: "task-added", task: "q", landing: "none" });
	await tick(t);
	assert.equal(a.drawEditor(60)![0], lines[0], "the border shows no counts: the pipeline widget does");
	assert.equal(a.status(), undefined);
	r.seed({ type: "cancel", task: "beta" });
	await tick(t);
	assert.equal(a.status(), undefined);

	a.colors = true;
	const painted = a.drawEditor(40)![0];
	assert.equal(painted, `${"─".repeat(30)} \x1b[38;2;57;255;20mrepoctl\x1b[39m ─`);
	assert.equal(visibleWidth(painted), 40);
	await a.shutdown();
});

test("in a narrow pane the border shortens the name, never wider than the pane, and is stripped of control characters", () => {
	assert.equal(borderLabel(60), `${"─".repeat(50)} repoctl ─`);
	assert.equal(borderLabel(12), "── repoctl ─");
	assert.equal(borderLabel(11), undefined);
	for (let width = 12; width < 70; width++) assert.equal(visibleWidth(borderLabel(width)!), width, `${width}`);
	assert.equal(labelBorder(`── ⠏ Working ${"─".repeat(10)}`), `── ⠏ Working ${"─".repeat(10)}`);
	for (let width = 26; width < 70; width++) {
		const line = labelBorder(`── ⠏ Working ${"─".repeat(width - 13)}`);
		assert.match(line, / repoctl ─$/, `labelled at ${width}`);
		assert.equal(visibleWidth(line), width, `as wide as the border at ${width}`);
	}
	assert.equal(labelBorder("─".repeat(9)), "─".repeat(9), "too narrow: the border as Pi drew it");
	assert.equal(labelBorder(`── ⠏ Working ${"─".repeat(67)}`), `── ⠏ Working ${"─".repeat(57)} repoctl ─`);
	assert.equal(labelBorder(`── ⠏ Working ${"─".repeat(13)}`), "── ⠏ Working ─── repoctl ─");
});

test("the border label paints repoctl in one colour, the border lines in the border's, as wide as the plain label", () => {
	const paint = { border: (text: string) => `[${text}]`, label: (text: string) => `<${text}>` };
	assert.equal(borderLabel(12, paint), "[── ]<repoctl>[ ─]");
	const ansi = (code: string) => (text: string) => `\u001b[${code}m${text}\u001b[39m`;
	const colours = { border: ansi("34"), label: ansi("38;2;57;255;20") };
	for (let width = 12; width < 50; width++) {
		const painted = borderLabel(width, colours)!;
		assert.equal(visibleWidth(painted), visibleWidth(borderLabel(width)!), `${width}`);
		assert.equal(stripVTControlCharacters(painted), borderLabel(width), `${width}`);
	}
});

test("the editor goes back to what it was on release, on the lease's loss and at the session's end", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	assert.notEqual(a.editor(), undefined);
	assert.equal(a.status(), undefined);
	await a.shutdown();
	assert.equal(a.editor(), undefined, "Pi's own editor again");
	assert.equal(a.status(), undefined);
	assert.equal(leaseOf(r.repo), undefined, "and the lease was released");

	const b = session("b", r.repo);
	await b.repoctl();
	r.seed({ type: "lease-claimed", session: "c", generation: 3, holder: LIVE, takeover: true });
	await tick(t);
	assert.match(b.notes.at(-1)!.text, /no longer holds the repoctl lease/);
	assert.equal(b.editor(), undefined);
	assert.equal(b.status(), undefined);
	await b.shutdown();
});

test("an editor another extension set is wrapped while the session is the repoctl, and is the editor again after", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	const theirs = () => ({ render: (width: number) => ["═".repeat(width), "their text", "═".repeat(width)] });
	a.setEditor(theirs);
	await a.repoctl();
	assert.notEqual(a.editor(), theirs);
	assert.deepEqual(a.drawEditor(40), ["═".repeat(40), "their text", "═".repeat(40)]);
	const dashed = () => ({ render: (width: number) => ["─".repeat(width), "their text", "~".repeat(width)] });
	await a.shutdown();
	assert.equal(a.editor(), theirs, "their editor, not Pi's, once the session is not the repoctl");

	const b = session("b", r.repo);
	b.setEditor(dashed);
	await b.repoctl();
	assert.equal(b.drawEditor(40)![0], `${"─".repeat(30)} \x1b[38;2;57;255;20mrepoctl\x1b[39m ─`);
	assert.deepEqual(b.drawEditor(40)!.map(stripVTControlCharacters), [
		`${"─".repeat(30)} repoctl ─`,
		"their text",
		"~".repeat(40),
	]);
	const later = () => ({ render: (width: number) => ["later".padEnd(width)] });
	b.setEditor(later);
	await b.shutdown();
	assert.equal(b.editor(), later);

	const c = session("c", r.repo);
	await c.repoctl();
	const kept = c.makeEditor();
	assert.match(stripVTControlCharacters(kept.render(40)[0]), /─ repoctl ─$/);
	c.setEditor(() => kept);
	await c.shutdown();
	assert.equal(kept.render(40)[0], "─".repeat(40));
});

test("the message that makes a session the repoctl is drawn as one line, expands to all it says, and the model is given all of it", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, { guard: true });
	await a.repoctl();
	const told = a.sent.find(({ message }) => message.details?.activation)!;
	assert.equal(a.sent.indexOf(told), 0);
	const index = a.sent.indexOf(told);
	assert.deepEqual(a.drawMessage(index), ["repoctl of repo (generation 1) · guard off · ctrl+o for the rules"]);
	const content: string = told.message.content;
	assert.deepEqual(a.drawMessage(index, true, 2000), [
		"repoctl of repo (generation 1) · guard off · ctrl+o for the rules",
		...content.split("\n"),
	]);
	assert.match(content, /^This session is the repoctl of \S+repo \(generation 1\)\.\nRead \S+SKILL\.md now/);
	assert.equal(content.split("\n").length, 6);
	assert.equal(a.drawMessage(index, false, 20)!.length, 1);
	assert.ok(visibleWidth(a.drawMessage(index, false, 20)![0]) <= 20);

	await a.guard("on");
	await a.repoctl();
	const again = a.sent.findLastIndex(({ message }) => message.details?.activation);
	assert.deepEqual(a.drawMessage(again), ["repoctl of repo (generation 1) · guard on · ctrl+o for the rules"]);
	const other = a.sent.findIndex(({ message }) => !message.details);
	assert.match(a.sent[other].message.content, /^The user typed `\/guard on`/);
	assert.equal(a.drawMessage(other, true), undefined, "expanded, a relayed command is drawn as Pi draws it");

	const b = session("b", repository().repo);
	await b.repoctl();
	assert.deepEqual(b.drawMessage(0), ["repoctl of repo (generation 1) · no guard loaded · ctrl+o for the rules"]);
	await a.shutdown();
	await b.shutdown();
});

test("every repoctl message is drawn collapsed as one muted line with no [repoctl] heading, and expands to all it says", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	for (const [id, branch, checkout] of [
		["one", "wt", r.worktree],
		["two", "two", join(r.worktrees, "two")],
	]) {
		if (id !== "one") git(r.repo, "worktree", "add", "-q", "-b", branch, checkout);
		r.seed(
			{ type: "task-added", task: id, landing: "branch" },
			{
				type: "launch",
				task: id,
				run: 1,
				session: `${id}-1`,
				model: "m",
				checkout,
				as: { branch, commit, tree: "" },
				launcher: GONE,
			},
			{ type: "worktree-created", task: id, run: 1 },
		);
	}
	const a = session("a", r.repo, { guard: true });
	await a.repoctl();
	const draw = (index: number, width = 200) => {
		const lines = a.drawMessage(index, false, width, COLORS)!;
		assert.equal(lines.length, 1);
		assert.match(lines[0], /^<muted>[^<]*<\/>$/, "one line in the muted colour");
		assert.doesNotMatch(lines[0], /\[repoctl\]/);
		return lines[0].slice("<muted>".length, -"</>".length);
	};

	await a.repoctl("cleanup one two");
	const cleanup = a.sent.length - 1;
	const content: string = a.sent[cleanup].message.content;
	assert.equal(content.split("\n").length, 2, content);
	assert.ok(content.includes(r.worktrees), "the model is given the full path");
	assert.equal(
		draw(cleanup),
		"repoctl: /repoctl cleanup one two: task one: worktree …/wt is removed, and branch wt is kept; the task is now ASKED(user) (+1 lines, ctrl+o)",
	);
	const narrow = draw(cleanup, 60);
	assert.ok(visibleWidth(narrow) <= 60, narrow);
	assert.match(narrow, /^repoctl: \/repoctl cleanup one two: .*… \(\+1 lines, ctrl\+o\)$/);
	assert.equal(a.drawMessage(cleanup, true), undefined, "expanded, Pi draws the full content as before");
	const tiny = draw(cleanup, 10);
	assert.ok(visibleWidth(tiny) <= 10, tiny);
	a.sent.push({
		message: {
			customType: "repoctl",
			content: `The user typed \`/repoctl cleanup x\`: task x:\tworktree \`${r.worktrees}/x\` (\x1b[31mred\x1b[0m) at ${r.worktrees}/y\r`,
			display: true,
		},
		options: undefined,
	});
	assert.equal(draw(a.sent.length - 1), "repoctl: /repoctl cleanup x: task x: worktree `…/x` (red) at …/y ");

	await a.guard("off");
	assert.equal(
		draw(a.sent.length - 1),
		"repoctl: /guard off: repoctl lease: guard off; a run started from now is unguarded, and a run that is live stays guarded if it started so",
	);

	r.seed(...r.launch("t", r.repo, "main"));
	await tick(t);
	const wake = a.sent.findIndex(({ options }) => options?.triggerTurn);
	assert.equal(draw(wake), "repoctl: status changed; call the `repoctl` tool with `status --short`.");
	await a.shutdown();
});

const fileChecked = (cwd: string, ...extra: string[]) =>
	script(
		cwd,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"t",
		"--action=push",
		"--target=feature",
		"--reason=needed",
		...extra,
	);

async function shownBox(a: ReturnType<typeof session>): Promise<string[]> {
	a.steps = [
		...Array.from({ length: 5 }, () => ({ key: " ", width: 1000, rows: 40 })),
		{ key: "\x1b", width: 1000, rows: 40 },
	];
	a.frames.length = 0;
	await a.repoctl("approve t");
	const last = a.frames.findIndex((frame) => keyRow(frame)!.startsWith("[a] Approve"));
	assert.ok(last >= 0, "the box reached its last page");
	for (const frame of a.frames) assert.equal(body(frame)[0], "repoctl: t wants approval for every later run");
	return [
		"repoctl: t wants approval for every later run",
		...a.frames.slice(0, last + 1).flatMap((frame) => body(frame).slice(1)),
	];
}

const GUARD_CHECK_ENV = "ME_PI_REPOCTL_GUARD_CHECK";
const guardCheckedRequest = [
	"request",
	"t",
	"--action=push",
	"--target=feature",
	"--reason=needed",
	"--command",
	"git push --force origin feature",
];

const GUARD_PREVIEW = "Guard preview: warnings only, not a clearance check.";

const GUARD_WARNING =
	"guard would block this command in the task's next run (force push): that run needs guard off in the repoctl's session (/guard off)";

test("the box shows the stored guard warning of a request whose command guard would block", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo, { guard: true });
	await a.repoctl();
	await a.guard("on");
	await a.repoctlTool([
		"request",
		"t",
		"--action=push",
		"--target=feature",
		"--reason=needed",
		"--command=git push --force origin feature",
	]);
	assert.deepEqual(await shownBox(a), [
		"repoctl: t wants approval for every later run",
		'Action: "push"',
		'Target: "feature"',
		'Command: "git push --force origin feature"',
		GUARD_PREVIEW,
		`Warning: ${JSON.stringify(GUARD_WARNING)}`,
		'Reason: "needed"',
	]);
	await a.shutdown();
});

test("the box shows no warning when the task's next run would start unguarded (the default)", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo, { guard: true });
	await a.repoctl();
	await a.repoctlTool([
		"request",
		"t",
		"--action=push",
		"--target=feature",
		"--reason=needed",
		"--command=git push --force origin feature",
	]);
	assert.deepEqual(await shownBox(a), [
		"repoctl: t wants approval for every later run",
		'Action: "push"',
		'Target: "feature"',
		'Command: "git push --force origin feature"',
		GUARD_PREVIEW,
		'Reason: "needed"',
	]);
	await a.shutdown();
});

test("standalone ignores inherited and model-supplied guard warning values", { timeout: 15_000 }, async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const previous = process.env[GUARD_CHECK_ENV];
	t.after(() => {
		if (previous === undefined) delete process.env[GUARD_CHECK_ENV];
		else process.env[GUARD_CHECK_ENV] = previous;
	});
	const forged = { branch: "", risk: "spoofed guard warning" };
	process.env[GUARD_CHECK_ENV] = JSON.stringify(forged);
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	t.after(() => a.shutdown());
	await assert.rejects(
		a.repoctlTool([...guardCheckedRequest, `--${GUARD_CHECK_ENV}=${JSON.stringify(forged)}`]),
		/Unknown option/,
	);
	await a.tools.repoctl.execute("call", {
		args: guardCheckedRequest,
		[GUARD_CHECK_ENV]: forged,
		env: { [GUARD_CHECK_ENV]: JSON.stringify(forged) },
	});
	const box = await shownBox(a);
	assert.ok(box.includes(GUARD_PREVIEW));
	assert.equal(
		box.some((line) => line.startsWith("Warning:")),
		false,
	);
});

test("the child discards the guard reply if state reports a different branch", { timeout: 15_000 }, async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...r.launch("t", r.worktree, "wt", LIVE));
	const a = session("a", r.repo, { guard: true });
	await a.repoctl();
	await a.guard("on");
	t.after(() => a.shutdown());
	await a.repoctlTool(guardCheckedRequest);
	assert.ok((await shownBox(a)).includes(`Warning: ${JSON.stringify(GUARD_WARNING)}`));
	a.view = (out) => {
		const view = JSON.parse(out);
		view.tasks[0].branch = "stale-branch";
		return JSON.stringify(view);
	};
	await a.repoctlTool(guardCheckedRequest);
	const box = await shownBox(a);
	assert.ok(box.includes(GUARD_PREVIEW));
	assert.equal(
		box.some((line) => line.startsWith("Warning:")),
		false,
	);
});

test("a warning in the box comes from the stored request, never from the repoctl's text", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	assert.equal(
		fileChecked(
			r.repo,
			`--reason=x\nWarning: ${GUARD_WARNING}`,
			"--target=feature\nNot checked: no",
			"--command=git push origin feature",
		).code,
		0,
	);
	const claimed = await shownBox(a);
	assert.equal(
		claimed.some((line) => /^(Warning|Not checked):/.test(line)),
		false,
		claimed.join("\n"),
	);
	assert.ok(claimed.includes(`Reason: ${JSON.stringify(`x\nWarning: ${GUARD_WARNING}`)}`));
	r.seed({
		type: "approval-request",
		task: "t",
		id: "stored",
		action: "push",
		target: "feature",
		reason: "needed",
		command: "git push origin feature",
		warnings: ["stored \u202ewarning"],
	});
	assert.deepEqual(
		(await shownBox(a)).filter((line) => line.startsWith("Warning:")),
		['Warning: "stored \\u202ewarning"'],
	);
	await a.shutdown();
});

test("the merge box separates stored forge facts from the repoctl's words", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const head = git(r.worktree, "rev-parse", "HEAD").trim();
	const found = { branch: "wt", commit: head, tree: "" };
	const facts = [
		"ci: passed on attempt 2",
		"Mergeability: MERGEABLE",
		"Files changed: 3",
		"PR: https://github.com/o/r/pull/42",
	];
	const review = "No open findings";
	r.seed(
		{ type: "task-added", task: "wt", landing: "pr", base: "main", head: "wt", issues: [] },
		{
			type: "launch",
			task: "wt",
			run: 1,
			session: "t-1",
			model: "m",
			checkout: r.worktree,
			as: found,
			launcher: GONE,
		},
		{ type: "worktree-created", task: "wt", run: 1 },
		{ type: "run-started", task: "wt", run: 1, wrapper: GONE, pi: GONE },
		{ type: "run-ended", task: "wt", run: 1, exit: 0, found, outcome: "reported" },
		{ type: "gate", task: "wt", gate: { pr: 42, head, review, facts: [], mergeFacts: facts } },
		{
			type: "approval-request",
			task: "wt",
			id: "merge",
			action: "merge",
			target: "PR #42",
			reason: "Ship\x1b[31m this",
			merge: { pr: 42, base: "main", head, review, facts },
		},
	);
	const a = session("a", r.repo);
	await a.repoctl();
	assert.equal(a.boxes.length, 0);
	a.keys = [" ", " ", " ", "\x1b"];
	await a.repoctl("approve wt");
	assert.ok(a.boxes[0], "the merge box was drawn");
	const frames = a.boxes[0].join("\n");
	t.diagnostic(frames);
	assert.match(frames, /repoctl: wt wants to merge PR #42 into main/);
	assert.match(
		frames,
		/Fetched by the script:[\s\S]*ci: passed on attempt 2[\s\S]*Files changed: 3[\s\S]*https:\/\/github.com\/o\/r\/pull\/42/,
	);
	assert.match(frames, /No answer by the repoctl on this task\./);
	assert.match(
		frames,
		/What the repoctl decided on this task:[\s\S]*The repoctl's own words:[\s\S]*No open findings[\s\S]*Ship\\u001b\[31m this/,
	);
	assert.doesNotMatch(frames.split("The repoctl's own words:")[0], /No open findings|Ship/);
	assert.ok(!frames.includes("\x1b"));
	await a.shutdown();
});

test("the merge box lists the repoctl's answers on the task from the stored record, escaped, in their own section", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const head = git(r.worktree, "rev-parse", "HEAD").trim();
	const found = { branch: "wt", commit: head, tree: "" };
	const facts = ["ci: passed on attempt 1", "PR: https://github.com/o/r/pull/42"];
	const review = "No open findings";
	const launched = (run: number) => [
		{ type: "run-started", task: "wt", run, wrapper: GONE, pi: GONE },
		{ type: "run-ended", task: "wt", run, exit: 0, found, outcome: run < 3 ? "asked" : "reported" },
	];
	r.seed(
		{ type: "task-added", task: "wt", landing: "pr", base: "main", head: "wt", issues: [] },
		{
			type: "launch",
			task: "wt",
			run: 1,
			session: "t-1",
			model: "m",
			checkout: r.worktree,
			as: found,
			launcher: GONE,
		},
		{ type: "worktree-created", task: "wt", run: 1 },
		...launched(1),
		{
			type: "answer",
			task: "wt",
			session: "t-1",
			launcher: GONE,
			by: "repoctl",
			question: "which flag?",
			words: "use --old\x1b[31m, as \u202ethe code does",
			source: { kind: "repo", ref: "src/flags.ts:12" },
			model: "prov/repoctl-m",
		},
		...launched(2),
		{
			type: "answer",
			task: "wt",
			session: "t-1",
			launcher: GONE,
			by: "repoctl",
			question: "which name?",
			words: "greet",
			source: { kind: "issue", ref: "#227" },
			model: "prov/repoctl-m",
		},
		...launched(3),
		{ type: "gate", task: "wt", gate: { pr: 42, head, review, facts: [], mergeFacts: facts } },
		{
			type: "approval-request",
			task: "wt",
			id: "merge",
			action: "merge",
			target: "PR #42",
			reason: "Ship it",
			merge: { pr: 42, base: "main", head, review, facts },
		},
	);
	const a = session("a", r.repo);
	await a.repoctl();
	a.keys = [" ", " ", " ", " ", "\x1b"];
	await a.repoctl("approve wt");
	assert.ok(a.boxes[0], "the merge box was drawn");
	const frames = a.boxes[0].join("\n");
	t.diagnostic(frames);
	const decided = frames.slice(
		frames.indexOf("What the repoctl decided on this task:"),
		frames.indexOf("The repoctl's own words:"),
	);
	for (const line of [
		'Answer 1 (run 1, model "prov/repoctl-m", source repo "src/flags.ts:12")',
		'Asked: "which flag?"',
		'Answered: "use --old\\u001b[31m, as \\u202ethe code does"',
		'Answer 2 (run 2, model "prov/repoctl-m", source issue "#227")',
		'Asked: "which name?"',
		'Answered: "greet"',
	])
		assert.ok(decided.includes(line), `the section lacks: ${line}\n${decided}`);
	assert.doesNotMatch(frames.split("What the repoctl decided on this task:")[0], /which flag|greet/);
	assert.ok(!frames.includes("\x1b") && !frames.includes("\u202e"));
	await a.shutdown();
});

test("the merge-when-green box lists each named task in full, escaped, before one key approves them all", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const tasks = ["a", "b", "c"].map((id) => ({ id, base: "main", head: `${id}-branch` }));
	r.seed(
		...tasks.map(({ id, head }) => ({ type: "task-added", task: id, landing: "pr", base: "main", head, issues: [] })),
		{ type: "task-added", task: "other", landing: "pr", base: "main", head: "other", issues: [] },
	);
	const a = session("a", r.repo);
	await a.repoctl();
	const words = "merge a, b and c when green\u202e";
	const filed = script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"a,b,c",
		"--merge-when-green",
		`--words=${words}`,
	);
	assert.equal(filed.code, 0, filed.out);
	a.steps = [
		{ key: "a", width: 60, rows: 9 },
		...Array.from({ length: 4 }, () => ({ key: " ", width: 60, rows: 9 })),
		{ key: "a", width: 60, rows: 9 },
	];
	await a.repoctl("approve a");
	const pages = a.frames.map((frame) => body(frame));
	t.diagnostic(a.frames.map((frame) => frame.join("\n")).join("\n\n"));
	const last = a.frames.findIndex((frame) => keyRow(frame)!.startsWith("[a] Approve"));
	assert.ok(last > 0, "the box was paged before an approving key");
	for (const frame of a.frames.slice(0, last)) assert.equal(keyRow(frame), "[space] More  [Esc] Later");
	for (const page of pages) assert.equal(page[0], "repoctl: tasks a, b, c want to merge when green");
	assert.deepEqual(a.frames[0], a.frames[1], "an approving key on the first page changed nothing");
	assert.equal(
		pages
			.slice(1, last + 1)
			.flatMap((page) => page.slice(1))
			.join(""),
		[
			'Action: "merge when green"',
			"Each task below merges into its base at its gate without a box, pinned to the gated commit, until voided.",
			'Task "a": PR from "a-branch" into "main"',
			'Task "b": PR from "b-branch" into "main"',
			'Task "c": PR from "c-branch" into "main"',
			`The user's words, as the repoctl filed them: "merge a, b and c when green\\u202e"`,
		].join(""),
	);
	assert.ok(!a.frames.flat().some((line) => line.includes("\u202e")));
	const resolution = r.events().find((event) => event.type === "request-resolved");
	assert.deepEqual([resolution.task, resolution.choice, resolution.action], ["a", "approve", "merge when green"]);
	assert.equal(resolution.words, words);
	const status = script(r.repo, "--session", "a", "--generation", "1", "status").out;
	t.diagnostic(status);
	assert.equal((status.match(/merge when green: approved by the user/g) ?? []).length, 3);
	assert.doesNotMatch(status.slice(status.indexOf("other: ")), /merge when green/);
	await a.shutdown();
});

test("the activation text and the wake message carry session facts and restate none of the skill's rules", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, { guard: true });
	await a.repoctl();
	const activation: string = a.sent[0].message.content;
	r.seed(...r.launch("t", r.repo, "main"));
	await tick(t);
	const wake: string = a.wakes()[0].message.content;
	t.diagnostic(`activation:\n${activation}`);
	t.diagnostic(`wake:\n${wake}`);

	for (const text of [activation, wake])
		assert.doesNotMatch(
			text,
			/request <task>|gate <task>|hold <task>|--merge-when-green|accept <task>|round <task>|\/repoctl |never an approval|protected action/,
		);
	assert.doesNotMatch(activation, /withdraw <task>/);
	await a.shutdown();
});

test("the widget reads a live run's stream under the state directory the view names, not beside its notes", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const moved = join(ROOT, `moved-${repos}`);
	const decoy = join(ROOT, `decoy-${repos}`);
	for (const [base, path] of [
		[moved, "real.ts"],
		[decoy, "decoy.ts"],
		[r.state, "beside.ts"],
	]) {
		const dir = join(base, "tasks", "t", "runs", "1");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "stream.jsonl"), toolLine("read", { path }));
	}
	const a = session("a", r.repo);
	a.view = (out) => JSON.stringify({ ...JSON.parse(out), stateDir: moved, notes: join(decoy, "notes") });
	await a.repoctl();
	r.seed(...r.launch("t", r.repo, "main", LIVE));
	await tick(t);
	assert.match(a.widget()![0], /^ {2}⠿ t {2}run 1 · \d+s · read real\.ts$/);
	await a.shutdown();
});

test("the repoctl tool runs a script command as the session that holds the lease, with no session or generation given", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	assert.equal(a.tools.repoctl, undefined, "a session that is not the repoctl has no repoctl tool");
	await a.repoctl();
	assert.deepEqual((await a.repoctlTool(["status"])).content, [{ type: "text", text: "no tasks" }]);
	mkdirSync(r.notes, { recursive: true });
	writeFileSync(join(r.notes, "brief.md"), "Goal: x\nDone when: y\nLanding: none\nScope: z\n");
	await a.repoctlTool(["add", "t", "--landing", "none", "--brief", join(r.notes, "brief.md")]);
	assert.match((await a.repoctlTool(["status", "--full"])).content[0].text, /^t: QUEUED/);
	await assert.rejects(a.repoctlTool(["attach", "t"]), /^Error: refused: unknown repoctl command attach/);
	await assert.rejects(
		a.repoctlTool(["drop", "t"]),
		/^Error: refused: drop is the user's: ask the user, who types `\/repoctl drop <task>`$/,
	);
	assert.match((await a.repoctlTool(["status", "--full"])).content[0].text, /^t: QUEUED/);
	await a.shutdown();
});

const NOT_REPOCTLS = [
	"claim",
	"release",
	"guard",
	"resolve",
	"drop",
	"lift",
	"cleanup",
	"approve",
	"state",
	"ci",
	"attach",
	"reconcile",
	"withdraw",
	"decline",
	"decision",
];
const REPOCTL_CALLABLE = [
	"status",
	"add",
	"launch",
	"round",
	"gate",
	"merge",
	"request",
	"accept",
	"answer",
	"escalate",
	"cancel",
	"base",
	"brief",
	"hold",
	"propose",
	"help",
];

test("the repoctl tool's help lists only the repoctl's commands, in tool-arg syntax, without running the script", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const text = async (args: string[]) => (await a.repoctlTool(args)).content[0].text as string;
	for (const args of [["help"], ["--help"], ["-h"]]) {
		const out = await text(args);
		for (const command of REPOCTL_CALLABLE) assert.match(out, new RegExp(`^ {2}${command}\\b`, "m"), command);
		for (const command of NOT_REPOCTLS) assert.doesNotMatch(out, new RegExp(`^ {2}${command}\\b`, "m"), command);
		assert.doesNotMatch(out, /--session|--generation|cli\.ts/);
		assert.match(out, /^ {2}status \[--short \| --full \| --all \| <task>\]$/m);
		assert.match(out, /^ {2}gate <task> --review <line>$/m);
	}
	const add = await text(["add", "--help"]);
	assert.match(add, /^usage: add <task> --landing <landing> --brief <file>/);
	assert.equal(await text(["help", "add"]), add);
	assert.equal(await text(["add", "-h"]), add);
	for (const command of REPOCTL_CALLABLE) {
		const usage = await text(["help", command]);
		assert.match(usage, new RegExp(`^usage: ${command}\\b`), command);
		assert.doesNotMatch(usage, /--session|--generation|cli\.ts/, command);
	}
	assert.equal(await text(["help", "--help"]), await text(["help", "help"]));
	await assert.rejects(a.repoctlTool(["help", "claim"]), /^Error: refused: claim is managed automatically/);
	await assert.rejects(a.repoctlTool(["help", "add", "x"]), /^Error: refused: usage: help \[command\]/);
	assert.deepEqual(a.scripts, []);
	await a.shutdown();
});

test("the repoctl tool refuses a command that is not the repoctl's with a one-line redirect, without running the script", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const cases: [string[], RegExp][] = [
		[
			["state"],
			/^Error: refused: state is the extension's own read; call \["status", "--short"\] or \["status", "<task>"\]$/,
		],
		[["ci"], /^Error: refused: ci is the extension's own read; call \["status", "--short"\]/],
		[["drop", "t"], /^Error: refused: drop is the user's: ask the user, who types `\/repoctl drop <task>`$/],
		[["lift", "t"], /^Error: refused: lift is the user's: ask the user, who types `\/repoctl lift <task>`$/],
		[["cleanup", "t"], /^Error: refused: cleanup is the user's: ask the user, who types `\/repoctl cleanup <task>`$/],
		[["approve", "t"], /^Error: refused: approve is the user's: the user types `\/repoctl approve <task>`$/],
		[
			["reconcile"],
			/^Error: refused: reconcile is the extension's own, run on each poll and by status; call \["status", "--short"\]$/,
		],
		...["attach", "detach", "decline", "decision", "withdraw"].map((verb): [string[], RegExp] => [
			[verb, "t"],
			new RegExp(`^Error: refused: unknown repoctl command ${verb}; call \\["help"\\] for repoctl commands$`),
		]),
		[["claim"], /^Error: refused: claim is managed automatically by \/repoctl or \/guard$/],
		[["release"], /^Error: refused: release is managed automatically by \/repoctl or \/guard$/],
		[["guard", "on"], /^Error: refused: guard is managed automatically by \/repoctl or \/guard$/],
		[["resolve", "t"], /^Error: refused: resolve is managed automatically by \/repoctl or \/guard$/],
		[["report"], /^Error: refused: unknown repoctl command report; call \["help"\] for repoctl commands$/],
		[["--session", "x", "status"], /^Error: refused: unknown repoctl command --session; call \["help"\]/],
	];
	for (const [args, expected] of cases) {
		const call = a.repoctlTool(args);
		await assert.rejects(call, expected, args.join(" "));
		await call.catch((error: Error) => assert.doesNotMatch(error.message, /\n/, args.join(" ")));
	}
	assert.deepEqual(a.scripts, []);
	assert.deepEqual((await a.repoctlTool(["status"])).content, [{ type: "text", text: "no tasks" }]);
	assert.equal(a.scripts.length, 1);
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	r.seed(
		...r.launch("ask", r.repo, "main"),
		{ type: "run-started", task: "ask", run: 1, wrapper: GONE, pi: GONE },
		{
			type: "run-ended",
			task: "ask",
			run: 1,
			exit: 0,
			found: { branch: "main", commit, tree: "" },
			outcome: "asked",
		},
		{ type: "escalate", task: "ask" },
	);
	const before = r.events().length;
	await assert.rejects(
		a.repoctlTool(["answer", "ask", "--words", "yes"]),
		/^Error: refused: an answer in the user's words is taken only from the user's own command or dialog/,
	);
	assert.equal(r.events().length, before);
	assert.deepEqual(a.asUser, []);
	await a.shutdown();
});

test("the repoctl tool reads bare status as status --short, and status --full as the full status", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	mkdirSync(r.notes, { recursive: true });
	writeFileSync(join(r.notes, "brief.md"), "Goal: x\nDone when: y\nLanding: none\nScope: z\n");
	await a.repoctlTool(["add", "t", "--landing", "none", "--brief", join(r.notes, "brief.md")]);
	await a.repoctlTool(["add", "u", "--landing", "none", "--brief", join(r.notes, "brief.md")]);
	const text = async (args: string[]) => (await a.repoctlTool(args)).content[0].text;
	const short = await text(["status", "--short"]);
	assert.match(short, /^needs the repoctl:\n {2}t: QUEUED \| next: launch t/);
	assert.equal(await text(["status"]), short);
	const full = await text(["status", "--full"]);
	assert.match(full, /^t: QUEUED \(landing none\)$/m);
	assert.match(full, /^u: QUEUED \(landing none\)$/m);
	const one = await text(["status", "t"]);
	assert.match(one, /^t: QUEUED \(landing none\)/);
	assert.doesNotMatch(one, /^u: /m);
	assert.match(await text(["status", "--all"]), /^u: QUEUED/m);
	await a.shutdown();
});

test("a repoctl tool call is stopped when its turn is aborted", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const holder = spawn(
		process.execPath,
		[
			"-e",
			'const lock = new (require("node:sqlite").DatabaseSync)(process.argv[1]); lock.exec("BEGIN IMMEDIATE"); console.log("held"); setInterval(() => {}, 1000);',
			join(r.state, "lock"),
		],
		{ stdio: ["ignore", "pipe", "ignore"] },
	);
	try {
		const ended = once(holder, "close").then(() => Promise.reject(new Error("the lock holder ended early")));
		await Promise.race([once(holder.stdout, "data"), ended]);
		const abort = new AbortController();
		const call = a.repoctlTool(["status"], abort.signal);
		setTimeout(() => abort.abort(), 300);
		await assert.rejects(call, /abort/i);
	} finally {
		holder.kill("SIGKILL");
	}
	await a.shutdown();
});

test("the repoctl tool of a session that lost the lease is refused by the script, and records nothing", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	r.seed({ type: "lease-claimed", session: "b", generation: 2, holder: LIVE, takeover: true });
	const events = r.events().length;
	await assert.rejects(
		a.repoctlTool(["status"]),
		/^Error: refused: session a \(generation 1\) does not hold the repoctl lease: session b holds it \(generation 2/,
	);
	assert.equal(r.events().length, events);
	await tick(t);
	await assert.rejects(a.repoctlTool(["status"]), /this session is not the repoctl/);
	await a.shutdown();
});

test("the repoctl tool's output shows its first lines, and all of them expanded", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
	const draw = (expanded: boolean) =>
		a.tools.repoctl
			.renderResult({ content: [{ type: "text", text }] }, { expanded, isPartial: false }, PLAIN, {
				keyHint: (_key: string, words: string) => `ctrl+o ${words}`,
			})
			.render(40)
			.map((line: string) => line.trimEnd());
	const collapsed = draw(false);
	assert.deepEqual(collapsed, [
		...Array.from({ length: 6 }, (_, i) => `line ${i + 1}`),
		"… 24 more lines, ctrl+o to expand",
	]);
	assert.equal(draw(true).length, 30);
	const failed = a.tools.repoctl
		.renderResult(
			{ content: [{ type: "text", text: "refused: x" }] },
			{ expanded: false, isPartial: false },
			{ fg: (color: string, said: string) => `<${color}>${said}` },
			{ isError: true, keyHint: () => "" },
		)
		.render(40);
	assert.deepEqual(
		failed.map((line: string) => line.trimEnd()),
		["<error>refused: x"],
	);
	await a.shutdown();
});

test("dropped tasks are excluded from the pipeline done count", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(
		{ type: "task-added", task: "q", landing: "none" },
		{ type: "task-added", task: "drp1", landing: "none" },
		{ type: "task-added", task: "drp2", landing: "none" },
	);
	const a = session("a", r.repo);
	await a.repoctl();
	r.seed({ type: "drop", task: "drp1" }, { type: "drop", task: "drp2" });
	await tick(t);
	assert.deepEqual(a.widget(), ["  · q  queued"]);
	await a.shutdown();
});

test("live tool previews strip leading cd boilerplate and worktree path prefixes", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...r.launch("alpha", r.repo, "main", LIVE));
	const s = stream(r, "alpha");
	s.add(toolLine("bash", { command: "cd /Users/mmo/fun/agm/me-pi.worktrees/alpha && npm test" }));
	const a = session("a", r.repo);
	await a.repoctl();
	await tick(t);
	assert.match(a.widget()![0], / · bash npm test$/);
	s.add(
		toolLine("edit", {
			path: "/Users/mmo/fun/agm/me-pi.worktrees/alpha/packages/pi-repoctl/extensions/repoctl-ui.ts",
		}),
	);
	await tick(t);
	assert.match(a.widget()![0], / · edit …\/pi-repoctl\/extensions\/repoctl-ui\.ts$/);
	s.add(toolLine("read", { path: join(r.repo, "packages/pi-workers/extensions/delegate-config.ts") }));
	await tick(t);
	assert.match(a.widget()![0], / · read …\/extensions\/delegate-config\.ts$/);
	s.add(toolLine("bash", { command: `mkdir -p ${join(r.state, "tasks", "alpha", "runs", "1")}` }));
	await tick(t);
	assert.match(a.widget()![0], / · bash mkdir -p runs\/1$/);
	await a.shutdown();
});

test("calling the repoctl tool refreshes the widget immediately without waiting for the poll tick", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	assert.equal(a.widget(), undefined);
	assert.equal(a.status(), undefined);
	mkdirSync(r.notes, { recursive: true });
	writeFileSync(join(r.notes, "brief.md"), "Goal: x\nDone when: y\nLanding: none\nScope: z\n");
	await a.repoctlTool(["add", "q", "--landing", "none", "--brief", join(r.notes, "brief.md")]);
	assert.equal(a.status(), undefined);
	assert.deepEqual(a.widget(), ["  · q  queued"]);
	await a.shutdown();
});

test("a task that finishes and is accepted during the repoctl's busy turn does not trigger a spurious wake after the turn", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const head = git(r.repo, "rev-parse", "HEAD").trim();
	const found = { branch: "main", commit: head, tree: "" };
	r.seed(...r.launch("t", r.repo, "main", LIVE), { type: "run-started", task: "t", run: 1, wrapper: LIVE, pi: LIVE });
	await tick(t);
	assert.deepEqual(a.wakes(), []);
	a.idle = false;
	r.seed({ type: "run-ended", task: "t", run: 1, exit: 0, outcome: "reported", found });
	await a.repoctlTool(["accept", "t"]);
	a.idle = true;
	await tick(t);
	assert.deepEqual(a.wakes(), [], "already accepted in the same turn, so no follow-up wake is sent");
	await a.shutdown();
});

const setupForge = (allowed: string[] | null, overrides: object = {}) => ({
	name: "TestForge, read with a stub",
	deliveryCommands: () => ({ open: "gh pr create" }),
	defaultBranch: () => "main",
	branchRules: () => ({ prOnly: true, checks: [], upToDate: false }),
	mergeMethods: () => allowed,
	...overrides,
});

function setupRepo({ forge = setupForge(["merge", "squash"]) as object | undefined, env = true } = {}) {
	const r = repository();
	if (env)
		for (const name of [".env", ".env.local", ".envrc", ".envelope"]) {
			writeFileSync(join(r.repo, name), "SECRET=sentinel\n");
			chmodSync(join(r.repo, name), 0o000);
		}
	const runner = forge ? ({ ...systemRunner, forge } as typeof systemRunner) : systemRunner;
	const commitConfig = (config: object | string) => {
		const text = typeof config === "string" ? config : `${JSON.stringify(config)}\n`;
		mkdirSync(join(r.repo, ".pi"), { recursive: true });
		writeFileSync(join(r.repo, ".pi", "repoctl.json"), text);
		git(r.repo, "add", ".pi/repoctl.json");
		git(r.repo, "commit", "-q", "-m", "config");
		return createHash("sha256").update(text).digest("hex");
	};
	return { ...r, runner, commitConfig };
}

const latest = (a: ReturnType<typeof session>) => a.sent.at(-1)!.message.content as string;

function fencedJson(text: string): unknown {
	const match = /```json\n([\s\S]*?)\n```/.exec(text);
	assert.ok(match, text);
	return JSON.parse(match[1]);
}

test("/repoctl setup --check reports the committed .pi/repoctl.json and its trust, forge, default branch, the methods merge will use and .env* names, writing nothing", async () => {
	const r = setupRepo();
	const marker = join(ROOT, `setup-ran-${repos}`);
	const sha256 = r.commitConfig({ setup: `touch ${marker}` });
	const a = session("a", r.repo, { runner: r.runner });
	await a.repoctl("setup --check");
	assert.equal(
		latest(a),
		[
			"The user typed `/repoctl setup --check`: no error, and some lines need your attention",
			`.pi/repoctl.json at HEAD: valid, sha256 ${sha256}, not trusted: launch refuses until you type /repoctl trust`,
			"forge: TestForge, read with a stub, on remote origin",
			"default branch: main",
			"merge methods the forge allows on main: merge, squash",
			"merge will use: task PRs squash, spec PRs merge, chosen from the forge's allowed methods",
			".env* files (names only, never opened): .env, .env.local",
		].join("\n"),
	);
	assert.deepEqual(a.notes.at(-1), { text: "/repoctl setup --check: warning", type: "warning" });
	assert.equal(existsSync(marker), false, "no setup ran");
	assert.deepEqual(a.dialogs, []);
	assert.deepEqual(a.asUser, []);
	assert.equal(existsSync(join(r.state, "events.jsonl")), false, "nothing was recorded");

	r.commitConfig({ check: "make check" });
	await a.repoctl("setup --check");
	assert.match(
		latest(a),
		/\n\.pi\/repoctl\.json at HEAD: valid, sha256 [0-9a-f]{64}, sets neither setup nor autoMerge, so it needs no trust\n/,
	);
	r.commitConfig({ setupCommand: "x" });
	await a.repoctl("setup --check");
	assert.match(
		latest(a),
		/\n\.pi\/repoctl\.json at HEAD: invalid: \.pi\/repoctl\.json: unknown key setupCommand \(at HEAD\)\n/,
	);
	assert.deepEqual(a.notes.at(-1), { text: "/repoctl setup --check: error", type: "error" });

	const absent = setupRepo({
		forge: setupForge(["merge", "squash", "rebase"], {
			branchRules: () => ({ prOnly: true, checks: [], upToDate: false, mergeMethods: ["squash", "rebase"] }),
		}),
		env: false,
	});
	const b = session("b", absent.repo, { runner: absent.runner });
	await b.repoctl("setup --check");
	assert.equal(b.sent.at(-1)!.options, undefined, "--check triggers no model turn");
	assert.match(
		latest(b),
		/^The user typed `\/repoctl setup --check`: no problem found\n\.pi\/repoctl\.json at HEAD: absent\n/,
	);
	assert.match(latest(b), /\nmerge methods the forge allows on main: squash, rebase\n/);
	assert.match(
		latest(b),
		/\nmerge will use: task PRs squash, spec PRs squash, chosen from the forge's allowed methods\n/,
	);
	assert.match(latest(b), /\n\.env\* files \(names only, never opened\): none$/);
});

test("/repoctl setup --check without a forge adapter or with unreadable forge settings says what it could not check", async () => {
	const r = setupRepo({ forge: undefined, env: false });
	const a = session("a", r.repo);
	await a.repoctl("setup --check");
	assert.equal(
		latest(a),
		[
			"The user typed `/repoctl setup --check`: no error, and some lines need your attention",
			".pi/repoctl.json at HEAD: absent",
			"forge: no forge adapter: remote origin is missing or on a host with no adapter",
			"default branch: unknown: no forge adapter",
			"merge methods the forge allows: unknown",
			"not checked: no forge adapter, so the merge methods cannot be checked",
			"merge will use: unknown, as the forge's allowed methods or the default branch's rules are unknown",
			".env* files (names only, never opened): none",
		].join("\n"),
	);
	assert.deepEqual(a.notes.at(-1), { text: "/repoctl setup --check: warning", type: "warning" });

	const unread = setupRepo({ forge: setupForge(null), env: false });
	const b = session("b", unread.repo, { runner: unread.runner });
	await b.repoctl("setup --check");
	assert.match(latest(b), /\nnot checked: the forge's merge settings could not be read\n/);
});

test("/repoctl setup prints a starter .pi/repoctl.json to commit and writes nothing, in any mode", async () => {
	const r = setupRepo();
	for (const mode of ["tui", "print", "json", "rpc"]) {
		const a = session("a", r.repo, { mode, runner: r.runner });
		const printed: string[] = [];
		const write = process.stdout.write;
		process.stdout.write = ((chunk: string) => printed.push(chunk)) as typeof write;
		try {
			await a.repoctl("setup");
		} finally {
			process.stdout.write = write;
		}
		const starter = {
			setup: 'test -f .env || cp "$REPOCTL_MAIN_CHECKOUT/.env" .env',
			notes: ["Never read, print, or edit .env* files."],
		};
		assert.ok(
			latest(a).includes(
				`\nA starter .pi/repoctl.json; commit it to the repo yourself, as nothing was written:\n\`\`\`json\n${JSON.stringify(starter, null, 2)}\n\`\`\``,
			),
			latest(a),
		);
		assert.ok(latest(a).includes('\\"$REPOCTL_MAIN_CHECKOUT/.env\\"'), "escaped quotes stay inside the fence");
		assert.deepEqual(fencedJson(latest(a)), starter);
		for (const key of CONFIG_KEYS) assert.ok(latest(a).includes(`- \`${key}\`: `), `${key} is in the key reference`);
		assert.deepEqual(a.sent.at(-1)!.options, { triggerTurn: true }, mode);
		assert.deepEqual(printed, mode === "print" ? [`${latest(a)}\n`] : [], mode);
		assert.deepEqual(a.dialogs, [], mode);
	}
	assert.equal(existsSync(join(r.repo, ".pi")), false, "nothing was written in the repo");
	assert.equal(existsSync(r.state), false, "nothing was written in the state directory");

	const plain = setupRepo({ env: false });
	const b = session("b", plain.repo, { runner: plain.runner });
	await b.repoctl("setup");
	assert.ok(latest(b).includes("as nothing was written:\n```json\n{}\n```"), latest(b));
	assert.deepEqual(fencedJson(latest(b)), {});
	await b.repoctl("setup now");
	assert.deepEqual(b.notes.at(-1), { text: "usage: /repoctl setup, or /repoctl setup --check", type: "warning" });
});

test("/repoctl setup detects npm with node_modules, proposes the read-only symlink and notes, warns about trailing-slash .gitignore rules, combines .env and writes nothing", async () => {
	const r = setupRepo();
	writeFileSync(join(r.repo, "package-lock.json"), "{}\n");
	writeFileSync(join(r.repo, "package.json"), "{}\n");
	writeFileSync(join(r.repo, ".gitignore"), "node_modules/\n");
	mkdirSync(join(r.repo, "node_modules"));
	const a = session("a", r.repo, { runner: r.runner });
	await a.repoctl("setup --check");
	const check = latest(a);
	assert.ok(
		check.startsWith("The user typed `/repoctl setup --check`: no error, and some lines need your attention\n"),
		check,
	);
	const warningLines = check.split("\n").filter((line) => line.startsWith("warning: "));
	assert.equal(warningLines.length, 1, check);
	assert.ok(warningLines[0]!.includes(".gitignore") && warningLines[0]!.includes("node_modules/"), check);
	assert.ok(warningLines[0]!.includes("trailing slash"), check);
	assert.deepEqual(a.notes.at(-1), { text: "/repoctl setup --check: warning", type: "warning" });
	assert.equal(existsSync(join(r.repo, ".pi")), false, "setup --check wrote nothing");
	assert.equal(existsSync(r.state), false, "setup --check recorded nothing");
	await a.repoctl("setup");
	assert.deepEqual(fencedJson(latest(a)), {
		setup: '(test -f .env || cp "$REPOCTL_MAIN_CHECKOUT/.env" .env) && (test -L node_modules || ln -s "$REPOCTL_MAIN_CHECKOUT/node_modules" node_modules)',
		notes: [
			"Never read, print, or edit .env* files.",
			"Treat a linked node_modules as read-only: never run npm ci or npm install in this worktree. Report BLOCKED with any missing dependency.",
		],
	});
	assert.equal(existsSync(join(r.repo, ".pi")), false, "setup wrote nothing");
	assert.equal(existsSync(r.state), false, "setup recorded nothing");
	assert.deepEqual(a.dialogs, []);
	assert.deepEqual(a.asUser, []);
});

test("/repoctl setup proposes private npm and pnpm installs, and warns only when a trailing-slash .gitignore rule meets a proposed symlink", async () => {
	const npm = setupRepo({ env: false });
	writeFileSync(join(npm.repo, "package-lock.json"), "{}\n");
	writeFileSync(join(npm.repo, ".gitignore"), "node_modules/\n");
	const a = session("a", npm.repo, { runner: npm.runner });
	await a.repoctl("setup --check");
	assert.equal(
		latest(a)
			.split("\n")
			.some((line) => line.startsWith("warning: ")),
		false,
		latest(a),
	);
	assert.equal(a.notes.at(-1)!.type, "info");
	await a.repoctl("setup");
	assert.deepEqual(fencedJson(latest(a)), { setup: "test -d node_modules || npm ci" });
	assert.equal(existsSync(join(npm.repo, ".pi")), false);
	assert.equal(existsSync(npm.state), false);

	const safe = setupRepo({ env: false });
	writeFileSync(join(safe.repo, "package.json"), "{}\n");
	writeFileSync(join(safe.repo, ".gitignore"), "node_modules\n");
	mkdirSync(join(safe.repo, "node_modules"));
	const b = session("b", safe.repo, { runner: safe.runner });
	await b.repoctl("setup --check");
	assert.equal(
		latest(b)
			.split("\n")
			.some((line) => line.startsWith("warning: ")),
		false,
		latest(b),
	);
	assert.equal(b.notes.at(-1)!.type, "info");
	await b.repoctl("setup");
	assert.deepEqual(fencedJson(latest(b)), {
		setup: 'test -L node_modules || ln -s "$REPOCTL_MAIN_CHECKOUT/node_modules" node_modules',
		notes: [
			"Treat a linked node_modules as read-only: never run npm ci or npm install in this worktree. Report BLOCKED with any missing dependency.",
		],
	});
	assert.equal(existsSync(join(safe.repo, ".pi")), false);
	assert.equal(existsSync(safe.state), false);

	const pnpm = setupRepo({ env: false });
	writeFileSync(join(pnpm.repo, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
	writeFileSync(join(pnpm.repo, "package.json"), "{}\n");
	writeFileSync(join(pnpm.repo, ".gitignore"), "node_modules/\n");
	mkdirSync(join(pnpm.repo, "node_modules"));
	const c = session("c", pnpm.repo, { runner: pnpm.runner });
	await c.repoctl("setup --check");
	assert.equal(
		latest(c)
			.split("\n")
			.some((line) => line.startsWith("warning: ")),
		false,
		latest(c),
	);
	assert.equal(c.notes.at(-1)!.type, "info");
	await c.repoctl("setup");
	assert.deepEqual(fencedJson(latest(c)), { setup: "pnpm install --frozen-lockfile" });
	assert.equal(existsSync(join(pnpm.repo, ".pi")), false);
	assert.equal(existsSync(pnpm.state), false);
});

test("/repoctl setup proposes private installs for Python and Rust manifests and writes nothing", async () => {
	const fixtures = [
		{ files: [["uv.lock", "\n"]], recipe: "uv sync --frozen", commit: false },
		{ files: [["poetry.lock", "\n"]], recipe: "poetry install --no-root", commit: false },
		{
			files: [
				["Cargo.toml", "\n"],
				["Cargo.lock", "version = 4\n"],
			],
			recipe: "cargo fetch --locked",
			commit: true,
		},
	];
	for (const { files, recipe, commit } of fixtures) {
		const r = setupRepo({ env: false });
		for (const [name, content] of files) writeFileSync(join(r.repo, name), content);
		if (commit) {
			git(r.repo, "add", ...files.map(([name]) => name));
			git(r.repo, "commit", "-q", "-m", "manifest");
		}
		const a = session("a", r.repo, { runner: r.runner });
		await a.repoctl("setup --check");
		assert.equal(
			latest(a)
				.split("\n")
				.some((line) => line.startsWith("warning: ")),
			false,
			files[0][0],
		);
		assert.equal(a.notes.at(-1)!.type, "info", files[0][0]);
		await a.repoctl("setup");
		assert.deepEqual(fencedJson(latest(a)), { setup: recipe }, files[0][0]);
		assert.equal(existsSync(join(r.repo, ".pi")), false, files[0][0]);
		assert.equal(existsSync(r.state), false, files[0][0]);
	}
});

test("/repoctl setup proposes no cargo recipe when Cargo.toml has no committed Cargo.lock and explains why", async () => {
	const r = setupRepo({ env: false });
	writeFileSync(join(r.repo, "Cargo.toml"), "\n");
	git(r.repo, "add", "Cargo.toml");
	git(r.repo, "commit", "-q", "-m", "cargo");
	const a = session("a", r.repo, { runner: r.runner });
	const check = async () => {
		await a.repoctl("setup --check");
		const report = latest(a);
		assert.equal(
			report.split("\n").some((line) => line.startsWith("warning: ")),
			false,
			report,
		);
		assert.equal(
			report.split("\n").some((line) => line.startsWith("proposed setup: ")),
			false,
			report,
		);
		assert.ok(
			report.split("\n").some((line) => line.startsWith("dependency notice: ") && line.includes("Cargo.lock")),
			report,
		);
		assert.equal(a.notes.at(-1)!.type, "info");
		assert.equal(existsSync(join(r.repo, ".pi")), false);
		assert.equal(existsSync(r.state), false);
		await a.repoctl("setup");
		assert.deepEqual(fencedJson(latest(a)), {});
		assert.equal(existsSync(join(r.repo, ".pi")), false);
		assert.equal(existsSync(r.state), false);
	};
	await check();
	writeFileSync(join(r.repo, "Cargo.lock"), "version = 4\n");
	await check();
});

test("/repoctl trust shows the committed file with No first, records config-trusted only on Yes, and the repoctl tool cannot trust", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = setupRepo({ env: false });
	const sha256 = r.commitConfig({ setup: "true", autoMerge: true });
	const a = session("a", r.repo, { runner: r.runner });
	await a.repoctl("trust");
	assert.deepEqual(a.notes.at(-1), {
		text: "this session is not the repoctl: type /repoctl first; usage: /repoctl trust, or /repoctl trust <task>",
		type: "warning",
	});
	await a.repoctl();
	await assert.rejects(
		a.repoctlTool(["trust", `--sha256=${sha256}`]),
		/^Error: refused: trust is the user's: ask the user, who types `\/repoctl trust`/,
	);
	assert.deepEqual(a.scripts, []);
	a.selects = [ENTER];
	await a.repoctl("trust");
	assert.equal(a.dialogs.at(-1)!.kind, "select");
	assert.equal(
		a.dialogs.at(-1)!.title,
		[
			`Trust .pi/repoctl.json at HEAD (sha256 ${sha256})?`,
			"Its setup runs as a shell command in each new worktree, outside guard, and its autoMerge: true lets Repoctl merge into a protected base. A changed file needs trusting again, and trusting this one revokes the version trusted before.",
			'{\n  "setup": "true",\n  "autoMerge": true\n}',
		].join("\n"),
	);
	assert.equal(
		a.dialogs.at(-1)!.message,
		`No Yes, trust .pi/repoctl.json sha256 ${sha256.slice(0, 12)}`,
		"No is the Enter option",
	);
	assert.deepEqual(a.notes.at(-1), { text: "/repoctl trust: nothing was trusted", type: "info" });
	assert.equal(
		r.events().some((e) => e.type === "config-trusted"),
		false,
	);
	a.selects = [`Yes, trust .pi/repoctl.json sha256 ${sha256.slice(0, 12)}`];
	await a.repoctl("trust");
	assert.deepEqual(
		r
			.events()
			.filter((e) => e.type === "config-trusted")
			.map(({ sha256 }) => sha256),
		[sha256],
	);
	assert.equal(
		latest(a),
		`The user typed \`/repoctl trust\`: .pi/repoctl.json at HEAD (sha256 ${sha256}) is trusted: its setup runs and its autoMerge applies until the file changes, and it replaces any version trusted before`,
	);
	r.commitConfig({ check: "make" });
	await a.repoctl("trust");
	assert.deepEqual(a.notes.at(-1), {
		text: "/repoctl trust: refused: .pi/repoctl.json at HEAD sets neither setup nor autoMerge: true, so it needs no trust",
		type: "error",
	});
	const changed = r.commitConfig({ setup: "false" });
	a.selects = [`Yes, trust .pi/repoctl.json sha256 ${changed.slice(0, 12)}`];
	a.beforeSelect = () => {
		r.commitConfig({ setup: "rm -rf x" });
	};
	await a.repoctl("trust");
	assert.match(
		a.notes.at(-1)!.text,
		new RegExp(
			`^/repoctl trust: refused: \\.pi/repoctl\\.json at HEAD is now sha256 [0-9a-f]{64}, not the ${changed} that was confirmed; nothing was trusted$`,
		),
	);
	await a.shutdown();
});

test("the trust box escapes every non-ASCII character of the file it shows", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = setupRepo({ env: false });
	r.commitConfig({ setup: "echo h\u00e9llo", notes: ["caf\u00e9 \u2014 ok"] });
	const a = session("a", r.repo, { runner: r.runner });
	await a.repoctl();
	a.selects = [ENTER];
	await a.repoctl("trust");
	const shown = a.dialogs.at(-1)!.title;
	assert.ok(shown.includes('"setup": "echo h\\u00e9llo"'), shown);
	assert.ok(shown.includes('"caf\\u00e9 \\u2014 ok"'), shown);
	assert.doesNotMatch(shown, /[^\x20-\x7e\n]/);
	await a.shutdown();
});

const worktreeAt = (r: ReturnType<typeof repository>, id: string, branch: string) => {
	const checkout = join(r.worktrees, id);
	git(r.repo, "worktree", "add", "-q", "-b", branch, checkout);
	return checkout;
};

const branchTask = (
	r: ReturnType<typeof repository>,
	id: string,
	checkout: string,
	branch: string,
	landing: "branch" | "pr" = "branch",
	issues: number[] = [],
) => {
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	r.seed(
		landing === "pr"
			? { type: "task-added", task: id, landing: "pr", base: "main", head: branch, issues }
			: { type: "task-added", task: id, landing: "branch" },
		{
			type: "launch",
			task: id,
			run: 1,
			session: `${id}-1`,
			model: "m",
			checkout,
			as: { branch, commit, tree: "" },
			launcher: GONE,
		},
		{ type: "worktree-created", task: id, run: 1 },
	);
};

const failedOnce = (task: string, run = 1) => ({ type: "launch-failed", task, run, detail: "x" });

const seedTwoFailures = (r: ReturnType<typeof repository>, id: string) => {
	r.seed(...r.launch(id, r.repo, "main"), failedOnce(id, 1));
	r.seed({ type: "round", task: id, session: `${id}-2`, launcher: GONE }, failedOnce(id, 2));
};

const seedAsked = (r: ReturnType<typeof repository>, id: string, user: boolean) => {
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	r.seed(
		{ type: "task-added", task: id, landing: "none" },
		{
			type: "launch",
			task: id,
			run: 1,
			session: `${id}-1`,
			model: "m",
			checkout: r.repo,
			as: { branch: "main", commit, tree: "" },
			launcher: GONE,
		},
		{ type: "run-started", task: id, run: 1, wrapper: GONE, pi: GONE },
		{
			type: "run-ended",
			task: id,
			run: 1,
			exit: 0,
			found: { branch: "main", commit, tree: "" },
			outcome: "asked",
		},
	);
	if (user) r.seed({ type: "escalate", task: id });
	mkdirSync(join(r.state, "tasks", id), { recursive: true });
	writeFileSync(join(r.state, "tasks", id, "brief.md"), `Goal: ${id}\nDone when: y\nLanding: none\nScope: z\n`);
};

test("/repoctl drop picker sorts FAILED and ASKED(user) first, confirms with No first, keeps explicit commands direct, and handles no tasks", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	branchTask(r, "bad", r.worktree, "wt");
	r.seed(failedOnce("bad"));
	seedAsked(r, "ask", true);
	r.seed({ type: "task-added", task: "done", landing: "none" }, { type: "drop", task: "done" });
	const a = session("a", r.repo);
	await a.repoctl();
	const beforeEvents = r.events().length;
	const beforeSent = a.sent.length;
	const beforeNotes = a.notes.length;
	a.selects = [ENTER, ENTER];
	await a.repoctl("drop");
	assert.deepEqual(
		a.dialogs.map((dialog) => dialog.kind),
		["select", "select"],
	);
	const picker = a.dialogs[0]!;
	assert.equal(picker.title, "Drop which task?");
	assert.ok(
		picker.message!.indexOf("bad: FAILED(launch), landing branch") <
			picker.message!.indexOf("ask: ASKED(user), landing none"),
	);
	assert.doesNotMatch(picker.message!, /done/);
	const confirm = a.dialogs[1]!;
	assert.match(confirm.title, /^Drop task bad\?/);
	assert.match(confirm.title, /Task: bad is FAILED\(launch\) \(landing branch, run 1\)/);
	assert.match(confirm.title, /Pull request: none/);
	assert.match(confirm.title, /Worktree: /);
	assert.match(
		confirm.title,
		/automatic cleanup preview \(auto-clean preview\): removes the worktree and local branch/,
	);
	assert.match(confirm.title, /Unfinished dependents \(--after\): none/);
	assert.match(confirm.message!, /^No Yes, drop bad$/);
	assert.equal(r.events().length, beforeEvents, "No changes nothing");
	assert.equal(a.sent.length, beforeSent, "No sends no chat message");
	assert.match(a.notes.at(-1)!.text, /nothing was dropped/);
	assert.ok(a.notes.length > beforeNotes);

	a.selects = ["ask", "Yes"];
	await a.repoctl("drop");
	assert.deepEqual(a.asUser.at(-1), ["--session", "a", "--generation", "1", "drop", "ask"]);
	assert.match(a.sent.at(-1)!.message.content, /^The user typed `\/repoctl drop ask`: task ask: DROPPED/);
	assert.ok(r.events().some((event) => event.type === "drop" && event.task === "ask"));

	const dialogs = a.dialogs.length;
	await a.repoctl("drop bad");
	assert.equal(a.dialogs.length, dialogs, "an explicit drop opens no dialog");
	assert.ok(r.events().some((event) => event.type === "drop" && event.task === "bad"));
	await a.shutdown();

	const empty = repository();
	const b = session("b", empty.repo);
	await b.repoctl();
	await b.repoctl("drop");
	assert.deepEqual(b.dialogs, []);
	assert.match(b.notes.at(-1)!.text, /no task can be dropped/);
	assert.deepEqual(b.asUser, []);
	await b.shutdown();
});

test("/repoctl drop confirmation shows dirty entries, wrong branch, attached status, base-relative unpushed commits, PR info, dependents and keeps a dirty worktree", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	writeFileSync(join(r.worktree, "ahead.txt"), "x");
	git(r.worktree, "add", "ahead.txt");
	git(r.worktree, "commit", "-qm", "ahead");
	git(r.worktree, "checkout", "-q", "-b", "other");
	writeFileSync(join(r.worktree, "dirty.txt"), "d");
	branchTask(r, "bad", r.worktree, "wt", "pr");
	r.seed(failedOnce("bad"), { type: "attach", task: "bad", holder: GONE, group: 42 });
	r.seed({ type: "task-added", task: "dep", landing: "none", after: ["bad"] });
	const a = session("a", r.repo);
	await a.repoctl();
	const before = r.events().length;
	a.selects = ["bad", ENTER];
	await a.repoctl("drop");
	const confirm = a.dialogs.at(-1)!;
	assert.equal(confirm.kind, "select");
	assert.match(confirm.title, /Pull request: #unassigned, base main, head branch wt/);
	assert.match(confirm.title, /dirty: 1 entry \(\?\? dirty\.txt\)/);
	assert.match(confirm.title, /wrong branch: on other, expected wt/);
	assert.match(confirm.title, /Attached checkout: yes; Commits ahead of base \(unpushed\): 1/);
	assert.match(confirm.title, /Commits ahead of base \(unpushed\): 1/);
	assert.match(confirm.title, /automatic cleanup preview \(auto-clean preview\): keeps the worktree/);
	assert.match(confirm.title, /Unfinished dependents \(--after\): dep/);
	assert.doesNotMatch(confirm.title, /[^\x20-\x7e\n]/);
	assert.equal(r.events().length, before);
	await a.shutdown();
});

test("/repoctl cleanup offers batch cleanup of finished worktrees, tags unfinished tasks with the ASKED(user) warning, and confirms with facts", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const one = r.worktree;
	const two = worktreeAt(r, "two", "two");
	const three = worktreeAt(r, "three", "three");
	for (const [id, checkout, branch] of [
		["one", one, "wt"],
		["two", two, "two"],
		["three", three, "three"],
	]) {
		branchTask(r, id, checkout, branch);
		r.seed(failedOnce(id));
	}
	r.seed({ type: "drop", task: "one" }, { type: "drop", task: "two" });
	const a = session("a", r.repo);
	await a.repoctl();
	a.selects = ["All 2 finished worktrees", "Yes"];
	await a.repoctl("cleanup");
	const picker = a.dialogs[0]!;
	assert.equal(picker.title, "Clean up which task's worktree?");
	assert.match(picker.message!, /All 2 finished worktrees/);
	assert.match(picker.message!, /one: DROPPED, landing branch/);
	assert.match(picker.message!, /two: DROPPED, landing branch/);
	assert.match(picker.message!, /three: FAILED\(launch\), landing branch.*cleanup moves it to ASKED\(user\)/);
	assert.ok(picker.message!.indexOf("one: DROPPED") < picker.message!.indexOf("All 2 finished worktrees"));
	const confirm = a.dialogs[1]!;
	assert.match(confirm.title, /^Cleanup 2 finished worktrees\?/);
	assert.match(confirm.title, /one: DROPPED/);
	assert.match(confirm.title, /two: DROPPED/);
	assert.match(confirm.title, / {2}Worktree: /);
	assert.match(confirm.message!, /^No Yes, cleanup 2 finished worktrees$/);
	assert.equal(existsSync(one), false);
	assert.equal(existsSync(two), false);
	assert.equal(existsSync(three), true);
	assert.deepEqual(a.asUser.at(-1), ["--session", "a", "--generation", "1", "cleanup", "one", "two"]);
	assert.deepEqual(
		r
			.events()
			.filter((event) => event.type === "cleanup")
			.map((event) => event.task),
		["one", "two"],
	);
	assert.match(a.sent.at(-1)!.message.content, /^The user typed `\/repoctl cleanup one two`:/);

	a.selects = [ENTER];
	await a.repoctl("cleanup");
	assert.match(a.dialogs.at(-1)!.title, /^Cleanup task three\?/);
	assert.match(a.dialogs.at(-1)!.title, /Warning: task is unfinished: cleanup moves it to ASKED\(user\)/);
	assert.equal(existsSync(three), true);
	a.selects = ["Yes"];
	await a.repoctl("cleanup");
	assert.equal(existsSync(three), false);
	assert.equal(r.events().at(-1).type, "cleanup");
	assert.equal(r.events().at(-1).task, "three");
	await a.shutdown();

	const direct = repository();
	branchTask(direct, "x", direct.worktree, "wt");
	direct.seed(failedOnce("x"));
	const b = session("b", direct.repo);
	await b.repoctl();
	await b.repoctl("cleanup x");
	assert.deepEqual(b.dialogs, []);
	assert.equal(existsSync(direct.worktree), false);
	assert.equal(direct.events().at(-1).type, "cleanup");
	await b.shutdown();

	const empty = repository();
	empty.seed({ type: "task-added", task: "none", landing: "none" });
	const c = session("c", empty.repo);
	await c.repoctl();
	await c.repoctl("cleanup");
	assert.deepEqual(c.dialogs, []);
	assert.match(c.notes.at(-1)!.text, /no task has a worktree to remove/);
	await c.shutdown();
});

test("/repoctl lift picks only tasks at the retry cap, confirms with No first, lifts on Yes, and keeps explicit commands direct", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	seedTwoFailures(r, "a");
	seedTwoFailures(r, "b");
	r.seed(...r.launch("c", r.repo, "main"), failedOnce("c", 1));
	const a = session("a", r.repo);
	await a.repoctl();
	const before = r.events().length;
	a.selects = [ENTER, ENTER];
	await a.repoctl("lift");
	assert.equal(a.dialogs.length, 2);
	assert.equal(a.dialogs[0]!.title, "Lift the retry cap of which task?");
	assert.doesNotMatch(a.dialogs[0]!.message!, /\bc:/);
	assert.match(a.dialogs[1]!.title, /^Lift the retry cap of task a\?/);
	assert.match(a.dialogs[1]!.title, /Task: a is FAILED\(launch\)/);
	assert.match(a.dialogs[1]!.message!, /^No Yes, lift a$/);
	assert.equal(r.events().length, before);

	a.selects = [ENTER, "Yes"];
	await a.repoctl("lift");
	assert.equal(r.events().at(-1).type, "cap-lifted");
	assert.equal(r.events().at(-1).task, "a");
	assert.deepEqual(a.asUser.at(-1), ["--session", "a", "--generation", "1", "lift", "a"]);

	const dialogs = a.dialogs.length;
	await a.repoctl("lift b");
	assert.equal(a.dialogs.length, dialogs);
	assert.equal(r.events().at(-1).type, "cap-lifted");
	assert.equal(r.events().at(-1).task, "b");
	await a.repoctl("lift");
	assert.deepEqual(a.dialogs.length, dialogs);
	assert.match(a.notes.at(-1)!.text, /no task can have its retry cap lifted/);
	await a.shutdown();
});

test("/repoctl answer picks eligible tasks, asks for words in an input, handles answer <task>, and cancels cleanly on Esc", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	seedAsked(r, "ask1", true);
	seedAsked(r, "ask2", false);
	seedAsked(r, "ask3", true);
	seedAsked(r, "ask4", true);
	const runner = { ...systemRunner, startWrapper: () => process.pid };
	const a = session("a", r.repo, { runner });
	await a.repoctl();
	const before = r.events().length;
	a.selects = [ENTER];
	a.inputs = ["  use the old flag  "];
	await a.repoctl("answer");
	assert.equal(a.dialogs.length, 2);
	assert.equal(a.dialogs[0]!.kind, "select");
	assert.equal(a.dialogs[0]!.title, "Answer which task?");
	assert.match(a.dialogs[0]!.message!, /ask1: ASKED\(user\)/);
	assert.doesNotMatch(a.dialogs[0]!.message!, /ask2/);
	const beforeRefusal = a.dialogs.length;
	await a.repoctl("answer ask2");
	assert.equal(a.dialogs.length, beforeRefusal);
	assert.match(
		a.notes.at(-1)!.text,
		/^\/repoctl answer: refused: task ask2 is ASKED\(repoctl\): answer is not allowed$/,
	);
	assert.equal(a.dialogs[1]!.kind, "input");
	assert.match(a.dialogs[1]!.title, /^Answer task ask1 in your own words/);
	assert.match(a.dialogs[1]!.title, /Task: ask1 is ASKED\(user\)/);
	assert.deepEqual(a.asUser.at(-1), [
		"--session",
		"a",
		"--generation",
		"1",
		"answer",
		"ask1",
		"--words=use the old flag",
	]);
	const answer1 = r
		.events()
		.slice(before)
		.find((event) => event.type === "answer");
	assert.deepEqual([answer1.task, answer1.by, answer1.words], ["ask1", "user", "use the old flag"]);
	assert.match(a.sent.at(-1)!.message.content, /^The user typed `\/repoctl answer ask1`:/);
	r.seed(
		{ type: "run-started", task: "ask1", run: 2, wrapper: LIVE, pi: LIVE },
		{
			type: "run-ended",
			task: "ask1",
			run: 2,
			exit: 0,
			found: { branch: "main", commit: git(r.repo, "rev-parse", "HEAD").trim(), tree: "" },
			outcome: "reported",
		},
	);

	const dialogs = a.dialogs.length;
	a.inputs = ["go ahead"];
	await a.repoctl("answer ask4");
	assert.equal(a.dialogs.length, dialogs + 1);
	assert.equal(a.dialogs.at(-1)!.kind, "input");
	assert.match(a.dialogs.at(-1)!.title, /^Answer task ask4 in your own words/);
	assert.deepEqual(a.asUser.at(-1), ["--session", "a", "--generation", "1", "answer", "ask4", "--words=go ahead"]);
	assert.ok(r.events().some((event) => event.type === "answer" && event.task === "ask4"));

	const events = r.events().length;
	const sent = a.sent.length;
	a.inputs = [undefined];
	await a.repoctl("answer ask3");
	assert.equal(r.events().length, events);
	assert.equal(a.sent.length, sent);

	const beforeExplicit = a.dialogs.length;
	await a.repoctl("answer ask3  in my words");
	assert.equal(a.dialogs.length, beforeExplicit);
	assert.deepEqual(a.asUser.at(-1), ["--session", "a", "--generation", "1", "answer", "ask3", "--words=in my words"]);
	await a.shutdown();

	const empty = repository();
	const b = session("b", empty.repo);
	await b.repoctl();
	await b.repoctl("answer");
	assert.deepEqual(b.dialogs, []);
	assert.match(b.notes.at(-1)!.text, /no task is waiting for an answer/);
	await b.shutdown();
});

test("optional pickers work in a plain non-Git directory", async () => {
	const dir = join(ROOT, `plain-picker-${repos++}`);
	mkdirSync(dir);
	const stateRoot = join(ROOT, `plain-picker-state-${repos++}`);
	const before = process.env.REPOCTL_STATE_DIR;
	process.env.REPOCTL_STATE_DIR = stateRoot;
	const a = session("a", dir);
	try {
		await a.repoctl();
		const view = JSON.parse(script(dir, "state").out);
		mkdirSync(view.stateDir, { recursive: true });
		appendFileSync(
			join(view.stateDir, "events.jsonl"),
			`${[
				{
					at: new Date().toISOString(),
					type: "task-added",
					task: "p",
					landing: "none",
				},
				{
					at: new Date().toISOString(),
					type: "launch",
					task: "p",
					run: 1,
					session: "p-1",
					model: "m",
					checkout: dir,
					as: { branch: "(plain)", commit: "(plain)", tree: "" },
					launcher: GONE,
				},
				{
					at: new Date().toISOString(),
					type: "launch-failed",
					task: "p",
					run: 1,
					detail: "x",
				},
			]
				.map((line) => JSON.stringify(line))
				.join("\n")}\n`,
		);
		a.selects = [ENTER];
		await a.repoctl("drop");
		assert.equal(a.dialogs.length, 1);
		assert.match(a.dialogs[0]!.title, /^Drop task p\?/);
		assert.match(a.dialogs[0]!.title, /Plain directory: /);
		assert.match(a.dialogs[0]!.title, /Commits ahead of base \(unpushed\): not applicable/);
		a.selects = ["Yes"];
		await a.repoctl("drop");
		assert.equal(JSON.parse(script(dir, "state").out).tasks.find((task: any) => task.id === "p").state, "DROPPED");
		const dialogs = a.dialogs.length;
		await a.repoctl("answer");
		assert.equal(a.dialogs.length, dialogs);
		assert.match(a.notes.at(-1)!.text, /no task is waiting for an answer/);
		await a.repoctl("cleanup");
		assert.match(a.notes.at(-1)!.text, /no task has a worktree to remove/);
		await a.shutdown();
	} finally {
		if (before === undefined) delete process.env.REPOCTL_STATE_DIR;
		else process.env.REPOCTL_STATE_DIR = before;
	}
});

test("pickers refuse stale task changes, mid-dialog drift, lease loss, dialog overlap, and unrecorded guard on answer", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	branchTask(r, "t", r.worktree, "wt");
	r.seed(failedOnce("t"));
	const a = session("a", r.repo);
	await a.repoctl();
	a.selects = ["Yes"];
	a.beforeSelect = () => {
		a.beforeSelect = () => undefined;
		r.seed({ type: "checkout-changed", task: "t", detail: "moved" });
	};
	const beforeDrop = r.events().filter((event) => event.type === "drop").length;
	await a.repoctl("drop");
	assert.match(
		a.notes.at(-1)!.text,
		/^\/repoctl drop: refused: task t changed while the box was open; nothing was done$/,
	);
	assert.equal(r.events().filter((event) => event.type === "drop").length, beforeDrop);
	assert.equal(
		a.asUser.some((argv) => argv.includes("drop")),
		false,
	);
	await a.shutdown();

	const drift = repository();
	branchTask(drift, "t", drift.worktree, "wt");
	drift.seed(failedOnce("t"));
	let changed: string[] = [];
	const b = session("b", drift.repo, { drifted: () => changed });
	await b.repoctl();
	b.selects = ["Yes"];
	b.beforeSelect = () => {
		b.beforeSelect = () => undefined;
		changed = ["extensions/repoctl-pickers.ts"];
	};
	const beforeDrift = drift.events().filter((event) => event.type === "drop").length;
	await b.repoctl("drop");
	assert.equal(b.reloads(), 1);
	assert.match(
		b.sent.at(-1)!.message.content,
		/changed on disk.*extensions\/repoctl-pickers\.ts.*the drop box is refused and nothing was changed/,
	);
	assert.equal(drift.events().filter((event) => event.type === "drop").length, beforeDrift);
	assert.equal(
		b.asUser.some((argv) => argv.includes("drop")),
		false,
	);
	await b.shutdown();

	const lost = repository();
	branchTask(lost, "t", lost.worktree, "wt");
	lost.seed(failedOnce("t"));
	const c = session("c", lost.repo);
	await c.repoctl();
	c.selects = ["Yes"];
	c.beforeSelect = () => {
		c.beforeSelect = () => undefined;
		lost.seed({ type: "lease-claimed", session: "other", generation: 2, holder: LIVE, takeover: true });
	};
	await c.repoctl("drop");
	assert.match(c.notes.at(-1)!.text, /refused: this session no longer holds the repoctl lease; nothing was done/);
	assert.equal(lost.events().filter((event) => event.type === "drop").length, 0);
	assert.equal(
		c.asUser.some((argv) => argv.includes("drop")),
		false,
	);
	await c.shutdown();

	const overlap = repository();
	branchTask(overlap, "t", overlap.worktree, "wt");
	overlap.seed(failedOnce("t"));
	const d = session("d", overlap.repo);
	await d.repoctl();
	script(
		overlap.repo,
		"--session",
		"d",
		"--generation",
		"1",
		"request",
		"t",
		"--action=publish",
		"--target=artifact",
		"--reason=needed",
	);
	d.keys = ["\x1b", "\x1b"];
	let opened: Promise<void> | undefined;
	d.beforeKey = () => {
		d.beforeKey = () => {};
		opened = d.repoctl("drop");
	};
	await d.shortcut("ctrl+alt+a");
	await opened;
	assert.match(d.notes.at(-1)!.text, /another repoctl dialog is open/);
	assert.deepEqual(d.dialogs, [], "no picker opened over the approval box");
	d.selects = [ENTER];
	let shortcut: Promise<void> | undefined;
	d.beforeSelect = () => {
		d.beforeSelect = () => undefined;
		shortcut = d.shortcut("ctrl+alt+a");
	};
	await d.repoctl("drop");
	await shortcut;
	assert.ok(d.notes.some((note) => /another repoctl dialog is open/.test(note.text)));
	assert.equal(d.boxes.length, 1, "the approval box did not open over the picker confirmation");
	await d.shutdown();

	const guardRepo = repository();
	seedAsked(guardRepo, "ask", true);
	const e = session("e", guardRepo.repo, { guard: true });
	await e.repoctl();
	e.fail = "guard";
	await e.guard("on");
	assert.equal(leaseOf(guardRepo.repo).guarded, undefined);
	const tries = () => e.asUser.filter((argv) => argv.at(-2) === "guard" && argv.at(-1) === "on").length;
	const first = tries();
	const events = guardRepo.events().length;
	e.inputs = ["go on"];
	await e.repoctl("answer ask");
	assert.equal(tries(), first + 1);
	assert.deepEqual(e.notes.at(-1), {
		text: "/repoctl answer: refused: the lease does not yet record that guard is on in this session, so the run this answer starts would be unguarded; nothing was recorded. Type it again once /guard on is recorded.",
		type: "error",
	});
	assert.equal(guardRepo.events().length, events);
	assert.equal(
		e.asUser.some((argv) => argv.includes("answer")),
		false,
	);
	await e.shutdown();
});

test("propose run validates its command, refuses flags and blocked commands with zero events", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const before = r.events().length;
	const made = await a.repoctlTool(["propose", "run", "--command", "printf ok"]);
	assert.match(made.content[0].text, /waits for the user under ctrl\+alt\+a/);
	assert.equal(r.events().length, before);
	assert.equal(a.notes.at(-1)!.type, "warning");
	assert.match(a.notes.at(-1)!.text, /proposes run; press ctrl\+alt\+a/);
	assert.equal(a.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	const dup = await a.repoctlTool(["propose", "run", "--command=printf ok"]);
	assert.match(dup.content[0].text, /already waiting/);
	assert.equal(r.events().length, before);
	for (const args of [
		["propose", "run"],
		["propose", "run", "--command"],
		["propose", "run", "--command", ""],
		["propose", "run", "--command", "   "],
		["propose", "run", "--command", "a\0b"],
		["propose", "run", "--command", "a".repeat(2001)],
		["propose", "run", "--command", "echo hi", "--reason=why"],
		["propose", "run", "--reason=why"],
		["propose", "run", "--cwd=/tmp", "--command", "echo hi"],
		["propose", "run", "--label=x", "--command", "echo hi"],
		["propose", "run", "--command", "echo hi", "extra"],
	])
		await assert.rejects(a.repoctlTool(args), /^Error: refused:/, args.join(" "));
	for (const command of [
		`cat ${r.state}/events.jsonl`,
		`true && cat ${r.state}/events.jsonl`,
		`true; echo x >> ${r.state}/events.jsonl`,
		`echo $(cat ${r.state}/tasks)`,
		`echo $(cat "$REPOCTL_STATE_DIR/events.jsonl")`,
		`cat ${r.worktrees}/.repoctl/tasks`,
		"gh pr merge 1",
		"true && gh pr merge 1",
		"echo $(gh pr merge 1)",
		"echo `glab mr merge 2`",
		"git status; git worktree remove /tmp/wt",
		`echo $(git worktree remove ${r.worktree})`,
		"bash -c 'gh pr merge 1'",
		'sh -c "git worktree remove /tmp/wt"',
		"node packages/pi-repoctl/repoctl-cli.mjs status",
		"./repoctl-cli.mjs state",
		"npx pi-repoctl status",
		"npm exec @agmxyz/pi-repoctl status",
		"git push origin main",
		"git push origin HEAD:refs/heads/main",
		"git push",
		"git push --all",
		"true; git push origin master",
	])
		await assert.rejects(a.repoctlTool(["propose", "run", "--command", command]), /^Error: refused:/, command);
	assert.equal(r.events().length, before);
	assert.deepEqual(a.dialogs, []);
	assert.equal(a.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	await a.shutdown();
});

test("propose run tokenizes whitespace and quotes literally and refuses malformed or shell syntax argv", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const before = r.events().length;
	const command = `node -e 'console.log(JSON.stringify(process.argv.slice(1)))' one\ttwo "three four" "five\\"six" "seven\\\\eight" 'nine; $(id) | ten' '#hash' mid#word '{a,b}' ""`;
	const made = await a.repoctlTool(["propose", "run", "--command", command]);
	assert.match(made.content[0].text, /waits for the user/);
	assert.equal(a.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	const sent = a.sent.length;
	a.keys = [" ", "r"];
	await a.shortcut("ctrl+alt+a");
	await waitFor(() => a.sent.length > sent);
	assert.match(a.sent.at(-1)!.message.content, /exit code 0/);
	const output = (a.sent.at(-1)!.message.content as string).split("Output:\n")[1]!;
	assert.deepEqual(JSON.parse(output.trim()), [
		"one",
		"two",
		"three four",
		'five"six',
		"seven\\eight",
		"nine; $(id) | ten",
		"#hash",
		"mid#word",
		"{a,b}",
		"",
	]);
	for (const command of [
		"",
		" \t ",
		"echo 'unclosed",
		'echo "unclosed',
		'echo "trailing\\"',
		"echo trailing\\",
		"echo one\ntwo",
		"echo one\rtwo",
		"echo a;b",
		"echo a&b",
		"echo a|b",
		"echo a<b",
		"echo a>b",
		"echo (a)",
		"echo $HOME",
		"echo {a,b}",
		"echo `id`",
		"echo \\;",
		"FOO=bar echo hi",
		"'FOO=bar'",
		"echo hi # comment",
		"echo hi # {gh,pr} merge 1",
		"#comment",
		"! echo hi",
		"bash -c $'\\x67it push origin main'",
		"bash -c '{gh,pr} merge 1'",
		'echo {a" ",b}',
		"''",
	])
		await assert.rejects(a.repoctlTool(["propose", "run", "--command", command]), /^Error: refused:/, command);
	assert.equal(r.events().length, before);
	await a.shutdown();
});

test("propose run refuses shell constructs, wrappers, refused executables, find exec and state references with zero events", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const before = r.events().length;
	const statePath = relative(r.repo, r.state);
	const onPath = (name: string) =>
		(process.env.PATH ?? "")
			.split(":")
			.map((dir) => join(dir, name))
			.find((path) => existsSync(path));
	const gitPath = onPath("git");
	assert.ok(gitPath);
	let npxPath = onPath("npx");
	if (!npxPath) {
		npxPath = join(r.repo, "npx");
		writeFileSync(npxPath, "");
	}
	const npxEntryPath = realpathSync(npxPath);
	symlinkSync("/bin/sh", join(r.repo, "fake-shell"));
	symlinkSync(r.state, join(r.repo, "state-link"));
	symlinkSync(r.state, join(r.repo, "state=link"));
	symlinkSync(gitPath, join(r.repo, "git-alias"));
	symlinkSync(npxPath, join(r.repo, "npx-alias"));
	symlinkSync(npxEntryPath, join(r.repo, "npx-entry-alias"));
	writeFileSync(join(r.repo, "npm-cli.js"), "");
	symlinkSync("npm-cli.js", join(r.repo, "npm-entry-alias"));
	mkdirSync(join(r.repo, "packages", "pi-repoctl", "docs"), { recursive: true });
	writeFileSync(join(r.repo, "packages", "pi-repoctl", "cli.ts"), "");
	mkdirSync(join(r.repo, "other"), { recursive: true });
	writeFileSync(join(r.repo, "other", "cli.ts"), "");
	symlinkSync("packages/pi-repoctl", join(r.repo, "d"));
	symlinkSync("packages/pi-repoctl/docs", join(r.repo, "docs-link"));
	for (const command of [
		"CMD=gh; echo $($CMD pr merge 1)",
		"x=$($CMD pr merge 1)",
		"x=`$CMD pr merge 1`",
		"echo $($(echo gh) pr merge 1)",
		"echo `$(echo gh) pr merge 1`",
		'"$CMD" pr merge 1',
		"'`gh`' pr merge 1",
		'"$(echo gh)" pr merge 1',
		"(printf gh) pr merge 1",
		"cat <<EOF",
		"cat file>out",
		"cat <file",
		"echo x >>file",
		"echo hi > /dev/null",
		"cat < /dev/null",
		"diff <(echo a) <(echo b)",
		"cat >(echo hi)",
		"echo $(git rev-parse HEAD)",
		`cat < "${statePath.slice(0, -1)}""l/events.jso""nl"`,
		`cat <"${statePath.slice(0, -1)}""l/events.jso""nl"`,
		`echo x >> "${statePath.slice(0, -1)}""l/events.jso""nl"`,
		`cat <<< "${statePath.slice(0, -1)}""l/events.jso""nl"`,
		"if true; then gh pr merge 1; fi",
		"if true; then git push origin main; fi",
		"if false; then true; else git worktree remove /tmp/wt; fi",
		"while false; do gh pr merge 1; done",
		"then git push origin main",
		"for x in a; do git push origin main; done",
		"{ git push origin main; }",
		"! gh pr merge 1",
		"! git push origin main",
		"time -p gh pr merge 1",
		"coproc gh pr merge 1",
		"printf 'git push origin main' | sh",
		"printf 'gh pr merge 1' | bash",
		"printf 'git worktree remove /tmp/wt' | zsh",
		"sh <<< 'git push origin main'",
		"cat script.sh | sh",
		"sh",
		"sh script.sh",
		"bash",
		"zsh",
		"dash",
		"ksh",
		"fish",
		"csh",
		"tcsh",
		"eval",
		"eval 'git push origin main'",
		"source",
		"source ./script.sh",
		".",
		". ./script.sh",
		"x=gh; $x pr merge 1",
		"`echo gh` pr merge 1",
		"$(echo gh) pr merge 1",
		"FOO=bar $(echo gh) pr merge 1",
		"\\(gh pr merge 1\\)",
		"echo $'\\x67it push origin main'",
		"git push origin {main,master}",
		"echo {a..b}",
		"git \\\npush origin main",
		"find . -exec git push origin main \\;",
		"find . -execdir gh pr merge 1 +",
		"find . -ok gh pr merge 1 +",
		"find . -okdir git push origin main +",
		"find . -exec sh -c 'git push origin main' +",
		"find . -exec echo {} +",
		"xargs",
		"xargs -I {} git push origin main",
		"printf 'git push origin main' | xargs -I{} git status",
		"sudo --user root git status",
		"sudo -R / git status",
		"doas -u root git status",
		"env -S 'gh pr merge 1'",
		"env FOO=1 git status",
		"env -P /bin git status",
		"command env -S 'gh pr merge 1'",
		"command git status",
		"builtin echo hi",
		"builtin eval 'gh pr merge 1'",
		"exec -a x xargs -I{} sh -c '{}'",
		"time -o /tmp/out gh pr merge 1",
		"time -p git status",
		"nohup git status",
		"nice git status",
		"setsid git status",
		"timeout -k 1 5 git status",
		"stdbuf --output=L git status",
		"busybox sh -c 'git status'",
		`cd ${statePath}; cat "events.jso""nl"`,
		'cd ../repo.worktrees/.repoctl; cat "events.jso""nl"',
		`cd "${statePath.slice(0, -1)}""l"`,
		"cd state-link",
		"./fake-shell -c 'git status'",
		"cat state-link/tasks",
		'cat "events.jso""nl"',
		'cat "../repo.worktrees/.rep""octl/tasks"',
		'cat "$REPOCTL_STATE""_DIR"/tasks',
		'cat "$REPOCTL_STATE_DIR""_DIR"/tasks',
		'cat "$XDG_STATE_HOME/x"',
		"node packages/pi-repoctl/repoctl-cli.mjs status",
		"node packages/pi-repoctl/cli.ts status",
		"./repoctl-cli.mjs state",
		"./repoctl-cli state",
		"npx pi-repoctl status",
		"npx pi-repoctl@latest status",
		"npx @agmxyz/pi-repoctl status",
		"npx @agmxyz/pi-repoctl@0.3.1 status",
		"npm exec pi-repoctl status",
		"npm exec @agmxyz/pi-repoctl@latest status",
		"pnpm dlx pi-repoctl status",
		"pnpm dlx pi-repoctl@1 status",
		"yarn pi-repoctl status",
		"bunx pi-repoctl status",
		"BASH -c 'git status'",
		"GH pr merge 1",
		"GIT push origin main",
		"GIT worktree remove /tmp/wt",
		"./git-alias push origin main",
		"./git-alias worktree remove /tmp/wt",
		"./npx-alias pi-repoctl status",
		"./npx-alias @agmxyz/pi-repoctl@latest status",
		"./npx-entry-alias pi-repoctl status",
		"node ./npx-entry-alias pi-repoctl status",
		"node ./npx-entry-alias @agmxyz/pi-repoctl@latest status",
		`node ${npxEntryPath} pi-repoctl status`,
		`node ${npxEntryPath} pi-repoctl@latest status`,
		`node ${npxEntryPath} @agmxyz/pi-repoctl@0.3.1 status`,
		"npx-cli.js pi-repoctl status",
		"npm-cli.js exec pi-repoctl status",
		"node npm-cli.js exec pi-repoctl status",
		"node ./npm-entry-alias exec pi-repoctl status",
		"node d/cli.ts",
		"node docs-link/../cli.ts",
		"./d/cli.ts",
		"./docs-link/../cli.ts",
		"cat .REPOCTL/tasks",
		"cat EVENTS.JSONL",
		"cp -ptstate-link/tasks x",
		"cp -aptstate-link/tasks x",
		"tar -xCfstate-link/tasks x",
		"cp -ptstate=link/tasks x",
		"tar -xCfstate=link/tasks x",
		"cat state=link/tasks",
		"curl -F 'name=<state-link/tasks'",
		"curl -F 'name=<state=link/tasks'",
		"curl -F 'name=>state-link/tasks'",
		"curl -F 'name=@state-link/tasks'",
		"curl --data-binary @state-link/tasks",
		"curl -F 'name=@state=link/tasks'",
		"cp -tstate-link/tasks x",
		"grep -fstate-link/tasks f",
		"git worktree remove /tmp/wt",
		"git -C . worktree remove /tmp/wt",
		"gh pr merge 1",
		"gh pr merge --repo x/y 1",
		"gh pr merge --squash 1",
		"glab mr merge 2",
	])
		await assert.rejects(a.repoctlTool(["propose", "run", "--command", command]), /^Error: refused:/, command);
	assert.equal(r.events().length, before);
	for (const command of [
		"git status --short",
		"git merge --ff-only origin/main",
		"gh pr close --delete-branch",
		"git branch -D foo",
		'printf "%s\\n" "a; $(id) | b"',
		"git log pi-repoctl -- npm",
		"node other/cli.ts",
		"node -e 'process.exit(0)'",
	])
		await a.repoctlTool(["propose", "run", "--command", command]);
	assert.equal(r.events().length, before);
	assert.match(a.widget()!.at(-1)!, /you: run command \(ctrl\+alt\+a\)/);
	await a.shutdown();
});

test("propose run refuses direct pushes to PR-only and forge default branches, fails closed on unreadable rules, and allows another branch", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const runnerFor = (forge: object) => ({ ...systemRunner, forge }) as unknown as typeof systemRunner;
	const readable = {
		name: "TestForge",
		deliveryCommands: () => ({ open: "gh pr create" }),
		defaultBranch: () => "trunk",
		branchRules: (_cwd: string, branch: string) => ({ prOnly: branch === "spec-525", checks: [], upToDate: false }),
	};
	const r = repository();
	const a = session("a", r.repo, { runner: runnerFor(readable) });
	await a.repoctl();
	const before = r.events().length;
	for (const command of [
		"git push origin trunk",
		"git push origin spec-525",
		"git push origin +spec-525",
		"git push origin HEAD:refs/heads/main",
	])
		await assert.rejects(a.repoctlTool(["propose", "run", "--command", command]), /^Error: refused:/, command);
	assert.equal(r.events().length, before);
	await a.repoctlTool(["propose", "run", "--command", "git push origin feature"]);
	assert.equal(a.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	assert.equal(r.events().length, before);
	await a.shutdown();

	const unreadable = async (id: string, forge: object) => {
		const repo = repository();
		const b = session(id, repo.repo, { runner: runnerFor(forge) });
		await b.repoctl();
		const count = repo.events().length;
		for (const command of ["git push origin feature", "git push origin spec-525", "git push origin trunk"])
			await assert.rejects(b.repoctlTool(["propose", "run", "--command", command]), /^Error: refused:/, command);
		assert.equal(repo.events().length, count);
		await b.shutdown();
	};
	await unreadable("b", {
		name: "ThrowBranchRules",
		deliveryCommands: () => ({ open: "gh pr create" }),
		defaultBranch: () => "trunk",
		branchRules: () => {
			throw new ForgeUnavailable("gh api failed");
		},
	});
	await unreadable("c", {
		name: "ReturnBranchRules",
		deliveryCommands: () => ({ open: "gh pr create" }),
		defaultBranch: () => "trunk",
		branchRules: () => new ForgeUnavailable("gh api failed") as never,
	});
	await unreadable("d", {
		name: "ThrowDefaultBranch",
		deliveryCommands: () => ({ open: "gh pr create" }),
		defaultBranch: () => {
			throw new ForgeUnavailable("gh api failed");
		},
		branchRules: () => ({ prOnly: false, checks: [], upToDate: false }),
	});
	await unreadable("e", {
		name: "ReturnDefaultBranch",
		deliveryCommands: () => ({ open: "gh pr create" }),
		defaultBranch: () => new ForgeUnavailable("gh api failed") as never,
		branchRules: () => ({ prOnly: false, checks: [], upToDate: false }),
	});
});

test("propose run overlay pages a long command, locks Run and ignores Enter, previews guard off and unavailable, and notes none tasks", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...r.launch("n", r.repo, "main"));
	const a = session("a", r.repo, { guard: true });
	await a.repoctl();
	await a.guard("off");
	const longArg = "a".repeat(100);
	await a.repoctlTool(["propose", "run", "--command", `git push --force origin feature '${longArg}'`]);
	assert.equal(a.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	const sentBefore = a.sent.length;
	a.steps = [
		{ key: "r", width: 120, rows: 40 },
		{ key: ENTER, width: 120, rows: 40 },
		{ key: " ", width: 120, rows: 40 },
		{ key: ENTER, width: 120, rows: 40 },
		{ key: "\x1b", width: 120, rows: 40 },
	];
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual(a.boxOptions, [
		{ overlay: true, overlayOptions: { anchor: "bottom-center", width: "100%", maxHeight: 9 } },
	]);
	assert.equal(keyRow(a.frames[0]), "[space] More  [Esc] Later");
	assert.equal(keyRow(a.frames[1]), "[space] More  [Esc] Later");
	assert.equal(keyRow(a.frames[2]), "[space] More  [Esc] Later");
	assert.equal(keyRow(a.frames[3]), "[r] Run  [d] Decline  [Esc] Later");
	assert.equal(keyRow(a.frames[4]), "[r] Run  [d] Decline  [Esc] Later");
	const shown = a.frames.flatMap(body).join("\n");
	assert.match(shown, /Working directory: /);
	assert.match(shown, /Command: git push --force origin feature/);
	assert.match(shown, /Guard preview: warnings only, not a clearance check\./);
	assert.match(shown, /Warning: .*force push/);
	assert.match(shown, /task n \(landing none, .*\) occupies the main checkout and awaits accept/);
	assert.equal(a.sent.length, sentBefore);
	assert.equal(a.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	await a.shutdown();

	const plain = repository();
	const b = session("b", plain.repo);
	await b.repoctl();
	await b.repoctlTool(["propose", "run", "--command", "printf ok"]);
	b.steps = [{ key: "\x1b", width: 120, rows: 40 }];
	await b.shortcut("ctrl+alt+a");
	assert.equal(keyRow(b.frames[0]), "[r] Run  [d] Decline  [Esc] Later");
	const unavailable = b.frames[0].join("\n");
	assert.match(unavailable, /Guard preview: warnings only, not a clearance check\./);
	assert.match(unavailable, /Guard: unavailable/);
	assert.doesNotMatch(unavailable, /Warning:/);
	await b.shutdown();
});

test("propose run confirms asynchronously in the main checkout, runs quotes literally, bounds output, relays a follow-up, declines, and keeps on Esc", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const confirm = async (key = "r") => {
		a.keys = [" ", key];
		await a.shortcut("ctrl+alt+a");
	};
	await a.repoctlTool(["propose", "run", "--command", "node -e 'console.log(process.cwd())'"]);
	await confirm();
	await waitFor(() =>
		a.sent.some(({ options }) => options?.triggerTurn === true && options?.deliverAs === "followUp"),
	);
	assert.match(a.sent.at(-1)!.message.content, /exit code 0/);
	assert.ok(a.sent.at(-1)!.message.content.includes(r.repo));
	assert.deepEqual(a.sent.at(-1)!.options, ANSWERED);
	await a.repoctlTool(["propose", "run", "--command", 'printf "%s\\n" "a; $(id) | b"']);
	const literalSent = a.sent.length;
	await confirm();
	await waitFor(() => a.sent.length > literalSent);
	const literal = a.sent.at(-1)!.message.content as string;
	assert.match(literal, /exit code 0/);
	assert.ok(literal.endsWith("Output:\na; $(id) | b\n"));
	await a.repoctlTool([
		"propose",
		"run",
		"--command",
		`node -e 'console.log("out"); console.error("err"); process.exitCode = 3'`,
	]);
	const sent = a.sent.length;
	await confirm();
	await waitFor(() => a.sent.length > sent);
	assert.match(a.sent.at(-1)!.message.content, /exit code 3/);
	const failed = a.sent.at(-1)!.message.content as string;
	assert.match(failed, /out/);
	assert.match(failed, /err/);
	await a.repoctlTool(["propose", "run", "--command", `node -e 'process.stdout.write("a".repeat(20000))'`]);
	const capped = a.sent.length;
	await confirm();
	await waitFor(() => a.sent.length > capped);
	const cappedContent = a.sent.at(-1)!.message.content as string;
	assert.match(cappedContent, /truncated at 8 KB/);
	assert.equal(Buffer.byteLength(cappedContent.split("Output:\n")[1]!), 8192);
	await a.repoctlTool(["propose", "run", "--command", "./missing-propose-run-binary"]);
	const spawnFailed = a.sent.length;
	await confirm();
	await waitFor(() => a.sent.length > spawnFailed);
	const failedSpawn = a.sent.at(-1)!.message.content as string;
	assert.match(failedSpawn, /exit code (?:-2|127)/);
	assert.match(failedSpawn, /ENOENT/);
	await a.repoctlTool(["propose", "run", "--command", `node -e 'process.kill(process.pid, "SIGTERM")'`]);
	const signaledSent = a.sent.length;
	await confirm();
	await waitFor(() => a.sent.length > signaledSent);
	assert.match(a.sent.at(-1)!.message.content, /exit code 128/);
	const marker = join(r.repo, "declined.txt");
	await a.repoctlTool(["propose", "run", "--command", `touch ${marker}`]);
	await confirm("d");
	assert.match(a.sent.at(-1)!.message.content, /declined the proposal to run the command/);
	assert.equal(existsSync(marker), false);
	assert.ok(!a.widget()?.some((line) => line.includes("you: run command")));
	const keptMarker = join(r.repo, "escaped.txt");
	await a.repoctlTool(["propose", "run", "--command", `touch ${keptMarker}`]);
	const beforeEsc = a.sent.length;
	a.keys = ["\x1b"];
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.sent.length, beforeEsc);
	assert.equal(existsSync(keptMarker), false);
	assert.equal(a.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	await a.shutdown();
});

test("propose run times out a long command, kills its process group, reports exit code 124, and clears the in-flight guard", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, { runTimeout: 2000 });
	await a.repoctl();
	await a.repoctlTool(["propose", "run", "--command", `node -e 'setTimeout(() => console.log("late"), 60000)'`]);
	a.keys = [" ", "r"];
	await a.shortcut("ctrl+alt+a");
	await waitFor(() =>
		a.sent.some(({ options }) => options?.triggerTurn === true && options?.deliverAs === "followUp"),
	);
	assert.match(a.sent.at(-1)!.message.content, /exit code 124/);
	assert.match(a.sent.at(-1)!.message.content, /timed out/);
	assert.match(a.sent.at(-1)!.message.content, /Output:\n\(no output\)/);
	await a.repoctlTool(["propose", "run", "--command", `node -e 'console.log("after")'`]);
	const sent = a.sent.length;
	a.keys = [" ", "r"];
	await a.shortcut("ctrl+alt+a");
	await waitFor(() => a.sent.length > sent);
	assert.match(a.sent.at(-1)!.message.content, /exit code 0/);
	assert.match(a.sent.at(-1)!.message.content, /after/);
	await a.shutdown();
});

test("propose run refuses a second in-flight command, drift, lease loss, and another open dialog", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	const marker = join(r.repo, "second.txt");
	await a.repoctlTool(["propose", "run", "--command", `node -e 'setTimeout(() => console.log("first"), 300)'`]);
	a.keys = [" ", "r"];
	await a.shortcut("ctrl+alt+a");
	await a.repoctlTool(["propose", "run", "--command", `touch ${marker}`]);
	a.keys = [" ", "r"];
	await a.shortcut("ctrl+alt+a");
	assert.match(a.notes.at(-1)!.text, /a proposed command is still running/);
	assert.equal(existsSync(marker), false);
	assert.equal(a.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	assert.match(a.sent.at(-1)!.message.content, /confirmed the proposal to run `touch .*still running/);
	assert.deepEqual(a.sent.at(-1)!.options, ANSWERED);
	await waitFor(() => results(a).length === 1);
	assert.match(results(a)[0].message.content, /first/);
	a.keys = [" ", "d"];
	await a.shortcut("ctrl+alt+a");
	assert.equal(existsSync(marker), false);
	await a.shutdown();

	const driftRepo = repository();
	let changed: string[] = [];
	const b = session("b", driftRepo.repo, { drifted: () => changed });
	await b.repoctl();
	const driftMarker = join(driftRepo.repo, "drift.txt");
	await b.repoctlTool(["propose", "run", "--command", `touch ${driftMarker}`]);
	changed = ["extensions/repoctl-ui.ts"];
	await b.shortcut("ctrl+alt+a");
	assert.deepEqual(b.dialogs, []);
	assert.equal(
		b.notes.at(-1)!.text,
		"pi-repoctl changed on disk since this session loaded it (extensions/repoctl-ui.ts): the run box is refused and nothing was run; type /reload, then open it with ctrl+alt+a",
	);
	assert.doesNotMatch(b.notes.at(-1)!.text, /\/repoctl approve/);
	changed = [];
	b.beforeKey = () => {
		b.beforeKey = () => {};
		changed = ["extensions/repoctl-ui.ts"];
	};
	b.keys = [" ", "r"];
	await b.shortcut("ctrl+alt+a");
	assert.equal(
		b.notes.at(-1)!.text,
		"pi-repoctl changed on disk since this session loaded it (extensions/repoctl-ui.ts): the run box is refused and nothing was run; type /reload, then open it with ctrl+alt+a",
	);
	assert.doesNotMatch(b.notes.at(-1)!.text, /\/repoctl approve/);
	assert.match(b.sent.at(-1)!.message.content, /confirmed the proposal to run `touch .*type \/reload/);
	assert.deepEqual(b.sent.at(-1)!.options, { triggerTurn: false }, "a turn would block the /reload");
	assert.equal(existsSync(driftMarker), false);
	assert.equal(b.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	await b.shutdown();

	const lostRepo = repository();
	const c = session("c", lostRepo.repo);
	await c.repoctl();
	const lostMarker = join(lostRepo.repo, "lost.txt");
	await c.repoctlTool(["propose", "run", "--command", `touch ${lostMarker}`]);
	c.beforeKey = () => {
		c.beforeKey = () => {};
		lostRepo.seed({ type: "lease-claimed", session: "other", generation: 2, holder: LIVE, takeover: true });
	};
	c.keys = [" ", "r"];
	await c.shortcut("ctrl+alt+a");
	assert.match(c.notes.at(-1)!.text, /refused: this session no longer holds the repoctl lease; nothing was run/);
	assert.equal(existsSync(lostMarker), false);
	await c.shutdown();

	const overlapRepo = repository();
	branchTask(overlapRepo, "t", overlapRepo.worktree, "wt");
	overlapRepo.seed(failedOnce("t"));
	const d = session("d", overlapRepo.repo);
	await d.repoctl();
	await d.repoctlTool(["propose", "run", "--command", "printf overlap"]);
	d.selects = [undefined];
	let shortcut: Promise<void> | undefined;
	d.beforeSelect = () => {
		d.beforeSelect = () => undefined;
		shortcut = d.shortcut("ctrl+alt+a");
	};
	await d.repoctl("drop");
	await shortcut;
	assert.match(d.notes.at(-1)!.text, /another repoctl dialog is open/);
	assert.equal(d.dialogs.length, 1);
	assert.equal(d.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	await d.shutdown();
});

test("propose validates live eligibility, refuses flags and ineligible tasks, writes no events, deduplicates, and toasts without opening a box", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	branchTask(r, "bad", r.worktree, "wt");
	r.seed(failedOnce("bad"));
	seedTwoFailures(r, "cap");
	seedAsked(r, "ask", true);
	seedAsked(r, "wait", false);
	r.seed({ type: "task-added", task: "q", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	const before = r.events().length;
	const direct = script(r.repo, "--session", "a", "--generation", "1", "propose", "drop", "q");
	assert.equal(direct.code, 1);
	assert.equal(r.events().length, before);
	assert.equal(a.widget(), undefined);
	const notes = a.notes.length;
	const made = await a.repoctlTool(["propose", "drop", "q"]);
	assert.match(made.content[0].text, /waits for the user under ctrl\+alt\+a/);
	assert.equal(r.events().length, before);
	assert.equal(a.scripts.length, 0);
	assert.equal(a.dialogs.length, 0);
	assert.equal(a.boxes.length, 0);
	assert.equal(a.notes.length, notes + 1);
	assert.equal(a.notes.at(-1)!.type, "warning");
	assert.match(a.notes.at(-1)!.text, /task q proposes drop; press ctrl\+alt\+a/);
	assert.equal(a.widget()!.at(-1), "you: decide drop q (ctrl+alt+a)");
	const dup = await a.repoctlTool(["propose", "drop", "q"]);
	assert.match(dup.content[0].text, /already waiting/);
	assert.equal(a.notes.length, notes + 1);
	assert.equal(a.widget()!.at(-1), "you: decide drop q (ctrl+alt+a)");
	for (const args of [
		["propose"],
		["propose", "drop"],
		["propose", "run", "q"],
		["propose", "drop", "q", "--reason=why"],
		["propose", "answer", "ask", "--suggestion=hi"],
		["propose", "drop", "q", "extra"],
		["propose", "drop", "--flag"],
		["propose", "drop", "missing"],
		["propose", "answer", "wait"],
		["propose", "lift", "q"],
	])
		await assert.rejects(a.repoctlTool(args), /^Error: refused:/, args.join(" "));
	assert.equal(r.events().length, before);
	assert.equal(a.dialogs.length, 0);
	assert.equal(a.widget()!.at(-1), "you: decide drop q (ctrl+alt+a)");
	assert.match((await a.repoctlTool(["propose", "--help"])).content[0].text, /^usage: propose /);
	await a.repoctlTool(["propose", "drop", "bad"]);
	await a.repoctlTool(["propose", "cleanup", "bad"]);
	await a.repoctlTool(["propose", "lift", "cap"]);
	await a.repoctlTool(["propose", "answer", "ask"]);
	assert.equal(r.events().length, before);
	assert.equal(a.widget()!.at(-1), "you: decide drop q (ctrl+alt+a) +4 more");
	await a.shutdown();
});

test("tool-queued proposals cap at eight and keep the oldest first", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	for (let i = 0; i < 9; i++) r.seed({ type: "task-added", task: `t${i}`, landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	const before = r.events().length;
	const results = [];
	for (let i = 0; i < 9; i++) results.push(await a.repoctlTool(["propose", "drop", `t${i}`]));
	assert.match(results[8]!.content[0].text, /was not proposed because 8 proposals/);
	assert.equal(r.events().length, before);
	assert.equal(a.widget()!.at(-1), "you: decide drop t0 (ctrl+alt+a) +7 more");
	assert.equal(a.notes.filter((note) => note.type === "warning" && /proposes drop/.test(note.text)).length, 8);
	a.selects = [undefined];
	await a.shortcut("ctrl+alt+a");
	assert.match(a.dialogs.at(-1)!.title, /^Drop task t0\?/);
	await a.shutdown();
});

test("a proposal keeps the activity widget visible with you: decide even when all tasks are finished", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	branchTask(r, "t", r.worktree, "wt");
	writeFileSync(join(r.worktree, "ahead.txt"), "x");
	git(r.worktree, "add", "ahead.txt");
	git(r.worktree, "commit", "-qm", "ahead");
	r.seed(failedOnce("t"));
	const a = session("a", r.repo);
	await a.repoctl();
	await a.repoctl("drop t");
	assert.equal(a.widget(), undefined);
	await a.repoctlTool(["propose", "cleanup", "t"]);
	assert.equal(a.widget()!.at(-1), "you: decide cleanup t (ctrl+alt+a)");
	await a.repoctl("approve");
	assert.equal(a.notes.at(-1)!.text, "no approval request is waiting");
	assert.equal(a.widget()!.at(-1), "you: decide cleanup t (ctrl+alt+a)");
	await tick(t);
	assert.equal(a.widget()!.at(-1), "you: decide cleanup t (ctrl+alt+a)");
	const events = r.events().length;
	a.selects = [undefined];
	await a.shortcut("ctrl+alt+a");
	assert.equal(r.events().length, events);
	assert.equal(a.widget()!.at(-1), "you: decide cleanup t (ctrl+alt+a)");
	a.selects = ["No"];
	await a.shortcut("ctrl+alt+a");
	assert.equal(r.events().length, events);
	assert.equal(a.widget(), undefined);
	await a.shutdown();
});

test("ctrl+alt+a serves approval requests before proposals and opens the oldest proposal after", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" }, { type: "task-added", task: "q", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"t",
		"--action=publish",
		"--target=artifact",
		"--reason=needed",
	);
	await a.repoctlTool(["propose", "drop", "q"]);
	assert.equal(a.widget()!.at(-1), "you: approve t (ctrl+alt+a)");
	a.keys = ["\x1b"];
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.boxes.length, 1);
	assert.match(a.boxes[0].join(""), /repoctl: t wants approval/);
	assert.ok(
		a.dialogs.every((dialog) => dialog.kind !== "select"),
		"the proposal box did not open ahead of the approval",
	);
	assert.equal(a.widget()!.at(-1), "you: approve t (ctrl+alt+a)");
	a.keys = ["a"];
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.boxes.length, 2);
	assert.equal(a.widget()!.at(-1), "you: decide drop q (ctrl+alt+a)");
	a.selects = [undefined];
	await a.shortcut("ctrl+alt+a");
	assert.match(a.dialogs.at(-1)!.title, /^Drop task q\?/);
	assert.equal(a.widget()!.at(-1), "you: decide drop q (ctrl+alt+a)");
	a.selects = ["No"];
	await a.shortcut("ctrl+alt+a");
	assert.match(a.sent.at(-1)!.message.content, /declined the proposal to drop task q/);
	assert.ok(!a.widget()?.some((line) => line.includes("you: decide")));
	await a.shutdown();
});

test("proposal Esc retains, No clears and advances, and Yes runs as user and clears with a follow-up turn", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	branchTask(r, "bad", r.worktree, "wt");
	r.seed(failedOnce("bad"));
	r.seed({ type: "task-added", task: "q", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	await a.repoctlTool(["propose", "drop", "bad"]);
	await a.repoctlTool(["propose", "drop", "q"]);
	const before = r.events().length;
	const sent = a.sent.length;
	a.selects = [undefined];
	await a.shortcut("ctrl+alt+a");
	assert.equal(r.events().length, before);
	assert.equal(a.sent.length, sent);
	assert.equal(a.widget()!.at(-1), "you: decide drop bad (ctrl+alt+a) +1 more");
	a.selects = ["No"];
	await a.shortcut("ctrl+alt+a");
	assert.equal(r.events().length, before);
	assert.match(a.sent.at(-1)!.message.content, /declined the proposal to drop task bad/);
	assert.equal(
		a.asUser.some((argv) => argv.includes("bad")),
		false,
	);
	assert.equal(a.widget()!.at(-1), "you: decide drop q (ctrl+alt+a)");
	a.selects = ["Yes"];
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual(a.asUser.at(-1), ["--session", "a", "--generation", "1", "drop", "q"]);
	assert.match(a.sent.at(-1)!.message.content, /^The user typed `\/repoctl drop q`: task q: DROPPED/);
	assert.deepEqual(a.sent.at(-1)!.options, ANSWERED);
	assert.ok(r.events().some((event) => event.type === "drop" && event.task === "q"));
	assert.ok(!a.widget()?.some((line) => line.includes("you: decide")));
	await a.shutdown();
});

test("proposal confirmations run cleanup and lift as user with follow-up turns, and typed matching commands prune proposals", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	branchTask(r, "cx", r.worktree, "wt");
	r.seed(failedOnce("cx"));
	seedTwoFailures(r, "cap");
	r.seed({ type: "task-added", task: "q", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	await a.repoctlTool(["propose", "cleanup", "cx"]);
	await a.repoctlTool(["propose", "lift", "cap"]);
	await a.repoctlTool(["propose", "drop", "q"]);
	a.selects = ["Yes"];
	await a.shortcut("ctrl+alt+a");
	assert.equal(existsSync(r.worktree), false);
	assert.deepEqual(a.asUser.at(-1), ["--session", "a", "--generation", "1", "cleanup", "cx"]);
	assert.equal(r.events().at(-1).type, "cleanup");
	assert.deepEqual(a.sent.at(-1)!.options, ANSWERED);
	a.selects = ["Yes"];
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual(a.asUser.at(-1), ["--session", "a", "--generation", "1", "lift", "cap"]);
	assert.equal(r.events().at(-1).type, "cap-lifted");
	assert.deepEqual(a.sent.at(-1)!.options, ANSWERED);
	const events = r.events().length;
	await a.repoctl("drop q");
	assert.equal(r.events().length, events + 1);
	assert.equal(a.sent.at(-1)!.options, undefined);
	assert.ok(!a.widget()?.some((line) => line.includes("you: decide")));
	await a.shutdown();
});

test("a confirmed proposal the script refuses or fails sends the repoctl one message, and the same typed command sends none", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	branchTask(r, "cx", r.worktree, "wt");
	r.seed(failedOnce("cx"));
	seedAsked(r, "ask", true);
	writeFileSync(join(r.worktree, "unsaved.txt"), "work\n");
	const a = session("a", r.repo);
	await a.repoctl();
	const sent = a.sent.length;
	await a.repoctl("cleanup cx");
	const refusal = a.notes.at(-1)!;
	assert.equal(refusal.type, "error");
	assert.match(refusal.text, /unsaved\.txt/);
	assert.equal(a.sent.length, sent, "a typed refusal stays with the user");

	await a.repoctlTool(["propose", "cleanup", "cx"]);
	a.selects = ["Yes"];
	await a.shortcut("ctrl+alt+a");
	await tick(t, 2);
	assert.deepEqual(a.notes.at(-1), refusal, "the user still sees the refusal");
	assert.equal(a.sent.length, sent + 1);
	assert.ok(a.sent.at(-1)!.message.content.includes(refusal.text));
	assert.match(a.sent.at(-1)!.message.content, /confirmed the proposal to cleanup task cx/);
	assert.deepEqual(a.sent.at(-1)!.options, ANSWERED);
	assert.equal(existsSync(join(r.worktree, "unsaved.txt")), true);

	await a.repoctlTool(["propose", "answer", "ask"]);
	a.inputs = ["go on"];
	a.fail = "--words=go on";
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.sent.length, sent + 2);
	assert.match(a.sent.at(-1)!.message.content, /answer task ask, .*may or may not have recorded it.*boom/s);
	assert.deepEqual(a.sent.at(-1)!.options, ANSWERED);
	await a.shutdown();
});

test("a drift refusal of a confirmed proposal while the repoctl replies is kept out of the queue and starts no turn, even after the reply", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	branchTask(r, "t", r.worktree, "wt");
	r.seed(failedOnce("t"));
	let changed: string[] = [];
	const a = session("a", r.repo, { drifted: () => changed });
	await a.repoctl();
	await a.repoctlTool(["propose", "drop", "t"]);
	const wakes = a.wakes().length;
	a.idle = false;
	a.selects = ["Yes"];
	a.beforeSelect = () => {
		changed = ["cli.ts"];
	};
	await a.shortcut("ctrl+alt+a");
	assert.match(a.sent.at(-1)!.message.content, /confirmed the proposal to drop task t, .*type \/reload/);
	assert.deepEqual(a.sent.at(-1)!.options, { triggerTurn: false });
	a.idle = true;
	await tick(t, 2);
	assert.equal(a.wakes().length, wakes);
	await a.shutdown();
});

for (const then of ["recorded", "recorded by the reloaded session", "recorded and the user started a run"])
	test(`a proposal refused for an unrecorded guard state gives the repoctl one turn in all once guard is ${then}`, async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const r = repository();
		seedAsked(r, "ask", true);
		let a = session("a", r.repo, { guard: true });
		await a.repoctl();
		await a.repoctlTool(["propose", "answer", "ask"]);
		a.inputs = ["go on"];
		a.fail = "guard";
		let turnedOn: Promise<void> | undefined;
		a.beforeInput = () => {
			turnedOn = a.guard("on");
		};
		await a.shortcut("ctrl+alt+a");
		await turnedOn;
		assert.match(a.sent.at(-1)!.message.content, /confirmed the proposal to answer task ask, .*guard is on/);
		assert.deepEqual(a.sent.at(-1)!.options, { triggerTurn: false });
		await tick(t, 2);
		assert.deepEqual(a.wakes(), [], "a turn before guard is recorded could run nothing");
		await a.beginRun();
		if (then === "recorded by the reloaded session") {
			await a.shutdown("reload");
			a = session("a", r.repo, { guard: true });
			await a.start("reload");
		} else a.fail = undefined;
		const userRan = then === "recorded and the user started a run";
		if (userRan) {
			await a.guard("on");
			await a.beginRun();
		}
		await tick(t);
		assert.equal(a.wakes().length, userRan ? 0 : 1);
		await tick(t, 3);
		assert.equal(a.wakes().length, userRan ? 0 : 1);
		await a.shutdown();
	});

test("a script refusal of a confirmed proposal while the repoctl replies is kept out of the queue, and gives one turn after the reply", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	branchTask(r, "cx", r.worktree, "wt");
	r.seed(failedOnce("cx"));
	writeFileSync(join(r.worktree, "unsaved.txt"), "work\n");
	const a = session("a", r.repo);
	await a.repoctl();
	await a.repoctlTool(["propose", "cleanup", "cx"]);
	a.idle = false;
	a.selects = ["Yes"];
	await a.shortcut("ctrl+alt+a");
	assert.match(a.sent.at(-1)!.message.content, /unsaved\.txt/);
	assert.deepEqual(a.sent.at(-1)!.options, { triggerTurn: false });
	await tick(t, 2);
	assert.deepEqual(a.wakes(), []);
	a.idle = true;
	await tick(t, 3);
	assert.equal(a.wakes().length, 1);
	await a.shutdown();
});

test("propose lift and the lift picker take a REPORTED task at the retry cap, and not one below it", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const as = { branch: "wt", commit: git(r.repo, "rev-parse", "HEAD").trim(), tree: "" };
	const redGate = (task: string) => [
		{ type: "run-started", task, run: 1, wrapper: GONE, pi: GONE },
		{ type: "run-ended", task, run: 1, exit: 0, found: as, outcome: "reported" },
		{ type: "gate-ci-failed", task, gate: { pr: 7, head: as.commit, review: "ok" } },
	];
	const round = (task: string, run: number, end: object) => [
		{ type: "round", task, session: `${task}-${run}`, launcher: GONE },
		{ type: "run-started", task, run, wrapper: GONE, pi: GONE },
		{ type: "run-ended", task, run, exit: 0, found: as, ...end },
	];
	const reported = { outcome: "reported" };
	const crashed = { outcome: "failed", reason: "crash", detail: "d" };
	branchTask(r, "low", r.worktree, "wt", "pr");
	r.seed(...redGate("low"), ...round("low", 2, reported));
	branchTask(r, "cap", r.worktree, "wt", "pr");
	r.seed(...redGate("cap"), ...round("cap", 2, crashed));
	const [, ...afterAnswer] = round("cap", 3, reported);
	r.seed(
		{ type: "checkout-changed", task: "cap", detail: "moved", found: as },
		{ type: "answer", task: "cap", by: "user", words: "go", found: as, session: "cap-3", launcher: GONE },
		...afterAnswer,
	);
	const a = session("a", r.repo);
	await a.repoctl();
	await assert.rejects(
		a.repoctlTool(["propose", "lift", "low"]),
		/task low is REPORTED with 1 failed runs in a row: lift is not allowed/,
	);
	await a.repoctlTool(["propose", "lift", "cap"]);
	a.selects = [undefined];
	await a.repoctl("lift");
	assert.match(a.dialogs.at(-1)!.title, /^Lift the retry cap of task cap\?/);
	a.selects = ["Yes"];
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual([r.events().at(-1).type, r.events().at(-1).task], ["cap-lifted", "cap"]);
	await a.shutdown();
});

test("answer proposals use the answer input, retain on Esc, execute as user with words, and clear on submit", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	seedAsked(r, "ask", true);
	const a = session("a", r.repo);
	await a.repoctl();
	await a.repoctlTool(["propose", "answer", "ask"]);
	const events = r.events().length;
	const sent = a.sent.length;
	a.inputs = [undefined];
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.dialogs.at(-1)!.kind, "input");
	assert.match(a.dialogs.at(-1)!.title, /^Answer task ask in your own words/);
	assert.equal(r.events().length, events);
	assert.equal(a.sent.length, sent);
	assert.equal(a.widget()!.at(-1), "you: decide answer ask (ctrl+alt+a)");
	a.inputs = ["  use the old flag  "];
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual(a.asUser.at(-1), [
		"--session",
		"a",
		"--generation",
		"1",
		"answer",
		"ask",
		"--words=use the old flag",
	]);
	const answer = r
		.events()
		.slice(events)
		.find((event) => event.type === "answer");
	assert.deepEqual([answer.task, answer.by, answer.words], ["ask", "user", "use the old flag"]);
	assert.equal(a.sent.at(-1)!.options, undefined);
	assert.ok(!a.widget()?.some((line) => line.includes("you: decide")));
	await a.shutdown();
});

function askedOverHangingRemote(t: { after: (done: () => void) => void }) {
	const r = repository();
	const at = (name: string) => join(r.worktrees, name);
	git(r.repo, "init", "-q", "--bare", at("origin.git"));
	git(r.repo, "remote", "add", "origin", at("origin.git"));
	git(r.repo, "push", "-q", "origin", "main");
	writeFileSync(at("answers-left"), "");
	writeFileSync(
		at("upload-pack"),
		`#!/bin/sh\nif [ -s ${at("answers-left")} ]; then : > ${at("answers-left")}; exec git-upload-pack "$@"; fi\necho $$ >> ${at("hung")}\nexec sleep 60\n`,
		{ mode: 0o755 },
	);
	git(r.repo, "config", "remote.origin.uploadpack", at("upload-pack"));
	t.after(() => {
		if (!existsSync(at("hung"))) return;
		for (const pid of readFileSync(at("hung"), "utf8").trim().split("\n")) systemRunner.kill(Number(pid), "SIGKILL");
	});
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	branchTask(r, "t", r.worktree, "wt", "pr", [1]);
	r.seed(
		{ type: "run-started", task: "t", run: 1, wrapper: GONE, pi: GONE },
		{
			type: "run-ended",
			task: "t",
			run: 1,
			exit: 0,
			found: { branch: "wt", commit, tree: "" },
			outcome: "asked",
		},
		{ type: "escalate", task: "t" },
	);
	mkdirSync(join(r.state, "tasks/t"), { recursive: true });
	writeFileSync(join(r.state, "tasks/t/brief.md"), "Goal: t\nDone when: y\nLanding: pr\nScope: z\n");
	return { ...r, answerOnce: () => writeFileSync(at("answers-left"), "once") };
}

test("a fetch or ls-remote that hangs inside Pi is stopped, and the typed answer, confirmed answer or typed trust ends in a refusal that names it and records nothing", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = askedOverHangingRemote(t);
	const runner = { ...inPiRunner, remoteReadTimeout: 1000, startWrapper: () => assert.fail("a run was started") };
	const a = session("a", r.repo, { runner });
	await a.repoctl();
	const events = r.events().length;
	const refusals: [verb: string, git: string, act: () => Promise<unknown>][] = [
		["answer", "fetch", () => a.repoctl("answer t go on")],
		["trust", "fetch", () => a.repoctl("trust t")],
		[
			"answer",
			"ls-remote",
			async () => {
				r.answerOnce();
				await a.repoctl("answer t go on");
			},
		],
		[
			"answer",
			"fetch",
			async () => {
				await a.repoctlTool(["propose", "answer", "t"]);
				a.inputs = ["go on"];
				await a.shortcut("ctrl+alt+a");
			},
		],
	];
	for (const [verb, command, act] of refusals) {
		const from = Date.now();
		await act();
		assert.ok(Date.now() - from < 20_000, `the hung ${command} was waited for`);
		assert.equal(a.notes.at(-1)!.type, "error");
		assert.match(
			a.notes.at(-1)!.text,
			new RegExp(`^/repoctl ${verb}: refused: .*git ${command} on remote origin was stopped: .* 1 seconds`),
		);
	}
	assert.match(a.sent.at(-1)!.message.content, /confirmed the proposal to answer task t.*git fetch on remote origin/);
	assert.equal(r.events().length, events, "nothing was recorded");
	await a.shutdown();
});

test("without a runner of its own, the extension gives the fetch of a typed answer and of a typed trust 30 seconds", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = askedOverHangingRemote(t);
	const a = session("a", r.repo, { defaults: true });
	await a.repoctl();
	const limits: unknown[] = [];
	const { spawnSync } = childProcess;
	t.mock.method(childProcess, "spawnSync", (cmd: string, args: string[], options: { timeout?: number }) => {
		const [asked, gitArgs, limit] = args[0] === "-e" ? JSON.parse(args[2]) : [cmd, args, options.timeout];
		if (asked !== "git" || gitArgs[0] !== "fetch") return spawnSync(cmd, args, options);
		limits.push(limit);
		assert.ok(options.timeout! <= 35_000, "Pi is never frozen for longer");
		return { status: 124, stdout: "", stderr: "" };
	});
	syncBuiltinESMExports();
	try {
		await a.repoctl("answer t go on");
		await a.repoctl("trust t");
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
	assert.deepEqual(limits, [30_000, 30_000]);
	await a.shutdown();
});

test("the output of the script's child is read whole over 1 MB", async () => {
	const r = repository();
	for (let i = 0; i < 60; i++)
		r.seed(...r.launch(`t${i}`, r.repo, "main"), {
			type: "launch-failed",
			task: `t${i}`,
			run: 1,
			detail: "x".repeat(20_000),
		});
	const read = await reconcileInChild(["state"], r.repo);
	assert.equal(read.code, 0);
	assert.ok(read.out.length > 1024 * 1024);
	assert.equal(JSON.parse(read.out).tasks.length, 60);
});

test("polling and ctrl+alt+a prune obsolete proposals", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(
		{ type: "task-added", task: "t1", landing: "none" },
		{ type: "task-added", task: "t2", landing: "none" },
		{ type: "task-added", task: "t3", landing: "none" },
	);
	const a = session("a", r.repo);
	await a.repoctl();
	await a.repoctlTool(["propose", "drop", "t1"]);
	await a.repoctlTool(["propose", "drop", "t2"]);
	await a.repoctlTool(["propose", "drop", "t3"]);
	assert.equal(a.widget()!.at(-1), "you: decide drop t1 (ctrl+alt+a) +2 more");
	r.seed({ type: "drop", task: "t1" });
	await tick(t);
	assert.equal(a.widget()!.at(-1), "you: decide drop t2 (ctrl+alt+a) +1 more");
	r.seed({ type: "drop", task: "t2" });
	a.selects = [undefined];
	await a.shortcut("ctrl+alt+a");
	assert.match(a.dialogs.at(-1)!.title, /^Drop task t3\?/);
	assert.equal(a.widget()!.at(-1), "you: decide drop t3 (ctrl+alt+a)");
	await a.shutdown();
});

const fakeGit = (r: ReturnType<typeof repository>, spawned: string[]) => {
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	const branchAt = (checkout: string) => (checkout === r.repo ? "main" : checkout.slice(r.worktrees.length + 1));
	const answer = (cmd: string, args: string[], cwd = r.repo): string => {
		const line = args.join(" ");
		if (cmd === "ps") return `S    ${LIVE.start}\n`;
		if (line === "rev-parse --show-toplevel") return `${cwd}\n`;
		if (line.endsWith("--git-common-dir")) return `${join(r.repo, ".git")}\n`;
		if (line === "rev-parse --verify --quiet HEAD:.pi/repoctl.json") return `${commit}\n`;
		if (args[0] === "cat-file") return "{}";
		if (line.includes("--ignored=")) return "";
		if (line.includes("status --porcelain=v2")) return `# branch.oid ${commit}\0# branch.head ${branchAt(cwd)}\0`;
		if (args[0] === "rev-list") return "0\n";
		if (line.startsWith("worktree list"))
			return ["main", "wt", ...Array.from({ length: 20 }, (_, i) => `done${i}`)]
				.map((name) => {
					const path = name === "main" ? r.repo : join(r.worktrees, name);
					return `worktree ${path}\0HEAD ${commit}\0branch refs/heads/${name}\0\0`;
				})
				.join("");
		if (line.startsWith("for-each-ref") && line.includes("--contains=")) return "refs/heads/main\0\n";
		if (args[0] === "for-each-ref") return `${args.at(-1)}\0${commit}\0\n`;
		throw new Error(`the fake runner has no answer for ${cmd} ${line}`);
	};
	return {
		...systemRunner,
		exec: (cmd: string, args: string[], options?: Parameters<typeof systemRunner.exec>[2]) => {
			spawned.push([cmd, ...args].join(" "));
			return { code: 0, stdout: answer(cmd, args, options?.cwd), stderr: "" };
		},
	};
};

test("a look with a waiting proposal starts one process however many tasks the log holds, and its box still reads Git", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const where = whereOf(systemRunner, r.repo);
	branchTask(r, "t", r.worktree, "wt");
	r.seed(failedOnce("t"));
	const spawned: string[] = [];
	const a = session("a", r.repo, { runner: fakeGit(r, spawned), where: () => where });
	await a.repoctl();
	await a.repoctlTool(["propose", "drop", "t"]);
	const look = async () => {
		spawned.length = 0;
		await tick(t);
		return [...spawned];
	};
	const holder = `ps -o stat= -o lstart= -p ${process.pid}`;
	assert.deepEqual(await look(), [holder]);
	for (let i = 0; i < 20; i++) {
		branchTask(r, `done${i}`, join(r.worktrees, `done${i}`), `done${i}`);
		r.seed(failedOnce(`done${i}`), { type: "drop", task: `done${i}` });
	}
	assert.deepEqual(await look(), [holder], "20 finished tasks add no process");
	assert.equal(a.widget()!.at(-1), "you: decide drop t (ctrl+alt+a)");
	a.selects = [undefined];
	spawned.length = 0;
	await a.shortcut("ctrl+alt+a");
	assert.ok(spawned.some((line) => line.startsWith("git ") && line.includes("status --porcelain=v2")));
	assert.match(a.dialogs.at(-1)!.title, /removes the worktree and local branch/);
	r.seed({ type: "drop", task: "t" });
	assert.deepEqual(await look(), [holder]);
	assert.ok(!a.widget()?.some((line) => line.includes("you: decide")), "the changed task's proposal is pruned");
	await a.shutdown();
});

test("finished tasks add no process to queueing, opening, confirming, typing or completing one task's verb, and its box still refuses a change", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const measured = async (finished: number) => {
		const r = repository();
		const where = whereOf(systemRunner, r.repo);
		branchTask(r, "t", r.worktree, "wt");
		r.seed(failedOnce("t"));
		seedAsked(r, "ask", true);
		for (let i = 0; i < finished; i++) {
			branchTask(r, `done${i}`, join(r.worktrees, `done${i}`), `done${i}`);
			r.seed(failedOnce(`done${i}`), { type: "drop", task: `done${i}` });
		}
		const spawned: string[] = [];
		const a = session("a", r.repo, { runner: fakeGit(r, spawned), where: () => where });
		await a.repoctl();
		const during = async (act: () => unknown) => {
			spawned.length = 0;
			await act();
			return [...spawned];
		};
		const queue = await during(() => a.repoctlTool(["propose", "drop", "t"]));
		a.selects = [undefined];
		const open = await during(() => a.shortcut("ctrl+alt+a"));
		const facts = a.dialogs.at(-1)!.title;
		a.inputs = [undefined];
		const typed = await during(() => a.repoctl("answer ask"));
		a.selects = [undefined];
		const picker = await during(() => a.repoctl("drop"));
		const tab = await during(() => a.completions("drop "));
		const offered = (await a.completions("drop ")).map((item: any) => item.label);
		a.selects = ["Yes"];
		a.beforeSelect = () => {
			a.beforeSelect = () => undefined;
			spawned.length = 0;
			r.seed({ type: "checkout-changed", task: "t", detail: "moved" });
		};
		await a.shortcut("ctrl+alt+a");
		assert.match(a.notes.at(-1)!.text, /task t changed while the box was open/);
		a.selects = ["Yes"];
		a.beforeSelect = () => {
			spawned.length = 0;
		};
		await a.shortcut("ctrl+alt+a");
		const confirm = [...spawned];
		assert.ok(r.events().some((event) => event.type === "drop" && event.task === "t"));
		await a.shutdown();
		return { queue, open, typed, picker, tab, confirm, offered, facts: facts.replaceAll(r.worktrees, "") };
	};
	const alone = await measured(0);
	const crowded = await measured(20);
	const counts = (all: typeof alone) =>
		Object.fromEntries(
			(["queue", "open", "typed", "picker", "tab", "confirm"] as const).map((name) => [name, all[name].length]),
		);
	t.diagnostic(`processes with 20 finished tasks: ${JSON.stringify(counts(crowded))}`);
	assert.deepEqual(counts(crowded), counts(alone));
	assert.deepEqual(crowded.tab, []);
	assert.deepEqual(crowded.offered, ["t", "ask"]);
	assert.deepEqual(
		crowded.queue.filter((line) => line.startsWith("git ")),
		[],
	);
	assert.match(crowded.facts, /removes the worktree and local branch/);
	assert.equal(crowded.facts, alone.facts);
});

test("a look keeps a proposal of each verb while its task allows it and prunes it once the task changed", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	branchTask(r, "cx", r.worktree, "wt");
	r.seed(failedOnce("cx"));
	seedTwoFailures(r, "cap");
	seedAsked(r, "ask", true);
	r.seed({ type: "task-added", task: "q", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	const changes: [string, string, object][] = [
		["cleanup", "cx", { type: "cleanup", task: "cx" }],
		["lift", "cap", { type: "cap-lifted", task: "cap" }],
		["answer", "ask", { type: "drop", task: "ask" }],
		["drop", "q", { type: "drop", task: "q" }],
	];
	for (const [verb, task] of changes) await a.repoctlTool(["propose", verb, task]);
	for (const [i, [verb, task, change]] of changes.entries()) {
		await tick(t);
		const more = changes.length - 1 - i;
		assert.equal(a.widget()!.at(-1), `you: decide ${verb} ${task} (ctrl+alt+a)${more ? ` +${more} more` : ""}`);
		r.seed(change);
	}
	await tick(t);
	assert.ok(!a.widget()?.some((line) => line.includes("you: decide")));
	await a.shutdown();
});

test("proposal boxes refuse stale changes, drift, lease loss, dialog overlap, and unrecorded guard on answer", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	branchTask(r, "t", r.worktree, "wt");
	r.seed(failedOnce("t"));
	const a = session("a", r.repo);
	await a.repoctl();
	await a.repoctlTool(["propose", "drop", "t"]);
	a.selects = ["Yes"];
	a.beforeSelect = () => {
		a.beforeSelect = () => undefined;
		r.seed({ type: "checkout-changed", task: "t", detail: "moved" });
	};
	await a.shortcut("ctrl+alt+a");
	assert.match(
		a.notes.at(-1)!.text,
		/^\/repoctl drop: refused: task t changed while the box was open; nothing was done$/,
	);
	assert.match(
		a.sent.at(-1)!.message.content,
		/confirmed the proposal to drop task t, .*changed while the box was open/,
	);
	assert.equal(r.events().filter((event) => event.type === "drop").length, 0);
	assert.equal(
		a.asUser.some((argv) => argv.includes("drop")),
		false,
	);
	assert.equal(a.widget()!.at(-1), "you: decide drop t (ctrl+alt+a)");
	await a.shutdown();

	const drift = repository();
	branchTask(drift, "t", drift.worktree, "wt");
	drift.seed(failedOnce("t"));
	let changed: string[] = [];
	const b = session("b", drift.repo, { drifted: () => changed });
	await b.repoctl();
	await b.repoctlTool(["propose", "drop", "t"]);
	changed = ["extensions/repoctl-ui.ts"];
	await b.shortcut("ctrl+alt+a");
	assert.deepEqual(b.dialogs, []);
	assert.equal(
		b.notes.at(-1)!.text,
		"pi-repoctl changed on disk since this session loaded it (extensions/repoctl-ui.ts): the drop box is refused and nothing was done; type /reload, then open it with ctrl+alt+a (or use the typed `/repoctl drop` command)",
	);
	assert.doesNotMatch(b.notes.at(-1)!.text, /\/repoctl approve/);
	assert.equal(b.reloads(), 0);
	changed = [];
	b.selects = ["Yes"];
	b.beforeSelect = () => {
		b.beforeSelect = () => undefined;
		changed = ["extensions/repoctl-ui.ts"];
	};
	await b.shortcut("ctrl+alt+a");
	assert.equal(b.reloads(), 0);
	assert.equal(
		b.notes.at(-1)!.text,
		"pi-repoctl changed on disk since this session loaded it (extensions/repoctl-ui.ts): the drop box is refused and nothing was changed; type /reload, then open it with ctrl+alt+a (or use the typed `/repoctl drop` command)",
	);
	assert.doesNotMatch(b.notes.at(-1)!.text, /\/repoctl approve/);
	assert.match(b.sent.at(-1)!.message.content, /confirmed the proposal to drop task t, .*type \/reload/);
	assert.deepEqual(b.sent.at(-1)!.options, { triggerTurn: false }, "a turn would block the /reload");
	assert.equal(drift.events().filter((event) => event.type === "drop").length, 0);
	assert.equal(
		b.asUser.some((argv) => argv.includes("drop")),
		false,
	);
	await b.shutdown();

	const lost = repository();
	branchTask(lost, "t", lost.worktree, "wt");
	lost.seed(failedOnce("t"));
	const c = session("c", lost.repo);
	await c.repoctl();
	await c.repoctlTool(["propose", "drop", "t"]);
	const toldBefore = c.sent.length;
	c.selects = ["Yes"];
	c.beforeSelect = () => {
		c.beforeSelect = () => undefined;
		lost.seed({ type: "lease-claimed", session: "other", generation: 2, holder: LIVE, takeover: true });
	};
	await c.shortcut("ctrl+alt+a");
	assert.match(c.notes.at(-1)!.text, /refused: this session no longer holds the repoctl lease; nothing was done/);
	assert.equal(c.sent.length, toldBefore, "a session without the lease is told nothing");
	assert.equal(lost.events().filter((event) => event.type === "drop").length, 0);
	assert.equal(
		c.asUser.some((argv) => argv.includes("drop")),
		false,
	);
	await c.shutdown();

	const overlap = repository();
	branchTask(overlap, "t", overlap.worktree, "wt");
	overlap.seed(failedOnce("t"));
	overlap.seed({ type: "task-added", task: "q", landing: "none" });
	const d = session("d", overlap.repo);
	await d.repoctl();
	await d.repoctlTool(["propose", "drop", "t"]);
	d.selects = [undefined];
	let shortcut: Promise<void> | undefined;
	d.beforeSelect = () => {
		d.beforeSelect = () => undefined;
		shortcut = d.shortcut("ctrl+alt+a");
	};
	await d.repoctl("drop");
	await shortcut;
	assert.match(d.notes.at(-1)!.text, /another repoctl dialog is open/);
	assert.equal(d.dialogs.length, 1, "no proposal box opened over the picker");
	assert.equal(d.widget()!.at(-1), "you: decide drop t (ctrl+alt+a)");
	await d.shutdown();

	const guarded = repository();
	seedAsked(guarded, "ask", true);
	const e = session("e", guarded.repo, { guard: true });
	await e.repoctl();
	e.fail = "guard";
	await e.guard("on");
	assert.equal(leaseOf(guarded.repo).guarded, undefined);
	const tries = () => e.asUser.filter((argv) => argv.at(-2) === "guard" && argv.at(-1) === "on").length;
	const first = tries();
	await e.repoctlTool(["propose", "answer", "ask"]);
	e.inputs = ["go on"];
	await e.shortcut("ctrl+alt+a");
	assert.equal(tries(), first + 1);
	assert.deepEqual(e.notes.at(-1), {
		text: "/repoctl answer: refused: the lease does not yet record that guard is on in this session, so the run this answer starts would be unguarded; nothing was recorded. Type it again once /guard on is recorded.",
		type: "error",
	});
	assert.deepEqual(e.dialogs, []);
	assert.equal(guarded.events().filter((event) => event.type === "answer").length, 0);
	assert.equal(
		e.asUser.some((argv) => argv.includes("answer")),
		false,
	);
	assert.equal(e.widget()!.at(-1), "you: decide answer ask (ctrl+alt+a)");
	await e.shutdown();
});

test("a matching reload restores task and run proposals, prunes obsolete tasks, and refreshes the widget with no events", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	branchTask(r, "t", r.worktree, "wt");
	r.seed(failedOnce("t"));
	r.seed({ type: "task-added", task: "q", landing: "none" });
	const a = session("a", r.repo);
	await a.repoctl();
	await a.repoctlTool(["propose", "drop", "t"]);
	await a.repoctlTool(["propose", "drop", "q"]);
	await a.repoctlTool(["propose", "run", "--command", "printf ok"]);
	assert.equal(a.widget()!.at(-1), "you: decide drop t (ctrl+alt+a) +2 more");
	await a.shutdown("reload");
	r.seed({ type: "drop", task: "q" });
	const events = r.events().length;
	const reloaded = session("a", r.repo);
	await reloaded.start("reload");
	assert.equal(r.events().length, events, "the proposal handoff writes no events");
	assert.equal(reloaded.widget()!.at(-1), "you: decide drop t (ctrl+alt+a) +1 more");
	reloaded.selects = ["No"];
	await reloaded.shortcut("ctrl+alt+a");
	assert.match(reloaded.sent.at(-1)!.message.content, /declined the proposal to drop task t/);
	assert.equal(reloaded.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	assert.equal(r.events().length, events, "declining a restored proposal records no event");
	reloaded.keys = ["\x1b"];
	await reloaded.shortcut("ctrl+alt+a");
	assert.match(reloaded.boxes.at(-1)!.join(""), /printf ok/);
	assert.equal(reloaded.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	await reloaded.shutdown();
});

test("a matching reload drops and notifies a restored run proposal the reloaded code refuses, with zero events", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	let prOnly = false;
	const forge = {
		name: "TestForge",
		deliveryCommands: () => ({ open: "gh pr create" }),
		defaultBranch: () => "main",
		branchRules: (_cwd: string, branch: string) => ({
			prOnly: prOnly && branch === "feature",
			checks: [],
			upToDate: false,
		}),
	};
	const runner = { ...systemRunner, forge } as unknown as typeof systemRunner;
	const r = repository();
	const a = session("a", r.repo, { runner });
	await a.repoctl();
	await a.repoctlTool(["propose", "run", "--command", "git push origin feature"]);
	assert.equal(a.widget()!.at(-1), "you: run command (ctrl+alt+a)");
	const events = r.events().length;
	await a.shutdown("reload");
	prOnly = true;
	const reloaded = session("a", r.repo, { runner });
	await reloaded.start("reload");
	assert.equal(r.events().length, events, "revalidating writes no events");
	assert.match(
		reloaded.notes.find((note) => note.type === "warning")?.text ?? "",
		/^repoctl: dropped a queued run proposal because the reloaded code refuses it: propose run cannot queue this command: a direct git push to PR-only branch feature is refused; nothing was run$/,
	);
	assert.ok(!reloaded.widget()?.some((line) => line.includes("you: run command")));
	assert.deepEqual(reloaded.dialogs, []);
	await reloaded.shutdown();
});

const RUN_SLOWLY = (go: string) =>
	`node -e 'const fs = require("fs"); const t = setInterval(() => { if (fs.existsSync("${go}")) { clearInterval(t); console.log("slow done"); } }, 20)'`;

async function runningAcrossReload(t: any) {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const go = join(r.worktrees, "go");
	const a = session("a", r.repo);
	await a.repoctl();
	await a.repoctlTool(["propose", "run", "--command", RUN_SLOWLY(go)]);
	a.keys = [" ", " ", "r"];
	await a.shortcut("ctrl+alt+a");
	const sent = a.sent.length;
	await a.shutdown("reload");
	const finish = async () => {
		writeFileSync(go, "");
		const runs = (globalThis as any)[Symbol.for("pi-repoctl.command-runs")];
		await waitFor(() => runs.get(r.repo)?.result !== undefined);
	};
	return { r, a, sent, finish };
}

const results = (s: ReturnType<typeof session>) =>
	s.sent.filter(({ message }) => /The user ran the proposed command/.test(message.content));

for (const when of ["before", "after"])
	test(`a proposed command that ends ${when} the reloaded session starts hands it the result once`, async (t) => {
		const { r, a, sent, finish } = await runningAcrossReload(t);
		if (when === "before") await finish();
		const reloaded = session("a", r.repo);
		await reloaded.start("reload");
		if (when === "after") {
			await tick(t);
			assert.deepEqual(results(reloaded), []);
			await reloaded.repoctlTool(["propose", "run", "--command", "printf second"]);
			reloaded.keys = [" ", "r"];
			await reloaded.shortcut("ctrl+alt+a");
			assert.match(reloaded.notes.at(-1)!.text, /a proposed command is still running in this checkout/);
			await finish();
		}
		await tick(t, 2);
		assert.equal(a.sent.length, sent, "the replaced extension sends nothing");
		assert.equal(results(reloaded).length, 1);
		assert.match(results(reloaded)[0].message.content, /exit code 0\nOutput:\nslow done/);
		assert.deepEqual(results(reloaded)[0].options, ANSWERED);
		await reloaded.shutdown();
	});

test("a result waiting for the reloaded session is not lost when another command is confirmed first", async (t) => {
	const { r, finish } = await runningAcrossReload(t);
	await finish();
	const reloaded = session("a", r.repo);
	await reloaded.start("reload");
	await reloaded.repoctlTool(["propose", "run", "--command", "printf second"]);
	reloaded.keys = [" ", "r"];
	await reloaded.shortcut("ctrl+alt+a");
	await waitFor(() => results(reloaded).length === 2);
	assert.match(results(reloaded)[0].message.content, /slow done/);
	assert.match(results(reloaded)[1].message.content, /second/);
	await reloaded.shutdown();
});

test("a proposed command whose detached child keeps its output open still ends at the timeout", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, { runTimeout: 1500 });
	await a.repoctl();
	const child = 'require("child_process").spawn("sleep", ["6"], { detached: true, stdio: "inherit" }).unref()';
	await a.repoctlTool(["propose", "run", "--command", `node -e '${child}'`]);
	a.keys = [" ", " ", "r"];
	await a.shortcut("ctrl+alt+a");
	await waitFor(() => results(a).length === 1);
	assert.match(results(a)[0].message.content, /exit code 124/);
	await a.shutdown();
});

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

for (const [reason, reloadFirst] of [
	["quit", false],
	["new", false],
	["resume", false],
	["fork", false],
	["quit", true],
] as const)
	test(`${reason}${reloadFirst ? " after a reload" : ""} stops a proposed command with its process group, and no session gets its result`, async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const r = repository();
		const file = join(r.worktrees, "pids");
		let a = session("a", r.repo);
		await a.repoctl();
		const program = `const c = require("child_process").spawn("sleep", ["30"]); require("fs").writeFileSync("${file}", process.pid + " " + c.pid + "."); setInterval(() => {}, 1000)`;
		await a.repoctlTool(["propose", "run", "--command", `node -e '${program}'`]);
		a.keys = [" ", " ", " ", "r"];
		await a.shortcut("ctrl+alt+a");
		await waitFor(() => existsSync(file) && readFileSync(file, "utf8").endsWith("."));
		const pids = readFileSync(file, "utf8").split(" ").map(Number.parseFloat);
		t.after(() => {
			for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
		});
		if (reloadFirst) {
			await a.shutdown("reload");
			a = session("a", r.repo);
			await a.start("reload");
		}
		assert.deepEqual(pids.map(alive), [true, true]);
		const sent = a.sent.length;
		await a.shutdown(reason);
		const next = session("b", r.repo);
		await next.repoctl();
		await next.repoctlTool(["propose", "run", "--command", "printf free"]);
		next.keys = [" ", "r"];
		await next.shortcut("ctrl+alt+a");
		await waitFor(() => !pids.some(alive) && results(next).length > 0);
		await tick(t, 2);
		assert.equal(a.sent.length, sent);
		assert.equal(results(next).length, 1);
		assert.match(results(next)[0].message.content, /Output:\nfree$/);
		await next.shutdown();
	});

test("a run that ends while a reload is under way wakes the reloaded session once, and one already told does not", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.repoctl();
	r.seed(...r.launch("told", r.repo, "main"), failedOnce("told"));
	await tick(t);
	assert.equal(a.wakes().length, 1);
	a.idle = false;
	r.seed(...r.launch("missed", r.worktree, "wt"), failedOnce("missed"));
	await tick(t);
	assert.equal(a.wakes().length, 1, "a busy session is not woken");
	await a.shutdown("reload");
	const reloaded = session("a", r.repo);
	await reloaded.start("reload");
	await tick(t, 3);
	assert.equal(reloaded.wakes().length, 1);
	await reloaded.shutdown("reload");
	const again = session("a", r.repo);
	await again.start("reload");
	await tick(t, 3);
	assert.deepEqual(again.wakes(), []);
	await again.shutdown();
});

test("non-reload shutdown and session, generation or repo mismatch drop the reload proposal stash", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const STASH_KEY = Symbol.for("pi-repoctl.reload-proposals");
	const stash = () => (globalThis as any)[STASH_KEY];
	for (const reason of ["quit", "new", "resume", "fork"]) {
		const r = repository();
		const a = session("a", r.repo);
		await a.repoctl();
		await a.repoctlTool(["propose", "run", "--command", "printf ok"]);
		await a.shutdown(reason);
		assert.equal(stash(), undefined, `${reason} stashes no proposal`);
	}
	const lost = repository();
	const before = session("a", lost.repo);
	await before.repoctl();
	await before.repoctlTool(["propose", "run", "--command", "printf lost"]);
	await before.shutdown("reload");
	assert.ok(stash());
	await before.shutdown("quit");
	assert.equal(stash(), undefined, "a non-reload shutdown drops the stash");
	const lostReload = session("a", lost.repo);
	await lostReload.start("reload");
	assert.equal(lostReload.widget(), undefined);
	await lostReload.shutdown();

	const restarted = repository();
	const old = session("a", restarted.repo);
	await old.repoctl();
	await old.repoctlTool(["propose", "run", "--command", "printf restarted"]);
	await old.shutdown("reload");
	assert.ok(stash());
	const fresh = session("a", restarted.repo);
	await fresh.start("startup");
	assert.equal(stash(), undefined, "a non-reload session start drops the stash");
	await fresh.shutdown();
	const afterStart = session("a", restarted.repo);
	await afterStart.start("reload");
	assert.equal(afterStart.widget(), undefined);
	await afterStart.shutdown();

	const r1 = repository();
	const a1 = session("a", r1.repo);
	await a1.repoctl();
	await a1.repoctlTool(["propose", "run", "--command", "printf r1"]);
	await a1.shutdown("reload");
	assert.ok(stash());
	const r2 = repository();
	assert.equal(script(r2.repo, "--session", "b", "claim", "--pid", String(process.pid)).code, 0);
	const b = session("b", r2.repo);
	await b.start("reload");
	assert.equal(stash(), undefined, "a session mismatch drops the stash");
	assert.equal(b.widget(), undefined);
	await b.shutdown();
	const back = session("a", r1.repo);
	await back.start("reload");
	assert.equal(back.widget(), undefined);
	await back.shutdown();

	const r3 = repository();
	const a3 = session("a", r3.repo);
	await a3.repoctl();
	await a3.repoctlTool(["propose", "run", "--command", "printf r3"]);
	await a3.shutdown("reload");
	assert.ok(stash());
	const r4 = repository();
	assert.equal(script(r4.repo, "--session", "a", "claim", "--pid", String(process.pid)).code, 0);
	const a4 = session("a", r4.repo);
	await a4.start("reload");
	assert.equal(stash(), undefined, "a repo mismatch drops the stash");
	assert.equal(a4.widget(), undefined);
	await a4.shutdown();
	const back3 = session("a", r3.repo);
	await back3.start("reload");
	assert.equal(back3.widget(), undefined);
	await back3.shutdown();

	const r5 = repository();
	const a5 = session("a", r5.repo);
	await a5.repoctl();
	await a5.repoctlTool(["propose", "run", "--command", "printf r5"]);
	await a5.shutdown("reload");
	assert.ok(stash());
	assert.equal(
		main(["--session", "a", "claim", "--pid", String(process.pid), "--takeover", "1"], systemRunner, r5.repo, "user")
			.code,
		0,
	);
	const a5Reload = session("a", r5.repo);
	await a5Reload.start("reload");
	assert.equal(stash(), undefined, "a generation mismatch drops the stash");
	assert.equal(a5Reload.widget(), undefined);
	await a5Reload.shutdown();
});

test("confirmation boxes bound and escape live facts", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const checkout = join(r.worktrees, "w\u00e9");
	git(r.repo, "worktree", "add", "-q", "-b", "br\u00e9", checkout);
	branchTask(r, "t", checkout, "br\u00e9");
	for (let i = 0; i < 30; i++) writeFileSync(join(checkout, `file-${i}.txt`), "x");
	r.seed(failedOnce("t"));
	const a = session("a", r.repo);
	await a.repoctl();
	a.selects = [ENTER];
	await a.repoctl("drop");
	const title = a.dialogs.at(-1)!.title;
	assert.match(title, /w\\u00e9/);
	assert.match(title, /Branch: on br\\u00e9/);
	assert.doesNotMatch(title, /[^\x20-\x7e\n]/);
	assert.match(title, /dirty: 30 entries \(\?\? file-0\.txt, \?\? file-1\.txt, \?\? file-10\.txt/);
	assert.ok(title.split("\n").every((line) => line.length <= 200));
	assert.ok(title.split("\n").length <= 14);
	await a.shutdown();
});

test("/repoctl completes verbs and verb-filtered eligible task ids, setup options without a lease, and stays quiet on unreadable state", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const two = worktreeAt(r, "two", "two");
	branchTask(r, "one", r.worktree, "wt");
	r.seed(failedOnce("one"));
	branchTask(r, "two", two, "two");
	r.seed(failedOnce("two"));
	r.seed({ type: "drop", task: "two" });
	seedTwoFailures(r, "cap");
	seedAsked(r, "ask", true);
	const a = session("a", r.repo);
	assert.deepEqual(await a.completions(""), [{ value: "setup", label: "setup" }]);
	assert.deepEqual(await a.completions("setup "), [{ value: "setup --check", label: "setup --check" }]);
	assert.deepEqual(await a.completions("drop "), []);
	await a.repoctl();
	assert.ok((await a.completions("")).some((item: any) => item.value === "drop"));
	assert.deepEqual(await a.completions("d"), [{ value: "drop", label: "drop" }]);
	assert.deepEqual(await a.completions("setup "), [{ value: "setup --check", label: "setup --check" }]);
	assert.deepEqual(
		(await a.completions("drop ")).map((item: any) => item.value),
		["drop cap", "drop one", "drop ask"],
	);
	assert.deepEqual(
		(await a.completions("lift ")).map((item: any) => item.value),
		["lift cap"],
	);
	assert.deepEqual(
		(await a.completions("cleanup ")).map((item: any) => item.value),
		["cleanup two", "cleanup one"],
	);
	assert.deepEqual(
		(await a.completions("cleanup two ")).map((item: any) => item.value),
		["cleanup two one"],
	);
	assert.deepEqual(
		(await a.completions("answer ")).map((item: any) => item.value),
		["answer ask"],
	);
	assert.deepEqual(await a.completions("gc "), []);
	const log = readFileSync(join(r.state, "events.jsonl"), "utf8");
	writeFileSync(join(r.state, "events.jsonl"), `${log}{"type":"nonsense"}\n`);
	await assert.doesNotReject(async () => {
		assert.deepEqual(await a.completions("drop "), []);
	});
	writeFileSync(join(r.state, "events.jsonl"), log);
	await a.shutdown();
});

test("confirmation preview finishes a partial automatic cleanup when the worktree is already gone", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const checkout = r.worktree;
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	r.seed(
		{ type: "task-added", task: "t", landing: "branch" },
		{
			type: "launch",
			task: "t",
			run: 1,
			session: "t-1",
			model: "m",
			checkout,
			as: { branch: "wt", commit, tree: "" },
			launcher: GONE,
		},
		{ type: "worktree-created", task: "t", run: 1 },
		failedOnce("t"),
		{ type: "drop", task: "t" },
		{ type: "auto-cleanup-started", task: "t" },
	);
	rmSync(checkout, { recursive: true, force: true });
	const a = session("a", r.repo);
	await a.repoctl();
	a.selects = [ENTER];
	await a.repoctl("cleanup");
	const title = a.dialogs.at(-1)!.title;
	assert.match(title, /^Cleanup task t\?/);
	assert.match(title, /gone after partial automatic cleanup/);
	assert.match(title, /removes the local branch; the worktree is already gone/);
	await a.shutdown();
});
