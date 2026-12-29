import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Where } from "../cli.ts";
import type { GuardState } from "../guard-protocol.ts";
import { missingConfigHint } from "../setup.ts";
import type { Runner } from "../types.ts";
import type { Display } from "./repoctl-display.ts";
import { type Guard, onOff } from "./repoctl-guard.ts";
import {
	dropProposal,
	type Held,
	KEY,
	ownLease,
	quotaDue,
	type RepoctlSession,
	readState,
	runOf,
	takeReloadStash,
} from "./repoctl-lease.ts";
import type { Poll } from "./repoctl-poll.ts";
import { pruneProposals, runProposalRefusal } from "./repoctl-proposals.ts";
import type { Activation } from "./repoctl-ui.ts";

const SKILL = fileURLToPath(new URL("../SKILL.md", import.meta.url));

const guardLine = (now: GuardState | undefined) => {
	if (!now) return "No guard is loaded in this session, so none is recorded for a run: runs start unguarded.";
	return `Guard is ${now.enabled ? "on" : "off"} in this session: the runs you start now are ${now.enabled ? "guarded" : "unguarded"}, and a live run keeps the state it started with.`;
};

function tell(session: RepoctlSession, guard: Guard, repoctl: Held) {
	const { repo, worktrees, notes } = repoctl.places;
	const model = repoctl.model();
	const now = guard.now();
	const content = [
		`This session is the repoctl of ${repo} (generation ${repoctl.generation}).`,
		`Read ${SKILL} now, before anything else.`,
		"Run the repoctl's script through the `repoctl` tool, with the command and its options as `args`: it adds this session and generation itself; read `status --short` now, and again when a message wakes you.",
		model
			? `\`launch <task> --model <provider/id>\` names the executor's model: this session's is \`${model}\`, which an executor uses unless the brief or the user names another.`
			: "`launch <task> --model <provider/id>` names the executor's model, and this session has none to give: ask the user which model to pass.",
		`\`edit\` and \`write\` are blocked under ${repo} and ${worktrees}, except under ${notes}.`,
		guardLine(now),
	].join("\n");
	const activation: Activation = {
		repo: basename(repo),
		generation: repoctl.generation,
		guard: now && onOff(now),
	};
	session.pi.sendMessage({ customType: KEY, content, display: true, details: { activation } });
}

export async function activate(
	session: RepoctlSession,
	ctx: ExtensionContext,
	{
		display,
		guard,
		poll,
		registerTool,
		where,
		pid,
		runner,
		rebindOnly = false,
	}: {
		display: Display;
		guard: Guard;
		poll: Poll;
		registerTool: () => void;
		where: (cwd: string) => Where;
		pid: number;
		runner: Runner;
		rebindOnly?: boolean;
	},
) {
	const { call } = session;
	if (session.held) {
		tell(session, guard, session.held);
		return ctx.ui.notify(
			`this session is the repoctl of ${session.held.places.repo} (generation ${session.held.generation})`,
			"info",
		);
	}
	const stash = takeReloadStash();
	const id = ctx.sessionManager.getSessionId();
	const view = readState(call, ctx.cwd);
	if ("refused" in view) return ctx.ui.notify(`/repoctl: ${view.refused}`, "error");
	const there = readState(call, view.repo);
	if ("refused" in there || there.repo !== view.repo || there.kind !== view.kind)
		return ctx.ui.notify(
			`/repoctl: refused: ${view.repo} is not this repo's main checkout (a git directory kept apart from it, or a submodule), which the repoctl does not support`,
			"error",
		);
	const at = where(view.repo);
	const { lease } = view;
	const own = ownLease(lease, id, pid);
	if (!own && rebindOnly)
		return ctx.ui.notify(
			`repoctl: this session no longer holds the repoctl lease of ${view.repo}; it was not taken up again after the reload, and this session may edit again`,
			"warning",
		);
	const claim = ["--session", id, "claim", "--pid", String(pid)];
	let claimed = own
		? { code: 0, out: `repoctl lease: session ${id} holds generation ${own.generation} still` }
		: call(claim, ctx.cwd);
	const now = claimed.code === 1 ? readState(call, ctx.cwd) : undefined;
	const holder = now && !("refused" in now) && now.lease?.process !== "gone" ? now.lease : undefined;
	if (holder) {
		const confirmed = await ctx.ui.confirm(
			`Take over as the repoctl of ${view.repo}?`,
			`Session ${holder.session} (generation ${holder.generation}, pid ${holder.pid}) holds the repoctl lease, and its process ${holder.process === "live" ? "is running" : "cannot be told to be gone"}. A takeover stops no run; that session's commands are refused from then on.`,
		);
		if (confirmed) claimed = call([...claim, "--takeover", String(holder.generation)], ctx.cwd, "user");
	}
	if (claimed.code !== 0) return ctx.ui.notify(`/repoctl: ${claimed.out}`, "error");
	const generation = Number(/ holds generation (\d+)/.exec(claimed.out)?.[1]);
	if (!generation) throw new Error(`/repoctl: the claim did not say its generation: ${claimed.out}`);
	const { repo, worktrees, notes, stateDir } = view;
	const held: Held = {
		session: id,
		generation,
		places: { repo, worktrees, notes, stateDir },
		at,
		ended: new Map(view.tasks.map((task) => [task.id, task.ended])),
		overdue: new Set(view.tasks.filter((task) => task.overdue).map(runOf)),
		stalled: new Set(view.tasks.filter((task) => task.stalled).map(runOf)),
		resumed: new Set(view.tasks.filter(quotaDue).map(runOf)),
		ciLooks: 0,
		ciReading: false,
		ciDone: new Map(),
		ciWoken: new Set(),
		proposals: [],
		runner,
		isIdle: () => ctx.isIdle(),
		model: () => (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
	};
	session.held = held;
	session.ui = ctx.ui;
	const current = guard.now();
	if (current) guard.record(held, current);
	const restored =
		rebindOnly &&
		stash?.session === held.session &&
		stash.generation === held.generation &&
		stash.repo === held.places.repo
			? stash
			: undefined;
	if (restored) {
		Object.assign(held, restored.seen);
		held.proposals = restored.proposals.map((proposal) => ({ ...proposal }));
		pruneProposals(held, view.tasks);
		for (const proposal of [...held.proposals]) {
			if (proposal.verb !== "run") continue;
			const refused = runProposalRefusal(held, proposal.command);
			if (!refused) continue;
			dropProposal(held, "run", proposal.command);
			ctx.ui.notify(
				`repoctl: dropped a queued run proposal because the reloaded code refuses it: ${refused}; nothing was run`,
				"warning",
			);
		}
	}
	registerTool();
	poll.start();
	tell(session, guard, held);
	display.showBadge();
	if (restored) display.showActivity(view);
	ctx.ui.notify(claimed.out, "info");
	if (!rebindOnly) {
		const hint = missingConfigHint(runner, view.kind, repo);
		if (hint) ctx.ui.notify(hint, "info");
	}
}
