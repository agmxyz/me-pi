import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readChangelogFragments } from "../scripts/release-changelog.ts";

const root = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const workers = JSON.parse(readFileSync(new URL("../packages/pi-workers/package.json", import.meta.url), "utf8"));
const workerExtensions = ["extensions/delegate.ts", "extensions/skill.ts"];
const compatibility = JSON.parse(readFileSync(new URL("../extensions/package.json", import.meta.url), "utf8"));

test("the root manifest is private and re-exports the pi-workers and repoctl entrypoints", () => {
	assert.equal(root.private, true);
	for (const entrypoint of workerExtensions) {
		assert.equal(
			readFileSync(new URL(`../${entrypoint}`, import.meta.url), "utf8")
				.split("\n")
				.at(-2),
			`export { default } from "../packages/pi-workers/${entrypoint}";`,
		);
	}
	assert.equal(
		readFileSync(new URL("../extensions/repoctl.ts", import.meta.url), "utf8").trim(),
		'export { default } from "../packages/pi-repoctl/extensions/repoctl.ts";',
	);
	assert.doesNotMatch(
		readFileSync(new URL("../extensions/guard.ts", import.meta.url), "utf8"),
		/packages\/pi-workers/,
	);
});

test("the pi-workers manifest is public and matches the root peer and engine requirements", () => {
	assert.notEqual(workers.private, true);
	assert.deepEqual(workers.publishConfig, { access: "public" });
	assert.deepEqual(workers.peerDependencies, root.peerDependencies);
	assert.deepEqual(workers.peerDependenciesMeta, root.peerDependenciesMeta);
	assert.deepEqual(workers.engines, root.engines);
	readChangelogFragments(fileURLToPath(new URL("../packages/pi-workers", import.meta.url)));
});

test("the pi-workers tarball holds the package, not the author's setup", () => {
	const result = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
		cwd: fileURLToPath(new URL("../packages/pi-workers/", import.meta.url)),
		encoding: "utf8",
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const files: string[] = JSON.parse(result.stdout)[0].files.map((file: { path: string }) => file.path);
	const docs = ["package.json", "README.md", "LICENSE", "CHANGELOG.md", "docs/delegate.md"];
	for (const file of [...workers.pi.extensions, ...docs]) assert.ok(files.includes(file), `${file} is published`);
	assert.equal(files.includes("extensions/guard.ts"), false);
	assert.deepEqual(
		files.filter((file) => !docs.includes(file) && !/^extensions\/[\w-]+\.ts$/.test(file)),
		[],
	);
});

test("the package check uses read-only lint and formatter writes are explicit", () => {
	assert.match(root.scripts.check, /npm run lint/);
	assert.doesNotMatch(root.scripts.check, /--write/);
	assert.doesNotMatch(root.scripts.lint, /--write/);
	assert.equal(root.scripts.fix, "biome check --error-on-warnings --write .");
});

test("the installed extensions-directory manifest is a private forwarding shim", () => {
	assert.equal(compatibility.private, true);
	assert.deepEqual(compatibility.pi.extensions, ["./delegate.ts", "./guard.ts", "./skill.ts"]);
	assert.deepEqual(compatibility.scripts, { check: "npm run check --prefix .." });
	assert.deepEqual(compatibility.peerDependencies, root.peerDependencies);
	assert.deepEqual(compatibility.peerDependenciesMeta, root.peerDependenciesMeta);
	assert.equal(root.scripts.check.includes("npm test"), true);
	assert.equal(existsSync(new URL("../package-lock.json", import.meta.url)), true);
	assert.equal(existsSync(new URL("../extensions/package-lock.json", import.meta.url)), false);
});
