import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

export type Policy = "extensions-only" | "full-rig";

export interface Coordinator {
	provider: string;
	model: string;
	thinking: string;
}

export interface SandboxOptions {
	repo: string;
	ref: string;
	policy: Policy;
	coordinator: Coordinator;
	pool: object;
	auth?: string;
	skills?: string[];
	packages?: string[];
	extensions?: string[];
	path?: string[];
	piVersion: string;
	realHome: string;
	root?: string;
}

export interface Sandbox {
	root: string;
	home: string;
	agentDir: string;
	tmp: string;
	src: string;
	commit: string;
	env: Record<string, string>;
}

const SYSTEM_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function inside(path: string, dir: string): boolean {
	const rel = relative(dir, path);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep));
}

function refuseLive(path: string, realHome: string, what: string): string {
	const real = realpathSync(path);
	const live = existsSync(join(realHome, ".pi")) ? realpathSync(join(realHome, ".pi")) : join(realHome, ".pi");
	if (inside(real, live)) throw new Error(`${what} must not come from ${live}: ${path}`);
	return real;
}

export function cloneAt(repo: string, ref: string, dest: string): string {
	const commit = git(repo, "rev-parse", "--verify", `${ref}^{commit}`);
	execFileSync("git", ["clone", "--quiet", "--local", "--no-checkout", repo, dest], { stdio: "ignore" });
	git(dest, "checkout", "--quiet", "--detach", commit);
	git(dest, "remote", "remove", "origin");
	return commit;
}

export const sandboxDirs = (s: Sandbox) => [s.root, s.tmp];

export function removeSandbox(s: Sandbox) {
	for (const dir of sandboxDirs(s)) rmSync(dir, { recursive: true, force: true });
}

export function createSandbox(opts: SandboxOptions): Sandbox {
	const fullRig = opts.policy === "full-rig";
	const auth = opts.auth && refuseLive(opts.auth, opts.realHome, "auth");
	const extra = fullRig
		? (opts.packages ?? []).map((p) => (/^(npm:|git:|https:)/.test(p) ? p : refuseLive(p, opts.realHome, "package")))
		: [];
	const root = mkdtempSync(join(opts.root ?? tmpdir(), "me-pi-eval-"));
	const home = join(root, "home");
	const agentDir = join(home, ".pi", "agent");
	const tmp = mkdtempSync("/tmp/mpe-");
	const src = join(root, "src");
	mkdirSync(agentDir, { recursive: true });
	const commit = cloneAt(opts.repo, opts.ref, src);
	rmSync(join(src, "evals", "synth"), { recursive: true, force: true });
	rmSync(join(src, ".git"), { recursive: true, force: true });
	const id = ["-c", "user.name=me-pi eval", "-c", "user.email=eval@invalid", "-c", "commit.gpgsign=false"];
	git(src, "init", "--quiet", "-b", "main");
	git(src, "add", "-A");
	git(src, ...id, "commit", "--quiet", "--no-verify", "-m", `me-pi ${commit}`);

	writeFileSync(
		join(home, ".gitconfig"),
		"[user]\n\tname = me-pi eval\n\temail = eval@invalid\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n",
	);
	writeFileSync(
		join(agentDir, "settings.json"),
		`${JSON.stringify(
			{
				packages: [...extra, src],
				...(fullRig ? { defaultTools: ["+codemode"] } : {}),
				defaultProvider: opts.coordinator.provider,
				defaultModel: opts.coordinator.model,
				defaultThinkingLevel: opts.coordinator.thinking,
				enableInstallTelemetry: false,
				lastChangelogVersion: opts.piVersion,
				defaultProjectTrust: "always",
			},
			null,
			2,
		)}\n`,
	);
	writeFileSync(join(agentDir, "delegate.json"), `${JSON.stringify(opts.pool, null, 2)}\n`);
	if (auth) symlinkSync(auth, join(agentDir, "auth.json"));
	if (fullRig) {
		symlinkSync(join(src, "GLOBAL_AGENTS.md"), join(agentDir, "AGENTS.md"));
		const skills = join(agentDir, "skills");
		mkdirSync(skills);
		for (const name of readdirSync(join(src, "skills")))
			if (existsSync(join(src, "skills", name, "SKILL.md")))
				symlinkSync(join(src, "skills", name), join(skills, name));
		if (opts.extensions?.length) mkdirSync(join(agentDir, "extensions"));
		for (const file of opts.extensions ?? []) cpSync(file, join(agentDir, "extensions", file.split(sep).pop()!));
		for (const dir of opts.skills ?? []) {
			const real = realpathSync(dir);
			symlinkSync(real, join(skills, real.split(sep).pop()!));
		}
	}
	const path = [...(opts.path ?? []), ...SYSTEM_PATH].filter((d, i, all) => all.indexOf(d) === i);
	return {
		root,
		home,
		agentDir,
		tmp,
		src,
		commit,
		env: {
			HOME: home,
			TMPDIR: tmp,
			PI_CODING_AGENT_DIR: agentDir,
			PATH: path.join(":"),
			TERM: "xterm-256color",
			LANG: "en_US.UTF-8",
			PI_TELEMETRY: "0",
			GIT_CONFIG_NOSYSTEM: "1",
		},
	};
}

export function fixtureRepo(fixture: string, dest: string, env: Record<string, string>, overlay?: string): string {
	cpSync(fixture, dest, { recursive: true });
	if (overlay) cpSync(overlay, dest, { recursive: true });
	const date = "2026-01-01T00:00:00Z";
	const run = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: dest,
			stdio: "ignore",
			env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
		});
	run("init", "--quiet", "-b", "main");
	run("add", "-A");
	run("commit", "--quiet", "-m", `init ${fixture.split(sep).pop()}`);
	return git(dest, "rev-parse", "HEAD");
}
