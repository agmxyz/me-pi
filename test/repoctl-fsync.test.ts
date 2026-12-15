import assert from "node:assert/strict";
import fs, { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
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
	const cycles: string[][] = [];
	let cycle: string[] | undefined;
	const fds = new Set<number>();
	const open = fs.openSync;
	const writeFile = fs.writeFileSync;
	const writeSync = fs.writeSync;
	const fsync = fs.fsyncSync;
	const close = fs.closeSync;
	fs.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
		const fd = (open as (...args: unknown[]) => number)(file, ...rest);
		if (file === path && rest[0] !== "r" && rest[0] !== "r+") {
			fds.add(fd);
			cycle = ["open"];
			cycles.push(cycle);
		}
		return fd;
	}) as typeof open;
	const recordWrite = (file: unknown) => {
		if (typeof file === "number" && fds.has(file)) cycle?.push("write");
		if (file === path) cycle?.push("write-by-path");
	};
	fs.writeFileSync = ((file: unknown, data: unknown, ...rest: unknown[]) => {
		recordWrite(file);
		return (writeFile as (...args: unknown[]) => void)(file, data, ...rest);
	}) as typeof writeFile;
	fs.writeSync = ((fd: number, ...rest: unknown[]) => {
		recordWrite(fd);
		return (writeSync as (...args: unknown[]) => number)(fd, ...rest);
	}) as typeof writeSync;
	fs.fsyncSync = ((fd: number) => {
		if (fds.has(fd)) cycle?.push("fsync");
		return fsync(fd);
	}) as typeof fsync;
	fs.closeSync = ((fd: number) => {
		if (fds.delete(fd)) cycle?.push("close");
		return close(fd);
	}) as typeof close;
	syncBuiltinESMExports();
	t.after(() => {
		Object.assign(fs, {
			openSync: open,
			writeFileSync: writeFile,
			writeSync,
			fsyncSync: fsync,
			closeSync: close,
		});
		syncBuiltinESMExports();
	});
	return cycles;
}

test("commit opens, writes, fsyncs and closes events.jsonl for every append, creating it 0o600", (t) => {
	const dir = stateDir("append");
	const path = join(dir, "events.jsonl");
	const cycles = traceEventLog(t, path);
	addTask(dir, "a");
	addTask(dir, "b");
	assert.equal(cycles.length, 2, "one open/write/fsync/close cycle per append");
	for (const cycle of cycles) assert.deepEqual(cycle, ["open", "write", "fsync", "close"]);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.deepEqual([...replay(dir).tasks.keys()], ["a", "b"]);
});
