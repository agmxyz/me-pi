import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { configToTrust } from "../cli.ts";
import {
	configKeyReference,
	inspectSetup,
	type Level,
	SETUP_INSTRUCTION,
	type SetupFacts,
	setupReport,
	starterConfig,
} from "../setup.ts";
import { CONFIG_FILE, Refusal, type Runner } from "../types.ts";
import { asRepoctl, type RepoctlSession, type Held, KEY } from "./repoctl-lease.ts";

const SETUP_USAGE = "usage: /repoctl setup, or /repoctl setup --check";

const TRUST_USAGE = "usage: /repoctl trust, or /repoctl trust <task>";

const TRUST_NO = "No";

export const setupVerb = (args: string) => args === "setup" || args.startsWith("setup ");

export const trustVerb = (args: string) => args === "trust" || args.startsWith("trust ");

export function hintOnce(repoctl: Held, ui: ExtensionUIContext | undefined, missingHint?: string): string | undefined {
	if (repoctl.configHinted || !ui || !missingHint) return;
	repoctl.configHinted = true;
	ui.notify(missingHint, "info");
	return missingHint;
}

const VERDICT: Record<Level, string> = {
	info: "no problem found",
	warning: "no error, and some lines need your attention",
	error: "a problem was found",
};

function report(session: RepoctlSession, mode: string, typed: string, facts: SetupFacts, starter: boolean): Level {
	const { text, level } = setupReport(facts);
	const tail = starter
		? [
				"",
				`A starter ${CONFIG_FILE}; commit it to the repo yourself, as nothing was written:`,
				"```json",
				starterConfig(facts).trimEnd(),
				"```",
				configKeyReference(),
				SETUP_INSTRUCTION,
			].join("\n")
		: "";
	const content = `The user typed \`${typed}\`: ${VERDICT[level]}\n${text}${tail}`;
	session.pi.sendMessage({ customType: KEY, content, display: true }, starter ? { triggerTurn: true } : undefined);
	if (mode === "print") process.stdout.write(`${content}\n`);
	return level;
}

export function routeSetup(session: RepoctlSession, runner: Runner, typed: string, ctx: ExtensionCommandContext) {
	const args = typed.split(/\s+/).join(" ");
	const check = args === "setup --check";
	if (!check && args !== "setup") return ctx.ui.notify(SETUP_USAGE, "warning");
	let facts: SetupFacts;
	try {
		facts = inspectSetup(runner, ctx.cwd);
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		return ctx.ui.notify(`/repoctl ${args}: refused: ${error.message}`, "error");
	}
	const level = report(session, ctx.mode, `/repoctl ${args}`, facts, !check);
	ctx.ui.notify(`/repoctl ${args}: ${level === "info" ? "ok" : level}`, level);
}

const asciiOnly = (text: string) =>
	text.replace(/[^\x20-\x7e\n]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);

export async function routeTrust(session: RepoctlSession, runner: Runner, typed: string, ctx: ExtensionCommandContext) {
	const [, task, ...rest] = typed.split(/\s+/);
	if (rest.length > 0) return ctx.ui.notify(TRUST_USAGE, "warning");
	if (!session.held)
		return ctx.ui.notify(`this session is not the repoctl: type /repoctl first; ${TRUST_USAGE}`, "warning");
	if (session.dialogOpen) return ctx.ui.notify("another repoctl dialog is open", "warning");
	const repoctl = session.held;
	let config: ReturnType<typeof configToTrust>;
	try {
		config = configToTrust(runner, repoctl.places.repo, task);
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		return ctx.ui.notify(`/repoctl trust: refused: ${error.message}`, "error");
	}
	const yes = `Yes, trust ${CONFIG_FILE} sha256 ${config.sha256!.slice(0, 12)}`;
	session.dialogOpen = true;
	let picked: string | undefined;
	try {
		picked = await ctx.ui.select(
			[
				asciiOnly(`Trust ${CONFIG_FILE} at ${config.ref} (sha256 ${config.sha256})?`),
				"Its setup runs as a shell command in each new worktree, outside guard, and its autoMerge: true lets Repoctl merge into a protected base. A changed file needs trusting again, and trusting this one revokes the version trusted before.",
				asciiOnly(JSON.stringify(JSON.parse(config.text!), null, 2)),
			].join("\n"),
			[TRUST_NO, yes],
		);
	} finally {
		session.dialogOpen = false;
	}
	if (session.held !== repoctl) return;
	if (picked !== yes) return ctx.ui.notify("/repoctl trust: nothing was trusted", "info");
	const argv = ["trust", ...(task ? [task] : []), `--sha256=${config.sha256}`];
	const done = session.call([...asRepoctl(repoctl), ...argv], repoctl.places.repo, "user");
	if (done.code !== 0) return ctx.ui.notify(`/repoctl trust: ${done.out}`, "error");
	const content = `The user typed \`/repoctl trust${task ? ` ${task}` : ""}\`: ${done.out}`;
	session.pi.sendMessage({ customType: KEY, content, display: true });
}
