import { Type } from "typebox";
import { CHIEF_COMMANDS, chiefFacade, guardRequest, type Runner } from "../cli.ts";
import { GUARD_CLASSIFY_EVENT, type GuardCheck, type GuardClassifyQuery } from "../guard-protocol.ts";
import { offerDecision } from "./chief-decision.ts";
import type { Display } from "./chief-display.ts";
import { type Answer, asChief, type ChiefSession, heldBy, inBackground, KEY } from "./chief-lease.ts";
import { hintOnce } from "./chief-setup.ts";
import { renderToolResult } from "./chief-ui.ts";

export type RunScript = (argv: string[], cwd: string, signal?: AbortSignal, guardCheck?: GuardCheck) => Promise<Answer>;

const statusArgs = (args: string[]): string[] => {
	if (args.length === 1 && args[0] === "status") return ["status", "--short"];
	if (args.length === 2 && args[0] === "status" && args[1] === "--full") return ["status"];
	return args;
};

export function chiefToolRegistrar(
	session: ChiefSession,
	{ display, runScript, runner }: { display: Display; runScript: RunScript; runner: Runner },
): () => void {
	const { pi } = session;
	let registered = false;
	return () => {
		if (registered) return;
		registered = true;
		pi.registerTool({
			name: KEY,
			label: "Chief",
			description: `Run one command of the chief's script as this session, which holds the chief lease: \`args\` are the command and its options, one word each, such as \`["status", "--short"]\`, \`["status", "<task>"]\` or \`["gate", "<task>", "--review", "<line>"]\`. The tool adds the session and generation itself. Core: ${CHIEF_COMMANDS.core.join(", ")}. Situational: ${CHIEF_COMMANDS.situational.join(", ")}. \`["help", "<command>"]\` gives a command's usage.`,
			parameters: Type.Object({ args: Type.Array(Type.String(), { minItems: 1 }) }),
			async execute(_id, { args }, signal) {
				if (!session.held) throw new Error("this session is not the chief: the user types /chief first");
				const chief = session.held;
				const facade = chiefFacade(args);
				if (facade?.code === 0) return { content: [{ type: "text", text: facade.out }], details: undefined };
				if (facade) throw new Error(facade.out);
				const check = guardRequest(args);
				let guardCheck: GuardCheck | undefined;
				if (check) {
					const task = heldBy(session, chief)?.tasks.find(({ id }) => id === check.task);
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
				if (session.held === chief) {
					if (args[0] === "add") inBackground(session, hintOnce(session, runner, chief));
					const current = heldBy(session, chief);
					if (current) {
						if (args[0] === "propose") inBackground(session, offerDecision(session, chief, current));
						for (const task of current.tasks)
							if (task.finished) chief.ended.set(task.id, Math.max(chief.ended.get(task.id) ?? 0, task.ended));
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
