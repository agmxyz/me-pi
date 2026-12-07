import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { type Looked, PLAIN_BRANCH, PLAIN_COMMIT, type Places, Refusal } from "./types.ts";

export function plainStateDir(repo: string): string {
	const root =
		process.env.CHIEF_STATE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-chief");
	const slug =
		basename(repo)
			.replace(/[^a-z0-9]+/gi, "-")
			.replace(/^-+|-+$/g, "") || "plain";
	return join(root, `${slug}-${createHash("sha256").update(repo).digest("hex").slice(0, 12)}`);
}

export function plainPlaces(cwd: string): Places {
	const directory = statSync(cwd, { throwIfNoEntry: false });
	if (!directory) throw new Refusal(`${cwd} is not an existing directory`);
	if (!directory.isDirectory()) throw new Refusal(`${cwd} is not a directory`);
	const repo = realpathSync.native(cwd);
	const dir = plainStateDir(repo);
	return { kind: "plain", repo, worktrees: dir, dir };
}

const HASHED_BYTES = 8 * 1024 * 1024;

export function holds(path: string): string {
	const file = lstatSync(path, { throwIfNoEntry: false });
	if (!file) return "gone";
	if (file.isSymbolicLink()) return `link ${readlinkSync(path)}`;
	if (!file.isFile() || file.size > HASHED_BYTES) return `${file.mode} ${file.size} ${file.mtimeMs}`;
	return `${file.mode} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

function hashDirectory(root: string, current: string, seen: ReturnType<typeof createHash>): void {
	const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
	);
	for (const entry of entries) {
		if (entry.name === ".git") continue;
		const path = join(current, entry.name);
		const name = relative(root, path).split(sep).join("/");
		if (entry.isSymbolicLink()) {
			seen.update(`${name}\0link ${readlinkSync(path)}\0`);
			continue;
		}
		if (entry.isDirectory()) {
			seen.update(`${name}\0directory\0`);
			hashDirectory(root, path, seen);
			continue;
		}
		seen.update(`${name}\0${holds(path)}\0`);
	}
}

export function lookPlain(checkout: string): Looked {
	const directory = statSync(checkout, { throwIfNoEntry: false });
	if (!directory) return "the directory is gone";
	if (!directory.isDirectory()) return `${checkout} is not a directory`;
	const root = realpathSync.native(checkout);
	const seen = createHash("sha256");
	try {
		hashDirectory(root, root, seen);
	} catch (error) {
		return `plain directory ${root} could not be read: ${(error as Error).message}`;
	}
	return {
		at: { branch: PLAIN_BRANCH, commit: PLAIN_COMMIT, tree: seen.digest("hex") },
		changes: [],
	};
}
