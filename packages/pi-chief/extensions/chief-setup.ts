import type { ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { MERGE_METHODS, type MergeMethod } from "../forge.ts";
import {
	adviseMethods,
	configHint,
	declineSetupHint,
	fullyChecked,
	inspectSetup,
	type Level,
	METHOD_KEYS,
	type MethodKey,
	type SetupFacts,
	setupHintDeclined,
	setupReport,
	starterConfig,
	writeStarter,
} from "../setup.ts";
import { MERGE_DEFAULTS } from "../store.ts";
import { Refusal, type Runner } from "../types.ts";
import { type ChiefSession, type Held, KEY } from "./chief-lease.ts";

const SETUP_PROMPT = "Run /chief setup now?";

const SETUP_NO = "No";

const SETUP_YES = "Yes, run /chief setup";

const SETUP_NEVER = "No, and do not ask again for this repo";

const SETUP_USAGE = "usage: /chief setup, or /chief setup --check";

const METHOD_USE: Record<MethodKey, string> = {
	taskMergeMethod: "how `merge` merges a task's PR",
	specMergeMethod: "how `merge` merges a PR whose head is another task's base (a spec PR)",
};

const METHOD_EFFECT: Record<MergeMethod, string> = {
	merge: "a merge commit; the PR's commits stay bisectable and revertable, and the first-parent log shows one entry per PR. Pick it to keep each commit.",
	squash:
		"one commit per PR; the PR's own commits drop out of the default branch. Pick it for one clean commit per PR.",
	rebase:
		"linear history with new SHAs; nothing marks where a PR starts and ends. Pick it for a linear log of every commit.",
};

const METHOD_LABEL: Record<MergeMethod, string> = {
	merge: "merge: a merge commit per PR, its commits kept",
	squash: "squash: one commit per PR on the default branch",
	rebase: "rebase: the PR's commits replayed, linear",
};

function methodChoices(facts: SetupFacts, key: MethodKey, options: readonly MergeMethod[]) {
	const advice = adviseMethods(facts)[key];
	const first = advice?.method ?? (options.includes(MERGE_DEFAULTS[key]) ? MERGE_DEFAULTS[key] : undefined);
	const tag = advice ? `(recommended: ${advice.why})` : "(built-in default)";
	const ordered = first ? [first, ...options.filter((option) => option !== first)] : [...options];
	const labels = new Map(
		ordered.map((method) => [method === first ? `${METHOD_LABEL[method]} ${tag}` : METHOD_LABEL[method], method]),
	);
	const title = [
		`${key}: ${METHOD_USE[key]}`,
		...ordered.map((method) => `- ${method}: ${METHOD_EFFECT[method]}`),
	].join("\n");
	return { title, labels };
}

export const setupVerb = (args: string) => args === "setup" || args.startsWith("setup ");

export function hintOnce(chief: Held, ui: ExtensionUIContext | undefined): string | undefined {
	if (chief.configHinted || !ui) return;
	const hint = configHint(chief.places.stateDir);
	if (!hint) return;
	chief.configHinted = true;
	ui.notify(hint, "warning");
	return hint;
}

export async function offerSetup(session: ChiefSession, runner: Runner, chief: Held) {
	const { ui } = session;
	const hint = hintOnce(chief, ui);
	const { stateDir, repo } = chief.places;
	if (!hint || !ui || setupHintDeclined(stateDir) || session.dialogOpen) return;
	session.dialogOpen = true;
	let picked: string | undefined;
	try {
		picked = await ui.select(
			`${SETUP_PROMPT}\n${hint}.\nNo asks again at the next /chief; the last option is remembered for this repo.`,
			[SETUP_NO, SETUP_YES, SETUP_NEVER],
		);
	} finally {
		session.dialogOpen = false;
	}
	if (session.held !== chief) return;
	if (picked === SETUP_NEVER) return declineSetupHint(stateDir);
	if (picked !== SETUP_YES) return;
	await setupDialog(session, runner, repo, ui, "/chief setup");
}

const VERDICT: Record<Level, string> = {
	info: "no problem found",
	warning: "no error, and some lines need your attention",
	error: "a problem was found",
};

function report(session: ChiefSession, mode: string, typed: string, facts: SetupFacts): Level {
	const { text, level } = setupReport(facts);
	const content = `The user typed \`${typed}\`: ${VERDICT[level]}\n${text}`;
	session.pi.sendMessage({ customType: KEY, content, display: true });
	if (mode === "print") process.stdout.write(`${content}\n`);
	return level;
}

async function chooseMethods(
	facts: SetupFacts,
	ui: ExtensionUIContext,
): Promise<Record<MethodKey, MergeMethod> | string> {
	const options: readonly MergeMethod[] = facts.allowed ?? MERGE_METHODS;
	if (options.length === 0) return "the forge allows no merge method Chief can use";
	if (!fullyChecked(facts)) {
		const go = await ui.confirm(
			"Choose merge methods that cannot be fully checked?",
			`Chief could not check everything the forge allows (${facts.unchecked.join("; ")}), so a method you choose may be refused at merge time.`,
		);
		if (!go) return "you did not choose merge methods that cannot be fully checked";
	}
	const chosen: Partial<Record<MethodKey, MergeMethod>> = {};
	for (const key of METHOD_KEYS) {
		const { title, labels } = methodChoices(facts, key, options);
		const picked = await ui.select(title, [...labels.keys()]);
		const method = picked === undefined ? undefined : labels.get(picked);
		if (!method) return `no ${key} was chosen`;
		chosen[key] = method;
	}
	return chosen as Record<MethodKey, MergeMethod>;
}

async function writer(session: ChiefSession, facts: SetupFacts, ui: ExtensionUIContext) {
	const existed = facts.config.present;
	if (existed) {
		const state = "invalid" in facts.config ? `is invalid (${facts.config.invalid})` : "exists";
		const overwrite = await ui.confirm(
			`Overwrite ${facts.path}?`,
			`It ${state}. Setup writes a new file in its place, and every key of the old one is lost.`,
		);
		if (!overwrite) return ui.notify(`/chief setup: ${facts.path} was kept; nothing was written`, "info");
	}
	const methods = await chooseMethods(facts, ui);
	if (typeof methods === "string") return ui.notify(`/chief setup: ${methods}; nothing was written`, "warning");
	const text = starterConfig(methods, facts.envFiles);
	const confirmed = await ui.confirm(`Write ${facts.path}?`, text);
	if (!confirmed) return ui.notify("/chief setup: nothing was written", "info");
	writeStarter(facts.path, text, facts.stamp);
	const content = `The user typed \`/chief setup\` and wrote ${facts.path}:\n${text.trimEnd()}`;
	session.pi.sendMessage({ customType: KEY, content, display: true });
}

export async function routeSetup(session: ChiefSession, runner: Runner, typed: string, ctx: ExtensionCommandContext) {
	const args = typed.split(/\s+/).join(" ");
	const check = args === "setup --check";
	if (!check && args !== "setup") return ctx.ui.notify(SETUP_USAGE, "warning");
	if (!check && ctx.mode !== "tui")
		throw new Error(
			"/chief setup is refused: it asks you to choose and confirm, and only an interactive session can; type /chief setup --check for the read-only report",
		);
	if (!check && session.dialogOpen) return ctx.ui.notify("another chief dialog is open", "warning");
	if (check) {
		const facts = inspected(runner, ctx.cwd, ctx.ui, `/chief ${args}`);
		if (!facts) return;
		const level = report(session, ctx.mode, `/chief ${args}`, facts);
		return ctx.ui.notify(`/chief setup --check: ${level === "info" ? "ok" : level}`, level);
	}
	await setupDialog(session, runner, ctx.cwd, ctx.ui, `/chief ${args}`);
}

function inspected(runner: Runner, cwd: string, ui: ExtensionUIContext, typed: string): SetupFacts | undefined {
	try {
		return inspectSetup(runner, cwd);
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		ui.notify(`${typed}: refused: ${error.message}`, "error");
	}
}

async function setupDialog(session: ChiefSession, runner: Runner, cwd: string, ui: ExtensionUIContext, typed: string) {
	const facts = inspected(runner, cwd, ui, typed);
	if (!facts) return;
	report(session, "tui", typed, facts);
	session.dialogOpen = true;
	try {
		await writer(session, facts, ui);
	} catch (error) {
		if (error instanceof Refusal) return ui.notify(`/chief setup: refused: ${error.message}`, "error");
		throw error;
	} finally {
		session.dialogOpen = false;
	}
}
