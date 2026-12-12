import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "chief-extension-test-")));
process.env.HOME = ROOT;
process.env.TMPDIR = ROOT;
process.env.PI_CODING_AGENT_DIR = join(ROOT, "agent");
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }));
for (const name of ["ME_PI_UNATTENDED", "ME_PI_RUN", "ME_PI_GUARD"]) delete process.env[name];

const { createChief, reconcileInChild } = await import("../packages/pi-chief/extensions/chief.ts");
const { activityRow, approvalOverlay, borderLabel, labelBorder } = await import(
	"../packages/pi-chief/extensions/chief-ui.ts"
);
const { CHIEF_CLI, main, systemRunner, whereOf } = await import("../packages/pi-chief/cli.ts");
const { watchDrift } = await import("../packages/pi-chief/extensions/chief-drift.ts");
const { default: registerGuard } = await import("../extensions/guard.ts");

const INTERVAL = 1000;
const ENTER = "\r";
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });

let repos = 0;

function repository({ configured = true } = {}) {
	const repo = join(ROOT, `r${repos++}`, "repo");
	mkdirSync(repo, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	git(repo, "commit", "-q", "--allow-empty", "-m", "first");
	const worktrees = `${repo}.worktrees`;
	const worktree = join(worktrees, "wt");
	git(repo, "worktree", "add", "-q", "-b", "wt", worktree);
	const state = join(worktrees, ".chief");
	if (configured) {
		mkdirSync(state, { recursive: true });
		writeFileSync(join(state, "config.json"), "{}\n");
	}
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
	} = {},
) {
	const handlers: Record<string, ((event: any, ctx: any) => unknown)[]> = {};
	const commands: Record<string, { handler: (args: string, ctx: any) => Promise<void> }> = {};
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
	createChief({
		interval: INTERVAL,
		call: (argv, cwd, caller, at) => {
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
		runner,
	})(pi);
	const ctx = {
		mode,
		cwd,
		isIdle: () => self.idle,
		ui: {
			notify: (text: string, type: string) => notes.push({ text, type }),
			setWidget: (key: string, content: typeof widget, options?: object) => {
				assert.equal(key, "chief-activity");
				if (content) assert.deepEqual(options, { placement: "aboveEditor" });
				widget = content;
			},
			setStatus: (key: string, text: string | undefined) => {
				assert.equal(key, "chief");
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
		chief: (args = "") => commands.chief.handler(args, ctx),
		shortcut: (key: string) => shortcuts[key].handler(ctx),
		guard: (args = "") => commands.guard.handler(args, ctx),
		start: (reason = "startup") => fire("session_start", { reason }),
		reloads: () => reloads,
		shutdown: (reason = "quit") => fire("session_shutdown", { reason }),
		tool: (toolName: string, path: unknown) => fire("tool_call", { toolName, input: { path, content: "" } }) as any,
		tools,
		chiefTool: (args: string[], signal?: AbortSignal) =>
			tools.chief.execute("call", { args }, signal, undefined, ctx),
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
		status: () => statuses.get("chief"),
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

const script = (cwd: string, ...argv: string[]) => main(argv, systemRunner, cwd);
const leaseOf = (cwd: string) => JSON.parse(script(cwd, "state").out).lease;

test("/chief claims the lease for the session, by Pi's process, and tells it how to call the script", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	assert.deepEqual(leaseOf(r.repo), { session: "a", generation: 1, pid: process.pid, process: "live" });
	assert.deepEqual(a.notes, [{ text: "chief lease: session a holds generation 1", type: "info" }]);
	assert.equal(a.sent.length, 1);
	assert.equal(a.sent[0].options, undefined);
	assert.match(
		a.sent[0].message.content,
		/^Run the chief's script through the `chief` tool, with the command and its options as `args`: it adds this session and generation itself; read `status --short` now/m,
	);
	assert.doesNotMatch(a.sent[0].message.content, /--session|--generation/);
	const skill = /^Read (\S+SKILL\.md) now, before anything else/m.exec(a.sent[0].message.content)![1];
	assert.match(readFileSync(skill, "utf8"), /^name: chief$/m);
	assert.ok(a.sent[0].message.content.includes(`\`node ${CHIEF_CLI} attach <task>\`, in a terminal of their own.`));
	assert.deepEqual(script(r.repo, "--session", "a", "--generation", "1", "status"), { code: 0, out: "no tasks" });

	await a.chief();
	assert.equal(r.events().length, 1);
	assert.match(a.notes.at(-1)!.text, /^this session is the chief of .*repo \(generation 1\)$/);
	assert.deepEqual(a.sent[1], a.sent[0], "and is told again what it was told");
	const launch = (said: string) => said.split("\n").find((line) => line.startsWith("`launch <task> --model"));
	assert.equal(
		launch(a.sent[0].message.content),
		"`launch <task> --model <provider/id>` names the executor's model: this session's is `some-provider/model-x`, which an executor uses unless the brief or the user names another.",
	);
	a.model = { provider: "other", id: "model-y" };
	await a.chief();
	assert.match(launch(a.sent[2].message.content)!, /this session's is `other\/model-y`,/);
	a.model = undefined;
	await a.chief();
	assert.equal(
		launch(a.sent[3].message.content),
		"`launch <task> --model <provider/id>` names the executor's model, and this session has none to give: ask the user which model to pass.",
	);
	await a.shutdown();
});

test("/chief is refused in a run that is not interactive, and claims nothing", async () => {
	for (const mode of ["print", "json", "rpc"]) {
		const r = repository({ configured: false });
		const a = session("a", r.repo, { mode });
		await assert.rejects(a.chief(), /\/chief is refused: only an interactive session can be the chief/, mode);
		assert.equal(existsSync(r.state), false, `${mode}: no state was created`);
		await a.start();
		await a.shutdown();
		assert.deepEqual(a.notes, []);
	}
});

test("/chief is refused while another live session holds the lease, from the repo or a worktree", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	for (const cwd of [r.repo, r.worktree]) {
		const b = session("b", cwd);
		await b.chief();
		assert.equal(b.notes.length, 1);
		assert.equal(b.notes[0].type, "error");
		assert.match(
			b.notes[0].text,
			/^\/chief: refused: the chief lease is held: session a holds it \(generation 1, pid \d+\), and its process is running; only the user can confirm a takeover$/,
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

test("/chief is refused where the repo's git directory is not in its main checkout, and claims nothing", async () => {
	const dir = join(ROOT, "apart");
	const checkout = join(dir, "checkout");
	mkdirSync(checkout, { recursive: true });
	mkdirSync(join(dir, "elsewhere"));
	git(checkout, "init", "-q", "-b", "main", "--separate-git-dir", join(dir, "elsewhere", "store.git"));
	const a = session("a", checkout);
	await a.chief();
	assert.equal(a.notes.length, 1);
	assert.match(a.notes[0].text, /^\/chief: refused: .*elsewhere is not this repo's main checkout/);
	assert.equal(existsSync(join(dir, "elsewhere.worktrees")), false, "nothing was claimed");
	assert.deepEqual(a.sent, []);
});

test("/chief activates in a plain directory and fences repo and state writes but not notes", async () => {
	const dir = join(ROOT, "plain");
	mkdirSync(dir);
	const stateRoot = join(ROOT, "plain-state");
	const before = process.env.CHIEF_STATE_DIR;
	process.env.CHIEF_STATE_DIR = stateRoot;
	const a = session("a", dir);
	try {
		await a.chief();
		assert.match(a.notes[0].text, /^chief lease: session a holds generation 1$/);
		assert.equal(a.sent.length, 1);
		assert.match(a.sent[0].message.content, new RegExp(`This session is the chief of ${dir}`));
		const view = JSON.parse(script(dir, "state").out);
		assert.equal(view.kind, "plain");
		assert.equal(view.repo, realpathSync(dir));
		assert.equal(view.worktrees, view.stateDir);
		assert.ok(view.stateDir.startsWith(`${stateRoot}/`));
		assert.equal(await a.tool("write", join(view.notes, "note.md")), undefined);
		assert.equal((await a.tool("write", join(dir, "repo-file"))).block, true);
		assert.equal((await a.tool("write", join(view.stateDir, "state-file"))).block, true);
		assert.equal(
			a.notes[1].text,
			`chief: there is no config.json at ${join(view.stateDir, "config.json")}, so merges use the built-in methods (taskMergeMethod squash, specMergeMethod merge); type /chief setup to choose them, or /chief setup --check to inspect`,
		);
		await a.start();
		assert.equal(a.notes.length, 2, "and a session started there shows no notice");
		assert.equal(existsSync(join(dir, ".chief")), false);
		await a.shutdown();
	} finally {
		if (before === undefined) delete process.env.CHIEF_STATE_DIR;
		else process.env.CHIEF_STATE_DIR = before;
	}
});

test("the chief's lease is released when its session ends, and a lease left by a session that is gone is reclaimed", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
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
	await b.chief();
	assert.deepEqual(leaseOf(r.repo), { session: "b", generation: 3, pid: process.pid, process: "live" });
	await b.shutdown();
});

test("reload keeps the lease, and the reloaded extension of the same session takes it up again with no takeover", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	await a.shutdown("reload");
	assert.deepEqual(leaseOf(r.repo), { session: "a", generation: 1, pid: process.pid, process: "live" });
	assert.equal(a.editor(), undefined, "the old runtime takes its badge down");
	assert.equal(await a.tool("write", join(r.repo, "x")), undefined, "and fences nothing");
	assert.equal(a.sent.length, 1, "and adds no notice");

	const reloaded = session("a", r.repo);
	await reloaded.start("reload");
	assert.deepEqual(leaseOf(r.repo), { session: "a", generation: 1, pid: process.pid, process: "live" });
	assert.deepEqual(reloaded.dialogs, [], "no takeover is asked");
	assert.deepEqual(reloaded.notes, [{ text: "chief lease: session a holds generation 1 still", type: "info" }]);
	assert.match(reloaded.sent[0].message.content, /^This session is the chief of .*repo \(generation 1\)\./);
	assert.deepEqual(reloaded.wakes(), []);
	assert.ok(reloaded.tools.chief, "the chief tool is registered again");
	assert.ok(reloaded.editor(), "the badge is shown again");
	assert.equal((await reloaded.tool("write", join(r.repo, "x"))).block, true);
	assert.deepEqual((await reloaded.chiefTool(["status", "--short"])).content[0].text, "no tasks");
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
		await a.chief();
		await a.shutdown(reason);
		assert.equal(leaseOf(r.repo), undefined, reason);
		const next = session("a", r.repo);
		await next.start("reload");
		assert.equal(leaseOf(r.repo), undefined, `${reason}: a released lease is not claimed on start`);
		assert.equal(next.tools.chief, undefined, reason);
	}
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	await a.shutdown("reload");
	for (const [id, reason] of [
		["a", "startup"],
		["a", "resume"],
		["b", "reload"],
	]) {
		const other = session(id, r.repo);
		await other.start(reason);
		assert.equal(other.tools.chief, undefined, `${id} ${reason} takes up no lease`);
		assert.equal(other.editor(), undefined, `${id} ${reason}`);
	}
	assert.deepEqual(leaseOf(r.repo), { session: "a", generation: 1, pid: process.pid, process: "live" });
	const back = session("a", r.repo);
	await back.start("reload");
	assert.ok(back.tools.chief);
	await back.shutdown();
	assert.equal(leaseOf(r.repo), undefined);
});

test("a reload start whose lease changes hands before the re-bind claims nothing and opens no dialog", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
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
	assert.equal(reloaded.tools.chief, undefined);
	assert.deepEqual(reloaded.sent, []);
	assert.equal(reloaded.notes.length, 1);
	assert.equal(reloaded.notes[0].type, "warning");
	assert.match(
		reloaded.notes[0].text,
		/^chief: this session no longer holds the chief lease of .*repo; it was not taken up again after the reload, and this session may edit again$/,
	);
	assert.deepEqual(leaseOf(r.repo), { session: "b", generation: 2, pid: process.pid, process: "live" });
});

test("a typed /guard on drifted pi-chief code records nothing and names the files", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	let changed: string[] = [];
	const a = session("a", r.repo, { guard: true, drifted: () => changed });
	await a.chief();
	const recorded = a.asUser.length;
	const events = r.events().length;
	changed = ["extensions/chief-guard.ts"];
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
				text: "pi-chief changed on disk since this session loaded it (extensions/chief-guard.ts): guard on was not recorded for the runs this session starts; until it is, this session runs no bash and no chief tool and takes no /chief answer, so it starts no run unguarded; type /reload, then /guard on again",
				type: "error",
			},
		],
	);
	await a.shutdown();
});

test("a typed /chief command on drifted pi-chief code runs nothing, reloads, keeps the lease and names the files", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	let changed: string[] = [];
	const a = session("a", r.repo, { drifted: () => changed });
	await a.chief();
	const before = r.events().length;
	changed = ["extensions/chief-commands.ts", "forge.ts"];
	for (const typed of ["drop t", "approve t", "cleanup t", "answer t go on", "setup", "setup --check", ""]) {
		const sent = a.sent.length;
		const reloads = a.reloads();
		await a.chief(typed);
		assert.equal(a.reloads(), reloads + 1, `/chief ${typed} reloads`);
		const line = `/chief${typed ? ` ${typed}` : ""}`;
		assert.equal(
			a.sent[sent].message.content,
			`pi-chief changed on disk since this session loaded it (extensions/chief-commands.ts, forge.ts): \`${line}\` was not run; Pi is asked to reload pi-chief, and once it has, type \`${line}\` again.`,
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
	assert.ok(reloaded.tools.chief);
	await reloaded.chief("drop t");
	assert.equal(reloaded.notes.at(-1)!.type, "info", reloaded.notes.at(-1)!.text);
	assert.deepEqual(
		reloaded.asUser.map((argv) => argv.slice(4)),
		[["drop", "t"]],
	);
	assert.equal(r.events().at(-1).type, "drop");
	await reloaded.shutdown();
});

test("a typed /chief on drifted code while a response runs neither runs nor reloads, and says to /reload", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	let changed: string[] = [];
	const a = session("a", r.repo, { drifted: () => changed });
	await a.chief();
	changed = ["store.ts"];
	a.idle = false;
	await a.chief("drop t");
	assert.equal(a.reloads(), 0);
	assert.deepEqual(a.notes.at(-1), {
		text: "pi-chief changed on disk since this session loaded it (store.ts): `/chief drop t` was not run; type /reload once the response finishes, then `/chief drop t` again",
		type: "error",
	});
	assert.deepEqual(a.asUser, []);
	await a.shutdown();
});

test("the approval box on drifted code refuses before opening and before resolving, naming the files and /reload", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	let changed: string[] = [];
	const a = session("a", r.repo, { drifted: () => changed });
	await a.chief();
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
		text: "pi-chief changed on disk since this session loaded it (extensions/chief-ui.ts): the approval box is refused and nothing was approved or denied; type /reload, then open it again",
		type: "error",
	};
	changed = ["extensions/chief-ui.ts"];
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual(a.boxes, [], "no box opened");
	assert.deepEqual(a.notes.at(-1), refusal);
	assert.equal(a.reloads(), 0, "the shortcut cannot reload");

	changed = [];
	a.keys = ["a"];
	a.beforeKey = () => {
		changed = ["extensions/chief-ui.ts"];
	};
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.boxes.length, 1);
	assert.deepEqual(a.notes.at(-1), refusal);
	assert.deepEqual(a.asUser, [], "the choice made in the stale box is not resolved");
	assert.ok(JSON.parse(script(r.repo, "state").out).tasks[0].request, "the request still waits");
	await a.shutdown();
});

test("watchDrift names each top-level and extensions .ts file whose size or mtime changed, appeared or went", () => {
	const root = mkdtempSync(join(ROOT, "drift-"));
	mkdirSync(join(root, "extensions"));
	mkdirSync(join(root, "docs"));
	for (const file of ["forge.ts", "cli.ts", "extensions/chief.ts", "chief-cli.mjs", "docs/notes.ts"])
		writeFileSync(join(root, file), "x");
	const drifted = watchDrift(root);
	assert.deepEqual(drifted(), []);
	utimesSync(join(root, "forge.ts"), new Date(0), new Date(0));
	writeFileSync(join(root, "extensions/chief.ts"), "xy");
	writeFileSync(join(root, "extensions/new.ts"), "x");
	rmSync(join(root, "cli.ts"));
	writeFileSync(join(root, "chief-cli.mjs"), "changed");
	writeFileSync(join(root, "docs/notes.ts"), "changed");
	assert.deepEqual(drifted(), ["cli.ts", "extensions/chief.ts", "extensions/new.ts", "forge.ts"]);
	assert.deepEqual(watchDrift()(), [], "the installed package is unchanged since it was loaded");
});

test("when a run ends the chief receives one short status wake", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	await tick(t);
	assert.deepEqual(a.wakes(), [], "no run, no wake");

	r.seed(...r.launch("t", r.repo, "main"));
	await tick(t);
	assert.equal(r.events().at(-1).type, "launch-failed");
	const wakes = a.wakes();
	assert.equal(wakes.length, 1);
	assert.deepEqual(wakes[0].options, { triggerTurn: true });
	const { content, customType, display } = wakes[0].message;
	assert.deepEqual([customType, display], ["chief", true]);
	assert.equal(content, "chief: status changed; call the `chief` tool with `status --short`.");
	assert.doesNotMatch(content, /\bt\b|launch|FAILED|run 1/);
	assert.match(
		(await a.chiefTool(["status", "--full"])).content[0].text,
		/^t: FAILED\(launch\) \(landing none, run 1\)/,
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

test("a stalled run wakes the chief once and shows one warning toast, however long it stays stalled", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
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
	assert.equal(a.wakes()[0].message.content, "chief: status changed; call the `chief` tool with `status --short`.");
	const toasts = a.notes.filter((note) => note.text.includes("STALLED"));
	assert.deepEqual(toasts, [
		{
			text: 'task hung run 1 STALLED: no progress for 16 min; last tool: bash "sleep 9999"; nothing was stopped',
			type: "warning",
		},
	]);
	await a.shutdown();
});

test("a run that ended before /chief wakes nobody, and one past its deadline wakes the chief once", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "lease-claimed", session: "old", generation: 1, holder: GONE });
	r.seed(...r.launch("done", r.worktree, "wt"), { type: "launch-failed", task: "done", run: 1, detail: "x" });
	r.seedAt(91, ...r.launch("slow", r.repo, "main", LIVE));
	const a = session("a", r.repo);
	await a.chief();
	await tick(t, 3);
	assert.deepEqual(a.wakes(), [], "what was so at the claim is not news: the new chief is told to read status");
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
	assert.equal(a.wakes()[0].message.content, "chief: status changed; call the `chief` tool with `status --short`.");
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
	await a.chief();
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
	await a.chief();
	r.seed({ type: "lease-claimed", session: "b", generation: 2, holder: LIVE, takeover: true });
	r.seed(...r.launch("t", r.repo, "main"), { type: "launch-failed", task: "t", run: 1, detail: "x" });
	const before = r.events();
	await tick(t);
	assert.deepEqual(a.wakes(), []);
	assert.deepEqual(a.notes.at(-1), {
		text: `chief: this session no longer holds the chief lease of ${r.repo}; it is not woken and may edit again`,
		type: "warning",
	});
	await tick(t, 5);
	assert.equal(a.notes.length, 2, "said once");
	assert.equal(await a.tool("write", join(r.repo, "x")), undefined);
	await a.shutdown();
	assert.deepEqual(r.events(), before, "the displaced session recorded nothing");
	assert.equal(leaseOf(r.repo).session, "b");
});

test("a session displaced between two looks is not woken by a run that ended in between", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	r.seed(...r.launch("t", r.repo, "main"));
	r.seed({ type: "lease-claimed", session: "b", generation: 2, holder: LIVE, takeover: true });
	const before = r.events();
	await tick(t);
	assert.deepEqual(a.wakes(), []);
	assert.deepEqual(r.events(), before, "the run's end is the new chief's to record");

	const r2 = repository();
	const c = session("c", r2.repo);
	await c.chief();
	r2.seed({ type: "lease-claimed", session: "d", generation: 2, holder: LIVE, takeover: true });
	await c.shutdown();
	assert.deepEqual(leaseOf(r2.repo), { session: "d", generation: 2, pid: process.pid, process: "live" });
	assert.equal(r2.events().length, 2);
});

test("a look that fails is shown once and tried again", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	appendFileSync(join(r.state, "events.jsonl"), '{"type":"nonsense","task":"zz"}\n');
	await tick(t, 3);
	assert.equal(a.notes.length, 2);
	assert.equal(a.notes[1].type, "error");
	assert.match(a.notes[1].text, /^chief: the look for ended runs failed: error: .*events\.jsonl:2 holds an event/);
	assert.deepEqual(a.wakes(), []);
	const [claim] = readFileSync(join(r.state, "events.jsonl"), "utf8").split("\n");
	writeFileSync(join(r.state, "events.jsonl"), `${claim}\n`);
	r.seed(...r.launch("t", r.repo, "main"));
	await tick(t);
	assert.equal(a.wakes().length, 1);
	await a.shutdown();
});

test("while chief, edit and write are blocked under the repo and its worktrees directory, except the notes area", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const outside = join(ROOT, "outside");
	mkdirSync(outside, { recursive: true });
	symlinkSync(r.repo, join(outside, "to-repo"));
	symlinkSync(r.notes, join(outside, "to-notes"));
	const home = join(ROOT, "home-file");

	const a = session("a", r.repo);
	for (const tool of ["edit", "write"])
		assert.equal(await a.tool(tool, join(r.repo, "x")), undefined, "a session that is not the chief is not blocked");
	await a.chief();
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
		`../${"repo.worktrees"}/.chief/notes/x`,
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
					reason: `the chief does not edit the repo: ${path} is under ${under}. Write only under ${r.notes}; a change to the repo is a task's.`,
				},
				`${tool} ${path}`,
			);
	}
	symlinkSync(r.repo, join(r.notes, "link"));
	assert.equal((await a.tool("write", join(r.notes, "link", "x"))).block, true);
	for (const path of ["~/home-file", "~", `file://${join(r.repo, "x")}`, `file://${join(outside, "x")}`])
		assert.match(
			(await a.tool("edit", path)).reason,
			/^the chief does not edit the repo: give \S+ as an absolute path: `~` and `file:` are not expanded here\. /,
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
	await b.chief();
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
	await c.chief();
	for (const path of [join(r3.repo, "x"), join(r3.notes, "x"), "x"])
		assert.match((await c.tool("write", path)).reason, / is under .*repo\. /, path);
	await c.shutdown();
});

test("another interactive session in the repo or a worktree shows one line naming the chief, and the task writing there", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository({ configured: false });
	const before = session("early", r.repo);
	await before.start();
	assert.deepEqual(before.notes, [], "no chief, no run: no line");
	assert.equal(existsSync(r.state), false, "and reading made no state");

	const a = session("a", r.repo);
	await a.chief();
	const chief = `chief: session a (pid ${process.pid}) is the chief of ${r.repo}`;
	for (const cwd of [r.repo, r.worktree]) {
		const b = session("b", cwd);
		await b.start();
		assert.deepEqual(b.notes, [{ text: chief, type: "info" }], cwd);
		assert.deepEqual(b.sent, [], "a line for the user, nothing for the model");
	}
	assert.equal(a.notes.length, 2, "the claim, and the one config.json hint");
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
	assert.deepEqual(inWorktree.notes, [{ text: `${chief}; task fix-it is writing in this checkout`, type: "info" }]);
	const sub = join(r.worktree, "sub");
	mkdirSync(sub);
	const inSub = session("b", sub);
	await inSub.start();
	assert.equal(inSub.notes[0].text, `${chief}; task fix-it is writing in this checkout`, "from a directory of it too");
	const inRepo = session("b", r.repo);
	await inRepo.start();
	assert.deepEqual(inRepo.notes, [{ text: chief, type: "info" }]);

	const events = r.events().length;
	await a.shutdown();
	const later = session("b", r.worktree);
	await later.start();
	assert.deepEqual(later.notes, [
		{ text: `chief: ${r.repo} has no chief; task fix-it is writing in this checkout`, type: "info" },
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

test("state reads the log for a session that is not the chief, and records nothing", () => {
	const r = repository({ configured: false });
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
		assert.match(b.notes[0].text, /^chief: session a /);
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
	await a.chief();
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
	assert.match(a.notes.at(-1)!.text, /no longer holds the chief lease/);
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

for (const ci of ["passed", "failed"]) {
	test(`after the script updated a pr task, the chief is woken once with the status wake when CI ${ci} on its new head`, async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const r = repository();
		r.seed(...updatedTask(r, "t"));
		const { a, forge } = ciSession(r);
		await a.chief();
		forge.ci = ci;
		await tick(t, CI_LOOKS);
		assert.equal(forge.reads, 1);
		await tick(t);
		const wakes = a.wakes();
		assert.equal(wakes.length, 1);
		assert.deepEqual(wakes[0].options, { triggerTurn: true });
		assert.equal(wakes[0].message.content, "chief: status changed; call the `chief` tool with `status --short`.");
		assert.doesNotMatch(wakes[0].message.content, /\bt\b|42|passed|failed|2222/);
		await a.shutdown();
	});
}

test("while CI is pending on the updated head the chief is not woken, and the forge is read once per six looks", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	const { a, forge } = ciSession(r);
	await a.chief();
	await tick(t, CI_LOOKS * 3);
	assert.equal(forge.reads, 3);
	assert.deepEqual(a.wakes(), []);
	assert.deepEqual(r.events().slice(-1)[0].type, "lease-claimed", "the read records nothing");
	await a.shutdown();
});

test("CI that finished on one head wakes the chief once however many looks read it, and a new head wakes it again", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	const { a, forge } = ciSession(r);
	await a.chief();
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
	await a.chief();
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

test("CI that finishes while the chief is busy wakes it at the first look after its turn, once", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	const { a, forge } = ciSession(r);
	await a.chief();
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

test("CI that finished on an earlier update the chief gated in the meantime wakes nobody after a later update", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...updatedTask(r, "t"));
	const { a, forge } = ciSession(r);
	await a.chief();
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
	await a.chief();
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

test("a CI read the forge cannot answer keeps a finished head that waits for the chief's turn", async (t) => {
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
	await a.chief();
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
	await a.chief();
	await tick(t, CI_LOOKS + 1);
	assert.deepEqual(a.wakes(), []);
	assert.equal(a.notes.at(-1)!.type, "error");
	assert.match(a.notes.at(-1)!.text, /^chief: the look for ended runs failed: .*JSON/);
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
	await a.chief();
	await tick(t, CI_LOOKS * 3);
	assert.equal(reads, 1, "one read at a time");
	assert.equal(a.calls.filter((call) => call === "state").length >= CI_LOOKS * 3, true);
	await a.shutdown();
});

test("a session displaced while a look reconciles is not woken", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	r.seed(...r.launch("t", r.repo, "main"));
	a.beforeReconcile = () =>
		r.seed({ type: "lease-claimed", session: "b", generation: 2, holder: LIVE, takeover: true });
	const before = r.events().length;
	await tick(t);
	assert.deepEqual(a.calls.slice(-3), ["state", "reconcile (child)", "state"]);
	assert.deepEqual(a.wakes(), []);
	assert.equal(r.events().length, before + 1, "only the takeover: the displaced session's reconcile recorded nothing");
	assert.match(a.notes.at(-1)!.text, /no longer holds the chief lease/);
});

test("/chief whose places lookup throws claims no lease and leaves the session not the chief", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, {
		where: () => {
			throw new Error("places unreadable");
		},
	});
	await assert.rejects(a.chief(), /places unreadable/);
	assert.equal(leaseOf(r.repo), undefined, "no lease is left claimed");
	assert.equal(a.calls.includes("claim"), false);
	assert.equal(a.tools.chief, undefined);
	await tick(t, 2);
	assert.deepEqual(a.wakes(), []);
	await a.shutdown();
	assert.equal(leaseOf(r.repo), undefined);
});

test("a look and a chief tool return by the chief reuse its places and read only the lease holder's pid", async (t) => {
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
	await a.chief();
	spawned.length = 0;
	await tick(t, 2);
	const holder = `ps -o stat= -o lstart= -p ${process.pid}`;
	assert.deepEqual(spawned, [holder, holder], "each look is one single-pid read and no git");
	spawned.length = 0;
	await a.chiefTool(["status"]);
	assert.deepEqual(spawned, [holder], "the tool's in-process read after the script is one single-pid read");
	assert.equal(a.wakes().length, 0);
	r.seed(...r.launch("t", r.worktree, "wt", LIVE));
	spawned.length = 0;
	await tick(t);
	assert.deepEqual(a.calls.slice(-3), ["state", "reconcile (child)", "state"]);
	assert.deepEqual(spawned, [holder, holder], "a look around a reconcile reads the holder twice and runs no git");
	await a.shutdown();
});

test("state read with the chief's cached places is the cold read, from the main checkout, a worktree and a plain directory", () => {
	const r = repository();
	r.seed({ type: "lease-claimed", session: "b", generation: 1, holder: LIVE }, ...r.launch("t", r.worktree, "wt"));
	const at = whereOf(systemRunner, r.repo);
	assert.deepEqual(main(["state"], systemRunner, r.repo, "chief", at), main(["state"], systemRunner, r.repo));
	const read = main(["state"], systemRunner, r.worktree);
	assert.equal(read.code, 0, read.out);
	const cold = JSON.parse(read.out);
	assert.equal(cold.tasks[0].writing, true);
	assert.deepEqual(
		JSON.parse(main(["state"], systemRunner, r.worktree, "chief", whereOf(systemRunner, r.worktree)).out),
		cold,
	);
	assert.equal(JSON.parse(main(["state"], systemRunner, r.repo, "chief", at).out).tasks[0].writing, false);

	const plain = join(ROOT, `plain${repos++}`);
	mkdirSync(plain);
	assert.equal(main(["--session", "p", "claim", "--pid", String(process.pid)], systemRunner, plain).code, 0);
	const plainAt = whereOf(systemRunner, plain);
	assert.equal(plainAt.kind, "plain");
	assert.deepEqual(main(["state"], systemRunner, plain, "chief", plainAt), main(["state"], systemRunner, plain));
});

test("a look reconciles in a process of its own, and only while a run is live", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, { reconcile: reconcileInChild });
	await a.chief();
	await tick(t, 2);
	assert.deepEqual(a.calls, ["state", "state", "claim", "state", "state"], "with no run live a look is one reading");
	r.seed(...r.launch("t", r.repo, "main"));
	t.mock.timers.tick(INTERVAL);
	for (let i = 0; i < 400 && a.wakes().length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 25));
	assert.equal(r.events().at(-1).type, "launch-failed", "recorded by the script run as a process");
	assert.equal(a.wakes().length, 1);
	assert.deepEqual(await reconcileInChild(["--session", "zz", "--generation", "9", "reconcile"], r.repo), {
		code: 1,
		out:
			"refused: session zz (generation 9) does not hold the chief lease: session a holds it (generation 1, pid " +
			`${process.pid})`,
	});
	await a.shutdown();
});

test("a session that ends while its look reconciles is not woken, and releases its lease", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const pending = Promise.withResolvers<Answer>();
	const a = session("a", r.worktree, { reconcile: () => pending.promise });
	await a.chief();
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
	await a.chief();
	r.seed(...r.launch("t", r.repo, "main"));
	a.fail = "reconcile";
	await tick(t, 3);
	assert.deepEqual(a.notes.slice(1), [{ text: "chief: the look for ended runs failed: error: boom", type: "error" }]);
	assert.deepEqual(a.wakes(), []);
	a.fail = undefined;
	await tick(t);
	assert.equal(a.wakes().length, 1);
	await a.shutdown();
});

test("/chief that cannot read the state claims nothing, and a session start that cannot says so", async () => {
	const r = repository({ configured: false });
	const a = session("a", r.repo);
	a.fail = "state";
	await assert.rejects(a.chief(), /error: boom/);
	assert.equal(existsSync(r.state), false, "nothing was claimed");
	assert.deepEqual(a.sent, []);
	assert.equal(await a.tool("write", join(r.repo, "x")), undefined);
	await assert.rejects(a.start(), /error: boom/);
	await a.shutdown();
	assert.equal(existsSync(r.state), false);
});

test("a release that fails leaves the lease with the session, which /chief takes up again", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	a.fail = "release";
	await assert.rejects(
		a.shutdown(),
		/^Error: chief: the lease of .*repo was not released \(error: boom\); \/chief in this session takes it up again$/,
	);
	a.fail = undefined;
	assert.equal(leaseOf(r.repo).session, "a", "still held, by a process that is running");
	await a.chief();
	assert.equal(r.events().length, 1);
	assert.equal(a.notes.at(-1)!.text, "chief lease: session a holds generation 1 still");
	assert.equal((await a.tool("write", join(r.repo, "x"))).block, true);
	assert.deepEqual(script(r.repo, "--session", "a", "--generation", "1", "status"), { code: 0, out: "no tasks" });
	const b = session("b", r.repo);
	await b.chief();
	assert.match(b.notes[0].text, /^\/chief: refused: the chief lease is held/);
	await a.shutdown();
	assert.equal(leaseOf(r.repo), undefined);
});

test("/chief over a live holder asks the user, and takes the lease over only when they confirm", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	const b = session("b", r.worktree);
	b.confirm = () => true;
	await b.chief();
	assert.equal(b.dialogs.length, 1);
	assert.equal(b.dialogs[0].title, `Take over as the chief of ${r.repo}?`);
	assert.match(
		b.dialogs[0].message!,
		/^Session a \(generation 1, pid \d+\) holds the chief lease, and its process is running\./,
	);
	assert.deepEqual(b.asUser, [["--session", "b", "claim", "--pid", String(process.pid), "--takeover", "1"]]);
	assert.deepEqual(b.notes.at(-1), {
		text: "chief lease: session b holds generation 2, taken over from session a (generation 1)",
		type: "info",
	});
	assert.equal(r.events().at(-1).takeover, true);
	assert.equal((await b.tool("write", join(r.repo, "x"))).block, true, "the new chief is the chief");
	await tick(t);
	assert.match(a.notes.at(-1)!.text, /no longer holds the chief lease/);
	await a.shutdown();
	assert.equal(leaseOf(r.repo).session, "b");
	await b.shutdown();
});

test("a takeover confirmed for a holder that another session has replaced since is refused", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	const b = session("b", r.repo);
	b.confirm = () => {
		r.seed({ type: "lease-claimed", session: "c", generation: 2, holder: LIVE, takeover: true });
		return true;
	};
	await b.chief();
	assert.deepEqual(b.notes.at(-1), {
		text: `/chief: refused: the takeover was confirmed for generation 1 of the chief lease, which is no longer held: session c holds it (generation 2, pid ${process.pid})`,
		type: "error",
	});
	assert.equal(leaseOf(r.repo).session, "c");
	assert.equal(await b.tool("write", join(r.repo, "x")), undefined, "b is no chief");
	await a.shutdown();
});

test("the pending request box shows stored data and Escape leaves it pending", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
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
	a.keys = ["\x1b"];
	await a.chief("approve t");
	assert.deepEqual(a.boxes[0], [
		RULE,
		"chief: t wants approval",
		'Action: "publish"',
		'Target: "artifact"',
		'Not checked: "the request carries no command, so whether it can run was not checked"',
		'Reason: "needed"',
		"",
		"[a] Approve  [d] Deny  [n] Note  [Esc] Later",
		RULE,
	]);
	assert.ok(JSON.parse(script(r.repo, "state").out).tasks[0].request);
	assert.equal(
		r.events().some((event) => event.type === "request-resolved"),
		false,
	);
	await a.shutdown();
});

test("the request box is drawn over the bottom of the screen, never the transcript's middle, framed by Pi's border, with its title and keys in the theme's colours", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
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
	await a.chief("approve t");
	assert.deepEqual(
		a.boxOptions,
		[{ overlay: true, overlayOptions: { anchor: "bottom-center", width: "100%", maxHeight: 9 } }],
		"an overlay stays on the screen, so a key never approves rows the footer pushed out of view",
	);
	const rule = `<borderAccent>${RULE}</>`;
	const key = (name: string) => `<accent>**[${name}]**</>`;
	assert.deepEqual(a.boxes[0], [
		rule,
		"<accent>**chief: t wants approval**</>",
		'Action: "publish"',
		'Target: "artifact"',
		'Not checked: "the request carries no command, so whether it can run was not checked"',
		'Reason: "needed"',
		"",
		`${key("a")} Approve  ${key("d")} Deny  ${key("n")} Note  ${key("Esc")} Later`,
		rule,
	]);
	await a.shutdown();
});

test("a waiting request notifies once and the user opens the box to approve its stored target", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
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
	assert.match(a.notes.at(-1)!.text, /t.*\/chief approve/);
	await a.chief("approve");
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
	await a.chief();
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
	await a.chief("approve t");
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
	await a.chief();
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
	await a.chief("approve t");
	assert.equal(
		r.events().some((event) => event.type === "request-resolved"),
		false,
	);
	assert.match(body(a.frames[1])[0], /chief: t wants approval/);
	await a.shutdown();
});

test("a long request is paged to its end before one key approves exactly its stored action and target", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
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
	await a.chief("approve t");
	assert.equal(keyRow(a.frames[0]), "[space] More  [Esc] Later");
	assert.equal(keyRow(a.frames[1]), "[a] Approve  [d] Deny  [n] Note  [Esc] Later");
	for (const frame of a.frames) assert.equal(body(frame)[0], "chief: t wants approval");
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
	await a.chief();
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
	await a.chief("approve t");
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
	await a.chief();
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
	await a.chief("approve t");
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
	await a.chief();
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
	await a.chief();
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
	await a.chief("approve");
	await opened;
	assert.equal(a.boxes.length, 1);
	assert.equal(a.notes.at(-1)!.text, "another chief dialog is open");
	await a.shortcut("ctrl+alt+a");
	assert.match(a.boxes[0].join(""), /chief: u wants approval/);
	assert.match(a.boxes[1].join(""), /chief: u wants approval/);
	await a.shutdown();
});

test("the box escapes control, bidi and other non-ASCII characters of a request", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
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
	await a.chief("approve t");
	assert.equal(body(a.boxes[0])[2], 'Target: "\\u202e\\u001b[2J\\u65e5\\u672c\\nend"');
	for (const line of body(a.boxes[0])) assert.match(line, /^[\x20-\x7e]*$/);
	await a.shutdown();
});

test("the user can deny a request or approve it with a note", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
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
	request();
	a.keys = [" ", "d"];
	await a.chief("approve t");
	assert.equal(r.events().at(-1).choice, "deny");
	request();
	a.keys = [" ", "n"];
	a.inputs = ["my note"];
	await a.chief("approve t");
	assert.equal(r.events().at(-1).choice, "approve");
	assert.equal(r.events().at(-1).words, "my note");
	request();
	const pending = r.events().length;
	for (const note of ["", "   "]) {
		a.keys = [" ", "n"];
		a.inputs = [note];
		await a.chief("approve t");
	}
	assert.equal(r.events().length, pending);
	assert.ok(JSON.parse(script(r.repo, "state").out).tasks[0].request);
	await a.shutdown();
});

test("a box opened by a chief that loses its lease cannot record a choice", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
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
	await a.chief("approve t");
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

test("approving in the box sends the chief the script's answer and starts a turn", async (t) => {
	const { r, request } = boxRequest(t);
	const a = session("a", r.repo);
	await a.chief();
	request();
	const sent = a.sent.length;
	a.keys = [" ", "a"];
	const notes = a.notes.length;
	await a.chief("approve t");
	assert.equal(a.notes.length, notes, "the answer is sent as a message, not notified again");
	assert.deepEqual(a.sent.slice(sent), [
		{
			message: {
				customType: "chief",
				content: "The user answered the approval box of task t: task t: request approved",
				display: true,
			},
			options: ANSWERED,
		},
	]);
	await a.shutdown();
});

test("denying in the box sends the chief the script's answer and starts a turn", async (t) => {
	const { r, request } = boxRequest(t);
	const a = session("a", r.repo);
	await a.chief();
	request();
	const sent = a.sent.length;
	a.keys = [" ", "d"];
	await a.chief("approve t");
	assert.deepEqual(
		a.sent.slice(sent).map(({ message, options }) => [message.content, options]),
		[["The user answered the approval box of task t: task t: request denied", ANSWERED]],
	);
	await a.shutdown();
});

test("approving with a note in the box sends the chief the script's answer, not the note, and starts a turn", async (t) => {
	const { r, request } = boxRequest(t);
	const a = session("a", r.repo);
	await a.chief();
	request();
	const sent = a.sent.length;
	a.keys = [" ", "n"];
	a.inputs = ["ship it, then tell me"];
	await a.chief("approve t");
	assert.equal(r.events().at(-1).words, "ship it, then tell me");
	assert.deepEqual(
		a.sent.slice(sent).map(({ message, options }) => [message.content, options]),
		[["The user answered the approval box of task t: task t: request approved", ANSWERED]],
	);
	await a.shutdown();
});

test("a box left with Escape, an empty note or a failed answer sends the chief nothing, and only the answer recorded later does", async (t) => {
	const { r, request } = boxRequest(t);
	const a = session("a", r.repo);
	await a.chief();
	request();
	const sent = a.sent.length;
	a.keys = ["\x1b"];
	await a.chief("approve t");
	a.keys = [" ", "n"];
	a.inputs = ["  "];
	await a.chief("approve t");
	a.fail = "resolve";
	a.keys = [" ", "a"];
	await assert.rejects(a.chief("approve t"), /error: boom/);
	a.fail = undefined;
	assert.equal(
		r.events().some((event) => event.type === "request-resolved"),
		false,
	);
	assert.ok(JSON.parse(script(r.repo, "state").out).tasks[0].request);
	a.keys = [" ", "a"];
	await a.chief("approve t");
	assert.deepEqual(
		a.sent.slice(sent).map(({ message, options }) => [message.content, options]),
		[["The user answered the approval box of task t: task t: request approved", ANSWERED]],
	);
	await a.shutdown();
});

test("an answer given while the chief is in a turn is sent at once as a follow-up, which Pi delivers after that turn, and never again", async (t) => {
	const { r, request } = boxRequest(t);
	const a = session("a", r.repo);
	await a.chief();
	request();
	const sent = a.sent.length;
	a.idle = false;
	a.keys = [" ", "a"];
	await a.chief("approve t");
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

test("an approval the user types with /chief approve <task> sends the chief the script's answer and starts a turn", async (t) => {
	const { r } = boxRequest(t);
	const a = session("a", r.repo);
	await a.chief();
	const sent = a.sent.length;
	a.inputs = ["git branch -D", "branch old-spike", "yes, delete it"];
	await a.chief("approve t");
	assert.deepEqual(
		a.sent.slice(sent).map(({ message, options }) => [message.content, options]),
		[
			[
				'The user typed `/chief approve t`: task t: the user approved action "git branch -D" on target "branch old-spike"; the contract of the task\'s next run holds it',
				ANSWERED,
			],
		],
	);
	a.inputs = ["git clean", undefined];
	await a.chief("approve t");
	assert.equal(a.sent.length, sent + 1);
	await a.shutdown();
});

test("activation and the skill tell the chief to file an approval request", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	const activation = a.sent[0].message.content;
	assert.doesNotMatch(activation, /request <task>|\/chief approve/);
	const skill = readFileSync(join(import.meta.dirname, "../packages/pi-chief/SKILL.md"), "utf8");
	assert.match(
		skill,
		/`request <task> --action <action> --target <target> --reason <reason> --command <the exact command>`/,
	);
	assert.match(skill, /`request <task> --merge --reason <reason>`/);
	assert.doesNotMatch(skill, /\/chief approve/);
	await a.shutdown();
});

test("manual approval hints are not input values", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
	a.inputs = ["operation", "target", "yes"];
	await a.chief("approve t");
	assert.equal(a.dialogs.length, 3);
	for (const dialog of a.dialogs) {
		assert.equal(dialog.message, undefined);
		assert.match(dialog.title, /such as|your approval/);
	}
	await a.shutdown();
});

test("what only the user may do succeeds when the user types it after /chief, and is refused when the script is called any other way", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const failed = (run: number) => ({ type: "launch-failed", task: "t", run, detail: "x" });
	r.seed(...r.launch("t", r.repo, "main"), failed(1));
	r.seed({ type: "round", task: "t", session: "t-2", launcher: GONE }, failed(2));
	r.seed({ type: "task-added", task: "q", landing: "none" });
	const a = session("a", r.repo);
	await a.chief("drop q");
	assert.match(a.notes.at(-1)!.text, /^this session is not the chief: type \/chief first; usage: /);
	assert.deepEqual(a.calls, []);
	await a.chief();
	const as = ["--session", "a", "--generation", "1"];
	const types = () => r.events().map((e) => e.type);
	const before = types();

	const approve = ["approve", "t", "--action=git branch -D", "--target=branch old-spike", "--words=yes, delete it"];
	for (const argv of [approve, ["drop", "q"], ["lift", "t"]])
		assert.match(
			script(r.repo, ...as, ...argv).out,
			/^refused: .* is taken only from the user's own command or dialog; the user types `\/chief /,
		);
	assert.deepEqual(types(), before);

	a.inputs = ["git branch -D", " branch old-spike ", "yes, delete it"];
	const notes = a.notes.length;
	await a.chief("approve t");
	assert.deepEqual(
		a.dialogs.map((d) => [d.kind, d.title]),
		[
			["input", "Approve for task t: the action (one command or operation, such as `git branch -D`)"],
			["input", "Approve for task t: the target (the one thing it acts on, such as `branch old-spike`)"],
			["input", "Approve for task t: the words (your approval, in your own words)"],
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
		/^The user typed `\/chief approve t`: task t: the user approved action/,
	);
	assert.deepEqual(a.sent.at(-1)!.options, ANSWERED);

	a.inputs = ["git clean", undefined];
	await a.chief("approve t");
	assert.deepEqual(a.notes.at(-1), {
		text: "/chief approve: no target was given, and nothing was approved",
		type: "warning",
	});
	assert.equal(a.asUser.length, 1);

	await a.chief("lift t");
	assert.equal(
		a.sent.at(-1)!.message.content,
		"The user typed `/chief lift t`: task t: the retry cap is lifted; a round may start",
	);
	await a.chief("drop q");
	assert.equal(a.sent.at(-1)!.message.content, "The user typed `/chief drop q`: task q: DROPPED");
	assert.equal(a.notes.length, notes + 1, "only the refused approval was notified");
	assert.deepEqual(types().slice(before.length), ["approval", "cap-lifted", "drop"]);
	await a.chief("drop q");
	assert.deepEqual(a.notes.at(-1), {
		text: "/chief drop: refused: task q is DROPPED: drop is not allowed; allowed commands: none",
		type: "error",
	});

	a.fail = "lift";
	await a.chief("lift t");
	a.fail = undefined;
	assert.deepEqual(a.notes.at(-1), {
		text: "/chief lift: the script failed, and may or may not have recorded it; read `status` before typing it again: error: boom",
		type: "error",
	});

	await a.chief("answer t  use the --old flag,  please");
	assert.deepEqual(a.asUser.at(-1), [...as, "answer", "t", "--words=use the --old flag,  please"]);
	assert.match(a.notes.at(-1)!.text, /^\/chief answer: refused: task t is FAILED\(launch\): answer is not allowed/);

	const calls = a.asUser.length;
	await a.chief("approve");
	assert.equal(a.notes.at(-1)!.text, "no approval request or decision is waiting");
	for (const args of ["drop q now", "answer t", "claim --takeover 1", "accept t", "status"]) {
		await a.chief(args);
		assert.match(a.notes.at(-1)!.text, /^usage: \/chief, \/chief setup \[--check\], or as the chief: /, args);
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
	await a.chief();
	writeFileSync(join(r.worktree, ".gitignore"), "node_modules/\ndist/\nlink\n.env\n");
	git(r.worktree, "add", ".gitignore");
	git(r.worktree, "commit", "-qm", "ignore outputs");
	mkdirSync(join(r.worktree, "node_modules"));
	mkdirSync(join(r.worktree, "dist"));
	writeFileSync(join(r.worktree, "dist", "output"), "output");
	symlinkSync("dist", join(r.worktree, "link"));
	writeFileSync(join(r.worktree, ".env"), "local");
	const head = git(r.repo, "rev-parse", "wt").trim();
	await a.chief("cleanup t");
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
	await a.chief();
	await a.chief("cleanup t");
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
	await a.chief();
	await a.chief("cleanup t");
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
	await a.chief();
	await a.chief("cleanup owner");
	assert.match(a.notes.at(-1)!.text, /!! cache/);
	assert.equal(existsSync(join(r.worktree, "cache")), true);
	await a.shutdown();
});

test("cleanup reports all refused tasks and rejects option-like task names", async () => {
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	const result = main(
		["--session", "a", "--generation", "1", "cleanup", "missing", "-bad"],
		systemRunner,
		r.repo,
		"user",
	);
	assert.equal(result.code, 1);
	assert.match(result.out, /task missing: refused:[\s\S]*task -bad: refused: task id "-bad"/);
	await a.chief("cleanup missing -bad");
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
	await a.chief();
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

test("/chief cleanup handles three worktrees and reports a refusal without stopping", async () => {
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
	await a.chief();
	const refused = main(
		["--session", "a", "--generation", "1", "cleanup", "one", "two", "three"],
		systemRunner,
		r.repo,
	);
	assert.equal(refused.code, 1);
	assert.equal(existsSync(r.worktree), true);
	await a.chief("cleanup one two three");
	assert.equal(a.notes.at(-1)!.type, "error");
	assert.match(
		a.sent.at(-1)!.message.content,
		/The user typed `\/chief cleanup one two three`:[\s\S]*task one:[\s\S]*task two:[\s\S]*task three:/,
	);
	assert.equal(existsSync(r.worktree), false);
	assert.equal(existsSync(join(r.worktrees, "two", "notes")), true);
	assert.equal(existsSync(join(r.worktrees, "three")), false);
	assert.match(a.sent.at(-1)!.message.content, /task one:[\s\S]*task two:[\s\S]*notes[\s\S]*task three:/);
	assert.doesNotMatch(a.notes.at(-1)!.text, /task one:/, "the result is shown once, in the message");
	await a.shutdown();
});

test("/chief cleanup, typed by the user, refuses untracked files and keeps the branch", async (t) => {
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
	await a.chief();
	const as = ["--session", "a", "--generation", "1"];
	assert.match(script(r.repo, ...as, "status").out, /^t: FAILED\(launch\) \(landing branch, run 1\)/);
	const types = () => r.events().map((e) => e.type);
	const before = types();

	assert.equal(
		script(r.repo, ...as, "cleanup", "t").out,
		"refused: removing a worktree is taken only from the user's own command or dialog; the user types `/chief cleanup <task>`",
	);

	writeFileSync(join(r.worktree, ".gitignore"), "cache/\n");
	git(r.worktree, "add", ".gitignore");
	git(r.worktree, "commit", "-q", "-m", "work");
	const head = git(r.repo, "rev-parse", "wt").trim();
	mkdirSync(join(r.worktree, "cache"));
	writeFileSync(join(r.worktree, "cache/big"), "x");
	git(r.repo, "config", "status.showUntrackedFiles", "no");
	writeFileSync(join(r.worktree, "notes.txt"), "x");
	await a.chief("cleanup t");
	assert.equal(a.notes.at(-1)!.type, "error");
	assert.match(
		a.notes.at(-1)!.text,
		/^\/chief cleanup: refused: worktree .* which a removal would lose; nothing was removed\. `git status --ignored` lists:\n\?\? notes\.txt$/,
	);
	assert.equal(readFileSync(join(r.worktree, "cache/big"), "utf8"), "x", "nothing was removed");
	assert.deepEqual(types(), before);
	rmSync(join(r.worktree, "notes.txt"));
	const notes = a.notes.length;
	await a.chief("cleanup t");
	assert.deepEqual(a.asUser.at(-1), [...as, "cleanup", "t"]);
	assert.equal(
		a.sent.at(-1)!.message.content,
		`The user typed \`/chief cleanup t\`: task t: worktree ${r.worktree} is removed, and branch wt is kept; the task is now ASKED(user)`,
	);
	assert.equal(a.notes.length, notes, "the result is shown once, in the message");
	assert.equal(existsSync(r.worktree), false);
	assert.equal(git(r.repo, "rev-parse", "wt").trim(), head, "the branch and its commit are kept");
	assert.doesNotMatch(git(r.repo, "worktree", "list"), /\/wt /);
	assert.deepEqual(types().slice(before.length), ["cleanup"]);
	assert.match(
		script(r.repo, ...as, "status").out,
		/^t: ASKED\(user\) \(landing branch, run 1\)\n {2}worktree .* was removed by the user's cleanup, and branch wt was kept/,
	);
	await a.shutdown();
});

test("/chief takes the lease beside an old batch run directory, an unfinished one included", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const batch = join(r.worktrees, ".batch");
	mkdirSync(join(batch, "run-1"), { recursive: true });
	const preflight = { at: r.ago(5), type: "preflight", version: 2, repo: r.repo, base: "main", tickets: [7] };
	writeFileSync(join(batch, "run-1", "events.jsonl"), `${JSON.stringify(preflight)}\n`);
	writeFileSync(join(batch, "current"), "run-1\n");
	const a = session("a", r.repo);
	await a.chief();
	assert.deepEqual(a.notes, [{ text: "chief lease: session a holds generation 1", type: "info" }]);
	assert.equal(leaseOf(r.repo).session, "a");
	await a.chief();
	assert.deepEqual(a.notes.at(-1), {
		text: `this session is the chief of ${r.repo} (generation 1)`,
		type: "info",
	});
	await a.shutdown();
});

test("the chief's lease records the guard state of its session: as it is at /chief, and after every /guard the user types", async (t) => {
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
	await a.chief();
	const as = ["--session", "a", "--generation", "1"];
	assert.deepEqual(a.asUser, [[...as, "guard", "off"]]);
	assert.deepEqual(guards(), []);
	assert.equal(leaseOf(r.repo).guarded, undefined);
	assert.match(
		told(a),
		/^Guard is off in this session: the runs you start now are unguarded, and a live run keeps the state it started with\.$/,
	);
	assert.deepEqual(a.notes, [{ text: "chief lease: session a holds generation 1", type: "info" }]);

	assert.match(script(r.repo, ...as, "guard", "on").out, /^refused: the guard state of the chief's session is taken/);

	await a.guard("on");
	assert.deepEqual(a.asUser.at(-1), [...as, "guard", "on"]);
	assert.deepEqual(guards(), [{ session: "a", generation: 1, guard: "on" }]);
	assert.equal(leaseOf(r.repo).guarded, true);
	assert.equal(
		a.sent.at(-1)!.message.content,
		"The user typed `/guard on`: chief lease: guard on; a run started from now is guarded, and a run that is live stays unguarded if it started so",
	);
	assert.equal(a.sent.at(-1)!.options, undefined);
	await a.chief();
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

	await other.chief();
	assert.deepEqual(other.asUser, [["--session", "other", "--generation", "2", "guard", "on"]]);
	assert.deepEqual(guards().at(-1), { session: "other", generation: 2, guard: "on" });
	assert.equal(leaseOf(r.repo).guarded, true);
	assert.match(told(other), /^Guard is on in this session: /);
	await other.shutdown();

	process.env.ME_PI_GUARD = "on";
	t.after(() => delete process.env.ME_PI_GUARD);
	const started = session("started", r.repo, { guard: true });
	delete process.env.ME_PI_GUARD;
	await started.chief();
	assert.deepEqual(guards().at(-1), { session: "started", generation: 3, guard: "on" });
	await started.shutdown();
});

test("a chief session that loads no guard records no guard state, and is told so; one displaced is told its /guard was not recorded", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	assert.deepEqual(a.asUser, []);
	assert.equal(r.events().length, 1, "only the claim");
	assert.equal(leaseOf(r.repo).guarded, undefined);
	assert.match(
		a.sent[0].message.content,
		/^No guard is loaded in this session, so none is recorded for a run: runs start unguarded\.$/m,
	);
	await a.shutdown();

	const b = session("b", r.repo, { guard: true });
	await b.chief();
	const c = session("c", r.worktree, { guard: true });
	c.confirm = () => true;
	await c.chief();
	const before = r.events().length;
	const sent = b.sent.length;
	await b.guard("off");
	assert.equal(r.events().length, before);
	assert.equal(b.sent.length, sent);
	assert.deepEqual(b.notes.at(-2), {
		text:
			"chief: guard off was not recorded for the runs this session starts, and is tried again: refused: session b (generation 2) does not hold the chief lease: session c holds it (generation 3, pid " +
			`${process.pid})`,
		type: "error",
	});
	assert.equal(leaseOf(r.repo).guarded, undefined);
	await c.shutdown();
	await b.shutdown();
});

test("a /guard on the lease could not record is tried again at every look, and until it is recorded the chief runs no bash and no chief tool, takes no /chief answer and is not woken", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, { guard: true });
	await a.chief();
	assert.equal(leaseOf(r.repo).guarded, undefined);
	assert.equal(await a.tool("bash", undefined), undefined, "with the lease as the session is, bash runs");

	a.fail = "guard";
	const sent = a.sent.length;
	await a.guard("on");
	assert.equal(leaseOf(r.repo).guarded, undefined);
	assert.equal(a.sent.length, sent, "the session is not told of a state that was not recorded");
	assert.deepEqual(a.notes.at(-2), {
		text: "chief: guard on was not recorded for the runs this session starts, and is tried again; until it is, this session runs no bash and no chief tool and takes no /chief answer, so it starts no run unguarded: error: boom",
		type: "error",
	});
	const blocked = await a.tool("bash", undefined);
	assert.equal(blocked.block, true);
	assert.match(
		blocked.reason,
		/^the chief runs no bash and no chief tool until the lease of .* records that guard is on in this session/,
	);
	const as = ["--session", "a", "--generation", "1"];
	const tries = () => a.asUser.filter((argv) => argv.at(-2) === "guard" && argv.at(-1) === "on").length;
	const first = tries();
	await a.chief("answer t go on");
	assert.equal(tries(), first + 1);
	assert.deepEqual(a.notes.at(-1), {
		text: "/chief answer: refused: the lease does not yet record that guard is on in this session, so the run this answer starts would be unguarded; nothing was recorded. Type it again once /guard on is recorded.",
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
	assert.equal((await a.tool("bash", undefined)).block, true);
	assert.equal(a.notes.length, notes);
	assert.equal(r.events().at(-1).type, "launch-failed", "the look still recorded what became of the run");
	assert.deepEqual(a.wakes(), []);

	a.fail = undefined;
	await tick(t);
	assert.equal(leaseOf(r.repo).guarded, true);
	assert.equal(r.events().at(-1).guard, "on");
	assert.equal(await a.tool("bash", undefined), undefined);
	assert.equal(a.wakes().length, 1);
	await a.chief("answer t go on");
	assert.deepEqual(a.asUser.at(-1), [...as, "answer", "t", "--words=go on"]);
	assert.match(a.notes.at(-1)!.text, /^\/chief answer: refused: task t is FAILED\(launch\): answer is not allowed/);

	a.fail = "guard";
	await a.guard("off");
	assert.equal(leaseOf(r.repo).guarded, true);
	assert.equal(await a.tool("bash", undefined), undefined);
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

test("the chief's widget shows one row per unfinished task, a live one with its last tool, and follows the streams", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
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
	await a.chief();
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
	await a.chief();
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
	await a.chief();
	r.seed(...r.launch("t", r.repo, "main", LIVE), ...r.launch("u", r.worktree, "wt", LIVE));
	stream(r, "t").add(toolLine("bash", { command: `echo ${MARKER}` }));
	stream(r, "u").add(toolLine(`tool${MARKER}`, { path: MARKER }));
	await tick(t, 2);
	assert.ok(a.widget()!.some((line) => line.includes(`echo ${MARKER}`)));
	r.seed({ type: "launch-failed", task: "t", run: 1, detail: "x" });
	await tick(t);
	assert.equal(a.wakes().length, 1);
	assert.equal(a.wakes()[0].message.content, "chief: status changed; call the `chief` tool with `status --short`.");
	await a.chief("drop zz");
	await a.shutdown();
	const said = JSON.stringify([a.sent, a.notes, a.entries]);
	assert.doesNotMatch(said, new RegExp(MARKER));
	assert.deepEqual(a.entries, []);
});

test("the widget goes when the lease is lost, and comes at the first look of a chief that reclaims", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "lease-claimed", session: "old", generation: 1, holder: GONE });
	r.seed(...r.launch("t", r.repo, "main", LIVE));
	stream(r, "t").add(toolLine("bash", { command: "npm run check" }));
	const a = session("a", r.repo);
	await a.chief();
	assert.equal(a.widget(), undefined);
	await tick(t);
	assert.match(a.widget()![0], /^ {2}⠿ t {2}run 1 · \d+s · bash npm run check$/);

	r.seed({ type: "lease-claimed", session: "b", generation: 3, holder: LIVE, takeover: true });
	await tick(t);
	assert.equal(a.widget(), undefined);
	assert.match(a.notes.at(-1)!.text, /no longer holds the chief lease/);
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

const ended = (r: ReturnType<typeof repository>, task: string, outcome: object) => [
	...r.launch(task, join(r.repo, task), task),
	{ type: "run-started", task, run: 1, wrapper: GONE, pi: GONE },
	{ type: "run-ended", task, run: 1, exit: 0, found: { branch: task, commit: "c", tree: "" }, ...outcome },
];

test("the pipeline is drawn while a task is gated and no run is live, and removed when nothing is unfinished", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...gatedTask(r, "gat"));
	const a = session("a", r.repo);
	await a.chief();
	await tick(t);
	assert.deepEqual(a.widget(), ["chief · main", "  · gat  gated #42"]);
	r.seed({ type: "drop", task: "gat" });
	await tick(t);
	assert.equal(a.widget(), undefined);
	await a.shutdown();
});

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
	await a.chief();
	await tick(t);
	const drawn = a.widget()!;
	assert.match(drawn[1], /^ {2}⠿ dep {2}run 1 · \d+s · bash npm run check$/);
	assert.deepEqual(
		[drawn[0], ...drawn.slice(2)],
		["chief · main", "  · rep  reported", "  · gat  gated #42", "  · q    waits for dep"],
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
	await a.chief();
	r.seed(
		{ type: "merge-intent", task: "mrg", intent: { id: "i", pr: 42, head, method: "merge" } },
		{ type: "merged", task: "mrg", intentId: "i", mergeCommit: head },
	);
	await tick(t);
	assert.deepEqual(a.widget(), [
		"chief · main",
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
	await a.chief();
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
	await a.chief();
	await tick(t);
	assert.deepEqual(a.widget(), [
		"  ● ask  asks you a question",
		"  · t1   queued",
		"  · t2   queued",
		"  · t3   queued",
		"chief · main",
		"  ● mwt  asks you a question",
		"  · gat  gated #42",
		"chief · dev",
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
	await a.chief();
	for (const task of done) r.seed(...merged(r, task));
	await tick(t);
	const drawn = a.widget()!;
	assert.match(drawn[2], /^ {2}⠿ live {2}run 1 · \d+s · starting$/);
	assert.deepEqual(
		[...drawn.slice(0, 2), ...drawn.slice(3)],
		[
			"chief · main",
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
	await a.chief();
	r.seed({ type: "accept", task: "acc", found: { branch: "acc", commit: "c", tree: "" } }, ...merged(r, "mrg"));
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
	await a.chief();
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
	await a.chief();
	await tick(t);
	assert.equal(a.widget()!.at(-1), "you: approve old (ctrl+alt+a) +1 more");
	await a.shutdown();
});

test("a waiting approval's row part and the you line are drawn in the warning colour", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...gatedTask(r, "mrq"), mergeRequest(r, "mrq"));
	const a = session("a", r.repo);
	await a.chief();
	await tick(t);
	a.colors = true;
	assert.deepEqual(a.widget(), [
		"chief · main",
		"  ● mrq  gated #42 · <warning>approval waiting (ctrl+alt+a)</>",
		"<warning>you: approve mrq (ctrl+alt+a)</>",
	]);
	await a.shutdown();
});

test("a task that waits on the user puts its you line in the warning colour", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(...ended(r, "ask", { outcome: "asked" }), { type: "escalate", task: "ask" });
	const a = session("a", r.repo);
	await a.chief();
	await tick(t);
	a.colors = true;
	assert.deepEqual(a.widget(), ["  ● ask  asks you a question", "<warning>you: ask asks you a question</>"]);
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
	await a.chief();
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

test("while it holds the lease, the editor's top border shows chief in neon green with no redundant footer", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	assert.equal(a.editor(), undefined);
	await a.start();
	assert.equal(a.editor(), undefined, "a session that is not the chief keeps Pi's editor");
	assert.equal(a.status(), undefined);

	await a.chief();
	const lines = a.drawEditor(60)!;
	assert.equal(stripVTControlCharacters(lines[0]), `${"─".repeat(52)} chief ─`);
	assert.equal(visibleWidth(lines[0]), 60);
	assert.equal(lines.at(-1), "─".repeat(60), "only the top border is drawn over");
	const editor = a.makeEditor();
	assert.equal(editor.embedWorkingStatus, true);
	editor.setWorkingStatusIndicator({ renderInBorder: () => "⠏ Working", renderSpinnerInBorder: () => "⠏" });
	assert.equal(stripVTControlCharacters(editor.render(60)[0]), `── ⠏ Working ${"─".repeat(39)} chief ─`);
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
	assert.equal(painted, `${"─".repeat(32)} \x1b[38;2;57;255;20mchief\x1b[39m ─`);
	assert.equal(visibleWidth(painted), 40);
	await a.shutdown();
});

test("the widget draws a row for each unfinished task with waiting approvals first and highlighted with its key", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const done = (task: string, outcome: object) => [
		...r.launch(task, join(r.repo, task), task),
		{ type: "run-started", task, run: 1, wrapper: GONE, pi: GONE },
		{ type: "run-ended", task, run: 1, exit: 0, found: { branch: task, commit: "c", tree: "" }, ...outcome },
	];
	r.seed(
		...done("acc", { outcome: "reported" }),
		{ type: "accept", task: "acc", found: { branch: "acc", commit: "c", tree: "" } },
		...done("drp", { outcome: "reported" }),
		{ type: "drop", task: "drp" },
		...done("rep", { outcome: "reported" }),
		...done("ask", { outcome: "asked" }),
		{ type: "escalate", task: "ask" },
		...done("bad", { outcome: "failed", reason: "provider", detail: "the last reply stopped with error: x" }),
		{ type: "task-added", task: "q", landing: "none" },
		...r.launch("live", r.repo, "main", LIVE),
		{ type: "run-started", task: "live", run: 1, wrapper: LIVE, pi: LIVE },
	);
	stream(r, "bad");
	writeFileSync(join(r.state, "tasks", "bad", "runs", "1", "report.md"), "DONE\n");
	stream(r, "live");
	const a = session("a", r.repo);
	await a.chief();
	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"rep",
		"--action=publish",
		"--target=artifact",
		"--reason=needed",
	);
	await tick(t);
	assert.equal(a.status(), undefined);
	assert.deepEqual(a.widget(), [
		"  ● rep   reported · approval waiting (ctrl+alt+a)",
		"  ● ask   asks you a question",
		"  ⠿ live  run 1 · 0s · starting",
		"  · bad   failed",
		"  · q     queued",
		"you: approve rep (ctrl+alt+a)",
	]);
	await a.shutdown();

	const b = session("b", r.repo);
	for (const task of ["rep", "ask", "bad", "q"]) r.seed({ type: "drop", task });
	r.seed(
		{
			type: "run-ended",
			task: "live",
			run: 1,
			exit: 0,
			found: { branch: "main", commit: "c", tree: "" },
			outcome: "reported",
		},
		{ type: "drop", task: "live" },
	);
	await b.chief();
	assert.equal(b.status(), undefined);
	assert.equal(b.widget(), undefined);
	await b.shutdown();
});

test("the widget takes finished and waiting on you from the script: a merged task is not shown, a gated one is, and one failed at the retry cap waits on you", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const head = git(r.worktree, "rev-parse", "HEAD").trim();
	const found = { branch: "wt", commit: head, tree: "" };
	const gated = (task: string) => [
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
	const failed = (run: number) => ({ type: "launch-failed", task: "cap", run, detail: "x" });
	r.seed(
		...gated("gat"),
		...gated("mrg"),
		{ type: "merge-intent", task: "mrg", intent: { id: "i", pr: 42, head, method: "merge" } },
		{ type: "merged", task: "mrg", intentId: "i", mergeCommit: head },
		...r.launch("cap", r.repo, "main"),
		failed(1),
		{ type: "round", task: "cap", session: "cap-2", launcher: GONE },
		failed(2),
		...r.launch("live", r.repo, "main", LIVE),
		{ type: "run-started", task: "live", run: 1, wrapper: LIVE, pi: LIVE },
	);
	stream(r, "live");
	const a = session("a", r.repo);
	await a.chief();
	await tick(t);
	assert.equal(a.status(), undefined);
	assert.deepEqual(a.widget(), [
		"chief · main",
		"  ● cap   failed at the retry cap",
		"  ⠿ live  run 1 · 0s · starting",
		"  · gat   gated #42",
		"you: cap failed at the retry cap",
	]);
	await a.shutdown();
});

test("in a narrow pane the border shortens the name, never wider than the pane, and is stripped of control characters", () => {
	assert.equal(borderLabel(60), `${"─".repeat(52)} chief ─`);
	assert.equal(borderLabel(10), "── chief ─");
	assert.equal(borderLabel(9), undefined);
	for (let width = 10; width < 70; width++) assert.equal(visibleWidth(borderLabel(width)!), width, `${width}`);
	assert.equal(labelBorder(`── ⠏ Working ${"─".repeat(10)}`), `── ⠏ Working ${"─".repeat(10)}`);
	for (let width = 24; width < 70; width++) {
		const line = labelBorder(`── ⠏ Working ${"─".repeat(width - 13)}`);
		assert.match(line, / chief ─$/, `labelled at ${width}`);
		assert.equal(visibleWidth(line), width, `as wide as the border at ${width}`);
	}
	assert.equal(labelBorder("─".repeat(9)), "─".repeat(9), "too narrow: the border as Pi drew it");
	assert.equal(labelBorder(`── ⠏ Working ${"─".repeat(67)}`), `── ⠏ Working ${"─".repeat(59)} chief ─`);
	assert.equal(labelBorder(`── ⠏ Working ${"─".repeat(11)}`), "── ⠏ Working ─── chief ─");
});

test("the border label reads chief with no emoji and drops when it cannot fit", () => {
	assert.equal(borderLabel(10), "── chief ─");
	assert.equal(borderLabel(9), undefined);
});

test("the border label paints chief in one colour, the border lines in the border's, as wide as the plain label", () => {
	const paint = { border: (text: string) => `[${text}]`, label: (text: string) => `<${text}>` };
	assert.equal(borderLabel(10, paint), "[── ]<chief>[ ─]");
	const ansi = (code: string) => (text: string) => `\u001b[${code}m${text}\u001b[39m`;
	const colours = { border: ansi("34"), label: ansi("38;2;57;255;20") };
	for (let width = 10; width < 50; width++) {
		const painted = borderLabel(width, colours)!;
		assert.equal(visibleWidth(painted), visibleWidth(borderLabel(width)!), `${width}`);
		assert.equal(stripVTControlCharacters(painted), borderLabel(width), `${width}`);
	}
});

test("both Pi's editor and an editor another extension set draw the label in neon green", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	a.colors = true;
	const painted = `${"─".repeat(32)} \x1b[38;2;57;255;20mchief\x1b[39m ─`;
	assert.equal(a.drawEditor(40)![0], painted);
	await a.shutdown();

	const b = session("b", r.repo);
	b.setEditor(() => ({ render: (width: number) => ["─".repeat(width)] }));
	await b.chief();
	b.colors = true;
	assert.equal(b.drawEditor(40)![0], painted);
	await b.shutdown();
});

test("the chief's label sits at the right end of the top border, after what Pi draws on the left, in both editors", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	assert.equal(labelBorder("─".repeat(80)), `${"─".repeat(72)} chief ─`);
	assert.equal(labelBorder("─".repeat(10)), "── chief ─");
	assert.equal(labelBorder(`── ⠏ Working ${"─".repeat(67)}`), `── ⠏ Working ${"─".repeat(59)} chief ─`);
	assert.equal(labelBorder(`── ⠏ Working ${"─".repeat(11)}`), "── ⠏ Working ─── chief ─");
	for (const width of [24, 80]) {
		assert.match(labelBorder(`── ⠏ Working ${"─".repeat(width - 13)}`), /^── ⠏ Working ─+ chief ─$/);
		assert.match(labelBorder("─".repeat(width)), /^─+ chief ─$/);
	}

	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	const editor = a.makeEditor();
	assert.equal(stripVTControlCharacters(editor.render(30)[0]), `${"─".repeat(22)} chief ─`);
	editor.setWorkingStatusIndicator({ renderInBorder: () => "⠏ Working", renderSpinnerInBorder: () => "⠏" });
	assert.equal(stripVTControlCharacters(editor.render(80)[0]), `── ⠏ Working ${"─".repeat(59)} chief ─`);
	await a.shutdown();

	const b = session("b", r.repo);
	b.setEditor(() => ({ render: (width: number) => ["─".repeat(width)] }));
	await b.chief();
	assert.equal(stripVTControlCharacters(b.drawEditor(30)![0]), `${"─".repeat(22)} chief ─`);
	assert.equal(stripVTControlCharacters(b.drawEditor(80)![0]), `${"─".repeat(72)} chief ─`);
	await b.shutdown();
});

test("the editor goes back to what it was on release, on the lease's loss and at the session's end", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	assert.notEqual(a.editor(), undefined);
	assert.equal(a.status(), undefined);
	await a.shutdown();
	assert.equal(a.editor(), undefined, "Pi's own editor again");
	assert.equal(a.status(), undefined);
	assert.equal(leaseOf(r.repo), undefined, "and the lease was released");

	const b = session("b", r.repo);
	await b.chief();
	r.seed({ type: "lease-claimed", session: "c", generation: 3, holder: LIVE, takeover: true });
	await tick(t);
	assert.match(b.notes.at(-1)!.text, /no longer holds the chief lease/);
	assert.equal(b.editor(), undefined);
	assert.equal(b.status(), undefined);
	await b.shutdown();
});

test("an editor another extension set is wrapped while the session is the chief, and is the editor again after", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	const theirs = () => ({ render: (width: number) => ["═".repeat(width), "their text", "═".repeat(width)] });
	a.setEditor(theirs);
	await a.chief();
	assert.notEqual(a.editor(), theirs);
	assert.deepEqual(a.drawEditor(40), ["═".repeat(40), "their text", "═".repeat(40)]);
	const dashed = () => ({ render: (width: number) => ["─".repeat(width), "their text", "~".repeat(width)] });
	await a.shutdown();
	assert.equal(a.editor(), theirs, "their editor, not Pi's, once the session is not the chief");

	const b = session("b", r.repo);
	b.setEditor(dashed);
	await b.chief();
	assert.deepEqual(b.drawEditor(40)!.map(stripVTControlCharacters), [
		`${"─".repeat(32)} chief ─`,
		"their text",
		"~".repeat(40),
	]);
	const later = () => ({ render: (width: number) => ["later".padEnd(width)] });
	b.setEditor(later);
	await b.shutdown();
	assert.equal(b.editor(), later);

	const c = session("c", r.repo);
	await c.chief();
	const kept = c.makeEditor();
	assert.match(stripVTControlCharacters(kept.render(40)[0]), /─ chief ─$/);
	c.setEditor(() => kept);
	await c.shutdown();
	assert.equal(kept.render(40)[0], "─".repeat(40));
});

test("the message that makes a session the chief is drawn as one line, expands to all it says, and the model is given all of it", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, { guard: true });
	await a.chief();
	const told = a.sent.find(({ message }) => message.details?.activation)!;
	assert.equal(a.sent.indexOf(told), 0);
	const index = a.sent.indexOf(told);
	assert.deepEqual(a.drawMessage(index), ["chief of repo (generation 1) · guard off · ctrl+o for the rules"]);
	const content: string = told.message.content;
	assert.deepEqual(a.drawMessage(index, true, 2000), [
		"chief of repo (generation 1) · guard off · ctrl+o for the rules",
		...content.split("\n"),
	]);
	assert.match(content, /^This session is the chief of \S+repo \(generation 1\)\.\nRead \S+SKILL\.md now/);
	assert.equal(content.split("\n").length, 7);
	assert.equal(a.drawMessage(index, false, 20)!.length, 1);
	assert.ok(visibleWidth(a.drawMessage(index, false, 20)![0]) <= 20);

	await a.guard("on");
	await a.chief();
	const again = a.sent.findLastIndex(({ message }) => message.details?.activation);
	assert.deepEqual(a.drawMessage(again), ["chief of repo (generation 1) · guard on · ctrl+o for the rules"]);
	const other = a.sent.findIndex(({ message }) => !message.details);
	assert.match(a.sent[other].message.content, /^The user typed `\/guard on`/);
	assert.equal(a.drawMessage(other, true), undefined, "expanded, a relayed command is drawn as Pi draws it");

	const b = session("b", repository().repo);
	await b.chief();
	assert.deepEqual(b.drawMessage(0), ["chief of repo (generation 1) · no guard loaded · ctrl+o for the rules"]);
	await a.shutdown();
	await b.shutdown();
});

test("every chief message is drawn collapsed as one muted line with no [chief] heading, and expands to all it says", async (t) => {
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
	await a.chief();
	const draw = (index: number, width = 200) => {
		const lines = a.drawMessage(index, false, width, COLORS)!;
		assert.equal(lines.length, 1);
		assert.match(lines[0], /^<muted>[^<]*<\/>$/, "one line in the muted colour");
		assert.doesNotMatch(lines[0], /\[chief\]/);
		return lines[0].slice("<muted>".length, -"</>".length);
	};

	await a.chief("cleanup one two");
	const cleanup = a.sent.length - 1;
	const content: string = a.sent[cleanup].message.content;
	assert.equal(content.split("\n").length, 2, content);
	assert.ok(content.includes(r.worktrees), "the model is given the full path");
	assert.equal(
		draw(cleanup),
		"chief: /chief cleanup one two: task one: worktree …/wt is removed, and branch wt is kept; the task is now ASKED(user) (+1 lines, ctrl+o)",
	);
	const narrow = draw(cleanup, 60);
	assert.ok(visibleWidth(narrow) <= 60, narrow);
	assert.match(narrow, /^chief: \/chief cleanup one two: .*… \(\+1 lines, ctrl\+o\)$/);
	assert.equal(a.drawMessage(cleanup, true), undefined, "expanded, Pi draws the full content as before");
	const tiny = draw(cleanup, 10);
	assert.ok(visibleWidth(tiny) <= 10, tiny);
	a.sent.push({
		message: {
			customType: "chief",
			content: `The user typed \`/chief cleanup x\`: task x:\tworktree \`${r.worktrees}/x\` (\x1b[31mred\x1b[0m) at ${r.worktrees}/y\r`,
			display: true,
		},
		options: undefined,
	});
	assert.equal(draw(a.sent.length - 1), "chief: /chief cleanup x: task x: worktree `…/x` (red) at …/y ");

	await a.guard("off");
	assert.equal(
		draw(a.sent.length - 1),
		"chief: /guard off: chief lease: guard off; a run started from now is unguarded, and a run that is live stays guarded if it started so",
	);

	r.seed(...r.launch("t", r.repo, "main"));
	await tick(t);
	const wake = a.sent.findIndex(({ options }) => options?.triggerTurn);
	assert.equal(draw(wake), "chief: status changed; call the `chief` tool with `status --short`.");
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
	await a.chief("approve t");
	const last = a.frames.findIndex((frame) => keyRow(frame)!.startsWith("[a] Approve"));
	assert.ok(last >= 0, "the box reached its last page");
	for (const frame of a.frames) assert.equal(body(frame)[0], "chief: t wants approval");
	return ["chief: t wants approval", ...a.frames.slice(0, last + 1).flatMap((frame) => body(frame).slice(1))];
}

const GUARD_CHECK_ENV = "ME_PI_CHIEF_GUARD_CHECK";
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
	"guard would block this command in the task's next run (force push): that run needs guard off in the chief's session (/guard off)";

test("the box shows the stored guard warning of a request whose command guard would block", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo, { guard: true });
	await a.chief();
	await a.guard("on");
	await a.chiefTool([
		"request",
		"t",
		"--action=push",
		"--target=feature",
		"--reason=needed",
		"--command=git push --force origin feature",
	]);
	assert.deepEqual(await shownBox(a), [
		"chief: t wants approval",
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
	await a.chief();
	await a.chiefTool([
		"request",
		"t",
		"--action=push",
		"--target=feature",
		"--reason=needed",
		"--command=git push --force origin feature",
	]);
	assert.deepEqual(await shownBox(a), [
		"chief: t wants approval",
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
	await a.chief();
	t.after(() => a.shutdown());
	await assert.rejects(
		a.chiefTool([...guardCheckedRequest, `--${GUARD_CHECK_ENV}=${JSON.stringify(forged)}`]),
		/Unknown option/,
	);
	await a.tools.chief.execute("call", {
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
	await a.chief();
	await a.guard("on");
	t.after(() => a.shutdown());
	await a.chiefTool(guardCheckedRequest);
	assert.ok((await shownBox(a)).includes(`Warning: ${JSON.stringify(GUARD_WARNING)}`));
	a.view = (out) => {
		const view = JSON.parse(out);
		view.tasks[0].branch = "stale-branch";
		return JSON.stringify(view);
	};
	await a.chiefTool(guardCheckedRequest);
	const box = await shownBox(a);
	assert.ok(box.includes(GUARD_PREVIEW));
	assert.equal(
		box.some((line) => line.startsWith("Warning:")),
		false,
	);
});

test("the box says a request without a command was not checked", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
	assert.equal(fileChecked(r.repo).code, 0);
	assert.deepEqual(await shownBox(a), [
		"chief: t wants approval",
		'Action: "push"',
		'Target: "feature"',
		'Not checked: "the request carries no command, so whether it can run was not checked"',
		'Reason: "needed"',
	]);
	await a.shutdown();
});

test("a warning in the box comes from the stored request, never from the chief's text", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "t", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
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

test("the merge box separates stored forge facts from the chief's words", async (t) => {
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
	await a.chief();
	assert.equal(a.boxes.length, 0);
	a.keys = [" ", " ", " ", "\x1b"];
	await a.chief("approve wt");
	assert.ok(a.boxes[0], "the merge box was drawn");
	const frames = a.boxes[0].join("\n");
	t.diagnostic(frames);
	assert.match(frames, /chief: wt wants to merge PR #42 into main/);
	assert.match(
		frames,
		/Fetched by the script:[\s\S]*ci: passed on attempt 2[\s\S]*Files changed: 3[\s\S]*https:\/\/github.com\/o\/r\/pull\/42/,
	);
	assert.match(
		frames,
		/What the chief decided on this task:[\s\S]*The chief's own words:[\s\S]*No open findings[\s\S]*Ship\\u001b\[31m this/,
	);
	assert.doesNotMatch(frames.split("The chief's own words:")[0], /No open findings|Ship/);
	assert.ok(!frames.includes("\x1b"));
	await a.shutdown();
});

test("the merge box lists the chief's answers on the task from the stored record, escaped, in their own section", async (t) => {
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
			by: "chief",
			question: "which flag?",
			words: "use --old\x1b[31m, as \u202ethe code does",
			source: { kind: "repo", ref: "src/flags.ts:12" },
			model: "prov/chief-m",
		},
		...launched(2),
		{
			type: "answer",
			task: "wt",
			session: "t-1",
			launcher: GONE,
			by: "chief",
			question: "which name?",
			words: "greet",
			source: { kind: "issue", ref: "#227" },
			model: "prov/chief-m",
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
	await a.chief();
	a.keys = [" ", " ", " ", " ", "\x1b"];
	await a.chief("approve wt");
	assert.ok(a.boxes[0], "the merge box was drawn");
	const frames = a.boxes[0].join("\n");
	t.diagnostic(frames);
	const decided = frames.slice(
		frames.indexOf("What the chief decided on this task:"),
		frames.indexOf("The chief's own words:"),
	);
	for (const line of [
		'Answer 1 (run 1, model "prov/chief-m", source repo "src/flags.ts:12")',
		'Asked: "which flag?"',
		'Answered: "use --old\\u001b[31m, as \\u202ethe code does"',
		'Answer 2 (run 2, model "prov/chief-m", source issue "#227")',
		'Asked: "which name?"',
		'Answered: "greet"',
	])
		assert.ok(decided.includes(line), `the section lacks: ${line}\n${decided}`);
	assert.doesNotMatch(frames.split("What the chief decided on this task:")[0], /which flag|greet/);
	assert.ok(!frames.includes("\x1b") && !frames.includes("\u202e"));
	await a.shutdown();
});

test("the merge box says the chief decided nothing when the task has no chief answer", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const head = git(r.worktree, "rev-parse", "HEAD").trim();
	const found = { branch: "wt", commit: head, tree: "" };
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
		{ type: "gate", task: "wt", gate: { pr: 42, head, review: "ok", facts: [], mergeFacts: [] } },
		{
			type: "approval-request",
			task: "wt",
			id: "merge",
			action: "merge",
			target: "PR #42",
			reason: "Ship it",
			merge: { pr: 42, base: "main", head, review: "ok", facts: [] },
		},
	);
	const a = session("a", r.repo);
	await a.chief();
	a.keys = [" ", "\x1b"];
	await a.chief("approve wt");
	const frames = a.boxes[0].join("\n");
	assert.match(frames, /What the chief decided on this task:\n(?:.*\n)*?.*No answer by the chief on this task\./);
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
	await a.chief();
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
	await a.chief("approve a");
	const pages = a.frames.map((frame) => body(frame));
	t.diagnostic(a.frames.map((frame) => frame.join("\n")).join("\n\n"));
	const last = a.frames.findIndex((frame) => keyRow(frame)!.startsWith("[a] Approve"));
	assert.ok(last > 0, "the box was paged before an approving key");
	for (const frame of a.frames.slice(0, last)) assert.equal(keyRow(frame), "[space] More  [Esc] Later");
	for (const page of pages) assert.equal(page[0], "chief: tasks a, b, c want to merge when green");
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
			`The user's words, as the chief filed them: "merge a, b and c when green\\u202e"`,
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

const chiefSkill = readFileSync(join(import.meta.dirname, "../packages/pi-chief/SKILL.md"), "utf8");
const quoted = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

test("the activation text and the wake message carry session facts and restate none of the skill's rules", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, { guard: true });
	await a.chief();
	const activation: string = a.sent[0].message.content;
	r.seed(...r.launch("t", r.repo, "main"));
	await tick(t);
	const wake: string = a.wakes()[0].message.content;
	t.diagnostic(`activation:\n${activation}`);
	t.diagnostic(`wake:\n${wake}`);

	for (const text of [activation, wake])
		assert.doesNotMatch(
			text,
			/request <task>|gate <task>|hold <task>|--merge-when-green|accept <task>|round <task>|\/chief |never an approval|protected action/,
		);
	assert.match(chiefSkill, /Only the user approves a protected action \(a merge into a protected base included\)/);
	assert.deepEqual(quoted(wake), ["chief", "status --short"]);
	assert.match(chiefSkill, /Run `status --short` first on every wake/);
	for (const said of [
		"propose <task> drop",
		"propose <task> lift",
		"propose <task> cleanup",
		"propose <task> answer --suggestion <your answer>",
	])
		assert.ok(chiefSkill.includes(`\`${said}\``), said);
	assert.match(activation, /^Read \S+SKILL\.md now, before anything else\.$/m);
	assert.doesNotMatch(activation, /withdraw <task>/);
	assert.equal(wake.split("\n").length, 1);
	assert.ok(wake.length <= 80, `${wake.length} columns`);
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
	await a.chief();
	r.seed(...r.launch("t", r.repo, "main", LIVE));
	await tick(t);
	assert.match(a.widget()![0], /^ {2}⠿ t {2}run 1 · \d+s · read real\.ts$/);
	await a.shutdown();
});

test("the chief tool runs a script command as the session that holds the lease, with no session or generation given", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	assert.equal(a.tools.chief, undefined, "a session that is not the chief has no chief tool");
	await a.chief();
	assert.deepEqual((await a.chiefTool(["status"])).content, [{ type: "text", text: "no tasks" }]);
	mkdirSync(r.notes, { recursive: true });
	writeFileSync(join(r.notes, "brief.md"), "Goal: x\nDone when: y\nLanding: none\nScope: z\n");
	await a.chiefTool(["add", "t", "--landing", "none", "--brief", join(r.notes, "brief.md")]);
	assert.match((await a.chiefTool(["status", "--full"])).content[0].text, /^t: QUEUED/);
	await assert.rejects(a.chiefTool(["attach", "t"]), /^Error: refused: attach is the user's, typed at a terminal/);
	await assert.rejects(
		a.chiefTool(["drop", "t"]),
		/^Error: refused: drop is the user's: call \["propose", "<task>", "drop"\] to put it to the user in a box, or the user types `\/chief drop <task>`$/,
	);
	assert.match((await a.chiefTool(["status", "--full"])).content[0].text, /^t: QUEUED/);
	await a.shutdown();
});

const NOT_CHIEFS = [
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
];
const CHIEF_CALLABLE = [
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
	"reconcile",
	"withdraw",
	"help",
];

test("the chief tool's help lists only the chief's commands, in tool-arg syntax, without running the script", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	const text = async (args: string[]) => (await a.chiefTool(args)).content[0].text as string;
	for (const args of [["help"], ["--help"], ["-h"]]) {
		const out = await text(args);
		for (const command of CHIEF_CALLABLE) assert.match(out, new RegExp(`^ {2}${command}\\b`, "m"), command);
		for (const command of NOT_CHIEFS) assert.doesNotMatch(out, new RegExp(`^ {2}${command}\\b`, "m"), command);
		assert.doesNotMatch(out, /--session|--generation|cli\.ts/);
		assert.match(out, /^ {2}status \[--short \| --full \| --all \| <task>\]$/m);
		assert.match(out, /^ {2}gate <task> --review <line>$/m);
	}
	const add = await text(["add", "--help"]);
	assert.match(add, /^usage: add <task> --landing <landing> --brief <file>/);
	assert.equal(await text(["help", "add"]), add);
	assert.equal(await text(["add", "-h"]), add);
	for (const command of CHIEF_CALLABLE) {
		const usage = await text(["help", command]);
		assert.match(usage, new RegExp(`^usage: ${command}\\b`), command);
		assert.doesNotMatch(usage, /--session|--generation|cli\.ts/, command);
	}
	assert.equal(await text(["help", "--help"]), await text(["help", "help"]));
	await assert.rejects(a.chiefTool(["help", "claim"]), /^Error: refused: claim is managed automatically/);
	await assert.rejects(a.chiefTool(["help", "add", "x"]), /^Error: refused: usage: help \[command\]/);
	assert.deepEqual(a.scripts, []);
	await a.shutdown();
});

test("the chief tool refuses a command that is not the chief's with a one-line redirect, without running the script", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	const cases: [string[], RegExp][] = [
		[
			["state"],
			/^Error: refused: state is the extension's own read; call \["status", "--short"\] or \["status", "<task>"\]$/,
		],
		[["ci"], /^Error: refused: ci is the extension's own read; call \["status", "--short"\]/],
		[
			["drop", "t"],
			/^Error: refused: drop is the user's: call \["propose", "<task>", "drop"\] to put it to the user in a box, or the user types `\/chief drop <task>`$/,
		],
		[
			["lift", "t"],
			/^Error: refused: lift is the user's: call \["propose", "<task>", "lift"\] to put it to the user in a box, or the user types `\/chief lift <task>`$/,
		],
		[
			["cleanup", "t"],
			/^Error: refused: cleanup is the user's: call \["propose", "<task>", "cleanup"\] to put it to the user in a box, or the user types `\/chief cleanup <task>`$/,
		],
		[["approve", "t"], /^Error: refused: approve is the user's: the user types `\/chief approve <task>`$/],
		[
			["attach", "t"],
			/^Error: refused: attach is the user's, typed at a terminal of their own: `node .*chief-cli\.mjs attach <task>`$/,
		],
		[["claim"], /^Error: refused: claim is managed automatically by \/chief or \/guard$/],
		[["release"], /^Error: refused: release is managed automatically by \/chief or \/guard$/],
		[["guard", "on"], /^Error: refused: guard is managed automatically by \/chief or \/guard$/],
		[["resolve", "t"], /^Error: refused: resolve is managed automatically by \/chief or \/guard$/],
		[["report"], /^Error: refused: unknown chief command report; call \["help"\] for chief commands$/],
		[["--session", "x", "status"], /^Error: refused: unknown chief command --session; call \["help"\]/],
	];
	for (const [args, expected] of cases) {
		const call = a.chiefTool(args);
		await assert.rejects(call, expected, args.join(" "));
		await call.catch((error: Error) => assert.doesNotMatch(error.message, /\n/, args.join(" ")));
	}
	assert.deepEqual(a.scripts, []);
	assert.deepEqual((await a.chiefTool(["status"])).content, [{ type: "text", text: "no tasks" }]);
	assert.equal(a.scripts.length, 1);
	await a.shutdown();
});

test("the chief tool reads bare status as status --short, and status --full as the full status", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	mkdirSync(r.notes, { recursive: true });
	writeFileSync(join(r.notes, "brief.md"), "Goal: x\nDone when: y\nLanding: none\nScope: z\n");
	await a.chiefTool(["add", "t", "--landing", "none", "--brief", join(r.notes, "brief.md")]);
	await a.chiefTool(["add", "u", "--landing", "none", "--brief", join(r.notes, "brief.md")]);
	const text = async (args: string[]) => (await a.chiefTool(args)).content[0].text;
	const short = await text(["status", "--short"]);
	assert.match(short, /^needs the chief:\n {2}t: QUEUED \| next: launch t/);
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

test("a chief tool call is stopped when its turn is aborted", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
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
		const call = a.chiefTool(["status"], abort.signal);
		setTimeout(() => abort.abort(), 300);
		await assert.rejects(call, /abort/i);
	} finally {
		holder.kill("SIGKILL");
	}
	await a.shutdown();
});

test("the chief tool of a session that lost the lease is refused by the script, and records nothing", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	r.seed({ type: "lease-claimed", session: "b", generation: 2, holder: LIVE, takeover: true });
	const events = r.events().length;
	await assert.rejects(
		a.chiefTool(["status"]),
		/^Error: refused: session a \(generation 1\) does not hold the chief lease: session b holds it \(generation 2/,
	);
	assert.equal(r.events().length, events);
	await tick(t);
	await assert.rejects(a.chiefTool(["status"]), /this session is not the chief/);
	await a.shutdown();
});

test("the chief tool is blocked, as bash is, while the lease does not record that guard is on", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo, { guard: true });
	await a.chief();
	assert.equal(await a.tool("chief", undefined), undefined);
	a.fail = "guard";
	await a.guard("on");
	const blocked = await a.tool("chief", undefined);
	assert.equal(blocked.block, true);
	assert.match(
		blocked.reason,
		/^the chief runs no bash and no chief tool until the lease of .* records that guard is on/,
	);
	a.fail = undefined;
	await tick(t);
	assert.equal(await a.tool("chief", undefined), undefined);
	await a.shutdown();
});

test("the chief tool's output shows its first lines, and all of them expanded", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
	const draw = (expanded: boolean) =>
		a.tools.chief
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
	const failed = a.tools.chief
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
	await a.chief();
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
	await a.chief();
	await tick(t);
	assert.match(a.widget()![0], / · bash npm test$/);
	s.add(
		toolLine("edit", { path: "/Users/mmo/fun/agm/me-pi.worktrees/alpha/packages/pi-chief/extensions/chief-ui.ts" }),
	);
	await tick(t);
	assert.match(a.widget()![0], / · edit packages\/pi-chief\/extensions\/chief-ui\.ts$/);
	s.add(toolLine("read", { path: join(r.repo, "packages/pi-workers/extensions/delegate-config.ts") }));
	await tick(t);
	assert.match(a.widget()![0], / · read …\/extensions\/delegate-config\.ts$/);
	s.add(toolLine("bash", { command: `mkdir -p ${join(r.state, "tasks", "alpha", "runs", "1")}` }));
	await tick(t);
	assert.match(a.widget()![0], / · bash mkdir -p runs\/1$/);
	await a.shutdown();
});

test("calling the chief tool refreshes the widget immediately without waiting for the poll tick", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	assert.equal(a.widget(), undefined);
	assert.equal(a.status(), undefined);
	mkdirSync(r.notes, { recursive: true });
	writeFileSync(join(r.notes, "brief.md"), "Goal: x\nDone when: y\nLanding: none\nScope: z\n");
	await a.chiefTool(["add", "q", "--landing", "none", "--brief", join(r.notes, "brief.md")]);
	assert.equal(a.status(), undefined);
	assert.deepEqual(a.widget(), ["  · q  queued"]);
	await a.shutdown();
});

test("a task that finishes and is accepted during the chief's busy turn does not trigger a spurious wake after the turn", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const a = session("a", r.repo);
	await a.chief();
	const head = git(r.repo, "rev-parse", "HEAD").trim();
	const found = { branch: "main", commit: head, tree: "" };
	r.seed(...r.launch("t", r.repo, "main", LIVE), { type: "run-started", task: "t", run: 1, wrapper: LIVE, pi: LIVE });
	await tick(t);
	assert.deepEqual(a.wakes(), []);
	a.idle = false;
	r.seed({ type: "run-ended", task: "t", run: 1, exit: 0, outcome: "reported", found });
	await a.chiefTool(["accept", "t"]);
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
	const r = repository({ configured: false });
	const config = join(r.state, "config.json");
	if (env)
		for (const name of [".env", ".env.local", ".envrc", ".envelope"]) {
			writeFileSync(join(r.repo, name), "SECRET=sentinel\n");
			chmodSync(join(r.repo, name), 0o000);
		}
	const runner = forge ? ({ ...systemRunner, forge } as typeof systemRunner) : systemRunner;
	return { ...r, config, runner };
}

const latest = (a: ReturnType<typeof session>) => a.sent.at(-1)!.message.content as string;

test("/chief setup --check reports config, forge, default branch, methods against the forge and .env* names, opening no .env and running nothing", async () => {
	const r = setupRepo();
	mkdirSync(r.state, { recursive: true });
	const marker = join(ROOT, `setup-ran-${repos}`);
	const text = `${JSON.stringify({ taskMergeMethod: "rebase", setupCommand: `touch ${marker}`, teardownCommand: `touch ${marker}` })}\n`;
	writeFileSync(r.config, text);
	const a = session("a", r.repo, { runner: r.runner });
	await a.chief("setup --check");
	assert.equal(
		latest(a),
		[
			"The user typed `/chief setup --check`: a problem was found",
			`config.json: ${r.config}: valid`,
			"forge: TestForge, read with a stub, on remote origin",
			"default branch: main",
			"merge methods the forge allows on main: merge, squash",
			"history: not read (origin/main is missing)",
			"taskMergeMethod: rebase (set in config.json): NOT allowed by the forge, which allows merge, squash",
			"specMergeMethod: merge (built-in default; config.json does not set it): allowed by the forge",
			".env* files (names only, never opened): .env, .env.local",
		].join("\n"),
	);
	assert.deepEqual(a.notes.at(-1), { text: "/chief setup --check: error", type: "error" });
	assert.equal(existsSync(marker), false, "no setupCommand or teardownCommand ran");
	assert.equal(readFileSync(r.config, "utf8"), text, "config.json is unchanged");
	assert.deepEqual(a.dialogs, []);
	assert.deepEqual(a.asUser, []);
	assert.equal(existsSync(join(r.state, "events.jsonl")), false, "nothing was recorded");

	writeFileSync(r.config, `${JSON.stringify({ teardownCommand: " " })}\n`);
	await a.chief("setup --check");
	assert.match(latest(a), /\nconfig\.json: .*: invalid: config\.json: teardownCommand must be a non-empty string\n/);
	assert.match(latest(a), /\ntaskMergeMethod: not checked, config\.json is invalid\n/);

	rmSync(r.config);
	const ruled = setupRepo({
		forge: setupForge(["merge", "squash", "rebase"], {
			branchRules: () => ({ prOnly: true, checks: [], upToDate: false, mergeMethods: ["squash", "rebase"] }),
		}),
		env: false,
	});
	const b = session("b", ruled.repo, { runner: ruled.runner });
	await b.chief("setup --check");
	assert.match(latest(b), /^The user typed `\/chief setup --check`: a problem was found\n/);
	assert.match(latest(b), new RegExp(`\\nconfig\\.json: ${ruled.config}: absent\\n`));
	assert.match(latest(b), /\nmerge methods the forge allows on main: squash, rebase\n/);
	assert.match(
		latest(b),
		/\ntaskMergeMethod: squash \(built-in default; config\.json does not set it\): allowed by the forge\n/,
	);
	assert.match(
		latest(b),
		/\nspecMergeMethod: merge \(built-in default; config\.json does not set it\): NOT allowed by the forge, which allows squash, rebase\n/,
	);
	assert.match(latest(b), /\n\.env\* files \(names only, never opened\): none$/);
	assert.equal(existsSync(ruled.config), false);
});

test("/chief setup --check without a forge adapter or with unreadable forge settings says what it could not check", async () => {
	const r = setupRepo({ forge: undefined, env: false });
	const a = session("a", r.repo);
	await a.chief("setup --check");
	assert.equal(
		latest(a),
		[
			"The user typed `/chief setup --check`: no error, and some lines need your attention",
			`config.json: ${r.config}: absent`,
			"forge: no forge adapter: remote origin is missing or on a host with no adapter",
			"default branch: unknown: no forge adapter",
			"merge methods the forge allows: unknown",
			"not checked: no forge adapter, so the merge methods cannot be checked",
			"history: not read (the default branch is unknown)",
			"taskMergeMethod: squash (built-in default; config.json does not set it): cannot be checked against the forge",
			"specMergeMethod: merge (built-in default; config.json does not set it): cannot be checked against the forge",
			".env* files (names only, never opened): none",
		].join("\n"),
	);
	assert.deepEqual(a.notes.at(-1), { text: "/chief setup --check: warning", type: "warning" });

	const unread = setupRepo({ forge: setupForge(null), env: false });
	const b = session("b", unread.repo, { runner: unread.runner });
	await b.chief("setup --check");
	assert.match(latest(b), /\nnot checked: the forge's merge settings could not be read\n/);
	assert.match(latest(b), /\ntaskMergeMethod: squash .*: cannot be checked against the forge\n/);
});

test("/chief setup asks for both merge methods from the forge's allowed ones and writes the starter only on confirmation", async () => {
	const r = setupRepo();
	const a = session("a", r.repo, { runner: r.runner });
	a.selects = ["merge", "squash"];
	const asked: string[] = [];
	a.confirm = () => {
		asked.push(a.dialogs.at(-1)!.title);
		return false;
	};
	await a.chief("setup");
	assert.match(latest(a), /^The user typed `\/chief setup`: no error, and some lines need your attention\n/);
	assert.deepEqual(
		a.dialogs.map(({ kind, title }) => [kind, title.split("\n")[0]]),
		[
			["select", "taskMergeMethod: how `merge` merges a task's PR"],
			["select", "specMergeMethod: how `merge` merges a PR whose head is another task's base (a spec PR)"],
			["confirm", `Write ${r.config}?`],
		],
	);
	assert.deepEqual(
		a.dialogs.filter(({ kind }) => kind === "select").map(({ message }) => message),
		[
			"squash: one commit per PR on the default branch (built-in default) merge: a merge commit per PR, its commits kept",
			"merge: a merge commit per PR, its commits kept (built-in default) squash: one commit per PR on the default branch",
		],
		"only the methods the forge allows are offered, the built-in default first",
	);
	assert.deepEqual(a.dialogs[0].title.split("\n").slice(1), [
		"- squash: one commit per PR; the PR's own commits drop out of the default branch. Pick it for one clean commit per PR.",
		"- merge: a merge commit; the PR's commits stay bisectable and revertable, and the first-parent log shows one entry per PR. Pick it to keep each commit.",
	]);
	const starter = {
		taskMergeMethod: "merge",
		specMergeMethod: "squash",
		setupCommand: 'test -f .env || cp "$CHIEF_MAIN_CHECKOUT/.env" .env',
		contractNotes: ["Never read, print, or edit .env* files."],
	};
	assert.equal(a.dialogs.at(-1)!.message, `${JSON.stringify(starter, null, 2)}\n`);
	assert.deepEqual(asked, [`Write ${r.config}?`]);
	assert.equal(existsSync(r.config), false, "declined: nothing was written");
	assert.deepEqual(a.notes.at(-1), { text: "/chief setup: nothing was written", type: "info" });

	a.dialogs.length = 0;
	a.selects = ["squash", "merge"];
	a.confirm = () => true;
	await a.chief("setup");
	assert.deepEqual(JSON.parse(readFileSync(r.config, "utf8")), {
		...starter,
		taskMergeMethod: "squash",
		specMergeMethod: "merge",
	});
	assert.equal(statSync(r.config).mode & 0o777, 0o600);
	assert.equal(statSync(r.state).mode & 0o777, 0o700);
	assert.equal(
		latest(a),
		`The user typed \`/chief setup\` and wrote ${r.config}:\n${readFileSync(r.config, "utf8").trimEnd()}`,
	);
	assert.deepEqual(a.asUser, [], "no script command ran");
	assert.equal(existsSync(join(r.state, "events.jsonl")), false);

	const plain = setupRepo({ env: false });
	const b = session("b", plain.repo, { runner: plain.runner });
	b.selects = ["squash", undefined];
	b.confirm = () => true;
	await b.chief("setup");
	assert.deepEqual(b.notes.at(-1), {
		text: "/chief setup: no specMergeMethod was chosen; nothing was written",
		type: "warning",
	});
	assert.equal(existsSync(plain.config), false);
	b.selects = ["squash", "merge"];
	await b.chief("setup");
	assert.deepEqual(JSON.parse(readFileSync(plain.config, "utf8")), {
		taskMergeMethod: "squash",
		specMergeMethod: "merge",
	});
});

test("/chief setup puts the method history recommends first, tagged with its evidence, and reports it in --check", async () => {
	const r = setupRepo({ env: false });
	for (let n = 1; n <= 10; n++) git(r.repo, "commit", "-q", "--allow-empty", "-m", `feat: task ${n} (#${n})`);
	git(r.repo, "update-ref", "refs/remotes/origin/main", "HEAD");
	const a = session("a", r.repo, { runner: r.runner });
	await a.chief("setup --check");
	assert.match(
		latest(a),
		/\nhistory: taskMergeMethod squash \(10 of 10 PRs\); specMergeMethod no clear evidence \(no spec PR merge found\); read from the last 11 first-parent commits of origin\/main; rebase cannot be told from direct pushes\n/,
	);
	a.selects = ["squash", "merge"];
	a.confirm = () => false;
	await a.chief("setup");
	assert.deepEqual(
		a.dialogs.filter(({ kind }) => kind === "select").map(({ message }) => message),
		[
			"squash: one commit per PR on the default branch (recommended: 10 of 10 PRs) merge: a merge commit per PR, its commits kept",
			"merge: a merge commit per PR, its commits kept (built-in default) squash: one commit per PR on the default branch",
		],
	);
});

test("/chief setup keeps an existing config.json unless the user confirms the overwrite", async () => {
	const r = setupRepo({ env: false });
	mkdirSync(r.state, { recursive: true });
	const old = `${JSON.stringify({ setupCommand: "true" })}\n`;
	writeFileSync(r.config, old);
	const a = session("a", r.repo, { runner: r.runner });
	a.selects = ["merge", "merge"];
	await a.chief("setup");
	assert.deepEqual(
		a.dialogs.map(({ kind, title }) => [kind, title]),
		[["confirm", `Overwrite ${r.config}?`]],
		"no method is asked before the overwrite is confirmed",
	);
	assert.equal(readFileSync(r.config, "utf8"), old);
	assert.deepEqual(a.notes.at(-1), { text: `/chief setup: ${r.config} was kept; nothing was written`, type: "info" });

	let answers = [true, false];
	a.confirm = () => answers.shift()!;
	await a.chief("setup");
	assert.equal(readFileSync(r.config, "utf8"), old, "the overwrite confirmed, the write declined: kept");

	answers = [true, true];
	a.selects = ["squash", "merge"];
	await a.chief("setup");
	assert.deepEqual(JSON.parse(readFileSync(r.config, "utf8")), {
		taskMergeMethod: "squash",
		specMergeMethod: "merge",
	});
});

test("/chief setup without a forge adapter warns before offering every method, and stops when the user declines", async () => {
	const r = setupRepo({ forge: undefined, env: false });
	const a = session("a", r.repo);
	await a.chief("setup");
	assert.deepEqual(
		a.dialogs.map(({ kind, title }) => [kind, title]),
		[["confirm", "Choose merge methods that cannot be fully checked?"]],
	);
	assert.match(a.dialogs[0].message!, /^Chief could not check everything the forge allows \(no forge adapter/);
	assert.deepEqual(a.notes.at(-1), {
		text: "/chief setup: you did not choose merge methods that cannot be fully checked; nothing was written",
		type: "warning",
	});
	a.confirm = () => true;
	a.selects = ["rebase", "merge"];
	a.dialogs.length = 0;
	await a.chief("setup");
	assert.deepEqual(
		a.dialogs.filter(({ kind }) => kind === "select").map(({ message }) => message),
		[
			"squash: one commit per PR on the default branch (built-in default) merge: a merge commit per PR, its commits kept rebase: the PR's commits replayed, linear",
			"merge: a merge commit per PR, its commits kept (built-in default) squash: one commit per PR on the default branch rebase: the PR's commits replayed, linear",
		],
	);
	assert.deepEqual(JSON.parse(readFileSync(r.config, "utf8")), {
		taskMergeMethod: "rebase",
		specMergeMethod: "merge",
	});
});

test("setup is the user's typed /chief setup: the chief tool and the script refuse it, and a mode that cannot ask refuses the writer", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = setupRepo({ env: false });
	const a = session("a", r.repo, { runner: r.runner });
	await a.chief();
	const refusal =
		"setup is the user's: the user types `/chief setup` or `/chief setup --check` in Pi; pi-chief writes config.json only from the typed `/chief setup`";
	for (const args of [["setup"], ["setup", "--check"], ["help", "setup"]])
		await assert.rejects(a.chiefTool(args), { message: `refused: ${refusal}` }, args.join(" "));
	assert.deepEqual(a.scripts, []);
	for (const argv of [["setup"], ["--session", "a", "--generation", "1", "setup", "--check"]])
		for (const caller of ["chief", "user"] as const)
			assert.deepEqual(main(argv, r.runner, r.repo, caller), { code: 1, out: `refused: ${refusal}` });
	const cli = spawnSync(process.execPath, [CHIEF_CLI, "setup"], { cwd: r.repo, encoding: "utf8" });
	assert.equal(cli.status, 1);
	assert.equal(cli.stdout, `refused: ${refusal}\n`);
	assert.equal(existsSync(r.config), false);
	await a.shutdown();

	for (const mode of ["print", "json", "rpc"]) {
		const b = session("b", r.repo, { mode, runner: r.runner });
		b.confirm = () => true;
		b.selects = ["merge", "merge"];
		await assert.rejects(
			b.chief("setup"),
			/^Error: \/chief setup is refused: it asks you to choose and confirm, and only an interactive session can; type \/chief setup --check for the read-only report$/,
		);
		const printed: string[] = [];
		const write = process.stdout.write;
		process.stdout.write = ((chunk: string) => printed.push(chunk)) as typeof write;
		try {
			await b.chief("setup --check");
		} finally {
			process.stdout.write = write;
		}
		assert.match(latest(b), /^The user typed `\/chief setup --check`: /);
		assert.deepEqual(printed, mode === "print" ? [`${latest(b)}\n`] : [], mode);
		assert.deepEqual(b.dialogs, []);
	}
	const c = session("c", r.repo, { runner: r.runner });
	await c.chief("setup now");
	assert.deepEqual(c.notes.at(-1), { text: "usage: /chief setup, or /chief setup --check", type: "warning" });
	await c.chief("setup   --check");
	assert.match(latest(c), /^The user typed `\/chief setup --check`: /);
	assert.equal(existsSync(r.config), false);
});

test("the config.json hint names the path and /chief setup once per activation, at /chief or at the first add without it", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository({ configured: false });
	const hint = `chief: there is no config.json at ${join(r.state, "config.json")}, so merges use the built-in methods (taskMergeMethod squash, specMergeMethod merge); type /chief setup to choose them, or /chief setup --check to inspect`;
	const a = session("a", r.repo);
	await a.chief();
	assert.deepEqual(a.notes, [
		{ text: "chief lease: session a holds generation 1", type: "info" },
		{ text: hint, type: "warning" },
	]);
	await a.chief();
	mkdirSync(r.notes, { recursive: true });
	writeFileSync(join(r.notes, "brief.md"), "Goal: x\nDone when: y\nLanding: none\nScope: z\n");
	await a.chiefTool(["add", "t", "--landing", "none", "--brief", join(r.notes, "brief.md")]);
	assert.equal(a.notes.filter((note) => note.text === hint).length, 1, "once per activation");
	await a.shutdown();

	writeFileSync(join(r.state, "config.json"), "{}\n");
	const b = session("b", r.repo);
	await b.chief();
	assert.equal(b.notes.filter((note) => note.text === hint).length, 0, "config.json is there: no hint");
	rmSync(join(r.state, "config.json"));
	await b.chiefTool(["add", "u", "--landing", "none", "--brief", join(r.notes, "brief.md")]);
	await b.chiefTool(["add", "v", "--landing", "none", "--brief", join(r.notes, "brief.md")]);
	assert.deepEqual(
		b.notes.filter((note) => note.text === hint),
		[{ text: hint, type: "warning" }],
		"the first add without config.json hints, once",
	);
	await b.shutdown();

	const c = session("c", r.repo);
	await c.chief();
	assert.equal(c.notes.filter((note) => note.text === hint).length, 1, "a new activation hints again");
	await c.shutdown("reload");
	const reloaded = session("c", r.repo);
	await reloaded.start("reload");
	await reloaded.chiefTool(["add", "w", "--landing", "none", "--brief", join(r.notes, "brief.md")]);
	assert.deepEqual(
		reloaded.notes.filter((note) => note.text === hint),
		[],
		"/reload takes up the same activation, which already hinted",
	);
	await reloaded.shutdown();
});

test("/chief setup with an unreadable default branch or branch rules says the methods are not fully checked, and warns before asking", async () => {
	const { ForgeUnavailable } = await import("../packages/pi-chief/forge.ts");
	const r = setupRepo({
		forge: setupForge(["merge", "squash", "rebase"], {
			defaultBranch: () => {
				throw new ForgeUnavailable("HTTP 403");
			},
		}),
		env: false,
	});
	const a = session("a", r.repo, { runner: r.runner });
	await a.chief("setup --check");
	assert.equal(
		latest(a),
		[
			"The user typed `/chief setup --check`: no error, and some lines need your attention",
			`config.json: ${r.config}: absent`,
			"forge: TestForge, read with a stub, on remote origin",
			"default branch: unknown",
			"merge methods the forge allows in the project settings: merge, squash, rebase",
			"not checked: the default branch could not be read: HTTP 403, so its branch rules were not checked",
			"history: not read (the default branch is unknown)",
			"taskMergeMethod: squash (built-in default; config.json does not set it): allowed by the forge, not fully checked",
			"specMergeMethod: merge (built-in default; config.json does not set it): allowed by the forge, not fully checked",
			".env* files (names only, never opened): none",
		].join("\n"),
	);
	await a.chief("setup");
	assert.deepEqual(
		a.dialogs.map(({ kind, title }) => [kind, title]),
		[["confirm", "Choose merge methods that cannot be fully checked?"]],
	);
	assert.equal(existsSync(r.config), false);

	const rules = setupRepo({
		forge: setupForge(["merge", "squash"], {
			branchRules: () => {
				throw new ForgeUnavailable("no permission");
			},
		}),
		env: false,
	});
	const b = session("b", rules.repo, { runner: rules.runner });
	await b.chief("setup --check");
	assert.match(latest(b), /\nnot checked: the rules of branch main could not be read: no permission\n/);
	assert.match(latest(b), /\nmerge methods the forge allows in the project settings: merge, squash\n/);

	const none = setupRepo({ forge: setupForge([]), env: false });
	const c = session("c", none.repo, { runner: none.runner });
	await c.chief("setup --check");
	assert.match(latest(c), /^The user typed `\/chief setup --check`: a problem was found\n/);
	assert.match(latest(c), /\nmerge methods the forge allows on main: none\n/);
	await c.chief("setup");
	assert.deepEqual(c.dialogs, []);
	assert.deepEqual(c.notes.at(-1), {
		text: "/chief setup: the forge allows no merge method Chief can use; nothing was written",
		type: "warning",
	});
});

test("/chief setup writes nothing over a config.json that appeared, or in place of one that went away, while the user chose", async () => {
	const r = setupRepo({ env: false });
	const a = session("a", r.repo, { runner: r.runner });
	a.selects = ["merge", "merge"];
	a.confirm = () => {
		mkdirSync(r.state, { recursive: true });
		writeFileSync(r.config, "{}\n");
		return true;
	};
	await a.chief("setup");
	assert.equal(readFileSync(r.config, "utf8"), "{}\n");
	assert.deepEqual(a.notes.at(-1), {
		text: `/chief setup: refused: ${r.config} appeared while you chose, and was not overwritten; nothing was written`,
		type: "error",
	});

	const b = session("b", r.repo, { runner: r.runner });
	b.selects = ["merge", "merge"];
	let confirms = 0;
	b.confirm = () => {
		if (++confirms === 2) rmSync(r.config);
		return true;
	};
	await b.chief("setup");
	assert.equal(existsSync(r.config), false);
	assert.deepEqual(b.notes.at(-1), {
		text: `/chief setup: refused: ${r.config} went away while you chose, and was not overwritten; nothing was written`,
		type: "error",
	});
});

test("/chief setup refuses to overwrite a config.json that another writer replaced while the overwrite was being confirmed", async () => {
	const r = setupRepo({ env: false });
	mkdirSync(r.state, { recursive: true });
	writeFileSync(r.config, `${JSON.stringify({ setupCommand: "true" })}\n`);
	const theirs = `${JSON.stringify({ setupCommand: "make deps" })}\n`;
	const a = session("a", r.repo, { runner: r.runner });
	a.selects = ["merge", "merge"];
	let confirms = 0;
	a.confirm = () => {
		if (++confirms === 2) {
			writeFileSync(`${r.config}.theirs`, theirs);
			renameSync(`${r.config}.theirs`, r.config);
		}
		return true;
	};
	await a.chief("setup");
	assert.equal(confirms, 2);
	assert.equal(readFileSync(r.config, "utf8"), theirs, "the other writer's file is kept");
	assert.deepEqual(a.notes.at(-1), {
		text: `/chief setup: refused: ${r.config} changed while you chose, and was not overwritten; nothing was written`,
		type: "error",
	});
});

test("/chief setup refuses to overwrite a config.json edited in place to the same size while the user chose", async () => {
	const r = setupRepo({ env: false });
	mkdirSync(r.state, { recursive: true });
	writeFileSync(r.config, `${JSON.stringify({ setupCommand: "aaaa" })}\n`);
	utimesSync(r.config, 1_000_000, 1_000_000);
	const theirs = `${JSON.stringify({ setupCommand: "bbbb" })}\n`;
	const a = session("a", r.repo, { runner: r.runner });
	a.selects = ["merge", "merge"];
	let confirms = 0;
	a.confirm = () => {
		if (++confirms === 2) {
			writeFileSync(r.config, theirs);
			utimesSync(r.config, 1_000_000, 1_000_000);
		}
		return true;
	};
	await a.chief("setup");
	assert.equal(readFileSync(r.config, "utf8"), theirs, "the edit kept its inode, size and mtime, and is still kept");
	assert.deepEqual(a.notes.at(-1), {
		text: `/chief setup: refused: ${r.config} changed while you chose, and was not overwritten; nothing was written`,
		type: "error",
	});
});

test("/chief setup --check reports a config.json removed between its check and its read as absent", async (t) => {
	const r = setupRepo({ env: false });
	mkdirSync(r.state, { recursive: true });
	writeFileSync(r.config, "{}\n");
	const fs = (await import("node:fs")).default;
	const open = fs.openSync;
	let raced = 0;
	fs.openSync = ((path: unknown, ...rest: unknown[]) => {
		if (path === r.config && existsSync(r.config)) {
			raced++;
			rmSync(r.config);
		}
		return (open as (...args: unknown[]) => unknown)(path, ...rest);
	}) as typeof open;
	syncBuiltinESMExports();
	t.after(() => {
		fs.openSync = open;
		syncBuiltinESMExports();
	});
	const a = session("a", r.repo, { runner: r.runner });
	await a.chief("setup --check");
	assert.match(latest(a), new RegExp(`\\nconfig\\.json: ${r.config}: absent\\n`));
	assert.equal(raced, 1, "the file was there when inspected, and gone at its read");
});

test("/chief setup refuses while another chief dialog is open, and reports an unreadable config.json as invalid", async () => {
	const r = setupRepo({ forge: undefined, env: false });
	const a = session("a", r.repo);
	let nested: Promise<void> | undefined;
	a.confirm = () => {
		nested ??= a.chief("setup");
		return false;
	};
	await a.chief("setup");
	await nested;
	assert.ok(a.notes.some((note) => note.text === "another chief dialog is open"));
	assert.equal(a.dialogs.length, 1, "the second /chief setup opened no dialog");

	mkdirSync(r.state, { recursive: true });
	writeFileSync(r.config, "{}\n");
	chmodSync(r.config, 0o000);
	const b = session("b", r.repo, { runner: r.runner });
	await b.chief("setup --check");
	assert.match(latest(b), new RegExp(`\\nconfig\\.json: ${r.config}: invalid: EACCES`));
	chmodSync(r.config, 0o600);
});

const settled = async () => {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

function capped(r: ReturnType<typeof repository>, task = "t") {
	const failed = (run: number) => ({ type: "launch-failed", task, run, detail: "x" });
	r.seed(...r.launch(task, r.repo, "main"), failed(1));
	r.seed({ type: "round", task, session: `${task}-2`, launcher: GONE }, failed(2));
}

function asked(r: ReturnType<typeof repository>, task = "ask") {
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	r.seed(
		...r.launch(task, r.repo, "main"),
		{ type: "run-started", task, run: 1, wrapper: GONE, pi: GONE },
		{ type: "run-ended", task, run: 1, exit: 0, found: { branch: "main", commit, tree: "" }, outcome: "asked" },
		{ type: "escalate", task },
	);
	mkdirSync(join(r.state, "tasks", task), { recursive: true });
	writeFileSync(join(r.state, "tasks", task, "brief.md"), "Goal: x\nDone when: y\nLanding: none\nScope: z\n");
}

test("the chief tool cannot drop, lift, clean up or answer for the user, and the script refuses each as the chief", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	capped(r);
	asked(r);
	r.seed({ type: "task-added", task: "q", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
	const before = r.events().length;
	for (const verb of ["drop", "lift", "cleanup"])
		await assert.rejects(
			a.chiefTool([verb, "t"]),
			new RegExp(`^Error: refused: ${verb} is the user's: call \\["propose", "<task>", "${verb}"\\]`),
			verb,
		);
	await assert.rejects(
		a.chiefTool(["answer", "ask", "--words", "yes"]),
		/^Error: refused: an answer in the user's words is taken only from the user's own command or dialog/,
	);
	await assert.rejects(
		a.chiefTool(["answer", "ask", "--words", "yes", "--picked", "chief-suggestion"]),
		/^Error: refused: an answer in the user's words is taken only from the user's own command or dialog/,
	);
	const as = ["--session", "a", "--generation", "1"];
	for (const argv of [
		["drop", "q"],
		["lift", "t"],
		["cleanup", "t"],
		["answer", "ask", "--words=yes"],
	])
		assert.match(
			script(r.repo, ...as, ...argv).out,
			/^refused: .* is taken only from the user's own command or dialog/,
		);
	assert.equal(r.events().length, before, "nothing was recorded");
	assert.deepEqual(a.asUser, []);
	await a.shutdown();
});

test("a proposal records only a pending decision and opens no box; ctrl+alt+a opens a No-first box with text from task state, and Yes runs it as the user", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "q", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
	const before = r.events().length;
	a.selects = [ENTER];
	const out = await a.chiefTool(["propose", "q", "drop"]);
	assert.match(
		out.content[0].text,
		/^task q: the drop waits for the user under ctrl\+alt\+a; nothing is done until they choose/,
	);
	const proposed = r.events().slice(before);
	assert.deepEqual(
		proposed.map((e) => [e.type, e.task, e.kind]),
		[["decision-proposed", "q", "drop"]],
	);
	assert.equal(JSON.parse(script(r.repo, "state").out).tasks[0].state, "QUEUED", "the proposal dropped nothing");
	await settled();
	await tick(t);
	assert.deepEqual(a.dialogs, [], "a proposal opens no box on its own");
	assert.deepEqual(a.asUser, [], "nothing runs without a pick in the box");
	assert.deepEqual(
		a.notes.filter(({ text }) => text.includes("decision")),
		[{ text: "task q waits on your drop decision; press ctrl+alt+a (oldest first) to open it", type: "warning" }],
		"one warning toast, from the tool and the look together",
	);
	a.colors = true;
	assert.ok(a.widget()!.includes("<warning>you: decide q (ctrl+alt+a)</>"), a.widget()!.join("\n"));
	assert.ok(a.widget()!.some((line) => line.includes("<warning>decision waiting (ctrl+alt+a)</>")));
	a.colors = false;
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual(a.dialogs.at(-1), {
		kind: "select",
		title: [
			"Drop task q?",
			"Task: q (QUEUED, landing none)",
			"PR: none",
			"Worktree: none",
			"Yes drops the task: no further run starts, and pi-chief removes its worktree and local branch only when nothing would be lost.",
		].join("\n"),
		message: "No Yes, drop q",
	});
	assert.deepEqual(
		a.asUser.map((argv) => argv[4]),
		["decline"],
		"Enter takes the first option, No, which only clears the decision",
	);
	assert.equal(a.sent.at(-1)!.message.content, "The user answered the drop box of task q: No; nothing was done.");
	assert.deepEqual(a.sent.at(-1)!.options, ANSWERED);
	assert.deepEqual(r.events().at(-1).type, "decision-declined", "No clears the decision and does nothing else");
	assert.equal(JSON.parse(script(r.repo, "state").out).tasks[0].state, "QUEUED");
	await tick(t);
	assert.equal(a.dialogs.length, 1, "a box answered No does not open again");
	assert.ok(!a.widget()?.some((line) => line.includes("you: decide")), "nothing waits");
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual(a.notes.at(-1), { text: "no approval request or decision is waiting", type: "info" });

	await a.chiefTool(["propose", "q", "drop"]);
	a.selects = [undefined];
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.dialogs.length, 2);
	assert.match(
		a.sent.at(-1)!.message.content,
		/^The user closed the drop box of task q: nothing was done, and it still waits/,
	);
	assert.deepEqual(
		a.asUser.map((argv) => argv[4]),
		["decline"],
		"Escape runs nothing, not even a decline",
	);

	a.selects = ["Yes, drop q"];
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.dialogs.length, 3, "Escape left it waiting, and the key opens it again");
	assert.deepEqual(
		a.asUser.at(-1),
		["--session", "a", "--generation", "1", "drop", "q"],
		"the click reaches the script as caller user",
	);
	assert.equal(a.sent.at(-1)!.message.content, "The user answered the drop box of task q: task q: DROPPED");
	assert.equal(r.events().at(-1).type, "drop");
	assert.equal(JSON.parse(script(r.repo, "state").out).tasks[0].decision, undefined, "the event cleared the decision");
	await assert.rejects(
		a.chiefTool(["propose", "q", "drop"]),
		/^Error: refused: task q is DROPPED: drop is not allowed/,
	);
	await a.shutdown();
});

test("the lift and cleanup boxes name the worktree, its uncommitted work and the commits on no remote", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	r.seed(
		{ type: "task-added", task: "w", landing: "branch" },
		{
			type: "launch",
			task: "w",
			run: 1,
			session: "w-1",
			model: "m",
			checkout: r.worktree,
			as: { branch: "wt", commit, tree: "" },
			launcher: GONE,
		},
		{ type: "worktree-created", task: "w", run: 1 },
		{ type: "launch-failed", task: "w", run: 1, detail: "x" },
		{ type: "round", task: "w", session: "w-2", launcher: GONE },
		{ type: "launch-failed", task: "w", run: 2, detail: "y" },
	);
	git(r.worktree, "commit", "-q", "--allow-empty", "-m", "work");
	writeFileSync(join(r.worktree, "notes.txt"), "x");
	const a = session("a", r.repo);
	await a.chief();
	a.selects = [ENTER, ENTER];
	await a.chiefTool(["propose", "w", "lift"]);
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.dialogs.at(-1)!.message, "No Yes, lift the retry cap of w");
	assert.deepEqual(a.dialogs.at(-1)!.title.split("\n"), [
		"Lift the retry cap of task w?",
		"Task: w (FAILED(launch), landing branch)",
		'Found: "y"',
		"PR: none",
		`Worktree: ${r.worktree}`,
		"Branch wt: 1 commit on no remote",
		"Uncommitted work: 1 entry",
		"  ?? notes.txt",
		"Yes lifts the retry cap, so the chief may start another round.",
	]);
	await a.chiefTool(["propose", "w", "cleanup"]);
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.dialogs.at(-1)!.message, "No Yes, remove the worktree of w");
	assert.match(
		a.dialogs.at(-1)!.title,
		/^Remove the worktree of task w\?\n[\s\S]*\nYes removes the worktree and keeps its branch; the removal is refused if/,
	);
	assert.equal(existsSync(r.worktree), true, "Enter on No removed nothing");
	await assert.rejects(a.chiefTool(["propose", "q", "cleanup"]), /^Error: refused: there is no task q/);
	await assert.rejects(
		a.chiefTool(["propose", "w", "answer", "--suggestion", "x"]),
		/^Error: refused: task w is FAILED\(launch\): answer is not allowed/,
	);
	assert.deepEqual(
		a.asUser.map((argv) => argv[4]),
		["decline", "decline"],
		"Enter on No only clears each decision",
	);
	await a.shutdown();
});

test("the answer box never puts the chief's suggestion first, with or without a pending request or finding, and picking it logs picked: chief-suggestion", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	asked(r);
	asked(r, "risky");
	const runner = { ...systemRunner, startWrapper: () => process.pid };
	const a = session("a", r.repo, { runner });
	await a.chief();
	const OPTIONS = "Type my own Escalate Answer with the chief's suggestion";
	a.selects = ["Answer with the chief's suggestion"];
	await a.chiefTool(["propose", "ask", "answer", "--suggestion", "use the --old flag"]);
	await a.shortcut("ctrl+alt+a");
	const box = a.dialogs.at(-1)!;
	assert.equal(box.kind, "select");
	assert.match(box.title, /^Task ask asks you a question\.\nTask: ask \(ASKED\(user\), landing none\)\n/);
	assert.match(box.title, /\nThe chief suggests: "use the --old flag"$/);
	assert.equal(box.message, OPTIONS, "the suggestion is never the Enter option");
	assert.deepEqual(a.asUser.at(-1), [
		"--session",
		"a",
		"--generation",
		"1",
		"answer",
		"ask",
		"--words=use the --old flag",
		"--picked=chief-suggestion",
	]);
	const answer = r.events().find((e) => e.type === "answer");
	assert.equal(answer.by, "user");
	assert.equal(answer.words, "use the --old flag");
	assert.equal(answer.picked, "chief-suggestion");
	assert.match(
		a.sent.at(-1)!.message.content,
		/^The user answered the answer box of task ask: task ask: LAUNCHING run 2/,
	);

	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"risky",
		"--action",
		"git push --force",
		"--target",
		"branch main",
		"--reason",
		"asked",
	);
	a.selects = [undefined];
	await a.chiefTool(["propose", "risky", "answer", "--suggestion", "push it"]);
	a.keys = ["d"];
	await a.shortcut("ctrl+alt+a");
	assert.match(a.boxes.at(-1)!.join("\n"), /risky wants approval/, "the older approval request opens first");
	a.keys = ["\x1b"];
	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"risky",
		"--action",
		"git push --force",
		"--target",
		"branch main",
		"--reason",
		"again",
	);
	const decisions = JSON.parse(script(r.repo, "state").out).tasks.find((task: any) => task.id === "risky");
	assert.ok(decisions.request && decisions.decision, "an approval request and a decision both wait");
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.dialogs.at(-1)!.message, OPTIONS, "with a pending request");
	assert.match(a.sent.at(-1)!.message.content, /^The user closed the answer box of task risky: nothing was recorded/);
	await assert.rejects(
		a.chiefTool(["propose", "risky", "answer", "--suggestion", "x", "--risk", "loss"]),
		/^Error: refused: Unknown option '--risk'/,
	);
	await assert.rejects(
		a.chiefTool(["propose", "risky", "drop", "--suggestion", "x"]),
		/^Error: refused: only an answer takes --suggestion/,
	);
	await a.shutdown();
});

test("an answer box over a changed checkout keeps the suggestion last, Enter on it types your own, and a long suggestion is cut after the facts", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed(
		...r.launch("f", r.repo, "main"),
		{ type: "launch-failed", task: "f", run: 1, detail: "x" },
		{
			type: "checkout-changed",
			task: "f",
			detail: "the checkout moved",
		},
	);
	mkdirSync(join(r.state, "tasks", "f"), { recursive: true });
	writeFileSync(join(r.state, "tasks", "f", "brief.md"), "Goal: x\nDone when: y\nLanding: none\nScope: z\n");
	const a = session("a", r.repo);
	await a.chief();
	assert.equal(JSON.parse(script(r.repo, "state").out).tasks[0].state, "ASKED(user)");
	const long = `${"é".repeat(239)}\n${"x".repeat(760)}`;
	a.selects = [ENTER];
	a.inputs = [undefined];
	await a.chiefTool(["propose", "f", "answer", "--suggestion", long]);
	await a.shortcut("ctrl+alt+a");
	const box = a.dialogs.find(({ kind }) => kind === "select")!;
	assert.equal(box.message, "Type my own Escalate Answer with the chief's suggestion", "with a finding");
	const lines = box.title.split("\n");
	assert.match(lines[2], /^Found: "the checkout moved"$/);
	assert.equal(lines.at(-1), `The chief suggests: "${"\\u00e9".repeat(239)}\\n"… (cut: 760 more characters)`);
	assert.deepEqual(a.dialogs.at(-1), { kind: "input", title: "Your answer to task f", message: undefined });
	assert.equal(r.events().filter((e) => e.type === "answer").length, 0, "Enter recorded nothing");
	await a.shutdown();
});

test("Escalate records nothing and leaves the task ASKED(user); Type my own records the typed words as /chief answer does", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	asked(r);
	const runner = { ...systemRunner, startWrapper: () => process.pid };
	const a = session("a", r.repo, { runner });
	await a.chief();
	a.selects = ["Escalate"];
	await a.chiefTool(["propose", "ask", "answer", "--suggestion", "yes"]);
	const before = r.events().length;
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.dialogs.length, 1);
	assert.deepEqual(
		r
			.events()
			.slice(before)
			.map((e) => e.type),
		["decision-declined"],
		"Escalate records no answer, and only clears the box",
	);
	assert.deepEqual(
		a.asUser.map((argv) => argv[4]),
		["decline"],
	);
	assert.equal(JSON.parse(script(r.repo, "state").out).tasks[0].state, "ASKED(user)");
	assert.match(
		a.sent.at(-1)!.message.content,
		/^The user chose Escalate in the answer box of task ask: no answer was recorded/,
	);

	a.selects = ["Type my own"];
	a.inputs = ["  no, keep the new flag  "];
	await a.chiefTool(["propose", "ask", "answer", "--suggestion", "yes"]);
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual(a.dialogs.at(-1), { kind: "input", title: "Your answer to task ask", message: undefined });
	assert.deepEqual(a.asUser.at(-1)!.slice(4), ["answer", "ask", "--words=no, keep the new flag"]);
	const answer = r.events().find((e) => e.type === "answer");
	assert.equal(answer.by, "user");
	assert.equal(answer.words, "no, keep the new flag");
	assert.equal(answer.picked, undefined);
	await a.shutdown();
});

test("the key's decision box is refused on drifted code and while another chief dialog is open, and runs nothing", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "q", landing: "none" }, { type: "task-added", task: "p", landing: "none" });
	let changed: string[] = [];
	const a = session("a", r.repo, { drifted: () => changed });
	await a.chief();
	await a.chiefTool(["propose", "q", "drop"]);
	changed = ["store.ts"];
	a.selects = ["Yes, drop q"];
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual(a.dialogs, []);
	assert.deepEqual(a.notes.at(-1), {
		text: "pi-chief changed on disk since this session loaded it (store.ts): the decision box is refused and nothing was done; type /reload, then open it again",
		type: "error",
	});
	assert.deepEqual(a.asUser, []);
	changed = [];
	a.inputs = [undefined];
	let release: (value?: unknown) => void = () => {};
	a.inputOpen = new Promise((resolve) => {
		release = resolve;
	});
	const input = a.chief("approve p");
	await settled();
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.dialogs.filter(({ kind }) => kind === "select").length, 0, "no box over an open dialog");
	assert.deepEqual(a.notes.at(-1), { text: "another chief dialog is open", type: "warning" });
	release();
	await input;
	await tick(t, 2);
	assert.equal(a.dialogs.filter(({ kind }) => kind === "select").length, 0, "no look opens it");
	assert.deepEqual(a.asUser, []);
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual(a.asUser.at(-1)!.slice(4), ["drop", "q"]);
	await a.shutdown();
});

test("with an approval and decisions waiting, ctrl+alt+a opens them one at a time, oldest first, and the you line names the next", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "d1", landing: "none" }, { type: "task-added", task: "d2", landing: "none" });
	r.seed(...r.launch("ap", r.repo, "main"), { type: "launch-failed", task: "ap", run: 1, detail: "x" });
	const a = session("a", r.repo);
	await a.chief();
	const as = ["--session", "a", "--generation", "1"];
	await a.chiefTool(["propose", "d1", "drop"]);
	script(r.repo, ...as, "request", "ap", "--action", "git branch -D", "--target", "branch x", "--reason", "old");
	await a.chiefTool(["propose", "d2", "drop"]);
	await tick(t);
	assert.ok(a.widget()!.includes("you: decide d1 (ctrl+alt+a) +2 more"), a.widget()!.join("\n"));
	a.selects = [undefined];
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.dialogs.at(-1)!.title.split("\n")[0], "Drop task d1?");
	a.selects = ["Yes, drop d1"];
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.dialogs.length, 2, "Escape left it first");
	assert.equal(r.events().at(-1).type, "drop");
	await tick(t);
	assert.ok(a.widget()!.includes("you: approve ap (ctrl+alt+a) +1 more"), a.widget()!.join("\n"));
	a.keys = ["d"];
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.boxes.length, 1, "then the approval");
	assert.match(a.boxes[0].join("\n"), /ap wants approval/);
	a.selects = [ENTER];
	await a.shortcut("ctrl+alt+a");
	assert.equal(a.dialogs.at(-1)!.title.split("\n")[0], "Drop task d2?", "then the younger decision");
	assert.deepEqual(
		a.asUser.map((argv) => argv[4]),
		["drop", "resolve", "decline"],
		"nothing runs but the picks",
	);
	await a.shutdown();
});

test("the setup hint asks to run /chief setup now, puts No first, starts its dialog on Yes, and remembers only the explicit do-not-ask-again for the repo", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = setupRepo();
	const a = session("a", r.repo, { runner: r.runner });
	a.selects = ["Yes, run /chief setup", "merge", "squash"];
	a.confirm = () => false;
	await a.chief();
	assert.deepEqual(
		a.dialogs.map(({ kind, title }) => [kind, title.split("\n")[0]]),
		[
			["select", "Run /chief setup now?"],
			["select", "taskMergeMethod: how `merge` merges a task's PR"],
			["select", "specMergeMethod: how `merge` merges a PR whose head is another task's base (a spec PR)"],
			["confirm", `Write ${r.config}?`],
		],
	);
	assert.equal(
		a.dialogs[0].message,
		"No Yes, run /chief setup No, and do not ask again for this repo",
		"No is the first, Enter, option",
	);
	assert.match(a.dialogs[0].title, /\nchief: there is no config\.json at .*\.\nNo asks again at the next \/chief/);
	assert.equal(existsSync(r.config), false, "the setup dialog's own confirm was declined");
	await a.shutdown();

	const b = session("b", r.repo, { runner: r.runner });
	b.selects = [ENTER];
	await b.chief();
	assert.deepEqual(
		b.dialogs.map(({ title }) => title.split("\n")[0]),
		["Run /chief setup now?"],
	);
	assert.equal(existsSync(r.config), false, "Enter on No wrote nothing");
	assert.equal(existsSync(join(r.state, "setup-hint-declined")), false, "Enter on No records nothing");
	await b.shutdown();
	const d = session("d", r.repo, { runner: r.runner });
	d.selects = ["No, and do not ask again for this repo"];
	await d.chief();
	assert.equal(d.dialogs.length, 1, "Enter on No left the box to ask again");
	await d.shutdown();
	const c = session("c", r.repo, { runner: r.runner });
	c.selects = ["Yes, run /chief setup"];
	await c.chief();
	assert.deepEqual(c.dialogs, [], "the explicit choice is remembered: the box does not return");
	assert.ok(
		c.notes.some(({ text }) => text.startsWith("chief: there is no config.json at ")),
		"the hint still shows",
	);
	await c.shutdown();
});

test("the script takes picked: chief-suggestion only for the words of the pending suggestion, and a lifecycle event clears the decision", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	asked(r);
	const runner = { ...systemRunner, startWrapper: () => process.pid };
	const a = session("a", r.repo, { runner });
	await a.chief();
	const as = ["--session", "a", "--generation", "1"];
	const user = (...argv: string[]) => main([...as, ...argv], runner, r.repo, "user");
	assert.match(
		user("answer", "ask", "--words=yes", "--picked=chief-suggestion").out,
		/^refused: the user's answer on task ask says it picked the chief's suggestion, and it is not the suggestion pending/,
		"no decision is pending",
	);
	a.selects = [undefined];
	await a.chiefTool(["propose", "ask", "answer", "--suggestion", "yes"]);
	await a.shortcut("ctrl+alt+a");
	assert.match(
		user("answer", "ask", "--words=no", "--picked=chief-suggestion").out,
		/^refused: the user's answer on task ask says it picked the chief's suggestion, and it is not the suggestion pending/,
	);
	assert.match(
		user("answer", "ask", "--picked=chief-suggestion").out,
		/^refused: --picked takes chief-suggestion, with the user's --words/,
	);
	assert.equal(r.events().filter((e) => e.type === "answer").length, 0);
	assert.ok(JSON.parse(script(r.repo, "state").out).tasks[0].decision);
	assert.match(user("answer", "ask", "--words=typed by hand").out, /^task ask: LAUNCHING run 2/);
	assert.equal(JSON.parse(script(r.repo, "state").out).tasks[0].decision, undefined, "the answer cleared it");
	assert.match(script(r.repo, "decision", "ask").out, /^refused: task ask has no decision pending$/);
	await a.shutdown();
});

test("a decision box whose task changed while it was open does nothing", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "q", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
	a.selects = ["Yes, drop q"];
	a.beforeSelect = () => script(r.repo, "--session", "a", "--generation", "1", "propose", "q", "drop");
	await a.chiefTool(["propose", "q", "drop"]);
	await a.shortcut("ctrl+alt+a");
	assert.deepEqual(a.asUser, []);
	assert.deepEqual(a.notes.at(-1), {
		text: "the drop box of task q: the task changed while the box was open, so nothing was done; read it again in `status`",
		type: "error",
	});
	assert.equal(JSON.parse(script(r.repo, "state").out).tasks[0].state, "QUEUED");
	await a.shutdown();
});

test("a decision pending across /reload or a new /chief still waits under ctrl+alt+a and opens no box on its own", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "q", landing: "none" });
	const a = session("a", r.repo);
	await a.chief();
	await a.chiefTool(["propose", "q", "drop"]);
	await a.shutdown("reload");
	const b = session("a", r.repo);
	b.selects = [undefined];
	await b.start("reload");
	await tick(t, 2);
	assert.deepEqual(b.dialogs, [], "no box after /reload");
	await b.shortcut("ctrl+alt+a");
	assert.equal(b.dialogs.length, 1, "the key opens it");
	await b.shutdown();
	const c = session("c", r.repo);
	await c.chief();
	await tick(t, 2);
	assert.deepEqual(c.dialogs, []);
	assert.ok(
		c.notes.some(
			({ text }) => text === "task q waits on your drop decision; press ctrl+alt+a (oldest first) to open it",
		),
	);
	await c.shutdown();
});

test("No on a decision lets ctrl+alt+a reach the approval behind it", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	r.seed({ type: "task-added", task: "d1", landing: "none" });
	r.seed(...r.launch("ap", r.repo, "main"), { type: "launch-failed", task: "ap", run: 1, detail: "x" });
	const a = session("a", r.repo);
	await a.chief();
	await a.chiefTool(["propose", "d1", "drop"]);
	script(
		r.repo,
		"--session",
		"a",
		"--generation",
		"1",
		"request",
		"ap",
		"--action",
		"a",
		"--target",
		"b",
		"--reason",
		"c",
	);
	a.selects = ["No"];
	await a.shortcut("ctrl+alt+a");
	a.keys = ["\x1b"];
	await a.shortcut("ctrl+alt+a");
	assert.match(a.boxes.at(-1)!.join("\n"), /ap wants approval/);
	assert.equal(a.dialogs.length, 1);
	assert.match(
		script(r.repo, "--session", "a", "--generation", "1", "decline", "d1", "--id", "x").out,
		/^refused: declining a decision is taken only from the user's own command or dialog/,
	);
	await a.shutdown();
});

test("the decision box keeps its facts to 8 lines, each cut to 160 characters, with visible markers", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const r = repository();
	const commit = git(r.repo, "rev-parse", "HEAD").trim();
	r.seed(
		{ type: "task-added", task: "w", landing: "branch" },
		{
			type: "launch",
			task: "w",
			run: 1,
			session: "w-1",
			model: "m",
			checkout: r.worktree,
			as: { branch: "wt", commit, tree: "" },
			launcher: GONE,
		},
		{ type: "worktree-created", task: "w", run: 1 },
		{ type: "launch-failed", task: "w", run: 1, detail: "é".repeat(300) },
	);
	for (let i = 0; i < 20; i++) writeFileSync(join(r.worktree, `f${i}.txt`), "x");
	writeFileSync(join(r.worktree, `${"long".repeat(50)}.txt`), "x");
	const a = session("a", r.repo);
	await a.chief();
	await a.chiefTool(["propose", "w", "cleanup"]);
	a.selects = [undefined];
	await a.shortcut("ctrl+alt+a");
	const lines = a.dialogs.at(-1)!.title.split("\n");
	assert.equal(lines[0], "Remove the worktree of task w?");
	assert.equal(lines.length, 1 + 8 + 1, "the title, 8 fact lines and the effect");
	assert.match(lines[8], /^… \(cut: \d+ more lines\)$/);
	assert.match(lines.at(-1)!, /^Yes removes the worktree/);
	for (const line of lines.slice(1, -1)) assert.ok(line.length <= 160 + 40, line);
	assert.match(lines[2], /^Found: "(\\u00e9)+\\u0*… \(cut: \d+ more characters\)$/, "measured after escaping");
	assert.equal(lines[2].indexOf("…"), 160);
	assert.ok(
		lines.some((line) => /… \(cut: \d+ more characters\)$/.test(line)),
		lines.join("\n"),
	);
	await a.shutdown();
});
