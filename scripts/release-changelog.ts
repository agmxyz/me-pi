import { existsSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type ChangelogFragment = {
	name: string;
	path: string;
	content: string;
};

export type AssembleResult = {
	changelogPath: string;
	version: string;
	date: string;
	fragmentCount: number;
	hadUnreleased: boolean;
};

const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const PACKAGE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

function isValidIsoDate(value: string): boolean {
	const match = DATE_PATTERN.exec(value);
	if (!match) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const parsed = new Date(Date.UTC(year, month - 1, day));
	return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

export function readChangelogFragments(packageDir: string): ChangelogFragment[] {
	const fragmentsDir = join(packageDir, "changelog.d");
	if (!existsSync(fragmentsDir)) return [];
	if (!statSync(fragmentsDir).isDirectory()) {
		throw new Error(`${fragmentsDir} exists and is not a directory`);
	}
	const entries = readdirSync(fragmentsDir, { withFileTypes: true }).sort((left, right) =>
		left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
	);
	const fragments: ChangelogFragment[] = [];
	for (const entry of entries) {
		const entryPath = join(fragmentsDir, entry.name);
		if (!entry.isFile() || !entry.name.endsWith(".md")) {
			throw new Error(`unexpected entry in changelog.d: ${entry.name} (expected *.md files only)`);
		}
		const content = readFileSync(entryPath, "utf8").replace(/\r\n/g, "\n").trim();
		if (!content) {
			throw new Error(`changelog fragment is empty: ${entry.name}`);
		}
		if (!content.startsWith("- ")) {
			throw new Error(`changelog fragment must start with "- ": ${entry.name}`);
		}
		fragments.push({ name: entry.name, path: entryPath, content });
	}
	return fragments;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractUnreleased(lines: string[]): { remaining: string[]; body: string } {
	const start = lines.findIndex((line) => /^## \[Unreleased\][ \t]*$/.test(line));
	if (start === -1) return { remaining: lines, body: "" };
	let end = lines.length;
	for (let index = start + 1; index < lines.length; index++) {
		if (lines[index]!.startsWith("## [")) {
			end = index;
			break;
		}
	}
	const body = lines
		.slice(start + 1, end)
		.join("\n")
		.trim();
	const remaining = [...lines.slice(0, start), ...lines.slice(end)];
	return { remaining, body };
}

export function assembleChangelog(
	repoRoot: string,
	pkg: string,
	version: string,
	date = new Date().toISOString().slice(0, 10),
): AssembleResult {
	if (!PACKAGE_NAME_PATTERN.test(pkg)) {
		throw new Error(`invalid package name: ${pkg}`);
	}
	if (!SEMVER_PATTERN.test(version)) {
		throw new Error(`invalid semver version: ${version} (expected x.y.z)`);
	}
	if (!isValidIsoDate(date)) {
		throw new Error(`invalid date: ${date} (expected YYYY-MM-DD)`);
	}
	const packageDir = join(repoRoot, "packages", pkg);
	const changelogPath = join(packageDir, "CHANGELOG.md");
	if (!existsSync(changelogPath)) {
		throw new Error(`changelog not found: ${changelogPath}`);
	}

	const raw = readFileSync(changelogPath, "utf8").replace(/\r\n/g, "\n");
	const versionHeading = new RegExp(`^## \\[${escapeRegExp(version)}\\](?:\\s|$)`, "m");
	if (versionHeading.test(raw)) {
		throw new Error(`version ${version} already exists in ${changelogPath}`);
	}

	const fragments = readChangelogFragments(packageDir);
	const { remaining, body: unreleasedBody } = extractUnreleased(raw.split("\n"));
	const entries = [...(unreleasedBody ? [unreleasedBody] : []), ...fragments.map((fragment) => fragment.content)];
	if (entries.length === 0) {
		throw new Error(`no unreleased entries or changelog.d fragments found for ${pkg}`);
	}

	const firstSection = remaining.findIndex((line) => line.startsWith("## ["));
	const preamble = (firstSection === -1 ? remaining : remaining.slice(0, firstSection)).join("\n").trimEnd();
	const tail = firstSection === -1 ? "" : remaining.slice(firstSection).join("\n").trim();
	const section = `## [${version}] - ${date}\n\n${entries.join("\n")}`;
	const parts = [preamble, section, tail].filter((part) => part.length > 0);
	writeFileSync(changelogPath, `${parts.join("\n\n")}\n`);

	for (const fragment of fragments) unlinkSync(fragment.path);
	const fragmentsDir = join(packageDir, "changelog.d");
	if (existsSync(fragmentsDir) && readdirSync(fragmentsDir).length === 0) {
		rmdirSync(fragmentsDir);
	}

	return {
		changelogPath,
		version,
		date,
		fragmentCount: fragments.length,
		hadUnreleased: unreleasedBody.length > 0,
	};
}

function parseArgs(argv: string[]): { pkg: string; version: string; date?: string } {
	const positional: string[] = [];
	let date: string | undefined;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]!;
		if (arg === "--date") {
			const next = argv[++index];
			if (!next) throw new Error("missing value for --date");
			date = next;
		} else if (arg.startsWith("--date=")) {
			date = arg.slice("--date=".length);
		} else if (arg.startsWith("-")) {
			throw new Error(`unknown option: ${arg}`);
		} else {
			positional.push(arg);
		}
	}
	if (positional.length !== 2) {
		throw new Error("usage: node scripts/release-changelog.ts <pkg> <version> [--date YYYY-MM-DD]");
	}
	return { pkg: positional[0]!, version: positional[1]!, date };
}

function main(argv: string[]): number {
	try {
		const { pkg, version, date } = parseArgs(argv);
		const result = assembleChangelog(process.cwd(), pkg, version, date);
		console.log(
			`${result.changelogPath}: assembled ${result.version} (${result.date}) from ${result.fragmentCount} fragment(s)${result.hadUnreleased ? " + Unreleased" : ""}`,
		);
		return 0;
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	}
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
