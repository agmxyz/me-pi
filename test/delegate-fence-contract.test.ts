import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { writeTarget } from "../packages/pi-workers/extensions/delegate-fence.ts";
import { TEST_HOME } from "./helpers/test-home.ts";

const codePoints = (from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, i) => String.fromCodePoint(from + i));

const spaceLikeAndNeighbours = [
	...new Set([
		...codePoints(0, 0xffff).filter((c) => /[\p{White_Space}\p{Cf}]/u.test(c)),
		...codePoints(0x9f, 0xa1),
		...codePoints(0x1fff, 0x200b),
		...codePoints(0x202e, 0x2030),
		...codePoints(0x205e, 0x2060),
		...codePoints(0x2fff, 0x3001),
	]),
];

test("writeTarget resolves write paths to the file the installed Pi's write tool writes", async () => {
	const cwd = realpathSync(mkdtempSync(join(TEST_HOME, "fence-contract-")));
	const written: string[] = [];
	const write = createWriteToolDefinition(cwd, {
		operations: { mkdir: async () => {}, writeFile: async (path) => void written.push(path) },
	});
	const paths = spaceLikeAndNeighbours.flatMap((c) => [
		`a${c}b.txt`,
		`@a${c}b.txt`,
		`${cwd}/sub/a${c}b.txt`,
		`@${c}a.txt`,
		`${c}a.txt`,
		`a.txt${c}`,
	]);
	for (const path of [...paths, "@x.txt", "@@x.txt", "x@y.txt", `@${cwd}/x.txt`]) {
		written.length = 0;
		await write.execute("w", { path, content: "" }, undefined, undefined, { cwd });
		const fence = writeTarget(path, cwd);
		assert.ok("target" in fence, JSON.stringify(path));
		assert.deepEqual([fence.target], written, JSON.stringify(path));
	}
});
