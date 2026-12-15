import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const skillsRoot = join(root, "skills");
const pinnedUrl = /^https:\/\/github\.com\/[^/]+\/[^/]+\/(tree|blob)\/[0-9a-f]{7,40}\//;

function markdownFiles(dir) {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return markdownFiles(path);
		return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
	});
}

function frontmatterLines(source) {
	const lines = source.split("\n");
	if (lines[0] !== "---") return undefined;
	const end = lines.indexOf("---", 1);
	return end === -1 ? undefined : lines.slice(1, end);
}

function creditUrls(lines) {
	const urlValue = /(?:^|[\s{,])["']?url["']?:[ \t]*(?:"([^"]*)"|'([^']*)'|([^\s,}\]]*))/g;
	return lines.flatMap((line) => [...line.matchAll(urlValue)].map((match) => match[1] ?? match[2] ?? match[3]));
}

function relativeLinks(source) {
	const links = [];
	for (const match of source.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
		const target = match[1];
		if (target.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
		links.push({ target, path: target.split("#")[0] });
	}
	return links;
}

function validateSkills(skillsDir) {
	const problems = [];
	for (const skill of readdirSync(skillsDir)) {
		const skillDir = join(skillsDir, skill);
		if (!statSync(skillDir).isDirectory()) continue;
		const skillFile = join(skillDir, "SKILL.md");
		if (!existsSync(skillFile)) {
			problems.push(`${skill}: missing SKILL.md`);
			continue;
		}
		const frontmatter = frontmatterLines(readFileSync(skillFile, "utf8"));
		if (!frontmatter) {
			problems.push(`${skill}: SKILL.md has no --- frontmatter block`);
		} else {
			const name = frontmatter.map((line) => /^name: (.+)$/.exec(line)?.[1]).find(Boolean);
			if (name !== skill)
				problems.push(`${skill}: frontmatter name ${JSON.stringify(name ?? null)} differs from directory name`);
			for (const url of creditUrls(frontmatter)) {
				if (!pinnedUrl.test(url)) problems.push(`${skill}: metadata.credits url ${url} is not pinned to a commit`);
			}
		}
		for (const file of markdownFiles(skillDir)) {
			for (const link of relativeLinks(readFileSync(file, "utf8"))) {
				if (!existsSync(resolve(dirname(file), link.path))) {
					problems.push(`${skill}: ${relative(skillDir, file)} links to missing file ${link.target}`);
				}
			}
		}
	}
	return problems;
}

test("every skill under skills/ is mechanically wired", () => {
	assert.ok(readdirSync(skillsRoot).length > 0);
	assert.deepEqual(validateSkills(skillsRoot), []);
});
