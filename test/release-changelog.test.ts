import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { assembleChangelog, readChangelogFragments } from "../scripts/release-changelog.ts";

const SCRIPT = resolve(import.meta.dirname, "../scripts/release-changelog.ts");

function makeRepo(t: TestContext, pkg: string, changelog: string, fragments: Record<string, string> = {}) {
	const root = mkdtempSync(join(tmpdir(), "release-changelog."));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const agent = join(root, "agent");
	const repo = join(root, "repo");
	const pkgDir = join(repo, "packages", pkg);
	mkdirSync(home, { recursive: true });
	mkdirSync(agent, { recursive: true });
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(join(pkgDir, "CHANGELOG.md"), changelog);
	writeFileSync(
		join(pkgDir, "package.json"),
		JSON.stringify({ name: `@agmxyz/${pkg}`, version: "0.2.1" }, null, "\t"),
	);
	const entries = Object.entries(fragments);
	if (entries.length > 0) {
		const fragDir = join(pkgDir, "changelog.d");
		mkdirSync(fragDir, { recursive: true });
		for (const [name, body] of entries) {
			writeFileSync(join(fragDir, name), body);
		}
	}
	const runCli = (args: string[]) =>
		spawnSync(process.execPath, [SCRIPT, ...args], {
			cwd: repo,
			encoding: "utf8",
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				TMPDIR: root,
				PI_CODING_AGENT_DIR: agent,
			},
		});
	return { repo, pkgDir, runCli };
}

test("assembles fragments in lexicographical order, removes them and changelog.d, and leaves package.json untouched", (t) => {
	const initial = "# Changelog\n\nIntro line.\n\n## [0.2.1] - 2026-12-11\n\n- Old item.\n";
	const { pkgDir, runCli } = makeRepo(t, "pi-repoctl", initial, {
		"484-setup.md": "- Guided setup.\n",
		"482-forge-403.md": "- Treat Free plan 403 as unprotected.\n",
		"483-dirty-none.md": "- Accept unchanged none-landing tasks.\n",
	});
	const beforeManifest = readFileSync(join(pkgDir, "package.json"), "utf8");

	const res = runCli(["pi-repoctl", "0.3.0", "--date", "2026-12-14"]);
	assert.equal(res.status, 0, res.stderr);
	assert.match(res.stdout, /assembled 0\.3\.0 \(2026-12-14\) from 3 fragment\(s\)/);

	assert.equal(
		readFileSync(join(pkgDir, "CHANGELOG.md"), "utf8"),
		[
			"# Changelog",
			"",
			"Intro line.",
			"",
			"## [0.3.0] - 2026-12-14",
			"",
			"- Treat Free plan 403 as unprotected.",
			"- Accept unchanged none-landing tasks.",
			"- Guided setup.",
			"",
			"## [0.2.1] - 2026-12-11",
			"",
			"- Old item.",
			"",
		].join("\n"),
	);
	assert.equal(existsSync(join(pkgDir, "changelog.d")), false);
	assert.equal(readFileSync(join(pkgDir, "package.json"), "utf8"), beforeManifest);
});

test("folds an existing Unreleased section together with changelog.d fragments", (t) => {
	const initial = [
		"# Changelog",
		"",
		"## [Unreleased]",
		"",
		"- Existing unreleased one.",
		"- Existing unreleased two.",
		"",
		"## [0.2.1] - 2026-12-11",
		"",
		"- Old item.",
		"",
	].join("\n");
	const { repo, pkgDir } = makeRepo(t, "pi-repoctl", initial, {
		"482-fix.md": "- Fragment item.\n",
	});

	const result = assembleChangelog(repo, "pi-repoctl", "0.3.0", "2026-12-14");
	assert.equal(result.fragmentCount, 1);
	assert.equal(result.hadUnreleased, true);
	assert.equal(
		readFileSync(join(pkgDir, "CHANGELOG.md"), "utf8"),
		[
			"# Changelog",
			"",
			"## [0.3.0] - 2026-12-14",
			"",
			"- Existing unreleased one.",
			"- Existing unreleased two.",
			"- Fragment item.",
			"",
			"## [0.2.1] - 2026-12-11",
			"",
			"- Old item.",
			"",
		].join("\n"),
	);
	assert.equal(existsSync(join(pkgDir, "changelog.d")), false);
});

test("assembles into a changelog with no previous version sections", (t) => {
	const { repo, pkgDir } = makeRepo(t, "pi-repoctl", "# Changelog\n", {
		"001-init.md": "- Initial release.\n",
	});

	assembleChangelog(repo, "pi-repoctl", "0.1.0", "2026-12-14");
	assert.equal(
		readFileSync(join(pkgDir, "CHANGELOG.md"), "utf8"),
		"# Changelog\n\n## [0.1.0] - 2026-12-14\n\n- Initial release.\n",
	);
});

test("refuses invalid inputs, malformed fragments, duplicates, or empty releases without modifying files", (t) => {
	const base = "# Changelog\n\n## [0.2.1] - 2026-12-11\n\n- Old item.\n";

	const missingPkg = makeRepo(t, "pi-repoctl", base, { "a.md": "- Valid.\n" });
	assert.equal(missingPkg.runCli(["no-such-pkg", "0.3.0"]).status, 1);

	const badPkg = makeRepo(t, "pi-repoctl", base, { "a.md": "- Valid.\n" });
	assert.equal(badPkg.runCli(["../pi-repoctl", "0.3.0"]).status, 1);

	const badVersion = makeRepo(t, "pi-repoctl", base, { "a.md": "- Valid.\n" });
	assert.equal(badVersion.runCli(["pi-repoctl", "v0.3.0"]).status, 1);
	assert.equal(readFileSync(join(badVersion.pkgDir, "CHANGELOG.md"), "utf8"), base);
	assert.deepEqual(readdirSync(join(badVersion.pkgDir, "changelog.d")), ["a.md"]);

	const badDate = makeRepo(t, "pi-repoctl", base, { "a.md": "- Valid.\n" });
	assert.equal(badDate.runCli(["pi-repoctl", "0.3.0", "--date=2026-13-45"]).status, 1);
	assert.equal(readFileSync(join(badDate.pkgDir, "CHANGELOG.md"), "utf8"), base);

	const duplicate = makeRepo(t, "pi-repoctl", base, { "a.md": "- Valid.\n" });
	const dupRes = duplicate.runCli(["pi-repoctl", "0.2.1", "--date", "2026-12-14"]);
	assert.equal(dupRes.status, 1);
	assert.match(dupRes.stderr, /already exists/);
	assert.equal(readFileSync(join(duplicate.pkgDir, "CHANGELOG.md"), "utf8"), base);
	assert.deepEqual(readdirSync(join(duplicate.pkgDir, "changelog.d")), ["a.md"]);

	const emptyFrag = makeRepo(t, "pi-repoctl", base, { "empty.md": "   \n" });
	const emptyRes = emptyFrag.runCli(["pi-repoctl", "0.3.0"]);
	assert.equal(emptyRes.status, 1);
	assert.match(emptyRes.stderr, /empty/);
	assert.equal(readFileSync(join(emptyFrag.pkgDir, "CHANGELOG.md"), "utf8"), base);

	const badFormat = makeRepo(t, "pi-repoctl", base, { "no-bullet.md": "Plain paragraph without dash.\n" });
	const badFmtRes = badFormat.runCli(["pi-repoctl", "0.3.0"]);
	assert.equal(badFmtRes.status, 1);
	assert.match(badFmtRes.stderr, /start with "- "/);
	assert.equal(readFileSync(join(badFormat.pkgDir, "CHANGELOG.md"), "utf8"), base);

	const nonMd = makeRepo(t, "pi-repoctl", base, { "a.md": "- Valid.\n", "notes.txt": "- Wrong ext.\n" });
	const nonMdRes = nonMd.runCli(["pi-repoctl", "0.3.0"]);
	assert.equal(nonMdRes.status, 1);
	assert.match(nonMdRes.stderr, /unexpected entry/);
	assert.equal(readFileSync(join(nonMd.pkgDir, "CHANGELOG.md"), "utf8"), base);

	const noEntries = makeRepo(t, "pi-repoctl", base);
	const noEntriesRes = noEntries.runCli(["pi-repoctl", "0.3.0"]);
	assert.equal(noEntriesRes.status, 1);
	assert.match(noEntriesRes.stderr, /no unreleased entries/);
	assert.equal(readFileSync(join(noEntries.pkgDir, "CHANGELOG.md"), "utf8"), base);

	const badArgs = makeRepo(t, "pi-repoctl", base, { "a.md": "- Valid.\n" });
	assert.equal(badArgs.runCli(["pi-repoctl"]).status, 1);
	assert.equal(badArgs.runCli(["pi-repoctl", "0.3.0", "--unknown"]).status, 1);
});

test("readChangelogFragments returns empty when changelog.d is absent and validates present fragments", (t) => {
	const { pkgDir } = makeRepo(t, "pi-workers", "# Changelog\n");
	assert.deepEqual(readChangelogFragments(pkgDir), []);

	mkdirSync(join(pkgDir, "changelog.d"), { recursive: true });
	writeFileSync(join(pkgDir, "changelog.d", "b.md"), "- Second.\n");
	writeFileSync(join(pkgDir, "changelog.d", "a.md"), "- First.\n");
	assert.deepEqual(
		readChangelogFragments(pkgDir).map((fragment) => [fragment.name, fragment.content]),
		[
			["a.md", "- First."],
			["b.md", "- Second."],
		],
	);
});
