import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const testDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(testDir, "..");
const harness = join(root, "test/fixtures/pi-package-resource-harness.ts");
const expectedFull = [
	join(root, "extensions/delegate.ts"),
	join(root, "extensions/skill.ts"),
	join(root, "extensions/guard.ts"),
	join(root, "extensions/steps.ts"),
	join(root, "extensions/watch.ts"),
	join(root, "extensions/minimal-footer.ts"),
	join(root, "extensions/autocompact.ts"),
	join(root, "extensions/compact-tools.ts"),
	join(root, "extensions/hide-thinking-label.ts"),
	join(root, "extensions/repoctl.ts"),
	join(root, "extensions/choose.ts"),
];

test("Pi discovers only the root package extensions and honors package filtering", { timeout: 30_000 }, async (t) => {
	for (const scenario of [
		{
			name: "full local source",
			mode: "full",
			expected: expectedFull,
			tools: [["delegate"], ["Skill"], [], [], [], [], [], [], [], [], ["choose"]],
			assertion: "assert-delegate",
		},
		{
			name: "guard-only package filter",
			mode: "guard-only",
			expected: [join(root, "extensions/guard.ts")],
			tools: [[]],
		},
		{
			name: "delegate-only package filter",
			mode: "delegate-only",
			expected: [join(root, "extensions/delegate.ts")],
			tools: [["delegate"]],
			assertion: "assert-delegate",
		},
	]) {
		await t.test(scenario.name, async () => {
			const temp = await mkdtemp(join(tmpdir(), "me-pi-resource-test."));
			const agentDir = join(temp, "agent");
			const home = join(temp, "home");
			const pilotPath = join(home, ".agents/skills/implement-me-pi/SKILL.md");
			const pilotContent =
				"---\nname: implement-me-pi\ndescription: Isolated pilot collision fixture.\n---\n\nPilot fixture skill.\n";
			await mkdir(agentDir);
			await mkdir(dirname(pilotPath), { recursive: true });
			await writeFile(pilotPath, pilotContent);
			const env = {
				PATH: process.env.PATH ?? "",
				HOME: home,
				PI_CODING_AGENT_DIR: agentDir,
			};
			try {
				const args = [harness, root, scenario.mode];
				if (scenario.assertion) args.push(scenario.assertion);
				const stdout = execFileSync(process.execPath, args, {
					cwd: root,
					env,
					encoding: "utf8",
					timeout: 20_000,
				});
				const result = JSON.parse(stdout);
				assert.equal(result.agentDir, agentDir);
				assert.deepEqual(
					result.extensions.map((extension) => extension.path),
					scenario.expected,
				);
				assert.deepEqual(
					result.extensions.map((extension) => extension.tools),
					scenario.tools,
				);
				assert.deepEqual(result.errors, []);
				assert.deepEqual(result.warnings, []);
				assert.deepEqual(result.skills, [{ name: "implement-me-pi", path: pilotPath }]);
				assert.deepEqual(result.skillDiagnostics, []);
				await assert.rejects(lstat(join(agentDir, "AGENTS.md")), { code: "ENOENT" });
				await assert.rejects(lstat(join(agentDir, "GLOBAL_AGENTS.md")), { code: "ENOENT" });
				assert.equal(readFileSync(pilotPath, "utf8"), pilotContent);
			} finally {
				await rm(temp, { recursive: true, force: true });
			}
		});
	}
});
