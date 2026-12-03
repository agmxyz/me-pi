export interface BranchRules {
	prOnly: boolean;
	checks: string[];
	checkSources?: { name: string; appId: number }[];
	upToDate: boolean;
	mergeMethods?: MergeMethod[];
}

export interface PullRequest {
	title: string;
	isCrossRepository: boolean;
	checkSourcesUnknown?: true;
	state: string;
	head: string;
	headBranch: string;
	base: string;
	mergeable: string;
	body: string;
	files: string[];
	mergeCommit: string | null;
	mergedAt?: string;
	checks: { name: string; status: string; conclusion: string | null; attempt: number | null; appId?: number }[];
}

export interface DeliveryCommands {
	open: string;
	find: string;
	head: string;
	checks: string;
	wait: string;
	runs: string;
	jobs: string;
	rerun: string;
}

export const shellWord = (word: string) =>
	/^[a-zA-Z0-9_./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

export interface Forge {
	mergeMethods?(checkout: string): MergeMethod[] | null;
	mergePullRequest?(checkout: string, number: number, head: string, method: MergeMethod): "rejected" | undefined;
	updateBranch?(checkout: string, number: number, head: string): "rejected" | undefined;
	deliveryCommands(checkout: string, remote: string, base: string, head: string): DeliveryCommands | null;
	defaultBranch(checkout: string): string | null;
	branchRules(checkout: string, branch: string): BranchRules | null;
	findPullRequest(checkout: string, head: string, options?: { unique?: boolean }): number | null;
	pullRequestUrl(checkout: string, number: number): string | null;
	pullRequest(
		checkout: string,
		number: number,
		options?: { sources?: boolean; attempts?: boolean },
	): PullRequest | null;
}

export class ForgeUnavailable extends Error {}

export function readBranchRules(forge: Forge, cwd: string, branch: string): BranchRules | null | ForgeUnavailable {
	try {
		return forge.branchRules(cwd, branch);
	} catch (error) {
		if (error instanceof ForgeUnavailable) return error;
		throw error;
	}
}

export const githubRepo = (url: string): string | null =>
	/^(?:https:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
		url,
	)?.[1] ?? null;

type Exec = (
	cmd: string,
	args: string[],
	options?: { cwd?: string; timeout?: number },
) => { code: number; stdout: string; stderr: string };

export function githubForge(run: Exec, taskRemote = "origin"): Forge {
	const exec: Exec = (cmd, args, options) =>
		run(
			cmd,
			cmd === "gh" && args[0] === "api" && !args.includes("--hostname")
				? [...args, "--hostname", "github.com"]
				: args,
			{
				timeout: 5000,
				...options,
			},
		);
	function remoteRepo(cwd: string, name: string): string | null {
		const remote = exec("git", ["config", "--get", `remote.${name}.url`], { cwd });
		if (remote.code === 1 && !remote.stderr.trim()) return null;
		if (remote.code !== 0) throw new ForgeUnavailable(remote.stderr.trim());
		return githubRepo(remote.stdout.trim());
	}
	function repo(cwd: string): string | null {
		const remotes = exec("git", ["remote"], { cwd });
		if (remotes.code !== 0) throw new ForgeUnavailable(remotes.stderr.trim());
		const names = remotes.stdout.trim().split("\n").filter(Boolean);
		if (names.includes("origin")) names.unshift(...names.splice(names.indexOf("origin"), 1));
		for (const name of names) {
			const match = remoteRepo(cwd, name);
			if (match) return match;
		}
		return null;
	}
	function parseJson<T>(stdout: string): T {
		try {
			return JSON.parse(stdout) as T;
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			throw new ForgeUnavailable("gh returned malformed JSON");
		}
	}
	function json<T>(cwd: string, args: string[]): T {
		const result = exec("gh", args, { cwd });
		if (result.code !== 0) throw new ForgeUnavailable(result.stderr.trim() || `gh exited ${result.code}`);
		return parseJson<T>(result.stdout);
	}
	function pinnedPut(cwd: string, path: string, fields: string[]): "rejected" | undefined {
		const name = repo(cwd);
		if (!name) throw new ForgeUnavailable("repository unknown");
		const result = exec(
			"gh",
			[
				"api",
				"--hostname",
				"github.com",
				"--include",
				"--method",
				"PUT",
				`repos/${name}/${path}`,
				...fields.flatMap((field) => ["-f", field]),
			],
			{ cwd },
		);
		if (result.code === 1 && /^HTTP\/\S+ (403|404|405|409|422)(?:\s|$)/.test(result.stdout)) return "rejected";
		if (result.code !== 0) throw new ForgeUnavailable(result.stderr.trim() || `gh exited ${result.code}`);
		return undefined;
	}
	return {
		deliveryCommands(cwd, remote, base, head) {
			const name = remoteRepo(cwd, remote);
			if (!name) return null;
			const target = `--repo ${shellWord(name)}`;
			const branches = `--base ${shellWord(base)} --head ${shellWord(head)}`;
			return {
				open: `gh pr create ${target} ${branches} --title "$title" --body-file "$body"`,
				find: `gh pr list ${target} ${branches} --state all --json number,url,state,isCrossRepository`,
				head: `gh pr view "$pr" ${target} --json headRefOid --jq .headRefOid`,
				checks: `gh pr checks "$pr" ${target} --json name,state,startedAt`,
				wait: `gh pr checks "$pr" ${target} --watch --interval 10`,
				runs: `gh run list ${target} --commit "$head" --json databaseId,headSha,conclusion,url`,
				jobs: `gh run view "$run" ${target} --json jobs`,
				rerun: `gh run rerun "$run" ${target} --job "$job"`,
			};
		},
		defaultBranch(cwd: string): string | null {
			const name = repo(cwd);
			return name
				? (json<{ default_branch?: string } | null>(cwd, ["api", `repos/${name}`])?.default_branch ?? null)
				: null;
		},
		branchRules(cwd: string, branch: string): BranchRules | null {
			const name = repo(cwd);
			if (!name) return null;
			const rules = json<
				{
					type: string;
					parameters?: {
						strict_required_status_checks_policy?: boolean;
						required_status_checks?: { context: string; integration_id?: number }[];
					};
				}[]
			>(cwd, ["api", `repos/${name}/rules/branches/${encodeURIComponent(branch)}`]);
			if (!Array.isArray(rules) || rules.some((rule) => typeof rule?.type !== "string"))
				throw new ForgeUnavailable("gh returned invalid branch rules");
			const checks = rules.filter((rule) => rule.type === "required_status_checks");
			const protection = exec("gh", ["api", `repos/${name}/branches/${encodeURIComponent(branch)}/protection`], {
				cwd,
			});
			let classic: {
				url: string;
				required_pull_request_reviews: unknown;
				required_linear_history?: { enabled: boolean };
				required_status_checks: {
					strict: boolean;
					contexts: string[];
					checks?: { context: string; app_id: number | null }[];
				} | null;
			} | null = null;
			if (protection.code === 0) {
				classic = parseJson(protection.stdout);
				if (typeof classic?.url !== "string" || !classic.url)
					throw new ForgeUnavailable("gh returned invalid branch protection");
			} else if (
				!protection.stderr.includes("Branch not protected") &&
				!protection.stderr.includes("Branch not found")
			)
				throw new ForgeUnavailable(protection.stderr.trim());
			const sources = [
				...checks.flatMap((rule) =>
					(rule.parameters?.required_status_checks ?? []).map(({ context, integration_id }) => ({
						name: context,
						appId: integration_id,
					})),
				),
				...(classic?.required_status_checks?.checks ?? []).map(({ context, app_id }) => ({
					name: context,
					appId: app_id ?? undefined,
				})),
			].filter(
				(source): source is { name: string; appId: number } => typeof source.appId === "number" && source.appId > 0,
			);
			const linear =
				rules.some((rule) => rule.type === "required_linear_history") ||
				classic?.required_linear_history?.enabled === true;
			return {
				...(linear && { mergeMethods: MERGE_METHODS.filter((method) => method !== "merge") }),
				prOnly:
					rules.some((rule) => rule.type === "pull_request" || rule.type === "merge_queue") ||
					classic?.required_pull_request_reviews != null,
				checks: [
					...new Set([
						...checks.flatMap((rule) =>
							(rule.parameters?.required_status_checks ?? []).map((check) => check.context),
						),
						...(classic?.required_status_checks?.contexts ?? []),
						...(classic?.required_status_checks?.checks ?? []).map((check) => check.context),
					]),
				],
				...(sources.length ? { checkSources: sources } : {}),
				upToDate:
					checks.some((rule) => rule.parameters?.strict_required_status_checks_policy === true) ||
					classic?.required_status_checks?.strict === true,
			};
		},
		mergeMethods(cwd) {
			const name = repo(cwd);
			if (!name) return null;
			const settings = json<{
				allow_merge_commit?: boolean;
				allow_squash_merge?: boolean;
				allow_rebase_merge?: boolean;
			}>(cwd, ["api", `repos/${name}`]);
			const enabled = {
				merge: settings?.allow_merge_commit,
				squash: settings?.allow_squash_merge,
				rebase: settings?.allow_rebase_merge,
			};
			if (MERGE_METHODS.some((method) => typeof enabled[method] !== "boolean")) return null;
			return MERGE_METHODS.filter((method) => enabled[method]);
		},
		mergePullRequest(cwd, number, head, method) {
			return pinnedPut(cwd, `pulls/${number}/merge`, [`sha=${head}`, `merge_method=${method}`]);
		},
		updateBranch(cwd, number, head) {
			return pinnedPut(cwd, `pulls/${number}/update-branch`, [`expected_head_sha=${head}`]);
		},
		findPullRequest(cwd, head, { unique = false } = {}) {
			const name = remoteRepo(cwd, taskRemote);
			if (!name) return null;
			const limit = 100;
			const listed = json<{ number: number; state: string; isCrossRepository: boolean }[]>(cwd, [
				"pr",
				"list",
				"--repo",
				`github.com/${name}`,
				"--head",
				head,
				"--state",
				"all",
				"--limit",
				String(limit),
				"--json",
				"number,state,isCrossRepository",
			]);
			const candidates = listed.filter((pr) => !pr.isCrossRepository);
			if (unique) {
				if (listed.length >= limit || candidates.length > 1)
					throw new ForgeUnavailable(`multiple pull requests or incomplete results for ${head}`);
				return candidates[0]?.number ?? null;
			}
			const open = candidates.filter((pr) => pr.state === "OPEN");
			if (open.length > 1) throw new ForgeUnavailable(`multiple open pull requests for ${head}`);
			return open[0]?.number ?? candidates[0]?.number ?? null;
		},
		pullRequestUrl(cwd, number) {
			const name = remoteRepo(cwd, taskRemote);
			return name ? `https://github.com/${name}/pull/${number}` : null;
		},
		pullRequest(cwd, number, { sources = false, attempts = true } = {}) {
			const name = repo(cwd);
			if (!name) return null;
			const pr = json<{
				title: string;
				isCrossRepository: boolean;
				state: string;
				headRefOid: string;
				headRefName: string;
				baseRefName: string;
				mergeable: string;
				body: string;
				files: { path: string }[];
				mergeCommit: { oid: string } | null;
				mergedAt: string | null;
				statusCheckRollup: (
					| {
							__typename: "CheckRun";
							name: string;
							status: string;
							conclusion: string | null;
							detailsUrl?: string;
					  }
					| { __typename: "StatusContext"; context: string; state: string }
				)[];
			}>(cwd, [
				"pr",
				"view",
				String(number),
				"--repo",
				`github.com/${name}`,
				"--json",
				"state,headRefOid,headRefName,baseRefName,mergeable,statusCheckRollup,body,files,mergeCommit,mergedAt,title,isCrossRepository",
			]);
			if (
				!pr ||
				![pr.state, pr.headRefOid, pr.headRefName, pr.baseRefName, pr.mergeable].every(
					(field) => typeof field === "string" && !!field,
				) ||
				typeof pr.isCrossRepository !== "boolean" ||
				typeof pr.title !== "string" ||
				typeof pr.body !== "string" ||
				!Array.isArray(pr.files) ||
				!Array.isArray(pr.statusCheckRollup) ||
				(pr.mergeCommit !== null && typeof pr.mergeCommit?.oid !== "string")
			)
				throw new ForgeUnavailable("gh returned invalid pull request evidence");
			type CheckRun = {
				name: string;
				details_url: string | null;
				status: string;
				conclusion: string | null;
				app: { id: number } | null;
			};
			let runs: CheckRun[] = [];
			let checkSourcesUnknown: true | undefined;
			if (sources) {
				try {
					const pages = json<{ check_runs: CheckRun[] }[]>(cwd, [
						"api",
						"--paginate",
						"--slurp",
						`repos/${name}/commits/${pr.headRefOid}/check-runs?per_page=100`,
					]);
					runs = pages.flatMap((page) => page.check_runs);
				} catch (error) {
					if (!(error instanceof ForgeUnavailable)) throw error;
					checkSourcesUnknown = true;
				}
			}
			const checks = pr.statusCheckRollup.map((check) => {
				if (check.__typename === "StatusContext")
					return {
						name: check.context,
						status: ["PENDING", "EXPECTED"].includes(check.state) ? "PENDING" : "COMPLETED",
						conclusion: ["PENDING", "EXPECTED"].includes(check.state) ? null : check.state,
						attempt: null,
					};
				const actions = `https://github.com/${name}/actions/runs/`;
				const details = check.detailsUrl ?? "";
				const path =
					details.slice(0, actions.length).toLowerCase() === actions.toLowerCase()
						? details.slice(actions.length)
						: "";
				const job = /^\d+\/job\/(\d+)(?:[/?#]|$)/.exec(path)?.[1];
				let attempt: number | null = null;
				if (attempts && path) {
					const stated = /^\d+\/attempts\/(\d+)(?:[/?#]|$)/.exec(path)?.[1];
					if (stated) attempt = Number(stated);
					else if (job) {
						try {
							attempt = json<{ run_attempt: number }>(cwd, [
								"api",
								`repos/${name}/actions/jobs/${job}`,
							]).run_attempt;
						} catch (error) {
							if (!(error instanceof ForgeUnavailable)) throw error;
						}
					}
				}
				const matching = runs.filter((run) => run.name === check.name && (run.details_url ?? "") === details);
				const sameResult = matching.some(
					(run) =>
						run.status.toUpperCase() === check.status &&
						(run.conclusion?.toUpperCase() ?? null) === (check.conclusion || null),
				);
				const ids = new Set(matching.map((run) => run.app?.id));
				const appId = sameResult && ids.size === 1 ? matching[0].app?.id : undefined;
				return {
					name: check.name,
					status: check.status,
					conclusion: check.conclusion,
					attempt,
					...(appId === undefined ? {} : { appId }),
				};
			});
			return {
				title: pr.title,
				isCrossRepository: pr.isCrossRepository,
				...(checkSourcesUnknown && { checkSourcesUnknown }),
				state: pr.state,
				head: pr.headRefOid,
				headBranch: pr.headRefName,
				base: pr.baseRefName,
				mergeable: pr.mergeable,
				body: pr.body,
				files: pr.files.map((file) => file.path),
				mergeCommit: pr.mergeCommit?.oid ?? null,
				...(typeof pr.mergedAt === "string" && { mergedAt: pr.mergedAt }),
				checks,
			};
		},
	};
}
