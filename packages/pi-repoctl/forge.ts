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
	paths?: string[];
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

const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

export interface Forge {
	name: string;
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
		options?: { sources?: boolean; attempts?: boolean; paths?: boolean },
	): PullRequest | null;
}

export class ForgeUnavailable extends Error {}

export function tryForge<T>(read: () => T): T | ForgeUnavailable {
	try {
		return read();
	} catch (error) {
		if (error instanceof ForgeUnavailable) return error;
		throw error;
	}
}

export const readBranchRules = (forge: Forge, cwd: string, branch: string): BranchRules | null | ForgeUnavailable =>
	tryForge(() => forge.branchRules(cwd, branch));

export const githubRepo = (url: string): string | null =>
	/^(?:https:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
		url,
	)?.[1] ?? null;

type Exec = (
	cmd: string,
	args: string[],
	options?: { cwd?: string; timeout?: number },
) => { code: number; stdout: string; stderr: string };

const MERGE_CALL_MS = 30_000;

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
	const planLimitedMessage = "Upgrade to GitHub Pro or make this repository public to enable this feature.";
	function planLimited(result: { code: number; stdout: string; stderr: string }): boolean {
		const detail = `${result.stderr}\n${result.stdout}`;
		return result.code !== 0 && detail.includes(planLimitedMessage) && /\b403\b/.test(detail);
	}
	function pinnedPut(cwd: string, path: string, fields: string[], timeout?: number): "rejected" | undefined {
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
			{ cwd, ...(timeout !== undefined && { timeout }) },
		);
		if (result.code !== 0 && /merge already in progress/i.test(`${result.stdout}\n${result.stderr}`))
			throw new ForgeUnavailable("a merge of it is already in progress");
		if (result.code === 1 && /^HTTP\/\S+ (403|404|405|409|422)(?:\s|$)/.test(result.stdout)) return "rejected";
		if (result.code !== 0) throw new ForgeUnavailable(result.stderr.trim() || `gh exited ${result.code}`);
		return undefined;
	}
	return {
		name: "GitHub, read with gh",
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
			const encoded = encodeURIComponent(branch);
			const rulesResult = exec("gh", ["api", `repos/${name}/rules/branches/${encoded}`], { cwd });
			if (rulesResult.code !== 0 && !planLimited(rulesResult))
				throw new ForgeUnavailable(rulesResult.stderr.trim() || `gh exited ${rulesResult.code}`);
			const rules =
				rulesResult.code === 0
					? parseJson<
							{
								type: string;
								parameters?: {
									strict_required_status_checks_policy?: boolean;
									required_status_checks?: { context: string; integration_id?: number }[];
								};
							}[]
						>(rulesResult.stdout)
					: [];
			if (!Array.isArray(rules) || rules.some((rule) => typeof rule?.type !== "string"))
				throw new ForgeUnavailable("gh returned invalid branch rules");
			const checks = rules.filter((rule) => rule.type === "required_status_checks");
			const protection = exec("gh", ["api", `repos/${name}/branches/${encoded}/protection`], { cwd });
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
				!planLimited(protection) &&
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
			return pinnedPut(cwd, `pulls/${number}/merge`, [`sha=${head}`, `merge_method=${method}`], MERGE_CALL_MS);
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
		pullRequest(cwd, number, { sources = false, attempts = true, paths: wantsPaths = false } = {}) {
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
			let paths: string[] | undefined;
			if (wantsPaths) {
				try {
					const changed = json<{ filename?: unknown; previous_filename?: unknown }[][]>(cwd, [
						"api",
						"--paginate",
						"--slurp",
						`repos/${name}/pulls/${number}/files?per_page=100`,
					]).flat();
					const after = json<{ head?: { sha?: unknown } }>(cwd, ["api", `repos/${name}/pulls/${number}`]);
					if (
						after?.head?.sha === pr.headRefOid &&
						changed.length < GITHUB_FILES_CAP &&
						changed.every(
							(file) =>
								typeof file?.filename === "string" &&
								(file.previous_filename === undefined || typeof file.previous_filename === "string"),
						)
					)
						paths = changedPaths(changed.map((file) => [file.filename, file.previous_filename]));
				} catch (error) {
					if (!(error instanceof ForgeUnavailable)) throw error;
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
				...(paths && { paths }),
				mergeCommit: pr.mergeCommit?.oid ?? null,
				...(typeof pr.mergedAt === "string" && { mergedAt: pr.mergedAt }),
				checks,
			};
		},
	};
}

const GITHUB_FILES_CAP = 3000;

const changedPaths = (pairs: unknown[][]): string[] => [
	...new Set(pairs.flat().filter((path): path is string => typeof path === "string")),
];

export const gitlabProject = (url: string): string | null =>
	/^(?:https:\/\/(?:[^/@]+@)?gitlab\.com\/|ssh:\/\/git@gitlab\.com\/|git@gitlab\.com:)((?:[\w.-]+\/)+[\w.-]+?)(?:\.git)?\/?$/.exec(
		url,
	)?.[1] ?? null;

export function remoteForge(run: Exec, cwd: string, taskRemote = "origin"): Forge {
	const remote = run("git", ["config", "--get", `remote.${taskRemote}.url`], { cwd, timeout: 5000 });
	return remote.code === 0 && gitlabProject(remote.stdout.trim())
		? gitlabForge(run, taskRemote)
		: githubForge(run, taskRemote);
}

const GITLAB_STATES: Record<string, string> = { opened: "OPEN", merged: "MERGED", closed: "CLOSED", locked: "LOCKED" };

const GITLAB_MERGEABILITY: Record<string, string> = {
	mergeable: "MERGEABLE",
	conflict: "CONFLICTING",
	need_rebase: "CONFLICTING",
	checking: "UNKNOWN",
	unchecked: "UNKNOWN",
	preparing: "UNKNOWN",
	approvals_syncing: "UNKNOWN",
	ci_still_running: "UNKNOWN",
	ci_must_pass: "UNKNOWN",
	status_checks_must_pass: "UNKNOWN",
};

const GITLAB_CONCLUSIONS: Record<string, string> = {
	success: "SUCCESS",
	failed: "FAILURE",
	canceled: "CANCELLED",
	skipped: "SKIPPED",
};

const GITLAB_PIPELINE = "pipeline";

const glob = (pattern: string) =>
	new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);

export function gitlabForge(run: Exec, taskRemote = "origin"): Forge {
	const exec: Exec = (cmd, args, options) => run(cmd, args, { timeout: 5000, ...options });
	function project(cwd: string, name = taskRemote): string | null {
		const remote = exec("git", ["config", "--get", `remote.${name}.url`], { cwd });
		if (remote.code === 1 && !remote.stderr.trim()) return null;
		if (remote.code !== 0) throw new ForgeUnavailable(remote.stderr.trim());
		return gitlabProject(remote.stdout.trim());
	}
	function api(cwd: string, args: string[], timeout = 5000) {
		return exec("glab", ["api", ...args, "--hostname", "gitlab.com"], { cwd, timeout });
	}
	function unavailable(result: { code: number; stderr: string }): never {
		throw new ForgeUnavailable(result.stderr.trim() || `glab exited ${result.code}`);
	}
	function parse(stdout: string): unknown {
		try {
			return JSON.parse(stdout);
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			throw new ForgeUnavailable("glab returned malformed JSON");
		}
	}
	function object<T>(value: unknown, what: string): T {
		if (typeof value !== "object" || value === null || Array.isArray(value))
			throw new ForgeUnavailable(`glab returned invalid ${what}`);
		return value as T;
	}
	function get<T>(cwd: string, path: string, what: string): T {
		const result = api(cwd, [path]);
		if (result.code !== 0) unavailable(result);
		return object<T>(parse(result.stdout), what);
	}
	function list<T>(cwd: string, path: string, what: string): T[] {
		const result = api(cwd, ["--paginate", "--output", "ndjson", path], 20000);
		if (result.code !== 0) unavailable(result);
		return result.stdout
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => object<T>(parse(line), what));
	}
	const encoded = (path: string) => `projects/${encodeURIComponent(path)}`;
	function versionPaths(cwd: string, path: string, number: number, head: string): { paths?: string[] } {
		const read = tryForge(() => {
			const mr = `${encoded(path)}/merge_requests/${number}`;
			const versions = list<{ id?: unknown }>(cwd, `${mr}/versions?per_page=100`, "merge request version");
			if (!versions.length || versions.some((version) => typeof version.id !== "number")) return undefined;
			const latest = Math.max(...versions.map((version) => version.id as number));
			const version = get<{ head_commit_sha?: unknown; state?: unknown; diffs?: unknown }>(
				cwd,
				`${mr}/versions/${latest}`,
				"merge request version",
			);
			const diffs = version.diffs;
			if (
				version.head_commit_sha !== head ||
				version.state !== "collected" ||
				!Array.isArray(diffs) ||
				diffs.some((diff) => typeof diff?.new_path !== "string" || typeof diff?.old_path !== "string")
			)
				return undefined;
			return changedPaths(diffs.map((diff) => [diff.new_path, diff.old_path]));
		});
		return read instanceof ForgeUnavailable || read === undefined ? {} : { paths: read };
	}
	function settings(cwd: string, path: string) {
		const found = get<{
			merge_method?: unknown;
			squash_option?: unknown;
			only_allow_merge_if_pipeline_succeeds?: unknown;
		}>(cwd, encoded(path), "project");
		if (
			typeof found.merge_method !== "string" ||
			typeof found.squash_option !== "string" ||
			typeof found.only_allow_merge_if_pipeline_succeeds !== "boolean"
		)
			throw new ForgeUnavailable("glab returned invalid project settings");
		return {
			mergeMethod: found.merge_method,
			squashOption: found.squash_option,
			pipelineRequired: found.only_allow_merge_if_pipeline_succeeds,
		};
	}
	function isProtected(cwd: string, path: string, branch: string): boolean {
		const rules = list<{ name?: unknown }>(
			cwd,
			`${encoded(path)}/protected_branches?per_page=100`,
			"protected branch",
		);
		if (rules.some((rule) => typeof rule.name !== "string"))
			throw new ForgeUnavailable("glab returned invalid protected branches");
		if (rules.some((rule) => glob(rule.name as string).test(branch))) return true;
		const read = api(cwd, [`${encoded(path)}/repository/branches/${encodeURIComponent(branch)}`]);
		if (read.code !== 0) {
			if (read.stderr.includes("404 Branch Not Found")) return false;
			unavailable(read);
		}
		const found = object<{ protected?: unknown }>(parse(read.stdout), "branch");
		if (typeof found.protected !== "boolean") throw new ForgeUnavailable("glab returned invalid branch");
		return found.protected;
	}
	return {
		name: "GitLab, read with glab",
		deliveryCommands(cwd, remote, base, head) {
			const path = project(cwd, remote);
			if (!path) return null;
			const target = `-R ${shellWord(`gitlab.com/${path}`)}`;
			const branches = `--source-branch ${shellWord(head)} --target-branch ${shellWord(base)}`;
			const pipeline = `glab mr view "$pr" ${target} -F json --jq '"\\(.sha) \\(.head_pipeline.sha) \\(.head_pipeline.status)"'`;
			return {
				open: `glab mr create ${target} ${branches} --title "$title" --description-file "$body" --yes`,
				find: `glab mr list ${target} ${branches} --all -F json`,
				head: `glab mr view "$pr" ${target} -F json --jq .sha`,
				checks: `glab mr view "$pr" ${target} -F json --jq .head_pipeline`,
				wait: `for i in $(seq 360); do s=$(${pipeline}) || { echo "cannot read the pipeline"; break; }; set -- $s; [ "$1" = "$2" ] && case "$3" in success|failed|canceled|skipped|manual) echo "$3"; break;; esac; sleep 10; done`,
				runs: `glab ci list ${target} --sha "$head" -F json`,
				jobs: `glab ci get ${target} --pipeline-id "$run" --with-job-details -F json`,
				rerun: `glab ci retry "$job" ${target}`,
			};
		},
		defaultBranch(cwd) {
			const path = project(cwd);
			if (!path) return null;
			const found = get<{ default_branch?: unknown }>(cwd, encoded(path), "project").default_branch;
			return typeof found === "string" ? found : null;
		},
		branchRules(cwd, branch) {
			const path = project(cwd);
			if (!path) return null;
			const { mergeMethod, pipelineRequired } = settings(cwd, path);
			return {
				prOnly: isProtected(cwd, path, branch),
				checks: pipelineRequired ? [GITLAB_PIPELINE] : [],
				upToDate: mergeMethod === "ff" || mergeMethod === "rebase_merge",
			};
		},
		mergeMethods(cwd) {
			const path = project(cwd);
			if (!path) return null;
			const { mergeMethod, squashOption } = settings(cwd, path);
			const whole = { merge: "merge", rebase_merge: "merge", ff: "rebase" }[mergeMethod] as MergeMethod | undefined;
			const squash = { always: [true], never: [false], default_on: [true, false], default_off: [true, false] }[
				squashOption
			];
			if (!whole || !squash) return null;
			return MERGE_METHODS.filter((method) =>
				method === "squash" ? squash.includes(true) : method === whole && squash.includes(false),
			);
		},
		mergePullRequest(cwd, number, head, method) {
			const path = project(cwd);
			if (!path) throw new ForgeUnavailable("repository unknown");
			const result = api(
				cwd,
				[
					"--include",
					"--method",
					"PUT",
					`${encoded(path)}/merge_requests/${number}/merge`,
					"-f",
					`sha=${head}`,
					"-F",
					`squash=${method === "squash"}`,
				],
				MERGE_CALL_MS,
			);
			if (result.code !== 0 && /^HTTP\/\S+ (405|406|409|422)(?:\s|$)/.test(result.stdout)) return "rejected";
			if (result.code !== 0) unavailable(result);
			return undefined;
		},
		findPullRequest(cwd, head, { unique = false } = {}) {
			const path = project(cwd);
			if (!path) return null;
			const listed = list<{
				iid?: unknown;
				state?: unknown;
				source_project_id?: unknown;
				target_project_id?: unknown;
			}>(
				cwd,
				`${encoded(path)}/merge_requests?source_branch=${encodeURIComponent(head)}&state=all&per_page=100`,
				"merge request",
			);
			if (
				listed.some(
					(mr) =>
						typeof mr.iid !== "number" ||
						typeof mr.state !== "string" ||
						typeof mr.source_project_id !== "number" ||
						typeof mr.target_project_id !== "number",
				)
			)
				throw new ForgeUnavailable("glab returned invalid merge requests");
			const candidates = listed.filter((mr) => mr.source_project_id === mr.target_project_id);
			if (unique) {
				if (candidates.length > 1) throw new ForgeUnavailable(`multiple merge requests for ${head}`);
				return (candidates[0]?.iid as number | undefined) ?? null;
			}
			const open = candidates.filter((mr) => mr.state === "opened");
			if (open.length > 1) throw new ForgeUnavailable(`multiple open merge requests for ${head}`);
			return ((open[0] ?? candidates[0])?.iid as number | undefined) ?? null;
		},
		pullRequestUrl(cwd, number) {
			const path = project(cwd);
			return path ? `https://gitlab.com/${path}/-/merge_requests/${number}` : null;
		},
		pullRequest(cwd, number, { paths = false } = {}) {
			const path = project(cwd);
			if (!path) return null;
			const mr = get<{
				title?: unknown;
				state?: unknown;
				sha?: unknown;
				source_branch?: unknown;
				target_branch?: unknown;
				detailed_merge_status?: unknown;
				description?: unknown;
				merge_commit_sha?: unknown;
				squash_commit_sha?: unknown;
				merged_at?: unknown;
				source_project_id?: unknown;
				target_project_id?: unknown;
				head_pipeline?: { sha?: unknown; status?: unknown } | null;
			}>(cwd, `${encoded(path)}/merge_requests/${number}`, "merge request");
			const state = GITLAB_STATES[mr.state as string];
			if (
				!state ||
				typeof mr.title !== "string" ||
				![mr.sha, mr.source_branch, mr.target_branch, mr.detailed_merge_status].every(
					(field) => typeof field === "string" && !!field,
				) ||
				typeof mr.source_project_id !== "number" ||
				typeof mr.target_project_id !== "number" ||
				(mr.description != null && typeof mr.description !== "string") ||
				[mr.merge_commit_sha, mr.squash_commit_sha].some((sha) => sha != null && typeof sha !== "string")
			)
				throw new ForgeUnavailable("glab returned invalid merge request evidence");
			const files = list<{ new_path?: unknown }>(
				cwd,
				`${encoded(path)}/merge_requests/${number}/diffs?per_page=100`,
				"diff",
			);
			if (files.some((file) => typeof file.new_path !== "string"))
				throw new ForgeUnavailable("glab returned invalid merge request diffs");
			const pipeline = mr.head_pipeline;
			const status = typeof pipeline?.status === "string" ? pipeline.status : undefined;
			const conclusion = status && GITLAB_CONCLUSIONS[status];
			const checks =
				pipeline && pipeline.sha === mr.sha && status
					? [
							{
								name: GITLAB_PIPELINE,
								status: conclusion ? "COMPLETED" : status.toUpperCase(),
								conclusion: conclusion ?? null,
								attempt: null,
							},
						]
					: [];
			const mergeCommit = (mr.merge_commit_sha ?? mr.squash_commit_sha ?? (state === "MERGED" ? mr.sha : null)) as
				| string
				| null;
			return {
				title: mr.title,
				isCrossRepository: mr.source_project_id !== mr.target_project_id,
				state,
				head: mr.sha as string,
				headBranch: mr.source_branch as string,
				base: mr.target_branch as string,
				mergeable:
					GITLAB_MERGEABILITY[mr.detailed_merge_status as string] ??
					(mr.detailed_merge_status as string).toUpperCase(),
				body: (mr.description as string | null | undefined) ?? "",
				files: files.map((file) => file.new_path as string),
				...(paths && versionPaths(cwd, path, number, mr.sha as string)),
				mergeCommit,
				...(typeof mr.merged_at === "string" && { mergedAt: mr.merged_at }),
				checks,
			};
		},
	};
}

const MERGE_COMMAND_VALUE_OPTIONS: Record<string, ReadonlySet<string>> = {
	gh: new Set(["--repo", "-R", "--hostname", "--config", "--git-protocol", "--http-agent", "--cache"]),
	glab: new Set(["-R", "--repo", "--hostname", "--config", "--git-protocol"]),
};

export function forgeMergeCommandReason(words: string[]): string | undefined {
	const raw = words[0] ?? "";
	const name = raw.slice(raw.lastIndexOf("/") + 1);
	const values = MERGE_COMMAND_VALUE_OPTIONS[name];
	if (!values) return undefined;
	const args: string[] = [];
	for (let i = 1; i < words.length; i++) {
		const word = words[i]!;
		if (word === "--") {
			args.push(...words.slice(i + 1));
			break;
		}
		if (word.startsWith("-")) {
			if (values.has(word)) i++;
			continue;
		}
		args.push(word);
	}
	if (name === "gh" && args[0] === "pr" && args[1] === "merge") return "gh pr merge is refused (ADR 0006)";
	if (name === "glab" && args[0] === "mr" && args[1] === "merge") return "glab mr merge is refused (ADR 0006)";
	return undefined;
}
