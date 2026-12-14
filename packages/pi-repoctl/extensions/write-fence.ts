import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function realpathOr(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return path;
	}
}

function realTarget(absolute: string): string | undefined {
	let dir = absolute;
	const rest: string[] = [];
	const exists = (p: string) => {
		try {
			return Boolean(lstatSync(p));
		} catch {
			return false;
		}
	};
	while (!exists(dir) && dirname(dir) !== dir) {
		rest.unshift(basename(dir));
		dir = dirname(dir);
	}
	try {
		return join(realpathSync.native(dir), ...rest);
	} catch {
		return undefined;
	}
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

const inOrAt = (dir: string, target: string) => {
	const rel = relative(dir, target);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

export function blocked(
	path: string,
	cwd: string,
	{ repo, worktrees, notes }: { repo: string; worktrees: string; notes: string },
): string | undefined {
	const given = path.replace(UNICODE_SPACES, " ").replace(/^@/, "");
	if (/^(?:~|file:)/i.test(given))
		return `give ${path} as an absolute path: \`~\` and \`file:\` are not expanded here`;
	const target = realTarget(resolve(cwd, given));
	if (!target) return `${path} cannot be resolved, so it cannot be told to be outside ${repo}`;
	const realWorktrees = realpathOr(worktrees);
	if (inOrAt(join(realWorktrees, relative(worktrees, notes)), target)) return undefined;
	if (inOrAt(realpathOr(repo), target)) return `${path} is under ${repo}`;
	if (inOrAt(realWorktrees, target)) return `${path} is under ${worktrees}`;
	return undefined;
}
