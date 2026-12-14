import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const [projectDir, mode] = process.argv.slice(2);
const inRepo = mode === "--in-repo";
const agentDir = process.env.PI_CODING_AGENT_DIR;
if (!projectDir || !agentDir) throw new Error("Pass a target project and isolated PI_CODING_AGENT_DIR");

const cwd = resolve(projectDir);
const resolvedAgentDir = resolve(agentDir);
const settingsManager = SettingsManager.create(cwd, resolvedAgentDir, { projectTrusted: true });
const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: resolvedAgentDir, settingsManager });
await resourceLoader.reload();

const { skills, diagnostics } = resourceLoader.getSkills();
const byName = new Map(skills.map((skill) => [skill.name, skill]));
const expectedNames = [
	...(inRepo ? ["delete-comment"] : []),
	"implement",
	"implement-me-pi",
	"implement-spec",
	...(inRepo ? ["pi-live-test"] : []),
	"test-audit",
	"ticket-readiness",
];
assert.deepEqual([...byName.keys()].sort(), expectedNames);
if (mode === "--renamed-pilot-collision") {
	assert.equal(diagnostics.length, 1);
	assert.equal(diagnostics[0].type, "collision");
	assert.equal(diagnostics[0].collision.resourceType, "skill");
	assert.equal(diagnostics[0].collision.name, "implement-me-pi");
	assert.equal(diagnostics[0].collision.winnerPath, join(resolvedAgentDir, "skills", "implement-me-pi", "SKILL.md"));
	assert.equal(
		diagnostics[0].collision.loserPath,
		join(process.env.HOME, ".agents", "skills", "implement-me-pi.pilot-bak", "SKILL.md"),
	);
} else {
	assert.deepEqual(diagnostics, []);
}

const implement = byName.get("implement-me-pi");
assert.equal(implement.filePath, join(resolvedAgentDir, "skills", "implement-me-pi", "SKILL.md"));
assert.equal(implement.disableModelInvocation, false);
const readiness = byName.get("ticket-readiness");
assert.equal(readiness.filePath, join(resolvedAgentDir, "skills", "ticket-readiness", "SKILL.md"));
assert.equal(readiness.disableModelInvocation, false);
const testAudit = byName.get("test-audit");
assert.equal(testAudit.filePath, join(resolvedAgentDir, "skills", "test-audit", "SKILL.md"));
assert.equal(testAudit.disableModelInvocation, true);

for (const name of ["implement", "implement-spec"]) {
	assert.equal(byName.get(name).filePath, join(process.env.HOME, ".agents", "skills", name, "SKILL.md"));
}

if (inRepo) {
	for (const name of ["pi-live-test", "delete-comment"]) {
		const skill = byName.get(name);
		assert.equal(skill.filePath, join(cwd, ".agents", "skills", name, "SKILL.md"));
		assert.equal(skill.disableModelInvocation, true);
	}
} else {
	assert.equal(existsSync(join(cwd, ".agents", "skills")), false);
}
assert.equal(existsSync(join(cwd, ".pi", "skills")), false);
