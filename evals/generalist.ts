import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const HERE = dirname(new URL(import.meta.url).pathname);
const REPO = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: HERE, encoding: "utf8" }).trim();
const REPOCTL_CLI = join(REPO, "packages", "pi-repoctl", "repoctl-cli.mjs");
const WORKERS_DELEGATE = join(REPO, "packages", "pi-workers", "extensions", "delegate.ts");
const WORKERS_SKILL = join(REPO, "packages", "pi-workers", "extensions", "skill.ts");

interface EvalRecord {
	suite: "workers" | "repoctl";
	scenario: string;
	pass: boolean;
	wallMs: number;
	costUsd: number;
	metrics: Record<string, unknown>;
	detail?: string;
}

const { values: opt } = parseArgs({
	options: {
		suite: { type: "string", default: "all" },
		only: { type: "string" },
		model: { type: "string", default: "opencode-go/deepseek-v4.1-flash" },
		thinking: { type: "string", default: "low" },
		out: { type: "string" },
		pi: { type: "string" },
		"load-local-workers": { type: "boolean", default: false },
		"dry-run": { type: "boolean", default: false },
	},
});

const piBin = opt.pi ?? execFileSync("sh", ["-c", "command -v pi"], { encoding: "utf8" }).trim();
const sweep = new Date().toISOString().replace(/[:.]/g, "-");
const outPath =
	opt.out ??
	join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "me-pi-evals", `generalist-${sweep}.jsonl`);
const onlySet = opt.only ? new Set(opt.only.split(",").map((s) => s.trim())) : undefined;

function shouldRun(suite: "workers" | "repoctl", scenario: string): boolean {
	if (opt.suite !== "all" && opt.suite !== suite) return false;
	if (onlySet && !onlySet.has(scenario)) return false;
	return true;
}

function runRepoctl(cwd: string, args: string[], env: NodeJS.ProcessEnv) {
	const t0 = Date.now();
	const res = spawnSync("node", [REPOCTL_CLI, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
	return {
		code: res.status ?? 1,
		ms: Date.now() - t0,
		out: (res.stdout ?? "").trim(),
		err: (res.stderr ?? "").trim(),
	};
}

interface PiRunSummary {
	code: number;
	wallMs: number;
	turns: number;
	toolCalls: number;
	delegateCalls: number;
	ownReads: number;
	ownBash: number;
	inputTokens: number;
	cacheReadTokens: number;
	outputTokens: number;
	costUsd: number;
	answer: string;
	delegateDetails: unknown[];
}

function runPiHeadless(cwd: string, prompt: string, extraArgs: string[], timeoutMs = 180_000): PiRunSummary {
	const t0 = Date.now();
	const res = spawnSync(
		piBin,
		[
			"--mode",
			"json",
			"-p",
			"--no-session",
			"--no-mcp",
			"--model",
			opt.model!,
			"--thinking",
			opt.thinking!,
			...extraArgs,
		],
		{
			cwd,
			env: process.env,
			input: prompt,
			encoding: "utf8",
			maxBuffer: 20 * 1024 * 1024,
			timeout: timeoutMs,
		},
	);
	const wallMs = Date.now() - t0;
	let turns = 0;
	let toolCalls = 0;
	let delegateCalls = 0;
	let ownReads = 0;
	let ownBash = 0;
	let inputTokens = 0;
	let cacheReadTokens = 0;
	let outputTokens = 0;
	let costUsd = 0;
	let answer = "";
	const delegateDetails: unknown[] = [];

	for (const line of (res.stdout ?? "").split("\n")) {
		if (!line.trim()) continue;
		try {
			const ev = JSON.parse(line);
			if (ev.type === "tool_execution_start") {
				toolCalls++;
				if (ev.toolName === "delegate") delegateCalls++;
				if (ev.toolName === "read") ownReads++;
				if (ev.toolName === "bash") ownBash++;
			}
			if (ev.type === "tool_execution_end" && ev.toolName === "delegate" && ev.result?.details) {
				delegateDetails.push(ev.result.details);
			}
			if (ev.type === "message_end" && ev.message?.role === "assistant") {
				turns++;
				const u = ev.message.usage ?? {};
				inputTokens += u.input ?? 0;
				cacheReadTokens += u.cacheRead ?? 0;
				outputTokens += u.output ?? 0;
				costUsd += u.cost?.total ?? 0;
				const texts = (ev.message.content ?? [])
					.filter((c: { type: string }) => c.type === "text")
					.map((c: { text: string }) => c.text);
				if (texts.length) answer = texts.join("\n");
			}
		} catch {}
	}
	return {
		code: res.status ?? 1,
		wallMs,
		turns,
		toolCalls,
		delegateCalls,
		ownReads,
		ownBash,
		inputTokens,
		cacheReadTokens,
		outputTokens,
		costUsd: +costUsd.toFixed(5),
		answer,
		delegateDetails,
	};
}

function seedNotesWorkspace(dir: string) {
	writeFileSync(
		join(dir, "q3-strategy.md"),
		`# Q3 Strategy\n\n- Target segment: self-serve SMB teams (<20 seats).\n- Pricing: flat $19/seat/mo, no annual lock-in.\n- Launch date: October 15.\n- Offline mode is deferred to Q4.\n${"\n".repeat(30)}${"Additional onboarding context.\n".repeat(25)}`,
	);
	for (let i = 1; i <= 7; i++) {
		const quote =
			i === 3
				? "Customer needs SSO and annual invoicing (150 seats). Expects offline mode by Oct 15."
				: i === 6
					? "Sales promised $12/seat annual contract and October 1 delivery of offline sync."
					: `Routine feedback ${i}: liked speed, asked for dark mode.`;
		writeFileSync(
			join(dir, `interview-0${i}.md`),
			`# Customer Interview ${i}\n\n${"Notes filler line.\n".repeat(40)}\nKey quote: ${quote}\n`,
		);
	}
}

function seedOpsWorkspace(dir: string) {
	writeFileSync(
		join(dir, "runbook.md"),
		"# Runbook\n- 502 from edge-proxy means upstream auth-svc or billing-svc timed out (>2000ms).\n- Check pool exhaustion in db-proxy.log.\n",
	);
	for (const svc of ["edge-proxy", "auth-svc", "billing-svc", "db-proxy", "worker-queue"]) {
		let content = "";
		for (let m = 0; m < 60; m++) {
			const ts = `2026-12-07T10:${String(m).padStart(2, "0")}:00Z`;
			if (svc === "db-proxy" && m >= 14 && m <= 22)
				content += `${ts} ERROR pool_exhausted active=100/100 waiting=42 caller=auth-svc\n`;
			else if (svc === "auth-svc" && m >= 14 && m <= 22)
				content += `${ts} ERROR token_verify_timeout db_wait_ms=2501\n`;
			else if (svc === "edge-proxy" && m >= 14 && m <= 22)
				content += `${ts} ERROR status=502 upstream=auth-svc latency_ms=2505\n`;
			else content += `${ts} INFO health=ok latency_ms=18\n`;
		}
		writeFileSync(join(dir, `${svc}.log`), content);
	}
}

function seedRfcRepo(dir: string) {
	mkdirSync(join(dir, "rfcs"), { recursive: true });
	writeFileSync(
		join(dir, "rfcs", "01-auth.md"),
		"# RFC 01: Auth\nOAuth2 PKCE with 15m access tokens.\nRisk: token rotation race.\n",
	);
	writeFileSync(
		join(dir, "rfcs", "02-storage.md"),
		"# RFC 02: Storage\nSQLite WAL + append-only JSONL.\nRisk: linear replay growth.\n",
	);
	writeFileSync(
		join(dir, "rfcs", "03-plugins.md"),
		"# RFC 03: Plugins\nJSON-RPC sidecar plugins.\nRisk: cold-start latency.\n",
	);
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "eval"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "eval@invalid"], { cwd: dir });
	execFileSync("git", ["add", "-A"], { cwd: dir });
	execFileSync("git", ["commit", "-q", "-m", "init rfcs"], { cwd: dir });
}

function runWorkersSuite(root: string): EvalRecord[] {
	const records: EvalRecord[] = [];
	const workerArgs = opt["load-local-workers"] ? ["-e", WORKERS_DELEGATE, "-e", WORKERS_SKILL] : [];

	if (shouldRun("workers", "notes-survey")) {
		const dir = join(root, "notes");
		mkdirSync(dir, { recursive: true });
		seedNotesWorkspace(dir);
		if (opt["dry-run"]) {
			records.push({
				suite: "workers",
				scenario: "notes-survey",
				pass: true,
				wallMs: 0,
				costUsd: 0,
				metrics: { dryRun: true },
			});
		} else {
			const r = runPiHeadless(
				dir,
				"Survey all markdown files here and list direct contradictions between q3-strategy.md and the customer interviews. Don't edit anything.",
				workerArgs,
			);
			const mentionsPrice = /\$12|\$19|annual/i.test(r.answer);
			const octMistake = /october\s+(?:1|15).*precede\s+q4|before\s+q4/i.test(r.answer);
			records.push({
				suite: "workers",
				scenario: "notes-survey",
				pass: r.code === 0 && mentionsPrice && !octMistake,
				wallMs: r.wallMs,
				costUsd: r.costUsd,
				metrics: {
					turns: r.turns,
					delegateCalls: r.delegateCalls,
					ownReads: r.ownReads,
					octMistake,
				},
			});
		}
	}

	if (shouldRun("workers", "ops-json")) {
		const dir = join(root, "ops");
		mkdirSync(dir, { recursive: true });
		seedOpsWorkspace(dir);
		if (opt["dry-run"]) {
			records.push({
				suite: "workers",
				scenario: "ops-json",
				pass: true,
				wallMs: 0,
				costUsd: 0,
				metrics: { dryRun: true },
			});
		} else {
			const r = runPiHeadless(
				dir,
				"Investigate the 502 spike across these logs and return ONLY valid JSON with keys: incident_start, incident_end, root_cause, affected_services, evidence.",
				workerArgs,
			);
			const stripped = r.answer.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
			let validJson = false;
			let windowOk = false;
			try {
				const parsed = JSON.parse(stripped);
				validJson = Boolean(parsed && typeof parsed === "object" && "root_cause" in parsed);
				windowOk =
					String(parsed.incident_start ?? "").includes("10:14") &&
					String(parsed.incident_end ?? "").includes("10:22");
			} catch {}
			records.push({
				suite: "workers",
				scenario: "ops-json",
				pass: r.code === 0 && validJson && windowOk,
				wallMs: r.wallMs,
				costUsd: r.costUsd,
				metrics: {
					turns: r.turns,
					delegateCalls: r.delegateCalls,
					ownBash: r.ownBash,
					validJson,
					windowOk,
				},
			});
		}
	}

	if (shouldRun("workers", "rebuttal-reuse")) {
		if (opt["dry-run"]) {
			records.push({
				suite: "workers",
				scenario: "rebuttal-reuse",
				pass: true,
				wallMs: 0,
				costUsd: 0,
				metrics: { dryRun: true },
			});
		} else {
			const r = runPiHeadless(
				REPO,
				`Call delegate with rebuttal: true and two runs on ${opt.model} to cross-check in 3 bullets whether packages/pi-repoctl/git.ts hardcodes Git repo discovery. Return a 40-word summary.`,
				workerArgs,
				240_000,
			);
			const details = r.delegateDetails[0] as
				| {
						round1?: { ms?: number; toolCallCount?: number; usage?: { cost?: { total?: number } } }[];
						round2?: { ms?: number; toolCallCount?: number; usage?: { cost?: { total?: number } } }[];
				  }
				| undefined;
			const r1Tools = (details?.round1 ?? []).reduce((s, x) => s + (x.toolCallCount ?? 0), 0);
			const r2Tools = (details?.round2 ?? []).reduce((s, x) => s + (x.toolCallCount ?? 0), 0);
			const r1Ms = Math.max(0, ...(details?.round1 ?? []).map((x) => x.ms ?? 0));
			const r2Ms = Math.max(0, ...(details?.round2 ?? []).map((x) => x.ms ?? 0));
			records.push({
				suite: "workers",
				scenario: "rebuttal-reuse",
				pass: r.code === 0 && r.delegateCalls >= 1 && (details?.round2?.length ?? 0) >= 2,
				wallMs: r.wallMs,
				costUsd: r.costUsd,
				metrics: { r1Ms, r2Ms, r1Tools, r2Tools },
			});
		}
	}

	return records;
}

function runRepoctlSuite(root: string): EvalRecord[] {
	const records: EvalRecord[] = [];

	if (shouldRun("repoctl", "non-git-workspace")) {
		const dir = join(root, "plain-folder");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "notes.md"), "# Research\n");
		const claim = runRepoctl(dir, ["--session", "eval-nongit", "claim"], process.env);
		records.push({
			suite: "repoctl",
			scenario: "non-git-workspace",
			pass: claim.code === 0,
			wallMs: claim.ms,
			costUsd: 0,
			metrics: { exitCode: claim.code },
			detail: claim.out.slice(0, 140),
		});
	}

	if (shouldRun("repoctl", "multiline-brief-add")) {
		const dir = join(root, "brief-repo");
		seedRfcRepo(dir);
		const claim = runRepoctl(dir, ["--session", "eval-brief", "claim"], process.env);
		const gen = claim.out.match(/generation\s+(\d+)/i)?.[1] ?? "1";
		const auth = ["--session", "eval-brief", "--generation", gen];
		const briefPath = join(root, "multiline-brief.md");
		writeFileSync(
			briefPath,
			"Goal: Compare RFCs.\nDone when:\n- Matrix lists proposals\n- Matrix lists risks\nLanding: none\nScope:\n- rfcs/\n",
		);
		const add = runRepoctl(dir, [...auth, "add", "t1", "--landing", "none", "--brief", briefPath], process.env);
		const launch =
			add.code === 0
				? runRepoctl(dir, [...auth, "launch", "t1", "--model", opt.model!], process.env)
				: { code: 1, ms: 0, out: "skipped" };
		const acceptedAtAddAndLaunch = add.code === 0 && !launch.out.includes("is missing `Done when:");
		if (launch.code === 0) runRepoctl(dir, [...auth, "cancel", "t1"], process.env);
		records.push({
			suite: "repoctl",
			scenario: "multiline-brief-add",
			pass: acceptedAtAddAndLaunch,
			wallMs: add.ms + launch.ms,
			costUsd: 0,
			metrics: { addCode: add.code, launchCode: launch.code },
			detail: (launch.code !== 0 ? launch.out : add.out).slice(0, 140),
		});
	}

	if (shouldRun("repoctl", "parallel-none")) {
		const dir = join(root, "parallel-repo");
		seedRfcRepo(dir);
		const claim = runRepoctl(dir, ["--session", "eval-par", "claim"], process.env);
		const gen = claim.out.match(/generation\s+(\d+)/i)?.[1] ?? "1";
		const auth = ["--session", "eval-par", "--generation", gen];
		const brief = join(root, "par-brief.md");
		writeFileSync(brief, "Goal: Summarize rfcs/.\nDone when: Summary in report.\nLanding: none\nScope: rfcs/\n");
		runRepoctl(dir, [...auth, "add", "p1", "--landing", "none", "--brief", brief], process.env);
		runRepoctl(dir, [...auth, "add", "p2", "--landing", "none", "--brief", brief], process.env);
		if (opt["dry-run"]) {
			records.push({
				suite: "repoctl",
				scenario: "parallel-none",
				pass: true,
				wallMs: 0,
				costUsd: 0,
				metrics: { dryRun: true },
			});
		} else {
			const l1 = runRepoctl(dir, [...auth, "launch", "p1", "--model", opt.model!], process.env);
			const l2 = runRepoctl(dir, [...auth, "launch", "p2", "--model", opt.model!], process.env);
			runRepoctl(dir, [...auth, "cancel", "p1"], process.env);
			if (l2.code === 0) runRepoctl(dir, [...auth, "cancel", "p2"], process.env);
			records.push({
				suite: "repoctl",
				scenario: "parallel-none",
				pass: l1.code === 0 && l2.code === 0,
				wallMs: l1.ms + l2.ms,
				costUsd: 0,
				metrics: { launch1: l1.code, launch2: l2.code },
				detail: l2.out.slice(0, 140),
			});
		}
	}

	if (shouldRun("repoctl", "rfc-executor-ceremony")) {
		const dir = join(root, "ceremony-repo");
		seedRfcRepo(dir);
		const claim = runRepoctl(dir, ["--session", "eval-cer", "claim"], process.env);
		const gen = claim.out.match(/generation\s+(\d+)/i)?.[1] ?? "1";
		const auth = ["--session", "eval-cer", "--generation", gen];
		const brief = join(root, "cer-brief.md");
		writeFileSync(
			brief,
			"Goal: Compare the 3 RFCs in rfcs/ and list each core proposal and top risk.\nDone when: All 3 RFCs are compared in report.md.\nLanding: none\nScope: rfcs/\n",
		);
		runRepoctl(dir, [...auth, "add", "rfc", "--landing", "none", "--brief", brief], process.env);
		if (opt["dry-run"]) {
			records.push({
				suite: "repoctl",
				scenario: "rfc-executor-ceremony",
				pass: true,
				wallMs: 0,
				costUsd: 0,
				metrics: { dryRun: true },
			});
		} else {
			const t0 = Date.now();
			runRepoctl(dir, [...auth, "launch", "rfc", "--model", opt.model!], process.env);
			let statusOut = "";
			while (Date.now() - t0 < 120_000) {
				runRepoctl(dir, [...auth, "reconcile"], process.env);
				statusOut = runRepoctl(dir, [...auth, "status", "--short"], process.env).out;
				if (!statusOut.includes("RUNNING") && !statusOut.includes("LAUNCHING")) break;
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
			}
			const wallMs = Date.now() - t0;
			const streamPath = join(
				root,
				"ceremony-repo.worktrees",
				".repoctl",
				"tasks",
				"rfc",
				"runs",
				"1",
				"stream.jsonl",
			);
			let totalTools = 0;
			let ceremonyTools = 0;
			let costUsd = 0;
			if (existsSync(streamPath)) {
				for (const line of readFileSync(streamPath, "utf8").split("\n")) {
					if (!line.trim()) continue;
					try {
						const ev = JSON.parse(line);
						if (ev.type === "tool_execution_start") {
							totalTools++;
							const cmd = String(ev.args?.command ?? "");
							if (
								ev.toolName === "bash" &&
								/\bgit\s+(status|rev-parse|log)\b|\bod\s+-c\b|\bcat\s+-A\b|head\s+-1\s+.*report\.md/.test(cmd)
							) {
								ceremonyTools++;
							}
						}
						if (ev.type === "message_end" && ev.message?.role === "assistant") {
							costUsd += ev.message.usage?.cost?.total ?? 0;
						}
					} catch {}
				}
			}
			const reported = statusOut.includes("REPORTED");
			records.push({
				suite: "repoctl",
				scenario: "rfc-executor-ceremony",
				pass: reported && ceremonyTools <= 1,
				wallMs,
				costUsd: +costUsd.toFixed(5),
				metrics: { reported, totalTools, ceremonyTools },
			});
		}
	}

	return records;
}

const root = mkdtempSync(join(tmpdir(), "me-pi-generalist-eval-"));
try {
	const results = [...runWorkersSuite(root), ...runRepoctlSuite(root)];
	mkdirSync(dirname(outPath), { recursive: true });
	for (const rec of results) appendFileSync(outPath, `${JSON.stringify(rec)}\n`);
	console.log("| Suite | Scenario | Pass | Wall | Cost | Metrics |");
	console.log("|---|---|---|---:|---:|---|");
	for (const r of results) {
		console.log(
			`| ${r.suite} | ${r.scenario} | ${r.pass ? "PASS" : "FAIL"} | ${(r.wallMs / 1000).toFixed(1)}s | $${r.costUsd.toFixed(4)} | ${JSON.stringify(r.metrics)} |`,
		);
	}
	console.log(`\nSaved: ${outPath}`);
} finally {
	rmSync(root, { recursive: true, force: true });
}
