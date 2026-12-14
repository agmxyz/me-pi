import { Type } from "typebox";
import { guardRequest, REPOCTL_COMMANDS, repoctlFacade } from "../cli.ts";
import { GUARD_CLASSIFY_EVENT, type GuardCheck, type GuardClassifyQuery } from "../guard-protocol.ts";
import type { Display } from "./repoctl-display.ts";
import { type Answer, asRepoctl, heldBy, KEY, type RepoctlSession } from "./repoctl-lease.ts";
import { hintOnce } from "./repoctl-setup.ts";
import { renderToolResult } from "./repoctl-ui.ts";

export type RunScript = (argv: string[], cwd: string, signal?: AbortSignal, guardCheck?: GuardCheck) => Promise<Answer>;

const statusArgs = (args: string[]): string[] => {
	if (args.length === 1 && args[0] === "status") return ["status", "--short"];
	if (args.length === 2 && args[0] === "status" && args[1] === "--full") return ["status"];
	return args;
};

export function repoctlToolRegistrar(
	session: RepoctlSession,
	{ display, runScript }: { display: Display; runScript: RunScript },
): () => void {
	const { pi } = session;
	let registered = false;
	return () => {
		if (registered) return;
		registered = true;
		pi.registerTool({
			name: KEY,
			label: "Repoctl",
			description: `Run one command of the repoctl's script as this session, which holds the repoctl lease: \`args\` are the command and its options, one word each, such as \`["status", "--short"]\`, \`["status", "<task>"]\` or \`["gate", "<task>", "--review", "<line>"]\`. The tool adds the session and generation itself. Core: ${REPOCTL_COMMANDS.core.join(", ")}. Situational: ${REPOCTL_COMMANDS.situational.join(", ")}. \`["help", "<command>"]\` gives a command's usage.`,
			parameters: Type.Object({ args: Type.Array(Type.String(), { minItems: 1 }) }),
			async execute(_id, { args }, signal) {
				if (!session.held) throw new Error("this session is not the repoctl: the user types /repoctl first");
				const repoctl = session.held;
				const facade = repoctlFacade(args);
				if (facade?.code === 0) return { content: [{ type: "text", text: facade.out }], details: undefined };
				if (facade) throw new Error(facade.out);
				const check = guardRequest(args);
				let guardCheck: GuardCheck | undefined;
				if (check) {
					const task = heldBy(session, repoctl)?.tasks.find(({ id }) => id === check.task);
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
					[...asRepoctl(repoctl), ...statusArgs(args)],
					repoctl.places.repo,
					signal,
					guardCheck,
				);
				if (done.code !== 0) throw new Error(done.out);
				if (session.held === repoctl) {
					if (args[0] === "add") hintOnce(repoctl, session.ui);
					const current = heldBy(session, repoctl);
					if (current) {
						for (const task of current.tasks)
							if (task.finished)
								repoctl.ended.set(task.id, Math.max(repoctl.ended.get(task.id) ?? 0, task.ended));
						display.showBadge();
						display.showActivity(current);
					}
				}
				return { content: [{ type: "text", text: done.out }], details: undefined };
			},
			renderResult: renderToolResult,
		});
	};
}
