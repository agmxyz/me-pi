import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const EVALS = join(import.meta.dirname, "..", "evals");

function fixture(t: any) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "evals-run-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: dir,
		TMPDIR: dir,
		PI_CODING_AGENT_DIR: join(dir, "agent"),
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@invalid",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@invalid",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) delete env[key];
	const repo = join(dir, "repo");
	cpSync(EVALS, join(repo, "evals"), { recursive: true, filter: (src) => !src.includes(join("evals", "synth")) });
	mkdirSync(join(repo, "extensions"));
	writeFileSync(join(repo, "extensions", "delegate.ts"), "\n");
	mkdirSync(join(repo, "skills"));
	writeFileSync(join(repo, "skills", ".keep"), "");
	writeFileSync(join(repo, "GLOBAL_AGENTS.md"), "policy\n");
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	git("add", "-A");
	git("commit", "-qm", "before the move");
	const before = git("rev-parse", "HEAD");
	mkdirSync(join(repo, "packages", "pi-workers"), { recursive: true });
	git("mv", "extensions", join("packages", "pi-workers", "extensions"));
	git("commit", "-qm", "move");
	const pi = join(dir, "pi");
	writeFileSync(pi, "#!/bin/sh\necho pi 0.0.0\n");
	chmodSync(pi, 0o755);
	const run = (...refs: string[]) =>
		spawnSync(
			process.execPath,
			[
				join(repo, "evals", "run.ts"),
				...refs.flatMap((r) => ["--ref", r]),
				"--pi",
				pi,
				"--out",
				join(dir, "out.jsonl"),
			],
			{ cwd: repo, env, encoding: "utf8", timeout: 30_000 },
		);
	return { before, run };
}

test("run refuses a ref that predates the pi-workers package move, naming the ref and the path", (t) => {
	const { before, run } = fixture(t);

	const result = run("main", before);

	assert.notEqual(result.status, 0);
	assert.match(result.stderr, new RegExp(`ref ${before} has no packages/pi-workers/extensions`));
	assert.doesNotMatch(result.stderr, /ref main has no/);
});

test("run refuses an unknown ref with git's own error, not as one that predates the move", (t) => {
	const { run } = fixture(t);

	const result = run("no-such-ref");

	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /rev-parse --verify no-such-ref/);
	assert.doesNotMatch(result.stderr, /has no packages\/pi-workers\/extensions/);
});
