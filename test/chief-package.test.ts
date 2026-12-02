import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import test, { type TestContext } from "node:test";
import { parseSync, Visitor } from "oxc-parser";
import * as chief from "../packages/pi-chief/guard-protocol.ts";
import { ENV_GUARD, ENV_RUN, ENV_UNATTENDED } from "../packages/pi-workers/extensions/delegate-env.ts";
import { GUARD_CLASSIFY_EVENT, GUARD_QUERY_EVENT, GUARD_STATE_EVENT } from "../packages/pi-workers/extensions/guard.ts";

const repo = resolve(import.meta.dirname, "..");
const root = join(repo, "packages/pi-chief");
const harness = join(repo, "test/fixtures/pi-package-resource-harness.ts");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const publishedFiles = [
	"CHANGELOG.md",
	"LICENSE",
	"README.md",
	"SKILL.md",
	"approvals.ts",
	"chief-cli.mjs",
	"chief.ts",
	"contract.ts",
	"delivery.ts",
	"extensions/chief-ui.ts",
	"extensions/chief.ts",
	"extensions/pi-stream.ts",
	"extensions/write-fence.ts",
	"forge.ts",
	"git.ts",
	"guard-protocol.ts",
	"process.ts",
	"runner.ts",
	"status.ts",
	"store.ts",
	"types.ts",
];

function fixture(t: TestContext) {
	const temp = mkdtempSync(join(tmpdir(), "pi-chief-package."));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const cwd = join(temp, "source");
	const home = join(temp, "home");
	const agent = join(temp, "agent");
	mkdirSync(home);
	mkdirSync(agent);
	cpSync(root, cwd, { recursive: true });
	const env = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: temp, PI_CODING_AGENT_DIR: agent };
	const run = (cmd: string, args: string[]) =>
		execFileSync(cmd, args, { cwd, env, encoding: "utf8", timeout: 15_000 });
	return { temp, cwd, env, run };
}

test("pi-chief is publish-ready and keeps the root Git filter entry", { timeout: 20_000 }, (t) => {
	assert.equal(manifest.name, "@agmxyz/pi-chief");
	assert.equal(manifest.version, "0.1.0");
	assert.equal(manifest.type, "module");
	assert.equal(manifest.license, "MIT");
	assert.equal(manifest.engines.node, ">=22.19.0");
	assert.deepEqual(manifest.publishConfig, { access: "public" });
	assert.ok(manifest.keywords.includes("pi-package"));
	const peers = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "typebox"];
	assert.deepEqual(manifest.peerDependencies, Object.fromEntries(peers.map((name) => [name, "*"])));
	assert.deepEqual(manifest.peerDependenciesMeta, Object.fromEntries(peers.map((name) => [name, { optional: true }])));
	assert.deepEqual(manifest.dependencies ?? {}, {});
	assert.deepEqual(manifest.optionalDependencies ?? {}, {});
	assert.deepEqual(manifest.pi, { extensions: ["extensions/chief.ts"], skills: [] });
	assert.deepEqual(manifest.bin, { "pi-chief": "./chief-cli.mjs" });
	assert.deepEqual([...manifest.files].sort(), publishedFiles);
	assert.match(readFileSync(join(root, "CHANGELOG.md"), "utf8"), /^## \[Unreleased\]$/m);
	assert.equal(
		readFileSync(join(repo, "extensions/chief.ts"), "utf8").trim(),
		'export { default } from "../packages/pi-chief/extensions/chief.ts";',
	);
	assert.ok(!existsSync(join(repo, "skills/chief")));
	const { run } = fixture(t);
	const [packed] = JSON.parse(run("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"]));
	assert.deepEqual(
		packed.files.map(({ path }: { path: string }) => path).sort(),
		[...publishedFiles, "package.json"].sort(),
	);
});

function packageImports() {
	const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) =>
		/\.(?:[mc]?ts|mjs)$/.test(file),
	);
	const edges = new Map<string, { specifier: string; target: string; typeOnly: boolean }[]>();
	for (const file of files) {
		const path = join(root, file);
		const parsed = parseSync(file, readFileSync(path, "utf8"));
		assert.deepEqual(
			parsed.errors.filter(({ severity }) => severity === "Error"),
			[],
		);
		const list: { specifier: string; target: string; typeOnly: boolean }[] = [];
		const record = (source: { type: string; value?: unknown }, typeOnly: boolean) => {
			assert.ok(
				source.type === "Literal" && typeof source.value === "string",
				`${file}: use a literal module specifier`,
			);
			const specifier = source.value;
			if (!/^\.\.?($|[/\\])/.test(specifier)) return;
			list.push({ specifier, target: relative(root, resolve(dirname(path), specifier)), typeOnly });
		};
		new Visitor({
			ImportDeclaration: ({ source, importKind }) => record(source, importKind === "type"),
			ExportAllDeclaration: ({ source, exportKind }) => record(source, exportKind === "type"),
			ExportNamedDeclaration: ({ source, exportKind }) => {
				if (source) record(source, exportKind === "type");
			},
			ImportExpression: ({ source }) => record(source, false),
			TSImportType: ({ source }) => record(source, true),
			TSExternalModuleReference: ({ expression }) => record(expression, false),
			CallExpression: ({ callee, arguments: args }) => {
				if (callee.type === "Identifier" && callee.name === "require" && args[0]) record(args[0], false);
			},
		}).visit(parsed.program);
		edges.set(file, list);
	}
	return { files, edges };
}

test("ts and CLI imports cannot escape the pi-chief package", () => {
	const { files, edges } = packageImports();
	assert.ok(files.includes("chief.ts"));
	for (const [file, list] of edges)
		for (const { specifier, target } of list)
			assert.ok(target !== ".." && !target.startsWith(`..${sep}`) && !isAbsolute(target), `${file}: ${specifier}`);
});

test("pi-chief internal imports are acyclic and keep Layer 0-3 and extension boundaries", () => {
	const { files, edges } = packageImports();
	const state = new Map<string, "visiting" | "done">();
	const visit = (file: string, stack: string[]) => {
		const current = state.get(file);
		if (current === "done") return;
		assert.notEqual(current, "visiting", `circular import: ${[...stack, file].join(" -> ")}`);
		state.set(file, "visiting");
		for (const { target } of edges.get(file) ?? []) visit(target, [...stack, file]);
		state.set(file, "done");
	};
	for (const file of files) visit(file, []);
	const layer0 = new Set(["types.ts", "forge.ts", "guard-protocol.ts"]);
	const layer0AndStore = new Set([...layer0, "store.ts"]);
	const layer0And1 = new Set([...layer0AndStore, "git.ts", "contract.ts"]);
	const layer01AndProcess = new Set([...layer0And1, "process.ts"]);
	const layer01ProcessAndDelivery = new Set([...layer01AndProcess, "delivery.ts"]);
	const layer012 = new Set([...layer01ProcessAndDelivery, "approvals.ts", "status.ts"]);
	const layer012AndRunner = new Set([...layer012, "runner.ts"]);
	const extensionAllowed = new Set([
		...layer012AndRunner,
		"chief.ts",
		"extensions/pi-stream.ts",
		"extensions/write-fence.ts",
	]);
	const expectedFiles = new Set([
		...layer012AndRunner,
		"chief.ts",
		"chief-cli.mjs",
		"extensions/pi-stream.ts",
		"extensions/write-fence.ts",
		"extensions/chief-ui.ts",
		"extensions/chief.ts",
	]);
	assert.deepEqual([...files].sort(), [...expectedFiles].sort());
	for (const file of ["forge.ts", "guard-protocol.ts", "extensions/pi-stream.ts", "extensions/write-fence.ts"])
		assert.deepEqual(edges.get(file), [], file);
	assert.deepEqual(
		(edges.get("types.ts") ?? []).filter(({ typeOnly }) => !typeOnly),
		[],
	);
	for (const { target } of edges.get("types.ts") ?? []) assert.ok(layer0.has(target), `types.ts -> ${target}`);
	for (const { target } of edges.get("store.ts") ?? []) assert.ok(layer0.has(target), `store.ts -> ${target}`);
	for (const file of ["git.ts", "contract.ts"])
		for (const { target } of edges.get(file) ?? []) assert.ok(layer0AndStore.has(target), `${file} -> ${target}`);
	for (const { target } of edges.get("process.ts") ?? []) assert.ok(layer0And1.has(target), `process.ts -> ${target}`);
	for (const { target } of edges.get("delivery.ts") ?? [])
		assert.ok(layer01AndProcess.has(target), `delivery.ts -> ${target}`);
	for (const file of ["approvals.ts", "status.ts"])
		for (const { target } of edges.get(file) ?? [])
			assert.ok(layer01ProcessAndDelivery.has(target), `${file} -> ${target}`);
	for (const { target } of edges.get("runner.ts") ?? []) assert.ok(layer012.has(target), `runner.ts -> ${target}`);
	for (const { target } of edges.get("chief.ts") ?? [])
		assert.ok(layer012AndRunner.has(target), `chief.ts -> ${target}`);
	assert.deepEqual(
		(edges.get("chief-cli.mjs") ?? []).map(({ target }) => target),
		["chief.ts"],
	);
	for (const { target } of edges.get("extensions/chief-ui.ts") ?? [])
		assert.ok(extensionAllowed.has(target), `extensions/chief-ui.ts -> ${target}`);
	for (const { target } of edges.get("extensions/chief.ts") ?? [])
		assert.ok(
			extensionAllowed.has(target) || target === "extensions/chief-ui.ts",
			`extensions/chief.ts -> ${target}`,
		);
});

test("running CLI entrypoints directly with node works for state and attach with no build step", (t) => {
	const temp = mkdtempSync(join(tmpdir(), "pi-chief-cli."));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const work = join(temp, "repo");
	const home = join(temp, "home");
	const agent = join(temp, "agent");
	mkdirSync(work);
	mkdirSync(home);
	mkdirSync(agent);
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		TMPDIR: temp,
		PI_CODING_AGENT_DIR: agent,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	execFileSync("git", ["init", "-q"], { cwd: work, env, encoding: "utf8" });
	for (const entry of [join(root, "chief-cli.mjs"), join(root, "chief.ts")]) {
		const state = spawnSync(process.execPath, [entry, "state"], {
			cwd: work,
			env,
			encoding: "utf8",
			timeout: 10_000,
		});
		assert.ifError(state.error);
		assert.equal(state.status, 0, `${entry} state: ${state.stderr}`);
		const parsed = JSON.parse(state.stdout);
		assert.equal(
			parsed.repo,
			execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: work, env, encoding: "utf8" }).trim(),
		);
		assert.deepEqual(parsed.tasks, []);
		const attach = spawnSync(process.execPath, [entry, "attach", "t"], {
			cwd: work,
			env,
			encoding: "utf8",
			timeout: 10_000,
		});
		assert.ifError(attach.error);
		assert.equal(attach.status, 1, `${entry} attach: ${attach.stderr}`);
		assert.match(
			attach.stdout,
			/^refused: attach opens the session of task t interactively, and this process has no terminal/,
		);
	}
});

test(
	"Pi loads packed Chief alone and alongside pi-workers with no exposed skill or diagnostics",
	{ timeout: 45_000 },
	(t) => {
		const { temp, cwd, env, run } = fixture(t);
		const [packed] = JSON.parse(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", temp]));
		const installed = join(temp, "node_modules/@agmxyz/pi-chief");
		mkdirSync(installed, { recursive: true });
		run("tar", ["-xzf", join(temp, packed.filename), "-C", installed, "--strip-components", "1"]);
		const cli = spawnSync(process.execPath, [join(installed, "chief-cli.mjs")], {
			cwd,
			env,
			encoding: "utf8",
			timeout: 10_000,
		});
		assert.ifError(cli.error);
		assert.equal(cli.status, 1, cli.stderr);
		assert.match(cli.stdout, /^usage:.*attach <task>\n$/);
		const workers = join(temp, "node_modules/@agmxyz/pi-workers");
		for (const combined of [false, true]) {
			const agent = join(temp, combined ? "combined" : "standalone");
			if (combined) cpSync(join(repo, "packages/pi-workers"), workers, { recursive: true });
			else assert.ok(!existsSync(workers));
			const args = [harness, installed, "full", ...(combined ? ["assert-delegate", workers] : [])];
			const result = JSON.parse(
				execFileSync(process.execPath, args, {
					cwd,
					env: { ...env, PI_CODING_AGENT_DIR: agent },
					encoding: "utf8",
					timeout: 15_000,
				}),
			);
			assert.equal(result.agentDir, agent);
			const expected = [join(installed, "extensions/chief.ts")];
			if (combined)
				expected.push(...["delegate", "guard", "skill"].map((name) => join(workers, `extensions/${name}.ts`)));
			assert.deepEqual(result.extensions.map(({ path }: { path: string }) => path).sort(), expected.sort());
			for (const field of ["errors", "warnings", "skills", "skillDiagnostics"])
				assert.deepEqual(result[field], [], field);
		}
	},
);

test("Chief and pi-workers agree exactly on the guard protocol strings", () => {
	assert.deepEqual(
		[
			chief.GUARD_QUERY_EVENT,
			chief.GUARD_STATE_EVENT,
			chief.GUARD_CLASSIFY_EVENT,
			chief.ME_PI_GUARD,
			chief.ME_PI_UNATTENDED,
			chief.ME_PI_RUN,
		],
		[GUARD_QUERY_EVENT, GUARD_STATE_EVENT, GUARD_CLASSIFY_EVENT, ENV_GUARD, ENV_UNATTENDED, ENV_RUN],
	);
});
