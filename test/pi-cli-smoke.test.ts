import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	type AttemptBudget,
	createAttemptLedger,
	type RunResult,
} from "../packages/pi-workers/extensions/delegate-attempt.ts";
import { startWorkerProcess } from "../packages/pi-workers/extensions/delegate-process.ts";
import { type Job, ROLES, workerLaunch } from "../packages/pi-workers/extensions/delegate-worker.ts";

const PI_CLI = fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const FAUX_EXTENSION = fileURLToPath(new URL("./fixtures/faux-provider-extension.ts", import.meta.url));
const FAR_DEADLINE = Date.now() + 3_600_000;
const HARD_STOP_MS = 20_000;

test(
	"the installed pi CLI, launched with the worker's arguments, hands back through the delegate parser",
	{
		timeout: 30_000,
	},
	async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pi-cli-smoke-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const home = join(root, "home");
		const agentDir = join(home, ".pi", "agent");
		const cwd = join(root, "work");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd);
		writeFileSync(join(cwd, "note.txt"), "smoke-token-341\n");

		const job: Job = { ...ROLES.scout, role: "scout", web: false, output: false, jobId: "smoke-job" };
		const run = { model: "faux/faux-1", thinking: "off" };
		const budget: AttemptBudget = {
			limitSecs: HARD_STOP_MS / 1000,
			hardDeadline: FAR_DEADLINE,
			limitCostUsd: 5,
			hardCostCapUsd: null,
			toolDeadline: FAR_DEADLINE,
			toolCostCapUsd: null,
			toolCalls: 60,
		};
		const launch = workerLaunch(
			job,
			{
				run,
				outDir: undefined,
				attemptIndex: 1,
				budget: { tools: budget.toolCalls, deadline: budget.toolDeadline, cost: budget.toolCostCapUsd },
			},
			{ PATH: process.env.PATH, HOME: home, TMPDIR: root, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" },
		);
		const ledger = createAttemptLedger({
			job,
			run,
			outDir: undefined,
			budget,
			attemptIndex: 1,
			onProgress: () => {},
		});
		const malformed: string[] = [];
		const result = await new Promise<RunResult>((done) => {
			const proc = startWorkerProcess({
				command: process.execPath,
				args: [PI_CLI, ...launch.args, "--extension", FAUX_EXTENSION],
				env: launch.env,
				cwd,
				stdin: "Read note.txt and report its contents.",
				exitGraceMs: 1000,
				onRecord: (event) => ledger.record(event),
				onMalformed: (line) => {
					malformed.push(line);
					ledger.malformed();
				},
				onStderr: (chunk) => ledger.stderr(chunk),
				onKillFailure: (failure) => ledger.killFailure(failure),
				onExit: (code, problem) => {
					clearTimeout(timer);
					ledger.close();
					done(ledger.settle(code, problem));
				},
			});
			ledger.attach(() => proc.stop());
			const timer = setTimeout(
				() => ledger.stop("smoke hard stop", ledger.parentFact("hard-timeout", "hard-time")),
				HARD_STOP_MS,
			);
		});

		assert.deepEqual(malformed, []);
		assert.equal(result.failure, undefined, result.stderr);
		assert.equal(result.output, "final: smoke-token-341");
		assert.equal(result.model, "faux-1");
		assert.equal(result.turns, 2);
		assert.deepEqual(result.tools, ["read"]);
		assert.equal(result.toolCallCount, 1);
		assert.equal(result.provenance?.length, 1);
		const [provenance] = result.provenance ?? [];
		assert.equal(provenance.complete, true);
		assert.deepEqual(provenance.stopFacts, []);
		assert.deepEqual(
			provenance.toolEffects.map(({ toolName, effect, replaySafe }) => ({ toolName, effect, replaySafe })),
			[{ toolName: "read", effect: "completed", replaySafe: true }],
		);
	},
);
