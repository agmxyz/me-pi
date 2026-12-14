import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const LOADED_DIRS = ["", "extensions"];

function fingerprint(root: string) {
	const stamps = new Map<string, string>();
	for (const dir of LOADED_DIRS)
		for (const name of readdirSync(join(root, dir))) {
			if (!name.endsWith(".ts")) continue;
			const file = join(dir, name);
			const stat = statSync(join(root, file), { throwIfNoEntry: false });
			if (stat) stamps.set(file, `${stat.mtimeMs}:${stat.size}`);
		}
	return stamps;
}

export function watchDrift(root = PACKAGE_ROOT) {
	const loaded = fingerprint(root);
	return () => {
		const now = fingerprint(root);
		const names = new Set([...loaded.keys(), ...now.keys()]);
		return [...names].filter((name) => loaded.get(name) !== now.get(name)).sort();
	};
}

export const driftNote = (changed: string[]) =>
	`pi-repoctl changed on disk since this session loaded it (${changed.join(", ")})`;
