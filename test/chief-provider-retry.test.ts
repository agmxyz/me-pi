import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { quotaResetAt } from "../packages/pi-chief/process.ts";
import { fixture, SETTLED } from "./chief-test-helpers.ts";

const NOW = new Date("2026-11-27T10:00:00.000Z");
const after = (milliseconds: number) => new Date(NOW.getTime() + milliseconds).toISOString();

const TRANSIENT_DETAILS = [
	"the last reply stopped with error: 429 Too Many Requests",
	"the last reply stopped with error: Rate limit reached for requests",
	"the last reply stopped with error: rate_limit_error: This request would exceed the rate limit",
	"the last reply stopped with error: 529 overloaded_error: Overloaded",
	"the last reply stopped with error: getaddrinfo ENOTFOUND api.anthropic.com",
	"the last reply stopped with error: Connect Timeout Error (attempted address: api.openai.com:443, timeout: 10000ms)",
	"the last reply stopped with error: fetch failed: UND_ERR_CONNECT_TIMEOUT",
	"the last reply stopped with error: read ECONNRESET",
	"the last reply stopped with error: connect ETIMEDOUT 104.18.6.192:443",
];

test("each transient provider and network error shape gets a resumeAfter without a reset phrase", () => {
	for (const detail of TRANSIENT_DETAILS) {
		const at = quotaResetAt(detail, NOW, 0, () => 0);
		assert.equal(at, after(30_000), detail);
	}
	assert.equal(quotaResetAt("the last reply stopped with error: 400 invalid request", NOW), undefined);
	assert.equal(quotaResetAt("the last reply stopped with error: usage limit", NOW), after(15 * 60_000));
});

test("transient backoff doubles per attempt, is jittered within its upper half, and is capped at fifteen minutes", () => {
	const detail = "read ECONNRESET";
	const cases: [attempt: number, random: number, expected: number][] = [
		[0, 0, 30_000],
		[0, 0.5, 45_000],
		[1, 0, 60_000],
		[2, 0.999, 239_880],
		[3, 1, 480_000],
		[4, 0, 450_000],
		[10, 1, 900_000],
	];
	for (const [attempt, random, expected] of cases)
		assert.equal(
			quotaResetAt(detail, NOW, attempt, () => random),
			after(expected),
			`${attempt} ${random}`,
		);
});

test("a parsed reset time or Retry-After takes precedence over the jittered backoff", () => {
	const random = () => 0;
	assert.equal(quotaResetAt("429 rate limit; resets in 2m", NOW, 3, random), after(3 * 60_000));
	assert.equal(quotaResetAt("429 Too Many Requests\nRetry-After: 20", NOW, 3, random), after(80_000));
	assert.equal(
		quotaResetAt("overloaded\nRetry-After: Fri, 27 Nov 2026 10:30:00 GMT", NOW, 3, random),
		"2026-11-27T10:31:00.000Z",
	);
});

const failing = (errorMessage: string) => ({
	stream: [
		{ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage } },
		{ type: "agent_settled", aborted: false },
	],
});

async function failRun(
	f: ReturnType<typeof fixture>,
	command: "launch" | "round",
	errorMessage: string,
	...extra: string[]
) {
	f.script(failing(errorMessage));
	const args = command === "launch" ? ["--model", "m"] : extra;
	assert.equal(f.run(command, "t", ...args).code, 0);
	await f.runWrapper();
	return f.events().at(-1);
}

test("four consecutive transient provider failures auto-resume without counting; the fifth counts and does not resume", async () => {
	const f = fixture();
	f.add("t");
	const message = "getaddrinfo ENOTFOUND api.example.com";
	for (let attempt = 1; attempt <= 4; attempt++) {
		const ended = await failRun(f, attempt === 1 ? "launch" : "round", message);
		assert.equal(ended.reason, "provider", `attempt ${attempt}`);
		assert.equal(typeof ended.resumeAfter, "string", `attempt ${attempt}`);
		const view = JSON.parse(f.raw("state").out).tasks[0];
		assert.equal(view.state, "FAILED(provider)", `attempt ${attempt}`);
		assert.equal(view.resumeAfter, ended.resumeAfter, `attempt ${attempt}`);
		assert.equal(view.waitsOnUser, false, `attempt ${attempt}`);
	}
	const fifth = await failRun(f, "round", message);
	assert.equal(fifth.resumeAfter, undefined);
	const view = JSON.parse(f.raw("state").out).tasks[0];
	assert.equal(view.resumeAfter, undefined);
	assert.equal(view.run, 5);
	const sixth = await failRun(f, "round", message);
	assert.equal(sixth.resumeAfter, undefined);
	assert.equal(JSON.parse(f.raw("state").out).tasks[0].waitsOnUser, true);
	assert.match(f.run("round", "t").out, /FAILED 2 runs in a row/);
});

test("a successful run resets the consecutive provider retry count", async () => {
	const f = fixture();
	f.add("t");
	const message = "429 Too Many Requests";
	for (let attempt = 1; attempt <= 4; attempt++) await failRun(f, attempt === 1 ? "launch" : "round", message);
	f.script({ stream: SETTLED, report: "DONE\nok\n" });
	assert.equal(f.run("round", "t").code, 0);
	await f.runWrapper();
	assert.equal(JSON.parse(f.raw("state").out).tasks[0].state, "REPORTED", f.run("status").out);
	const note = join(f.repo, "..", "next.md");
	writeFileSync(note, "Do the next step.\n");
	for (let attempt = 1; attempt <= 4; attempt++) {
		const ended = await failRun(f, "round", message, ...(attempt === 1 ? ["--message", note] : []));
		assert.equal(typeof ended.resumeAfter, "string", `attempt ${attempt} after success`);
	}
	assert.equal((await failRun(f, "round", message)).resumeAfter, undefined);
});

test("lifting the cap after exhausted provider retries starts the automatic retries again", async () => {
	const f = fixture();
	f.add("t");
	const message = "connect ETIMEDOUT 10.0.0.1:443";
	for (let attempt = 1; attempt <= 6; attempt++) await failRun(f, attempt === 1 ? "launch" : "round", message);
	assert.equal(JSON.parse(f.raw("state").out).tasks[0].waitsOnUser, true);
	assert.equal(f.runAsUser("lift", "t").code, 0);
	const ended = await failRun(f, "round", message);
	assert.equal(typeof ended.resumeAfter, "string");
	assert.equal(JSON.parse(f.raw("state").out).tasks[0].waitsOnUser, false);
});

test("usage limit quota cooldowns count toward the four automatic provider retries", async () => {
	const f = fixture();
	f.add("t");
	const messages = ["usage limit", "GoUsageLimitError: usage limit reached", "usage limit", "429 Too Many Requests"];
	for (const [index, message] of messages.entries()) {
		const ended = await failRun(f, index === 0 ? "launch" : "round", message);
		assert.equal(typeof ended.resumeAfter, "string", message);
	}
	const fifth = await failRun(f, "round", "usage limit");
	assert.equal(fifth.resumeAfter, undefined);
	assert.equal(JSON.parse(f.raw("state").out).tasks[0].resumeAfter, undefined);
});

const waited = (ended: { at: string; resumeAfter: string }) => Date.parse(ended.resumeAfter) - Date.parse(ended.at);

test("a crash or no_report failure between transient failures leaves the retry count unchanged", async () => {
	const between: [reason: string, script: Parameters<ReturnType<typeof fixture>["script"]>[0]][] = [
		["no_report", { stream: SETTLED, report: null }],
		["crash", { exit: 1, stream: [] }],
	];
	for (const [reason, script] of between) {
		const f = fixture();
		f.add("t");
		const message = "read ECONNRESET";
		await failRun(f, "launch", message);
		await failRun(f, "round", message);
		f.script(script);
		assert.equal(f.run("round", "t").code, 0);
		await f.runWrapper();
		assert.equal(f.events().at(-1).reason, reason);
		const third = await failRun(f, "round", message);
		assert.ok(waited(third) >= 115_000 && waited(third) <= 240_000, `${reason}: ${waited(third)}`);
		const fourth = await failRun(f, "round", message);
		assert.ok(waited(fourth) >= 235_000 && waited(fourth) <= 480_000, `${reason}: ${waited(fourth)}`);
		assert.equal((await failRun(f, "round", message)).resumeAfter, undefined, reason);
	}
});
