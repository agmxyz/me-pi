export interface BranchRules {
	prOnly: boolean;
	checks: string[];
	upToDate: boolean;
}

export interface PullRequest {
	state: string;
	head: string;
	headBranch: string;
	base: string;
	mergeable: string;
	body: string;
	files: string[];
	mergeCommit: string | null;
	checks: { name: string; status: string; conclusion: string | null; attempt: number | null }[];
}

export interface Forge {
	branchRules(checkout: string, branch: string): BranchRules | null;
}

type Exec = (
	cmd: string,
	args: string[],
	options?: { cwd?: string },
) => { code: number; stdout: string; stderr: string };

export function githubForge(exec: Exec) {
	function repo(cwd: string): string | null {
		const remote = exec("git", ["config", "--get", "remote.origin.url"], { cwd });
		if (remote.code === 1) return null;
		if (remote.code !== 0) throw new Error(remote.stderr.trim());
		const match =
			/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(
				remote.stdout.trim(),
			);
		return match?.[1] ?? null;
	}
	function json<T>(cwd: string, args: string[]): T {
		const result = exec("gh", args, { cwd });
		if (result.code !== 0) throw new Error(result.stderr.trim() || `gh exited ${result.code}`);
		return JSON.parse(result.stdout) as T;
	}
	return {
		defaultBranch(cwd: string): string | null {
			const name = repo(cwd);
			return name ? json<{ default_branch: string }>(cwd, ["api", `repos/${name}`]).default_branch : null;
		},
		branchRules(cwd: string, branch: string): BranchRules | null {
			const name = repo(cwd);
			if (!name) return null;
			const rules = json<
				{
					type: string;
					parameters?: {
						strict_required_status_checks_policy?: boolean;
						required_status_checks?: { context: string }[];
					};
				}[]
			>(cwd, ["api", `repos/${name}/rules/branches/${encodeURIComponent(branch)}`]);
			const checks = rules.filter((rule) => rule.type === "required_status_checks");
			return {
				prOnly: rules.some((rule) => rule.type === "pull_request"),
				checks: checks.flatMap((rule) =>
					(rule.parameters?.required_status_checks ?? []).map((check) => check.context),
				),
				upToDate: checks.some((rule) => rule.parameters?.strict_required_status_checks_policy === true),
			};
		},
		pullRequest(cwd: string, number: number): PullRequest | null {
			const name = repo(cwd);
			if (!name) return null;
			const pr = json<{
				state: string;
				headRefOid: string;
				headRefName: string;
				baseRefName: string;
				mergeable: string;
				body: string;
				files: { path: string }[];
				mergeCommit: { oid: string } | null;
				statusCheckRollup: { name: string; status: string; conclusion: string | null; detailsUrl?: string }[];
			}>(cwd, [
				"pr",
				"view",
				String(number),
				"--repo",
				name,
				"--json",
				"state,headRefOid,headRefName,baseRefName,mergeable,statusCheckRollup,body,files,mergeCommit",
			]);
			const checks = pr.statusCheckRollup.map((check) => {
				const run = /\/actions\/runs\/(\d+)/.exec(check.detailsUrl ?? "")?.[1];
				const attempt = run
					? json<{ run_attempt: number }>(cwd, ["api", `repos/${name}/actions/runs/${run}`]).run_attempt
					: null;
				return { name: check.name, status: check.status, conclusion: check.conclusion, attempt };
			});
			return {
				state: pr.state,
				head: pr.headRefOid,
				headBranch: pr.headRefName,
				base: pr.baseRefName,
				mergeable: pr.mergeable,
				body: pr.body,
				files: pr.files.map((file) => file.path),
				mergeCommit: pr.mergeCommit?.oid ?? null,
				checks,
			};
		},
	};
}
