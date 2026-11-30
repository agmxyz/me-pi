import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const EVALS = join(import.meta.dirname, "..", "evals");

test("run refuses a ref that predates the pi-workers package move, naming the ref and the path", (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "evals-run-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const env = {
		...process.env,
		HOME: dir,
		TMPDIR: dir,
		PI_CODING_AGENT_DIR: join(dir, "agent"),
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@invalid",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@invalid",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const repo = join(dir, "repo");
	cpSync(EVALS, join(repo, "evals"), { recursive: true, filter: (src) => !src.includes(join("evals", "synth")) });
	mkdirSync(join(repo, "extensions"));
	writeFileSync(join(repo, "extensions", "delegate.ts"), "\n");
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

	const run = spawnSync(
		process.execPath,
		[join(repo, "evals", "run.ts"), "--ref", "main", "--ref", before, "--pi", pi, "--out", join(dir, "out.jsonl")],
		{ cwd: repo, env, encoding: "utf8", timeout: 30_000 },
	);

	assert.notEqual(run.status, 0);
	assert.match(run.stderr, new RegExp(`ref ${before} has no packages/pi-workers/extensions`));
	assert.doesNotMatch(run.stderr, /ref main has no/);
});
