import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	guardDenial,
	guardDenialFact,
	malformedRetry,
	providerRetry,
	reply,
	safeRead,
	textResult,
	toolEnd,
	toolStart,
	unfinishedCall,
	usage,
} from "../helpers/pi-events.ts";

const args = process.argv.slice(2);
const flag = (name) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
};
const mode = process.env.FAKE_PI_MODE || "";
const selectedModel = () => flag("--model") || "anthropic/session-default";
const print = (...events) => {
	for (const event of events) console.log(JSON.stringify(event));
};
const emit = (text, options) => print(reply(selectedModel(), text, options));
const retryable = (errorMessage) => print(...providerRetry(selectedModel(), errorMessage));
const recordSession = (dir, id, fork) => {
	const fileOf = (wanted) => {
		const name = readdirSync(dir).find((file) => file.endsWith(`_${wanted}.jsonl`));
		return name && join(dir, name);
	};
	const entry = `${JSON.stringify({ type: "message", prompt })}\n`;
	const existing = fileOf(id);
	if (existing) return appendFileSync(existing, entry);
	let history = "";
	if (fork) {
		const source = fork.includes("/") ? fork : fileOf(fork);
		const content = readFileSync(source, "utf8");
		if (!content.endsWith("\n")) appendFileSync(source, "\n");
		history = content
			.trimEnd()
			.split("\n")
			.slice(1)
			.map((line) => `${line}\n`)
			.join("");
	}
	writeFileSync(
		join(dir, `${Date.now()}_${id}.jsonl`),
		`${JSON.stringify({ type: "session", id })}\n${history}${entry}`,
	);
};
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
	prompt += c;
});
process.stdin.on("end", async () => {
	const release = process.env.FAKE_PI_START_RELEASE;
	const held = !process.env.FAKE_PI_HOLD_MODEL || process.env.FAKE_PI_HOLD_MODEL === flag("--model");
	while (release && held && !existsSync(release)) await new Promise((r) => setTimeout(r, 25));
	if (flag("--session-dir")) recordSession(flag("--session-dir"), flag("--session-id"), flag("--fork"));
	if (process.env.FAKE_PI_MARKER)
		appendFileSync(
			process.env.FAKE_PI_MARKER,
			`${JSON.stringify({
				pid: process.pid,
				model: flag("--model"),
				thinking: flag("--thinking"),
				skills: process.env.ME_PI_SKILLS,
				sessionDir: flag("--session-dir"),
				sessionId: flag("--session-id"),
				fork: flag("--fork"),
				prompt,
			})}\n`,
		);
	if (process.env.FAKE_PI_PIDFILE) writeFileSync(process.env.FAKE_PI_PIDFILE, String(process.pid));
	if (
		mode === "rebuttal-rate-limit-model" &&
		prompt.includes("## Round 2 (rebuttal)") &&
		flag("--model") === process.env.FAKE_PI_FAIL_MODEL
	) {
		retryable("429 rate_limit_error: rebuttal unavailable");
		process.exit(1);
	}
	if (mode === "rate-limit-model" && flag("--model") === process.env.FAKE_PI_FAIL_MODEL) {
		retryable("429 rate_limit_error: too many requests");
		process.exit(1);
	}
	if (mode === "rate-limit-models" && process.env.FAKE_PI_FAIL_MODELS?.split(",").includes(flag("--model"))) {
		retryable("429 rate_limit_error: too many requests");
		process.exit(1);
	}
	if (mode === "rate-limit-delayed" && flag("--model") === process.env.FAKE_PI_FAIL_MODEL) {
		setTimeout(
			() => {
				retryable("429 rate_limit_error: too many requests");
				process.exit(1);
			},
			Number(process.env.FAKE_PI_RETRY_DELAY || 0),
		);
		return;
	}
	if (mode === "read-then-retry" && flag("--model") === process.env.FAKE_PI_FAIL_MODEL) {
		print(...safeRead());
		retryable("temporary provider failure");
		process.exit(1);
	}
	if (mode === "quota-model" && flag("--model") === process.env.FAKE_PI_FAIL_MODEL) {
		emit("", { stopReason: "error", errorMessage: process.env.FAKE_PI_ERROR });
		process.exit(1);
	}
	if (mode === "malformed-retry" && flag("--model") === process.env.FAKE_PI_FAIL_MODEL) {
		print(...malformedRetry(selectedModel()));
		process.exit(1);
	}
	if (mode === "shell-429" && flag("--model") === process.env.FAKE_PI_FAIL_MODEL) {
		const toolCallId = "shell-429";
		print(
			toolStart(toolCallId, "bash", { command: "echo 429 rate_limit_error" }),
			toolEnd(toolCallId, "bash", true, textResult("429 rate_limit_error: too many requests")),
		);
		emit("", { stopReason: "error", errorMessage: "429 rate_limit_error: too many requests" });
		process.exit(1);
	}
	if (mode === "partial-result-then-retry" && flag("--model") === process.env.FAKE_PI_FAIL_MODEL) {
		const toolCallId = "partial-result";
		const args = { command: "printf before-failure" };
		print(
			toolStart(toolCallId, "bash", args),
			{
				type: "tool_execution_update",
				toolCallId,
				toolName: "bash",
				args,
				partialResult: { ...textResult("partial output"), details: {} },
			},
			toolEnd(toolCallId, "bash", true, { ...textResult("tool failed after partial output"), details: {} }),
		);
		retryable("temporary provider failure");
		process.exit(1);
	}
	if (mode === "tool-then-retry" && flag("--model") === process.env.FAKE_PI_FAIL_MODEL) {
		const toolCallId = "prior-effect";
		print(
			toolStart(toolCallId, "bash", { command: "printf prior-effect" }),
			toolEnd(toolCallId, "bash", false, {
				...textResult("prior effect completed"),
				structuredContent: { exit_code: 0 },
			}),
		);
		retryable("temporary provider failure");
		process.exit(1);
	}
	if (mode === "start-then-retry" && flag("--model") === process.env.FAKE_PI_FAIL_MODEL) {
		print(...unfinishedCall());
		retryable("temporary provider failure");
		process.exit(1);
	}
	if (mode === "blocked-owner-event" || mode === "blocked-owner-hang") {
		print(
			...guardDenial([
				guardDenialFact(process.env.ME_PI_DELEGATE_JOB_ID, Number(process.env.ME_PI_DELEGATE_ATTEMPT)),
			]),
		);
		if (mode === "blocked-owner-hang") {
			emit("still working", { stopReason: "toolUse" });
			setInterval(() => {}, 1000);
			return;
		}
		emit("", { stopReason: "error", errorMessage: "Blocked by guard" });
		process.exit(1);
	}
	if (mode === "unavailable-model" && flag("--model") === process.env.FAKE_PI_FAIL_MODEL) {
		emit("", { stopReason: "error", errorMessage: "model not found: unavailable" });
		process.exit(1);
	}
	if (mode === "fail" || (mode === "fail-model" && flag("--model") === process.env.FAKE_PI_FAIL_MODEL)) {
		emit("partial findings", { stopReason: "error", errorMessage: "invalid request: tool schema rejected" });
		process.stderr.write("secret-looking stderr detail\n");
		process.exit(1);
	}
	if (mode === "fail-round2" && flag("--model") === process.env.FAKE_PI_FAIL_MODEL && prompt.includes("## Round 2")) {
		emit("", { stopReason: "error", errorMessage: "task-specific error in round 2" });
		process.exit(1);
	}
	if (mode === "retry-then-ok") {
		emit("", { stopReason: "error", errorMessage: "overloaded" });
		emit("answer after retry");
		process.exit(0);
	}
	if (mode === "error-long") {
		emit(`Findings first\n${"z".repeat(4000)}\nBLOCKED: tests: no bash\n${"w".repeat(3000)}\nUnverified: all`, {
			stopReason: "error",
			errorMessage: "provider error",
		});
		process.exit(0);
	}
	if (mode === "error-exit0") {
		emit("half", { stopReason: "error", errorMessage: "provider error" });
		process.exit(0);
	}
	if (mode === "write-many") {
		const out = process.env.ME_PI_OUTPUT_DIR;
		writeFileSync(`${out}/a\n[forged label]`, "x");
		for (let i = 0; i < 52; i++) writeFileSync(`${out}/f${String(i).padStart(2, "0")}`, "x");
		emit("wrote many");
		process.exit(0);
	}
	if (mode === "write-draft") {
		const out = process.env.ME_PI_OUTPUT_DIR;
		mkdirSync(`${out}/notes`);
		writeFileSync(`${out}/notes/draft.md`, "DRAFT-BODY");
		const sp = flag("--append-system-prompt") || "";
		emit(
			"wrote notes/draft.md tools=" +
				flag("--tools") +
				" promptNamesDir=" +
				sp.includes(`only to absolute paths inside ${out} (relative paths resolve against the project)`),
		);
		process.exit(0);
	}
	let toolId = 0;
	const tool = (toolName, args) => {
		const toolCallId = `t${++toolId}`;
		print(
			toolStart(toolCallId, toolName, args),
			toolEnd(toolCallId, toolName, false, toolName === "bash" ? { structuredContent: { exit_code: 0 } } : {}),
		);
	};
	if (mode === "infra-flaky") {
		const runs =
			(existsSync(process.env.FAKE_PI_COUNTER) ? Number(readFileSync(process.env.FAKE_PI_COUNTER, "utf8")) : 0) + 1;
		writeFileSync(process.env.FAKE_PI_COUNTER, String(runs));
		if (runs <= Number(process.env.FAKE_PI_INFRA_FAILS)) {
			tool("read", { path: "README.md" });
			if (process.env.FAKE_PI_INFRA_EFFECT) tool("bash", { command: "printf effect > effect.txt" });
			emit("", { stopReason: "error", errorMessage: process.env.FAKE_PI_ERROR });
			process.exit(1);
		}
		emit(`Answered after run ${runs}.`);
		process.exit(0);
	}
	if (mode === "echo-budget") {
		emit(process.env.ME_PI_BUDGET || "none");
		process.exit(0);
	}
	if (mode === "echo-system") {
		emit(flag("--append-system-prompt") || "");
		process.exit(0);
	}
	if (mode === "silent") process.exit(0);
	if (mode === "ended-midway") {
		emit("reading more files", { stopReason: "toolUse" });
		process.exit(0);
	}
	if (mode === "crash") {
		process.stderr.write("boom: last stderr line\n");
		process.exit(3);
	}
	if (mode === "retry-then-hang" && readFileSync(process.env.FAKE_PI_MARKER, "utf8").trim().split("\n").length === 1) {
		setTimeout(
			() => {
				retryable("429 rate_limit_error: too many requests");
				process.exit(1);
			},
			Number(process.env.FAKE_PI_RETRY_DELAY || 0),
		);
		return;
	}
	const retryModes = ["retry-then-expensive", "retry-then-echo-budget"];
	if (retryModes.includes(mode) && readFileSync(process.env.FAKE_PI_MARKER, "utf8").trim().split("\n").length === 1) {
		retryable("429 rate_limit_error: too many requests");
		process.exit(1);
	}
	if (mode === "retry-then-echo-budget") {
		emit(process.env.ME_PI_BUDGET || "none");
		process.exit(0);
	}
	if (mode === "hang" || mode === "retry-then-hang") {
		emit("working", { stopReason: "toolUse" });
		setInterval(() => {}, 1000);
		return;
	}
	if (mode === "tool-activity") {
		const selected = (flag("--model") || "").includes("haiku") ? "read" : "grep";
		const activity = Array.from({ length: 12 }, (_, i) =>
			JSON.stringify({
				type: "tool_execution_start",
				toolCallId: `activity-${i}`,
				toolName: i === 10 ? "PRIVATE_REASONING" : i === 11 ? `\u001b${selected}\n` : selected,
				args: {
					path: "PRIVATE_ARGUMENT",
					command: "PRIVATE_COMMAND",
					output: "PRIVATE_OUTPUT",
					reasoning: "PRIVATE_REASONING",
				},
			}),
		);
		process.stdout.write(`${activity.join("\n")}\n`);
		process.stderr.write("PRIVATE_STDERR\n");
		const finish = () => {
			emit("activity answer");
			process.exit(0);
		};
		if (process.env.FAKE_PI_ACTIVITY_RELEASE) {
			const release = setInterval(() => {
				if (existsSync(process.env.FAKE_PI_ACTIVITY_RELEASE)) {
					clearInterval(release);
					finish();
				}
			}, 25);
		} else setTimeout(finish, Number(process.env.FAKE_PI_ACTIVITY_DELAY || 250));
		return;
	}
	if (mode === "expensive" || mode === "retry-then-expensive") {
		console.log(JSON.stringify({ type: "tool_execution_start", toolName: "read", args: { path: "src/a.ts" } }));
		emit("still going", { cost: Number(process.env.FAKE_PI_COST || 9), stopReason: "toolUse" });
		setInterval(() => {}, 1000);
		return;
	}
	if (mode === "final-over-cap") {
		emit("complete answer", { cost: 9 });
		process.exit(0);
	}
	if (mode === "long") {
		emit("y".repeat(30 * 1024));
		process.exit(0);
	}
	if (mode === "many-blocked") {
		emit(
			"Findings first\n" +
				"z".repeat(4000) +
				"\n- BLOCKED: a: x\nBLOCKED: b: x\nBLOCKED: c: x\nBLOCKED: d: x\nBLOCKED: e: x\n" +
				"w".repeat(3000) +
				"\nAssumptions: none",
		);
		process.exit(0);
	}
	if (mode === "long-blocked") {
		emit(
			"Findings first\n" +
				"z".repeat(4000) +
				"\nBLOCKED: run tests: no bash\n" +
				"w".repeat(3000) +
				"\nAssumptions: none; unverified: all",
		);
		process.exit(0);
	}
	if (mode === "split-utf8") {
		const line = Buffer.from(
			`${JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant",
					usage: usage(0.001),
					stopReason: "stop",
					content: [{ type: "text", text: "ok ✓ done" }],
				},
			})}\n`,
		);
		const cut = line.indexOf(Buffer.from("✓")) + 1;
		process.stdout.write(line.subarray(0, cut), () =>
			setTimeout(() => process.stdout.write(line.subarray(cut), () => process.exit(0)), 100),
		);
		return;
	}
	if (mode === "group-child-holds-pipes") {
		const child = spawn("sh", ["-c", "trap '' TERM; sleep 60"], { stdio: ["ignore", "inherit", "inherit"] });
		writeFileSync(process.env.FAKE_PI_CHILDFILE, String(child.pid));
		emit("leader done");
		process.exit(0);
	}
	if (mode === "escaped-pipes") {
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			detached: true,
			stdio: ["ignore", "inherit", "inherit"],
		});
		writeFileSync(process.env.FAKE_PI_CHILDFILE, String(child.pid));
		emit("leader done");
		process.exit(0);
	}
	emit(
		[
			"DONE",
			`model=${flag("--model") || "none"}`,
			`thinking=${flag("--thinking")}`,
			`tools=${flag("--tools")}`,
			`session=${args.includes("--no-session") ? "none" : "?"}`,
			`mcp=${args.includes("--no-mcp") ? "off" : "on"}`,
			`role=${(flag("--append-system-prompt") || "").match(/Role: ([a-z]+)\./)?.[1] ?? "none"}`,
			`workerRun=${process.env.ME_PI_RUN || ""}`,
			`prompt=${JSON.stringify(prompt)}`,
			...(args.includes("--approve") ? ["approve=yes"] : args.includes("--no-approve") ? ["approve=no"] : []),
			`skills=${process.env.ME_PI_SKILLS || "all"}`,
		].join(" "),
	);
});
