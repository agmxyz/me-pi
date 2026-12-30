import { execFile } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { main, REPOCTL_CLI, type Runner, systemRunner, type Where, whereOf } from "../cli.ts";
import { type GuardCheck, ME_PI_REPOCTL_GUARD_CHECK } from "../guard-protocol.ts";
import { OUTPUT_LIMIT } from "../runner.ts";
import { activate } from "./repoctl-activate.ts";
import { openOldest, routeTyped, stoppedOnDrift } from "./repoctl-commands.ts";
import { createDisplay } from "./repoctl-display.ts";
import { watchDrift } from "./repoctl-drift.ts";
import { createGuard } from "./repoctl-guard.ts";
import {
	type Answer,
	asRepoctl,
	type Call,
	dropReloadStash,
	heldBy,
	KEY,
	ownLease,
	type RepoctlSession,
	readState,
	stashForReload,
	stopCommandRuns,
} from "./repoctl-lease.ts";
import { argumentCompletions } from "./repoctl-pickers.ts";
import { createPoll, type Reconcile } from "./repoctl-poll.ts";
import { routeSetup, routeTrust, setupVerb, trustVerb } from "./repoctl-setup.ts";
import { type RunScript, repoctlToolRegistrar } from "./repoctl-tool.ts";
import { type Activation, APPROVE_KEY, renderRepoctlMessage } from "./repoctl-ui.ts";
import { blocked } from "./write-fence.ts";

const INTERVAL = 5_000;
const RECONCILE_MS = 60_000;

export const inPiRunner: Runner = { ...systemRunner, remoteReadTimeout: 30_000 };

export const reconcileInChild = (
	argv: string[],
	cwd: string,
	timeout = RECONCILE_MS,
	signal?: AbortSignal,
	guardCheck?: GuardCheck,
) =>
	new Promise<Answer>((resolve) => {
		const env = { ...process.env };
		delete env[ME_PI_REPOCTL_GUARD_CHECK];
		if (guardCheck) env[ME_PI_REPOCTL_GUARD_CHECK] = JSON.stringify(guardCheck);
		const options = { cwd, timeout, signal, env, maxBuffer: OUTPUT_LIMIT };
		execFile(process.execPath, [REPOCTL_CLI, ...argv], options, (error, stdout, stderr) => {
			const out = stdout.trim();
			if (!error) return resolve({ code: 0, out });
			if (error.code === 1 && out.startsWith("refused: ")) return resolve({ code: 1, out });
			resolve({ code: 2, out: out || stderr.trim() || error.message });
		});
	});

export function createRepoctl({
	runner = inPiRunner,
	call = (argv, cwd, caller, at) => main(argv, runner, cwd, caller, at),
	reconcile = reconcileInChild,
	runScript = (argv, cwd, signal, guardCheck) => reconcileInChild(argv, cwd, 0, signal, guardCheck),
	where = (cwd) => whereOf(systemRunner, cwd),
	interval = INTERVAL,
	runTimeout = 60_000,
	pid = process.pid,
	drifted = watchDrift(),
}: {
	call?: Call;
	reconcile?: Reconcile;
	runScript?: RunScript;
	where?: (cwd: string) => Where;
	interval?: number;
	runTimeout?: number;
	pid?: number;
	drifted?: () => string[];
	runner?: Runner;
} = {}) {
	return (pi: ExtensionAPI) => {
		const session: RepoctlSession = { pi, call, dialogOpen: false, drifted, runTimeout };
		const display = createDisplay(session);
		const guard = createGuard(session);
		const poll = createPoll(session, { display, guard, reconcile, interval });
		const registerTool = repoctlToolRegistrar(session, { display, runScript });
		const refreshActivity = () => {
			const repoctl = session.held;
			if (!repoctl) return;
			const view = heldBy(session, repoctl);
			if (!view) return;
			display.showBadge();
			display.showActivity(view);
		};

		pi.registerMessageRenderer<{ activation?: Activation }>(KEY, renderRepoctlMessage);

		pi.registerShortcut(APPROVE_KEY, {
			description: "Open the oldest repoctl approval request or proposal",
			handler: async (ctx) => {
				await openOldest(session, guard, ctx.ui, undefined, true);
				refreshActivity();
			},
		});

		pi.registerCommand(KEY, {
			description:
				"Make this session the repoctl of this repo; setup [--check] checks .pi/repoctl.json and prints a starter; as the repoctl: trust, approve, drop, lift, cleanup, gc, answer (task omitted opens a picker)",
			getArgumentCompletions: (prefix) => argumentCompletions(session, prefix),
			handler: async (args, ctx) => {
				const setup = setupVerb(args.trim());
				if (!setup && ctx.mode !== "tui")
					throw new Error("/repoctl is refused: only an interactive session can be the repoctl");
				if (await stoppedOnDrift(session, args.trim(), ctx)) return;
				if (setup) return routeSetup(session, runner, args.trim(), ctx);
				if (trustVerb(args.trim())) return routeTrust(session, runner, args.trim(), ctx);
				if (args.trim()) {
					await routeTyped(session, guard, args.trim(), ctx);
					refreshActivity();
					return;
				}
				return activate(session, ctx, { display, guard, poll, registerTool, where, pid, runner });
			},
		});

		pi.on("tool_call", (event, ctx) => {
			const { held } = session;
			if (held?.unrecorded?.enabled && (event.toolName === "bash" || event.toolName === KEY))
				return {
					block: true,
					reason: `the repoctl runs no bash and no repoctl tool until the lease of ${held.places.repo} records that guard is on in this session: a run started now would be unguarded. It is tried again every ${interval / 1000} seconds; tell the user, who can type /guard on again.`,
				};
			if (!held || (event.toolName !== "edit" && event.toolName !== "write")) return;
			const path = (event.input as { path?: unknown } | undefined)?.path;
			if (typeof path !== "string" || !path) return;
			const why = blocked(path, ctx.cwd, held.places);
			if (!why) return;
			const reason = `the repoctl does not edit the repo: ${why}. Write only under ${held.places.notes}; a change to the repo is a task's.`;
			return { block: true, reason };
		});

		pi.on("before_agent_start", () => {
			if (session.held && !session.held.unrecorded?.enabled) session.held.refusalOwesTurn = false;
		});

		pi.on("session_start", (event, ctx) => {
			const reload = event?.reason === "reload";
			if (!reload) dropReloadStash();
			if (ctx.mode !== "tui") {
				dropReloadStash();
				return;
			}
			const view = readState(call, ctx.cwd);
			if ("refused" in view) {
				dropReloadStash();
				return;
			}
			const { lease } = view;
			if (reload && ownLease(lease, ctx.sessionManager.getSessionId(), pid))
				return activate(session, ctx, {
					display,
					guard,
					poll,
					registerTool,
					where,
					pid,
					runner,
					rebindOnly: true,
				});
			dropReloadStash();
			const other = lease && lease.process !== "gone" && lease.session !== ctx.sessionManager.getSessionId();
			const writing = view.tasks.filter((task) => task.writing).map((task) => task.id);
			if (!other && writing.length === 0) return;
			const who = other
				? `session ${lease.session} (pid ${lease.pid}) is the repoctl of ${view.repo}`
				: `${view.repo} has no repoctl`;
			const what = writing.length > 0 ? `; task ${writing.join(", ")} is writing in this checkout` : "";
			ctx.ui.notify(`repoctl: ${who}${what}`, "info");
		});

		pi.on("session_shutdown", (event, ctx) => {
			session.closed = true;
			if (event.reason !== "reload") stopCommandRuns(ctx.sessionManager.getSessionId());
			poll.stop();
			display.hideActivity();
			display.hideBadge();
			session.ui = undefined;
			dropReloadStash();
			if (!session.held) return;
			const repoctl = session.held;
			session.held = undefined;
			if (event.reason === "reload") {
				stashForReload(repoctl);
				return;
			}
			const released = call([...asRepoctl(repoctl), "release"], repoctl.places.repo);
			if (released.code > 1)
				throw new Error(
					`repoctl: the lease of ${repoctl.places.repo} was not released (${released.out}); /repoctl in this session takes it up again`,
				);
		});
	};
}

export default createRepoctl();
