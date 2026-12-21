import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "../packages/pi-repoctl");
const skill = readFileSync(join(root, "SKILL.md"), "utf8");
const implementSkill = readFileSync(join(import.meta.dirname, "../skills/implement-me-pi/SKILL.md"), "utf8");
const script = readFileSync(join(root, "cli.ts"), "utf8");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const commands = [
	...(/const COMMANDS: Record<string, Command> = \{([^}]+)\}/.exec(script)![1].match(/^\s*(\w+)/gm) ?? []).map((m) =>
		m.trim(),
	),
	"help",
	"propose",
];
const docs = [...skill.matchAll(/`(docs\/[\w-]+\.md)`/g)].map((m) => m[1]);
const companion = (doc: string) => readFileSync(join(root, doc), "utf8");

const usage = [
	...script.matchAll(
		/"(?:usage: cli\.ts )?((?:add|brief|launch|round|gate|merge|request|hold|base|answer|accept) [^"\n]*<[^"\n]*)"/g,
	),
].map((m) => m[1]);
const flagsOf = (line: string) => [...line.matchAll(/(?<![\w-])--[a-z-]+/g)].map((m) => m[0]);
const externalCommands = new Set(["gh", "git", "cargo"]);
const invocations = (text: string) =>
	[...text.matchAll(/`([a-z][\w-]*) ((?:<|--|[\w-]+ --)[^`]*)`/g)]
		.map((m) => ({ name: m[1], line: `${m[1]} ${m[2]}` }))
		.filter(({ name }) => !externalCommands.has(name));

test("the repoctl skill is loaded only on request and stays within its byte budget", () => {
	assert.match(skill, /^name: repoctl$/m);
	assert.match(skill, /^disable-model-invocation: true$/m);
	assert.ok(Buffer.byteLength(skill) <= 11_000, `${Buffer.byteLength(skill)} bytes`);
	assert.ok(Buffer.byteLength(skill) <= 9_500, `${Buffer.byteLength(skill)} bytes; needs headroom for future rules`);
});

test("the repoctl skill leaks no internal detail of the script", () => {
	assert.doesNotMatch(skill, /\bcoordinator\b|batch-chief/i);
	assert.doesNotMatch(skill, /events\.jsonl|LAUNCHING|STOPPING|--deadline|run\.lock/);
	assert.doesNotMatch(skill, /\b(?:withdraw|attach|reconcile|ctrl\+alt\+a)\b/);
	assert.doesNotMatch(skill, /in-place/);
	assert.doesNotMatch(companion("docs/edge-cases.md"), /\battach\b/);
});

test("the repoctl skill routes user-only actions through propose and restricts propose run", () => {
	assert.match(skill, /propose drop\|cleanup\|lift\|answer <task>/);
	assert.match(skill, /propose run --command <cmd>/);
	assert.doesNotMatch(skill, /ctrl\+alt\+a/);
});

test("the repoctl skill names the four brief fields and has executors rule and go on", () => {
	for (const field of ["Goal:", "Done when:", "Landing:", "Scope:"]) assert.ok(skill.includes(`\`${field}\``), field);
});

test("the repoctl skill accepts fastCheck on any pr run only with exact-head green CI and guides fastCheck briefs", () => {
	assert.match(
		skill,
		/a `pr` run whose contract named `fastCheck` may quote it alone only with exact-head green CI verified by `gate`/,
	);
	assert.match(
		skill,
		/On `pr` tasks with `fastCheck`, cite the contract's required local check and exact-head green CI/,
	);
});

test("the implement skill uses the contract's required local check and leaves the full suite to CI", () => {
	assert.doesNotMatch(implementSkill, /full exact check/);
	assert.match(implementSkill, /the contract's required local check passes on `HEAD`/);
	assert.match(implementSkill, /Run the contract's required local check alone once fast checks pass/);
	assert.match(implementSkill, /do not rerun the full suite locally after review fixes/);
});

test("every command the repoctl skill and its companion docs name is one the script has, with flags its usage takes", () => {
	const named = [skill, ...docs.map(companion)].flatMap(invocations);
	assert.ok(named.length >= 20, `${named.length} commands`);
	for (const { name, line } of named) {
		assert.ok(commands.includes(name), `${name} is a script command`);
		const forms = usage.filter((form) => form.startsWith(`${name} `));
		if (!forms.length) continue;
		const fits = forms.some((form) => flagsOf(line).every((flag) => flagsOf(form).includes(flag)));
		assert.ok(fits, `${line} uses flags of ${forms.join(" | ")}`);
	}
	for (const word of ["status", "accept", "escalate", "cancel", "gate", "merge", "hold"]) {
		assert.ok(commands.includes(word), `${word} is a script command`);
		assert.match(skill, new RegExp(`\`${word}\\b`), word);
	}
});

test("every companion doc the repoctl skill points to exists and is published", () => {
	assert.deepEqual([...new Set(docs)].sort(), [
		"docs/configuration.md",
		"docs/edge-cases.md",
		"docs/reference.md",
		"docs/spec-flow.md",
		"docs/tracker-sync.md",
	]);
	for (const doc of docs) {
		assert.ok(existsSync(join(root, doc)), doc);
		assert.ok(manifest.files.includes(doc), `${doc} is in package.json files`);
	}
});
