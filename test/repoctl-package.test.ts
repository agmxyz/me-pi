import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import test, { type TestContext } from "node:test";
import { parseSync, Visitor } from "oxc-parser";

const ROOT = mkdtempSync(join(tmpdir(), "pi-repoctl-package-env."));
mkdirSync(join(ROOT, "home"));
mkdirSync(join(ROOT, "agent"));
process.env.HOME = join(ROOT, "home");
process.env.TMPDIR = ROOT;
process.env.PI_CODING_AGENT_DIR = join(ROOT, "agent");
process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }));

const repoctl = await import("../packages/pi-repoctl/guard-protocol.ts");
const workerEnv = await import("../packages/pi-workers/extensions/delegate-env.ts");
const guard = await import("../extensions/guard.ts");
const { readChangelogFragments } = await import("../scripts/release-changelog.ts");

const repo = resolve(import.meta.dirname, "..");
const root = join(repo, "packages/pi-repoctl");
const harness = join(repo, "test/fixtures/pi-package-resource-harness.ts");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const requiredDocs = [
	"CHANGELOG.md",
	"LICENSE",
	"README.md",
	"SKILL.md",
	"docs/architecture.md",
	"docs/configuration.md",
	"docs/edge-cases.md",
	"docs/reference.md",
	"docs/spec-flow.md",
	"docs/state-machine.jpg",
	"docs/tracker-sync.md",
];
const requiredEntries = ["repoctl-cli.mjs", "cli.ts", "extensions/repoctl.ts"];
const declaredPeers = Object.keys(manifest.peerDependencies ?? {});
const REPOCTL_PARTS = [
	"extensions/repoctl-activate.ts",
	"extensions/repoctl-commands.ts",
	"extensions/repoctl-display.ts",
	"extensions/repoctl-drift.ts",
	"extensions/repoctl-guard.ts",
	"extensions/repoctl-lease.ts",
	"extensions/repoctl-poll.ts",
	"extensions/repoctl-setup.ts",
	"extensions/repoctl-tool.ts",
];

function sandbox(t: TestContext, prefix: string, extraEnv?: Record<string, string>) {
	const temp = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const home = join(temp, "home");
	const agent = join(temp, "agent");
	mkdirSync(home);
	mkdirSync(agent);
	const env = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: temp, PI_CODING_AGENT_DIR: agent, ...extraEnv };
	return { temp, env };
}

function fixture(t: TestContext) {
	const { temp, env } = sandbox(t, "pi-repoctl-package.");
	const cwd = join(temp, "source");
	cpSync(root, cwd, { recursive: true });
	const run = (cmd: string, args: string[]) =>
		execFileSync(cmd, args, { cwd, env, encoding: "utf8", timeout: 15_000 });
	return { temp, cwd, env, run };
}

test("pi-repoctl is publish-ready", { timeout: 20_000 }, (t) => {
	assert.equal(manifest.name, "@agmxyz/pi-repoctl");
	assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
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
	assert.deepEqual(manifest.pi, { extensions: ["extensions/repoctl.ts"], skills: [] });
	assert.deepEqual(manifest.bin, { "pi-repoctl": "repoctl-cli.mjs" });
	const sourceFiles = packageSourceFiles(root);
	for (const entry of requiredEntries) assert.ok(sourceFiles.includes(entry), entry);
	const expectedPublished = [...requiredDocs, ...sourceFiles].sort();
	assert.deepEqual([...manifest.files].sort(), expectedPublished);
	assert.equal(
		manifest.files.some((entry: string) => entry.startsWith("changelog.d")),
		false,
	);
	readChangelogFragments(root);
	assert.match(
		readFileSync(join(root, "CHANGELOG.md"), "utf8"),
		/^## (?:\[Unreleased\]|\[\d+\.\d+\.\d+\] - \d{4}-\d{2}-\d{2})$/m,
	);
	assert.ok(!existsSync(join(repo, "skills/repoctl")));
	const { run } = fixture(t);
	const [packed] = JSON.parse(run("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"]));
	assert.deepEqual(
		packed.files.map(({ path }: { path: string }) => path).sort(),
		[...expectedPublished, "package.json"].sort(),
	);
});

const packageSourceFiles = (pkgDir: string) =>
	readdirSync(pkgDir, { recursive: true, encoding: "utf8" }).filter((file) => /\.(?:[mc]?ts|mjs)$/.test(file));

function packageImports(pkgDir: string) {
	const files = packageSourceFiles(pkgDir);
	const internal = new Map<string, { specifier: string; target: string; typeOnly: boolean }[]>();
	const external = new Map<string, { specifier: string; typeOnly: boolean }[]>();
	for (const file of files) {
		const path = join(pkgDir, file);
		const parsed = parseSync(file, readFileSync(path, "utf8"));
		assert.deepEqual(
			parsed.errors.filter(({ severity }) => severity === "Error"),
			[],
		);
		const internalList: { specifier: string; target: string; typeOnly: boolean }[] = [];
		const externalList: { specifier: string; typeOnly: boolean }[] = [];
		const record = (source: { type: string; value?: unknown }, typeOnly: boolean) => {
			assert.ok(
				source.type === "Literal" && typeof source.value === "string",
				`${file}: use a literal module specifier`,
			);
			const specifier = source.value;
			if (/^\.\.?($|[/\\])/.test(specifier)) {
				internalList.push({ specifier, target: relative(pkgDir, resolve(dirname(path), specifier)), typeOnly });
				return;
			}
			externalList.push({ specifier, typeOnly });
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
		internal.set(file, internalList);
		external.set(file, externalList);
	}
	return { files, internal, external };
}

function assertPackageBoundary(pkgDir: string, allowedPeers: string[]) {
	const { files, internal, external } = packageImports(pkgDir);
	const known = new Set(files);
	const isPeer = (specifier: string) =>
		allowedPeers.some((pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`));
	assert.ok(known.has("cli.ts"));
	for (const [file, list] of internal) {
		for (const { specifier, target } of list) {
			assert.ok(target !== ".." && !target.startsWith(`..${sep}`) && !isAbsolute(target), `${file}: ${specifier}`);
			assert.ok(known.has(target), `${file}: missing package target ${specifier}`);
		}
	}
	for (const [file, list] of external) {
		const isExtension = file.startsWith(`extensions${sep}`);
		for (const { specifier } of list) {
			if (isBuiltin(specifier)) continue;
			assert.ok(isExtension && isPeer(specifier), `${file}: disallowed external import ${specifier}`);
		}
	}
	return { files, internal, external };
}

function assertPackageLayers(pkgDir: string, allowedPeers: string[]) {
	const { files, internal } = assertPackageBoundary(pkgDir, allowedPeers);
	const known = new Set(files);
	const state = new Map<string, "visiting" | "done">();
	const visit = (file: string, stack: string[]) => {
		const current = state.get(file);
		if (current === "done") return;
		assert.notEqual(current, "visiting", `circular import: ${[...stack, file].join(" -> ")}`);
		state.set(file, "visiting");
		for (const { target } of internal.get(file) ?? []) visit(target, [...stack, file]);
		state.set(file, "done");
	};
	for (const file of files) visit(file, []);

	const reachable = (start: string) => {
		const seen = new Set<string>();
		const queue = [...(internal.get(start) ?? []).map(({ target }) => target)];
		while (queue.length > 0) {
			const next = queue.pop()!;
			if (seen.has(next)) continue;
			seen.add(next);
			for (const { target } of internal.get(next) ?? []) queue.push(target);
		}
		return seen;
	};

	const ranks = new Map<string, number>([
		["types.ts", 0],
		["forge.ts", 0],
		["guard-protocol.ts", 0],
		["store.ts", 1],
		["workspace.ts", 1],
		["git.ts", 2],
		["contract.ts", 2],
		["stall.ts", 2],
		["process.ts", 3],
		["setup.ts", 3],
		["delivery.ts", 4],
		["approvals.ts", 5],
		["status.ts", 5],
		["runner.ts", 6],
		["cli.ts", 7],
		["repoctl-cli.mjs", 8],
	]);
	for (const required of [
		...ranks.keys(),
		"extensions/pi-stream.ts",
		"extensions/write-fence.ts",
		"extensions/repoctl-ui.ts",
		...REPOCTL_PARTS,
		"extensions/repoctl.ts",
	])
		assert.ok(known.has(required), `missing architectural module ${required}`);

	for (const file of files) {
		if (file.startsWith(`extensions${sep}`)) continue;
		for (const target of reachable(file))
			assert.ok(!target.startsWith(`extensions${sep}`), `core module ${file} reaches ${target}`);
	}
	for (const file of [
		"forge.ts",
		"guard-protocol.ts",
		"extensions/pi-stream.ts",
		"extensions/write-fence.ts",
		"extensions/repoctl-drift.ts",
	])
		assert.deepEqual(internal.get(file), [], file);
	assert.deepEqual(
		(internal.get("workspace.ts") ?? []).map(({ target }) => target),
		["types.ts"],
	);
	assert.deepEqual(
		(internal.get("types.ts") ?? []).filter(({ typeOnly }) => !typeOnly),
		[],
	);
	assert.deepEqual(
		(internal.get("repoctl-cli.mjs") ?? []).map(({ target }) => target),
		["cli.ts"],
	);
	assert.ok(!reachable("extensions/repoctl-ui.ts").has("extensions/repoctl.ts"), "repoctl-ui.ts reaches repoctl.ts");
	for (const part of REPOCTL_PARTS) {
		assert.ok(!reachable(part).has("extensions/repoctl.ts"), `${part} reaches repoctl.ts`);
		assert.ok(manifest.files.includes(part), `${part} is published`);
	}
	for (const leaf of ["extensions/repoctl-ui.ts", "extensions/pi-stream.ts", "extensions/write-fence.ts"])
		for (const part of REPOCTL_PARTS) assert.ok(!reachable(leaf).has(part), `${leaf} reaches ${part}`);
	for (const part of REPOCTL_PARTS)
		assert.ok(!reachable("extensions/repoctl-lease.ts").has(part), `extensions/repoctl-lease.ts reaches ${part}`);

	for (const [src, rank] of ranks) {
		for (const dst of reachable(src)) {
			const dstRank = ranks.get(dst);
			if (dstRank === undefined) continue;
			assert.ok(
				rank === 0 ? dstRank === 0 : dstRank < rank,
				`${src} (rank ${rank}) reaches ${dst} (rank ${dstRank})`,
			);
		}
	}
}

test("ts and CLI imports stay inside the pi-repoctl package, Node built-ins, and extension peer deps", () => {
	assertPackageBoundary(root, declaredPeers);
});

test("pi-repoctl internal imports are acyclic and keep Layer 0-3 and extension boundaries", () => {
	assertPackageLayers(root, declaredPeers);
});

test("boundary and layer checks reject escaping specifiers and cross-layer helpers while allowing acyclic helpers", (t) => {
	for (const bad of [
		'import "@agmxyz/pi-workers";\n',
		'import "file:///etc/passwd";\n',
		'import "/tmp/outside.ts";\n',
		'import "@earendil-works/pi-tui";\n',
	]) {
		const { cwd } = fixture(t);
		writeFileSync(join(cwd, "bad.ts"), bad);
		assert.throws(() => assertPackageBoundary(cwd, declaredPeers), /disallowed external import/);
	}

	const allowed = fixture(t);
	writeFileSync(
		join(allowed.cwd, "helper.ts"),
		'import type { Task } from "./types.ts";\nexport const ok = (t: Task) => t.id;\n',
	);
	writeFileSync(
		join(allowed.cwd, "status.ts"),
		`import { ok } from "./helper.ts";\n${readFileSync(join(allowed.cwd, "status.ts"), "utf8")}\nvoid ok;\n`,
	);
	assertPackageLayers(allowed.cwd, declaredPeers);

	const smuggled = fixture(t);
	writeFileSync(
		join(smuggled.cwd, "helper.ts"),
		'import { REPOCTL_CLI } from "./runner.ts";\nexport const leak = REPOCTL_CLI;\n',
	);
	writeFileSync(
		join(smuggled.cwd, "status.ts"),
		`import { leak } from "./helper.ts";\n${readFileSync(join(smuggled.cwd, "status.ts"), "utf8")}\nvoid leak;\n`,
	);
	assert.throws(
		() => assertPackageLayers(smuggled.cwd, declaredPeers),
		/status\.ts \(rank 5\) reaches runner\.ts \(rank 6\)/,
	);

	const cyclic = fixture(t);
	writeFileSync(join(cyclic.cwd, "a.ts"), 'export { b } from "./b.ts";\nexport const a = 1;\n');
	writeFileSync(join(cyclic.cwd, "b.ts"), 'export { a } from "./a.ts";\nexport const b = 2;\n');
	assert.throws(() => assertPackageLayers(cyclic.cwd, declaredPeers), /circular import:/);
});

test("running CLI entrypoints directly with node works for state and help with no build step", (t) => {
	const { temp, env } = sandbox(t, "pi-repoctl-cli.", {
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	});
	const work = join(temp, "repo");
	mkdirSync(work);
	execFileSync("git", ["init", "-q"], { cwd: work, env, encoding: "utf8" });
	for (const entry of [join(root, "repoctl-cli.mjs"), join(root, "cli.ts")]) {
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
		const help = spawnSync(process.execPath, [entry, "help", "add"], {
			cwd: work,
			env,
			encoding: "utf8",
			timeout: 10_000,
		});
		assert.ifError(help.error);
		assert.equal(help.status, 0, `${entry} help: ${help.stderr}`);
		assert.match(help.stdout, /^usage: cli\.ts .* add <task> --landing <landing>/);
	}
});

test(
	"Pi loads packed Repoctl alone and alongside pi-workers with no exposed skill or diagnostics",
	{ timeout: 45_000 },
	(t) => {
		const { temp, cwd, env, run } = fixture(t);
		const [packed] = JSON.parse(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", temp]));
		const installed = join(temp, "node_modules/@agmxyz/pi-repoctl");
		mkdirSync(installed, { recursive: true });
		run("tar", ["-xzf", join(temp, packed.filename), "-C", installed, "--strip-components", "1"]);
		const cli = spawnSync(process.execPath, [join(installed, "repoctl-cli.mjs")], {
			cwd,
			env,
			encoding: "utf8",
			timeout: 10_000,
		});
		assert.ifError(cli.error);
		assert.equal(cli.status, 1, cli.stderr);
		assert.match(cli.stdout, /^usage:.*or cli\.ts ci\n$/);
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
			const expected = [join(installed, "extensions/repoctl.ts")];
			if (combined) expected.push(...["delegate", "skill"].map((name) => join(workers, `extensions/${name}.ts`)));
			assert.deepEqual(result.extensions.map(({ path }: { path: string }) => path).sort(), expected.sort());
			for (const field of ["errors", "warnings", "skills", "skillDiagnostics"])
				assert.deepEqual(result[field], [], field);
		}
	},
);

test("Repoctl, guard, and pi-workers agree exactly on the guard protocol strings", () => {
	assert.deepEqual(
		[
			repoctl.GUARD_QUERY_EVENT,
			repoctl.GUARD_STATE_EVENT,
			repoctl.GUARD_CLASSIFY_EVENT,
			repoctl.ME_PI_GUARD,
			repoctl.ME_PI_UNATTENDED,
			repoctl.ME_PI_RUN,
			repoctl.GUARD_ON,
		],
		[
			guard.GUARD_QUERY_EVENT,
			guard.GUARD_STATE_EVENT,
			guard.GUARD_CLASSIFY_EVENT,
			guard.ENV_GUARD,
			guard.ENV_UNATTENDED,
			guard.ENV_RUN,
			guard.GUARD_ON,
		],
	);
	assert.deepEqual(
		[guard.GUARD_STOP_EVENT, guard.ENV_RUN, guard.ENV_JOB_ID, guard.ENV_ATTEMPT],
		[workerEnv.GUARD_STOP_EVENT, workerEnv.ENV_RUN, workerEnv.ENV_JOB_ID, workerEnv.ENV_ATTEMPT],
	);
});
