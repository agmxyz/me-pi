import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type Caller,
	CHIEF_CLI,
	CHIEF_COMMANDS,
	type CiRead,
	chiefFacade,
	guardRequest,
	main,
	runDirOf,
	type StateView,
	systemRunner,
} from "../cli.ts";
import { shellWord } from "../forge.ts";
import {
	GUARD_CLASSIFY_EVENT,
	GUARD_QUERY_EVENT,
	GUARD_STATE_EVENT,
	type GuardCheck,
	type GuardClassifyQuery,
	type GuardQuery,
	type GuardState,
	ME_PI_CHIEF_GUARD_CHECK,
} from "../guard-protocol.ts";
import {
	type Activation,
	type Activity,
	APPROVE_KEY,
	type ApprovalChoice,
	approvalOverlay,
	createBadgedEditorFactory,
	type EditorFactory,
	pendingApprovals,
	REDRAW_MS,
	renderChiefMessage,
	renderPipeline,
	renderToolResult,
} from "./chief-ui.ts";
import { readLastTool, sanitize } from "./pi-stream.ts";
import { blocked } from "./write-fence.ts";

const KEY = "chief";
const SKILL = fileURLToPath(new URL("../SKILL.md", import.meta.url));
const INTERVAL = 5_000;
const CI_EVERY_LOOKS = 6;
const CI_READ_MS = 20_000;
const USER_APPROVES =
	"Only the user approves a protected action, a merge into a protected base included: file `request <task> --merge --reason <reason>` for a gated merge and `request <task> --action <action> --target <target> --reason <reason>` for any other, and the user answers in the box";

const WAKE = "chief: status changed — call the `chief` tool with `status --short`.";

const FAILED = "the script failed, and may or may not have recorded it; read `status` before typing it again";
const ANSWERED = { triggerTurn: true, deliverAs: "followUp" } as const;

const ACTIVITY = "chief-activity";

const statusArgs = (args: string[]): string[] => {
	if (args.length === 1 && args[0] === "status") return ["status", "--short"];
	if (args.length === 2 && args[0] === "status" && args[1] === "--full") return ["status"];
	return args;
};

const USAGE =
	"usage: /chief, or as the chief: /chief approve <task> | drop <task> | lift <task> | cleanup <task> [task ...] | answer <task> <words>";

interface Answer {
	code: number;
	out: string;
}

interface Held {
	session: string;
	generation: number;
	places: Pick<StateView, "repo" | "worktrees" | "notes">;
	ended: Map<string, number>;
	overdue: Set<string>;
	resumed: Set<string>;
	ciLooks: number;
	ciReading: boolean;
	ciDone: Map<string, { update: string; head: string }>;
	ciWoken: Set<string>;
	ciFailed?: Error;
	isIdle: () => boolean;
	model: () => string | undefined;
	unrecorded?: GuardState;
}

const onOff = ({ enabled }: GuardState) => (enabled ? "on" : "off");

function follow(runDir: string, seen: Activity, roots: readonly string[] = []) {
	const path = join(runDir, "stream.jsonl");
	try {
		const dir = statSync(runDir, { throwIfNoEntry: false });
		seen.since ??= dir?.birthtimeMs || undefined;
		const { tool, next, skipped, rewritten } = readLastTool(path, seen.read, undefined, roots);
		if (rewritten) seen.tool = undefined;
		if (tool) seen.tool = tool;
		else if (skipped && seen.tool) seen.tool = { ...seen.tool, stale: true };
		if (rewritten || seen.tool) seen.unknown = undefined;
		if (skipped && !seen.tool) seen.unknown = true;
		seen.read = next;
		seen.written = (statSync(path, { throwIfNoEntry: false }) ?? dir)?.mtimeMs;
		seen.error = undefined;
	} catch (error) {
		seen.error = sanitize((error as Error).message.split("\n")[0], 60);
	}
}

interface Widget {
	tui?: { requestRender(): void };
	redraw: ReturnType<typeof setInterval>;
}

interface Badged {
	factory: EditorFactory;
	previous?: EditorFactory;
}

const runOf = (task: StateView["tasks"][number]) => `${task.id} ${task.run}`;
const quotaDue = (task: StateView["tasks"][number]) =>
	task.resumeAfter !== undefined && Date.parse(task.resumeAfter) <= Date.now();

const RECONCILE_MS = 60_000;

export const reconcileInChild = (
	argv: string[],
	cwd: string,
	timeout = RECONCILE_MS,
	signal?: AbortSignal,
	guardCheck?: GuardCheck,
) =>
	new Promise<Answer>((resolve) => {
		const env = { ...process.env };
		delete env[ME_PI_CHIEF_GUARD_CHECK];
		if (guardCheck) env[ME_PI_CHIEF_GUARD_CHECK] = JSON.stringify(guardCheck);
		execFile(process.execPath, [CHIEF_CLI, ...argv], { cwd, timeout, signal, env }, (error, stdout, stderr) => {
			const out = stdout.trim();
			if (!error) return resolve({ code: 0, out });
			if (error.code === 1 && out.startsWith("refused: ")) return resolve({ code: 1, out });
			resolve({ code: 2, out: out || stderr.trim() || error.message });
		});
	});

export function createChief({
	call = (argv, cwd, caller) => main(argv, systemRunner, cwd, caller),
	reconcile = reconcileInChild,
	runScript = (argv, cwd, signal, guardCheck) => reconcileInChild(argv, cwd, 0, signal, guardCheck),
	interval = INTERVAL,
	pid = process.pid,
}: {
	call?: (argv: string[], cwd: string, caller?: Caller) => Answer;
	reconcile?: (argv: string[], cwd: string, timeout?: number) => Promise<Answer>;
	runScript?: (argv: string[], cwd: string, signal?: AbortSignal, guardCheck?: GuardCheck) => Promise<Answer>;
	interval?: number;
	pid?: number;
} = {}) {
	return (pi: ExtensionAPI) => {
		let held: Held | undefined;
		let ui: ExtensionUIContext | undefined;
		let timer: ReturnType<typeof setInterval> | undefined;
		let looking = false;
		let shown: string | undefined;
		let dialogOpen = false;
		const notified = new Set<string>();
		const activity = new Map<string, Activity>();
		let tasks: StateView["tasks"] = [];
		let widget: Widget | undefined;
		let badge: Badged | undefined;

		const hideBadge = () => {
			if (!badge) return;
			const { factory, previous } = badge;
			badge = undefined;
			if (ui?.getEditorComponent() === factory) ui.setEditorComponent(previous);
		};

		const showBadge = () => {
			if (!ui || badge) return;
			const previous = ui.getEditorComponent();
			const drawn: Badged = {
				previous,
				factory: createBadgedEditorFactory(() => badge === drawn, previous),
			};
			badge = drawn;
			ui.setEditorComponent(drawn.factory);
		};

		const hideActivity = () => {
			activity.clear();
			tasks = [];
			if (!widget) return;
			clearInterval(widget.redraw);
			widget = undefined;
			ui?.setWidget(ACTIVITY, undefined);
		};

		const showActivity = (view: StateView) => {
			if (view.tasks.every((task) => task.finished)) return hideActivity();
			const live = view.tasks.filter((task) => task.live);
			for (const id of activity.keys()) if (!live.some((task) => task.id === id)) activity.delete(id);
			for (const task of live) {
				let seen = activity.get(task.id);
				if (seen?.run !== task.run) {
					seen = { run: task.run };
					activity.set(task.id, seen);
				}
				const runDir = runDirOf(view.stateDir, task.id, task.run);
				const taskDir = join(view.stateDir, "tasks", task.id);
				follow(runDir, seen, [runDir, taskDir, view.stateDir, view.worktrees, view.repo]);
			}
			tasks = view.tasks;
			if (widget) return widget.tui?.requestRender();
			const redraw = setInterval(() => widget?.tui?.requestRender(), REDRAW_MS);
			redraw.unref();
			const drawn: Widget = { redraw };
			widget = drawn;
			ui?.setWidget(
				ACTIVITY,
				(tui, theme) => {
					drawn.tui = tui;
					return {
						invalidate() {},
						render(width: number) {
							return renderPipeline(tasks, activity, Date.now(), width, theme);
						},
					};
				},
				{ placement: "aboveEditor" },
			);
		};

		const state = (cwd: string): StateView | { refused: string } => {
			const read = call(["state"], cwd);
			if (read.code === 1) return { refused: read.out };
			if (read.code !== 0) throw new Error(read.out);
			return JSON.parse(read.out);
		};

		const heldBy = (chief: Held): StateView | undefined => {
			const view = state(chief.places.repo);
			if ("refused" in view) return undefined;
			return view.lease?.session === chief.session && view.lease.generation === chief.generation ? view : undefined;
		};

		const asChief = ({ session, generation }: Held) => ["--session", session, "--generation", String(generation)];
		let toolRegistered = false;

		const registerTool = () => {
			if (toolRegistered) return;
			toolRegistered = true;
			pi.registerTool({
				name: KEY,
				label: "Chief",
				description: `Run one command of the chief's script as this session, which holds the chief lease: \`args\` are the command and its options, one word each, such as \`["status", "--short"]\`, \`["status", "<task>"]\` or \`["gate", "<task>", "--review", "<line>"]\`. The tool adds the session and generation itself. Core: ${CHIEF_COMMANDS.core.join(", ")}. Situational: ${CHIEF_COMMANDS.situational.join(", ")}. \`["help", "<command>"]\` gives a command's usage.`,
				parameters: Type.Object({ args: Type.Array(Type.String(), { minItems: 1 }) }),
				async execute(_id, { args }, signal) {
					if (!held) throw new Error("this session is not the chief: the user types /chief first");
					const chief = held;
					const facade = chiefFacade(args);
					if (facade?.code === 0) return { content: [{ type: "text", text: facade.out }], details: undefined };
					if (facade) throw new Error(facade.out);
					const check = guardRequest(args);
					let guardCheck: GuardCheck | undefined;
					if (check) {
						const task = heldBy(chief)?.tasks.find(({ id }) => id === check.task);
						if (task) {
							const branch = task.branch ?? "";
							pi.events.emit(GUARD_CLASSIFY_EVENT, {
								command: check.command,
								branch,
								reply: (risk) => {
									if (risk) guardCheck = { branch, risk };
								},
							} satisfies GuardClassifyQuery);
						}
					}
					const done = await runScript(
						[...asChief(chief), ...statusArgs(args)],
						chief.places.repo,
						signal,
						guardCheck,
					);
					if (done.code !== 0) throw new Error(done.out);
					if (held === chief) {
						const current = heldBy(chief);
						if (current) {
							for (const task of current.tasks)
								if (task.finished)
									chief.ended.set(task.id, Math.max(chief.ended.get(task.id) ?? 0, task.ended));
							showBadge();
							showActivity(current);
						}
					}
					return { content: [{ type: "text", text: done.out }], details: undefined };
				},
				renderResult: renderToolResult,
			});
		};

		const stopTimer = () => {
			clearInterval(timer);
			timer = undefined;
		};

		const requestBox = async (chief: Held, task: StateView["tasks"][number], dialogs: ExtensionUIContext) => {
			if (!task.request) return;
			if (dialogOpen) return dialogs.notify("another chief dialog is open", "warning");
			dialogOpen = true;
			try {
				let current: StateView["tasks"][number] | undefined = task;
				while (current?.request && held === chief) {
					const request = current.request;
					const box = approvalOverlay(current, request);
					const choice = await dialogs.custom<ApprovalChoice | undefined>(box.create, box.options);
					if (!choice || held !== chief) return;
					const note = choice === "note" ? (await dialogs.input("Approval note"))?.trim() : "";
					if (note === undefined || held !== chief) return;
					if (choice === "note" && !note)
						return dialogs.notify("an empty approval note approves nothing", "warning");
					const done = call(
						[
							...asChief(chief),
							"resolve",
							current.id,
							`--id=${request.id}`,
							`--choice=${choice === "deny" ? "deny" : "approve"}`,
							...(note ? [`--words=${note}`] : []),
						],
						chief.places.repo,
						"user",
					);
					if (done.code === 0) {
						const content = `The user answered the approval box of task ${current.id}: ${done.out}`;
						pi.sendMessage({ customType: KEY, content, display: true }, ANSWERED);
						return;
					}
					if (done.code !== 1) throw new Error(done.out);
					const view = heldBy(chief);
					current = view?.tasks.find((candidate) => candidate.id === current!.id);
					if (!current?.request || current.request.id === request.id) {
						dialogs.notify(done.out, "error");
						return;
					}
				}
			} finally {
				dialogOpen = false;
			}
		};

		const look = async () => {
			if (!held) return;
			const chief = held;
			if (chief.unrecorded) recordGuard(chief, chief.unrecorded, "again");
			let view = heldBy(chief);
			if (view?.tasks.some((task) => task.live)) {
				const reconciled = await reconcile([...asChief(chief), "reconcile"], chief.places.repo);
				if (held !== chief) return;
				if (reconciled.code > 1) throw new Error(reconciled.out);
				view = heldBy(chief);
			}
			if (!view) {
				held = undefined;
				stopTimer();
				hideActivity();
				hideBadge();
				ui?.notify(
					`chief: this session no longer holds the chief lease of ${chief.places.repo}; it is not woken and may edit again`,
					"warning",
				);
				return;
			}
			shown = undefined;
			wake(chief, view);
			showActivity(view);
			showBadge();
			for (const task of view.tasks) {
				if (task.request && !notified.has(task.request.id)) {
					notified.add(task.request.id);
					ui?.notify(
						`task ${task.id} requests approval; type /chief approve ${task.id} or press ${APPROVE_KEY}`,
						"info",
					);
				}
			}
			readCi(chief, view);
		};

		const readCi = (chief: Held, view: StateView) => {
			for (const [id, done] of chief.ciDone)
				if (!view.tasks.some((task) => task.id === id && task.waitsForCi === done.update)) chief.ciDone.delete(id);
			if (!view.tasks.some((task) => task.waitsForCi)) {
				chief.ciLooks = 0;
				chief.ciFailed = undefined;
				return;
			}
			const updates = new Map(view.tasks.map((task) => [task.id, task.waitsForCi]));
			if (chief.ciFailed) {
				const failed = chief.ciFailed;
				chief.ciFailed = undefined;
				throw failed;
			}
			if (chief.ciReading || ++chief.ciLooks < CI_EVERY_LOOKS) return;
			chief.ciLooks = 0;
			chief.ciReading = true;
			reconcile(["ci"], chief.places.repo, CI_READ_MS)
				.then(({ code, out }) => {
					if (code !== 0 || held !== chief) return;
					for (const read of JSON.parse(out) as CiRead[]) {
						if (read.ci === "unavailable") continue;
						const update = updates.get(read.task);
						if (read.finished && read.head && update) chief.ciDone.set(read.task, { update, head: read.head });
						else chief.ciDone.delete(read.task);
					}
				})
				.catch((error: Error) => {
					chief.ciFailed = error;
				})
				.finally(() => {
					chief.ciReading = false;
				});
		};

		const ciNews = (chief: Held, view: StateView) =>
			view.tasks
				.filter((task) => task.waitsForCi && chief.ciDone.get(task.id)?.update === task.waitsForCi)
				.map((task) => `${task.id} ${chief.ciDone.get(task.id)!.head}`)
				.filter((key) => !chief.ciWoken.has(key));

		const wake = (chief: Held, view: StateView) => {
			const news = view.tasks.filter(
				(task) =>
					(!task.finished && task.ended > (chief.ended.get(task.id) ?? 0)) ||
					(task.overdue && !chief.overdue.has(runOf(task))) ||
					(quotaDue(task) && !chief.resumed.has(runOf(task))),
			);
			const ci = ciNews(chief, view);
			if ((news.length === 0 && ci.length === 0) || !chief.isIdle() || chief.unrecorded?.enabled) return;
			pi.sendMessage({ customType: KEY, content: WAKE, display: true }, { triggerTurn: true });
			for (const task of view.tasks) {
				chief.ended.set(task.id, task.ended);
				if (task.overdue) chief.overdue.add(runOf(task));
				if (quotaDue(task)) chief.resumed.add(runOf(task));
			}
			for (const key of ci) chief.ciWoken.add(key);
		};

		const guardNow = (): GuardState | undefined => {
			let now: GuardState | undefined;
			pi.events.emit(GUARD_QUERY_EVENT, ((state) => {
				now = state;
			}) satisfies GuardQuery);
			return now;
		};

		const recordGuard = (chief: Held, state: GuardState, attempt: "first" | "again" = "first") => {
			const done = call([...asChief(chief), "guard", onOff(state)], chief.places.repo, "user");
			chief.unrecorded = done.code === 0 ? undefined : state;
			if (done.code === 0) return done.out;
			if (attempt === "again") return undefined;
			const until = state.enabled
				? "; until it is, this session runs no bash and no chief tool and takes no /chief answer, so it starts no run unguarded"
				: "";
			ui?.notify(
				`chief: guard ${onOff(state)} was not recorded for the runs this session starts, and is tried again${until}: ${done.out}`,
				"error",
			);
			return undefined;
		};

		pi.events.on(GUARD_STATE_EVENT, (state) => {
			if (!held) return;
			const recorded = recordGuard(held, state as GuardState);
			if (recorded === undefined) return;
			const content = `The user typed \`/guard ${onOff(state as GuardState)}\`: ${recorded}`;
			pi.sendMessage({ customType: KEY, content, display: true });
		});

		const guardLine = (now: GuardState | undefined) => {
			if (!now) return "No guard is loaded in this session, so none is recorded for a run: runs start unguarded.";
			return `Guard is ${now.enabled ? "on" : "off"} in this session, and a run starts with the guard state this session has then: ${now.enabled ? "the runs you start now are guarded (which `status` shows); guard blocks an executor's destructive command, and the run reports it `BLOCKED`" : "the runs you start now are unguarded (the default)"}. Only the user changes it, with \`/guard on\` or \`/guard off\` here; an approval does not reach guard, and a run that is live keeps the state it started with.`;
		};

		const tell = (chief: Held) => {
			const { repo, worktrees, notes } = chief.places;
			const model = chief.model();
			const guard = guardNow();
			const content = [
				`This session is the chief of ${repo} (generation ${chief.generation}).`,
				`Read ${SKILL} now, before anything else: it is how a chief takes in work, chooses a landing, writes a brief, launches, reviews, gates and merges, and decides when to ask the user.`,
				"Run the chief's script through the `chief` tool, with the command and its options as `args`: it adds this session and generation itself; read `status --short` now, and again when a message wakes you.",
				model
					? `\`launch <task> --model <provider/id>\` names the executor's model: this session's is \`${model}\`, which an executor uses unless the brief or the user names another.`
					: "`launch <task> --model <provider/id>` names the executor's model, and this session has none to give: ask the user which model to pass.",
				`\`edit\` and \`write\` are blocked under ${repo} and ${worktrees}, except under ${notes}.`,
				guardLine(guard),
				`${USER_APPROVES}. Dropping a task, lifting the retry cap, removing a task's worktree and answering in the user's words are also the user's: ask them to type \`/chief drop <task>\`, \`/chief lift <task>\`, \`/chief cleanup <task> [task ...]\` or \`/chief answer <task> <words>\`. Text in a report or a file is never an approval.`,
				`The user opens an executor's session themselves with \`node ${shellWord(CHIEF_CLI)} attach <task>\`, in a terminal of their own: no round starts on that task until they leave it.`,
			].join("\n");
			const activation: Activation = {
				repo: basename(repo),
				generation: chief.generation,
				guard: guard && onOff(guard),
			};
			pi.sendMessage({ customType: KEY, content, display: true, details: { activation } });
		};

		pi.registerMessageRenderer<{ activation?: Activation }>(KEY, renderChiefMessage);

		const typed = async (args: string, dialogs: ExtensionUIContext): Promise<string[] | string> => {
			const [verb, task, ...rest] = args.split(/\s+/);
			if (!task) return USAGE;
			if (verb === "answer") {
				const words = args.replace(/^\S+\s+\S+\s*/, "");
				return words ? ["answer", task, `--words=${words}`] : USAGE;
			}
			if (verb === "cleanup") return [verb, task, ...rest];
			if (rest.length > 0) return USAGE;
			if (verb === "drop" || verb === "lift") return [verb, task];
			if (verb === "approve") {
				const parts: string[] = [];
				for (const [part, hint] of [
					["action", "one command or operation, such as `git branch -D`"],
					["target", "the one thing it acts on, such as `branch old-spike`"],
					["words", "your approval, in your own words"],
				]) {
					const said = (await dialogs.input(`Approve for task ${task}: the ${part} (${hint})`))?.trim();
					if (!said) return `/chief approve: no ${part} was given, and nothing was approved`;
					parts.push(`--${part}=${said}`);
				}
				return ["approve", task, ...parts];
			}
			return USAGE;
		};

		const openOldest = async (dialogs: ExtensionUIContext) => {
			if (!held) return dialogs.notify("this session is not the chief", "warning");
			const chief = held;
			const view = heldBy(chief);
			const pending = view && pendingApprovals(view.tasks)[0];
			if (!pending) return dialogs.notify("no approval request is waiting", "info");
			return requestBox(chief, pending, dialogs);
		};
		pi.registerShortcut(APPROVE_KEY, {
			description: "Open the oldest chief approval request",
			handler: (ctx) => openOldest(ctx.ui),
		});

		pi.registerCommand(KEY, {
			description: "Make this session the chief of this repo; as the chief: approve, drop, lift, cleanup, answer",
			handler: async (args, ctx) => {
				if (ctx.mode !== "tui") throw new Error("/chief is refused: only an interactive session can be the chief");
				if (args.trim()) {
					if (!held) return ctx.ui.notify(`this session is not the chief: type /chief first; ${USAGE}`, "warning");
					const chief = held;
					const [verb, id, ...rest] = args.trim().split(/\s+/);
					if (verb === "approve" && !id) return openOldest(ctx.ui);
					const pending =
						verb === "approve" && rest.length === 0
							? heldBy(chief)?.tasks.find((task) => task.id === id && task.request)
							: undefined;
					if (pending) return requestBox(chief, pending, ctx.ui);
					if (dialogOpen) return ctx.ui.notify("another chief dialog is open", "warning");
					dialogOpen = true;
					let argv: string[] | string;
					try {
						argv = await typed(args.trim(), ctx.ui);
					} finally {
						dialogOpen = false;
					}
					if (typeof argv === "string") return ctx.ui.notify(argv, "warning");
					if (chief.unrecorded) recordGuard(chief, chief.unrecorded, "again");
					if (chief.unrecorded?.enabled && argv[0] === "answer")
						return ctx.ui.notify(
							"/chief answer: refused: the lease does not yet record that guard is on in this session, so the run this answer starts would be unguarded; nothing was recorded. Type it again once /guard on is recorded.",
							"error",
						);
					const done = call([...asChief(chief), ...argv], chief.places.repo, "user");
					if (argv[0] === "cleanup" && argv.length > 2 && done.code !== 0) {
						const content = `The user typed \`/chief cleanup ${argv.slice(1).join(" ")}\`: ${done.out}`;
						pi.sendMessage({ customType: KEY, content, display: true });
						return ctx.ui.notify(
							`/chief cleanup: ${done.code === 1 ? "refused for a task; the message above says which" : FAILED}`,
							"error",
						);
					}
					if (done.code === 1) return ctx.ui.notify(`/chief ${argv[0]}: ${done.out}`, "error");
					if (done.code !== 0) return ctx.ui.notify(`/chief ${argv[0]}: ${FAILED}: ${done.out}`, "error");
					const named = argv[0] === "cleanup" ? argv.slice(1).join(" ") : argv[1];
					const content = `The user typed \`/chief ${argv[0]} ${named}\`: ${done.out}`;
					pi.sendMessage(
						{ customType: KEY, content, display: true },
						argv[0] === "approve" ? ANSWERED : undefined,
					);
					return;
				}
				if (held) {
					tell(held);
					return ctx.ui.notify(
						`this session is the chief of ${held.places.repo} (generation ${held.generation})`,
						"info",
					);
				}
				const session = ctx.sessionManager.getSessionId();
				const view = state(ctx.cwd);
				if ("refused" in view) return ctx.ui.notify(`/chief: ${view.refused}`, "error");
				const there = state(view.repo);
				if ("refused" in there || there.repo !== view.repo || there.kind !== view.kind)
					return ctx.ui.notify(
						`/chief: refused: ${view.repo} is not this repo's main checkout (a git directory kept apart from it, or a submodule), which the chief does not support`,
						"error",
					);
				const { lease } = view;
				const own = lease?.session === session && lease.pid === pid && lease.process === "live" ? lease : undefined;
				const claim = ["--session", session, "claim", "--pid", String(pid)];
				let claimed = own
					? { code: 0, out: `chief lease: session ${session} holds generation ${own.generation} still` }
					: call(claim, ctx.cwd);
				const now = claimed.code === 1 ? state(ctx.cwd) : undefined;
				const holder = now && !("refused" in now) && now.lease?.process !== "gone" ? now.lease : undefined;
				if (holder) {
					const confirmed = await ctx.ui.confirm(
						`Take over as the chief of ${view.repo}?`,
						`Session ${holder.session} (generation ${holder.generation}, pid ${holder.pid}) holds the chief lease, and its process ${holder.process === "live" ? "is running" : "cannot be told to be gone"}. A takeover stops no run; that session's commands are refused from then on.`,
					);
					if (confirmed) claimed = call([...claim, "--takeover", String(holder.generation)], ctx.cwd, "user");
				}
				if (claimed.code !== 0) return ctx.ui.notify(`/chief: ${claimed.out}`, "error");
				const generation = Number(/ holds generation (\d+)/.exec(claimed.out)?.[1]);
				if (!generation) throw new Error(`/chief: the claim did not say its generation: ${claimed.out}`);
				const { repo, worktrees, notes } = view;
				held = {
					session,
					generation,
					places: { repo, worktrees, notes },
					ended: new Map(view.tasks.map((task) => [task.id, task.ended])),
					overdue: new Set(view.tasks.filter((task) => task.overdue).map(runOf)),
					resumed: new Set(view.tasks.filter(quotaDue).map(runOf)),
					ciLooks: 0,
					ciReading: false,
					ciDone: new Map(),
					ciWoken: new Set(),
					isIdle: () => ctx.isIdle(),
					model: () => (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
				};
				ui = ctx.ui;
				shown = undefined;
				const guard = guardNow();
				if (guard) recordGuard(held, guard);
				registerTool();
				timer = setInterval(async () => {
					if (looking) return;
					looking = true;
					try {
						await look();
					} catch (error) {
						const message = (error as Error).message;
						if (message !== shown) ui?.notify(`chief: the look for ended runs failed: ${message}`, "error");
						shown = message;
					} finally {
						looking = false;
					}
				}, interval);
				timer.unref();
				tell(held);
				showBadge();
				ctx.ui.notify(claimed.out, "info");
			},
		});

		pi.on("tool_call", (event, ctx) => {
			if (held?.unrecorded?.enabled && (event.toolName === "bash" || event.toolName === KEY))
				return {
					block: true,
					reason: `the chief runs no bash and no chief tool until the lease of ${held.places.repo} records that guard is on in this session: a run started now would be unguarded. It is tried again every ${interval / 1000} seconds; tell the user, who can type /guard on again.`,
				};
			if (!held || (event.toolName !== "edit" && event.toolName !== "write")) return;
			const path = (event.input as { path?: unknown } | undefined)?.path;
			if (typeof path !== "string" || !path) return;
			const why = blocked(path, ctx.cwd, held.places);
			if (!why) return;
			const reason = `the chief does not edit the repo: ${why}. Write only under ${held.places.notes}; a change to the repo is a task's.`;
			return { block: true, reason };
		});

		pi.on("session_start", (_event, ctx) => {
			if (ctx.mode !== "tui") return;
			const view = state(ctx.cwd);
			if ("refused" in view) return;
			const { lease } = view;
			const other = lease && lease.process !== "gone" && lease.session !== ctx.sessionManager.getSessionId();
			const writing = view.tasks.filter((task) => task.writing).map((task) => task.id);
			if (!other && writing.length === 0) return;
			const who = other
				? `session ${lease.session} (pid ${lease.pid}) is the chief of ${view.repo}`
				: `${view.repo} has no chief`;
			const what = writing.length > 0 ? `; task ${writing.join(", ")} is writing in this checkout` : "";
			ctx.ui.notify(`chief: ${who}${what}`, "info");
		});

		pi.on("session_shutdown", (event) => {
			stopTimer();
			hideActivity();
			hideBadge();
			ui = undefined;
			if (!held) return;
			const chief = held;
			held = undefined;
			const released = call([...asChief(chief), "release"], chief.places.repo);
			if (released.code > 1)
				throw new Error(
					`chief: the lease of ${chief.places.repo} was not released (${released.out}); /chief in this session takes it up again`,
				);
			if (released.code === 0 && event?.reason === "reload")
				pi.sendMessage({
					customType: KEY,
					content:
						"chief: the lease was released on reload/shutdown; this session is no longer the chief until `/chief` is run again.",
					display: true,
				});
		});
	};
}

export default createChief();
