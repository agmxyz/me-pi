import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { configToTrust } from "../cli.ts";
import {
	configKeyReference,
	inspectSetup,
	type Level,
	legacyHint,
	SETUP_INSTRUCTION,
	type SetupFacts,
	setupReport,
	starterConfig,
} from "../setup.ts";
import { CONFIG_FILE, Refusal, type Runner } from "../types.ts";
import { asChief, type ChiefSession, type Held, KEY } from "./chief-lease.ts";

const SETUP_USAGE = "usage: /chief setup, or /chief setup --check";

const TRUST_USAGE = "usage: /chief trust, or /chief trust <task>";

const TRUST_NO = "No";

export const setupVerb = (args: string) => args === "setup" || args.startsWith("setup ");

export const trustVerb = (args: string) => args === "trust" || args.startsWith("trust ");

export function hintOnce(chief: Held, ui: ExtensionUIContext | undefined, missingHint?: string): string | undefined {
	if (chief.configHinted || !ui) return;
	const legacy = legacyHint(chief.places.stateDir);
	if (legacy) {
		chief.configHinted = true;
		ui.notify(legacy, "error");
		return legacy;
	}
	if (!missingHint) return;
	chief.configHinted = true;
	ui.notify(missingHint, "info");
	return missingHint;
}

const VERDICT: Record<Level, string> = {
	info: "no problem found",
	warning: "no error, and some lines need your attention",
	error: "a problem was found",
};

function report(session: ChiefSession, mode: string, typed: string, facts: SetupFacts, starter: boolean): Level {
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

export function routeSetup(session: ChiefSession, runner: Runner, typed: string, ctx: ExtensionCommandContext) {
	const args = typed.split(/\s+/).join(" ");
	const check = args === "setup --check";
	if (!check && args !== "setup") return ctx.ui.notify(SETUP_USAGE, "warning");
	let facts: SetupFacts;
	try {
		facts = inspectSetup(runner, ctx.cwd);
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		return ctx.ui.notify(`/chief ${args}: refused: ${error.message}`, "error");
	}
	const level = report(session, ctx.mode, `/chief ${args}`, facts, !check);
	ctx.ui.notify(`/chief ${args}: ${level === "info" ? "ok" : level}`, level);
}

const asciiOnly = (text: string) =>
	text.replace(/[^\x20-\x7e\n]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);

export async function routeTrust(session: ChiefSession, runner: Runner, typed: string, ctx: ExtensionCommandContext) {
	const [, task, ...rest] = typed.split(/\s+/);
	if (rest.length > 0) return ctx.ui.notify(TRUST_USAGE, "warning");
	if (!session.held)
		return ctx.ui.notify(`this session is not the chief: type /chief first; ${TRUST_USAGE}`, "warning");
	if (session.dialogOpen) return ctx.ui.notify("another chief dialog is open", "warning");
	const chief = session.held;
	let config: ReturnType<typeof configToTrust>;
	try {
		config = configToTrust(runner, chief.places.repo, task);
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		return ctx.ui.notify(`/chief trust: refused: ${error.message}`, "error");
	}
	const yes = `Yes, trust ${CONFIG_FILE} sha256 ${config.sha256!.slice(0, 12)}`;
	session.dialogOpen = true;
	let picked: string | undefined;
	try {
		picked = await ctx.ui.select(
			[
				asciiOnly(`Trust ${CONFIG_FILE} at ${config.ref} (sha256 ${config.sha256})?`),
				"Its setup runs as a shell command in each new worktree, outside guard, and its autoMerge: true lets Chief merge into a protected base. A changed file needs trusting again, and trusting this one revokes the version trusted before.",
				asciiOnly(JSON.stringify(JSON.parse(config.text!), null, 2)),
			].join("\n"),
			[TRUST_NO, yes],
		);
	} finally {
		session.dialogOpen = false;
	}
	if (session.held !== chief) return;
	if (picked !== yes) return ctx.ui.notify("/chief trust: nothing was trusted", "info");
	const argv = ["trust", ...(task ? [task] : []), `--sha256=${config.sha256}`];
	const done = session.call([...asChief(chief), ...argv], chief.places.repo, "user");
	if (done.code !== 0) return ctx.ui.notify(`/chief trust: ${done.out}`, "error");
	const content = `The user typed \`/chief trust${task ? ` ${task}` : ""}\`: ${done.out}`;
	session.pi.sendMessage({ customType: KEY, content, display: true });
}
