import assert from "node:assert/strict";
import fs, { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { commit, replay } from "../packages/pi-repoctl/store.ts";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "repoctl-fsync-")));
process.env.HOME = ROOT;
process.env.TMPDIR = ROOT;
process.env.PI_CODING_AGENT_DIR = join(ROOT, "agent");
test.after(() => rmSync(ROOT, { recursive: true, force: true }));

const runner = { now: () => new Date("2026-11-27T10:00:00.000Z") };
const noCheckout = () => undefined;

function stateDir(name: string) {
	return join(ROOT, name, "state");
}

function addTask(dir: string, task: string) {
	return commit(dir, runner, undefined, () => ({ type: "task-added", task, landing: "none" }), noCheckout);
}

function traceEventLog(t: TestContext, path: string) {
	const calls: string[] = [];
	const fds = new Set<number>();
	const open = fs.openSync;
	const write = fs.writeFileSync;
	const fsync = fs.fsyncSync;
	const close = fs.closeSync;
	fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
		const fd = (open as (...args: unknown[]) => number)(file, ...rest);
		if (file === path && rest[0] !== "r" && rest[0] !== "r+") {
			fds.add(fd);
			calls.push(`open ${String(rest[0])} ${Number(rest[1]).toString(8)}`);
		}
		return fd;
	}) as typeof open;
	fs.writeFileSync = ((file: unknown, data: unknown, ...rest: unknown[]) => {
		if (typeof file === "number" && fds.has(file)) calls.push(`write ${JSON.parse(String(data)).task}`);
		if (file === path) calls.push("write by path");
		return (write as (...args: unknown[]) => void)(file, data, ...rest);
	}) as typeof write;
	fs.fsyncSync = ((fd: number) => {
		if (fds.has(fd)) calls.push("fsync");
		return fsync(fd);
	}) as typeof fsync;
	fs.closeSync = ((fd: number) => {
		if (fds.delete(fd)) calls.push("close");
		return close(fd);
	}) as typeof close;
	syncBuiltinESMExports();
	t.after(() => {
		Object.assign(fs, { openSync: open, writeFileSync: write, fsyncSync: fsync, closeSync: close });
		syncBuiltinESMExports();
	});
	return calls;
}

test("commit opens, writes, fsyncs and closes events.jsonl for every append, creating it 0o600", (t) => {
	const dir = stateDir("append");
	const path = join(dir, "events.jsonl");
	const calls = traceEventLog(t, path);
	addTask(dir, "a");
	addTask(dir, "b");
	assert.deepEqual(calls, ["open a 600", "write a", "fsync", "close", "open a 600", "write b", "fsync", "close"]);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.deepEqual([...replay(dir).tasks.keys()], ["a", "b"]);
});

test("commit mends a torn tail before its fsynced append, and replay keeps every committed event", (t) => {
	const dir = stateDir("torn");
	const path = join(dir, "events.jsonl");
	addTask(dir, "a");
	const committed = readFileSync(path, "utf8");
	appendFileSync(path, '{"at":"2026-11-27T10:00:01.000Z","type":"task-added","ta');
	const calls = traceEventLog(t, path);
	const tasks = addTask(dir, "b");
	assert.deepEqual(calls, ["open a 600", "write b", "fsync", "close"]);
	assert.deepEqual([...tasks.keys()], ["a", "b"]);
	const text = readFileSync(path, "utf8");
	assert.ok(text.startsWith(committed));
	assert.equal(text.split("\n").length, 3);
	assert.ok(text.endsWith("\n"));
	assert.deepEqual([...replay(dir).tasks.keys()], ["a", "b"]);
	assert.equal(statSync(path).mode & 0o777, 0o600);
});
