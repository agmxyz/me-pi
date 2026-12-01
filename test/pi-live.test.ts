import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const SCRIPT = new URL("../.agents/skills/pi-live-test/pi-live.sh", import.meta.url).pathname;

function piLive(
	t: any,
	stubs: Record<string, string>,
	args: (dir: string) => string[],
	env: Record<string, string> = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "pi-live-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const log = join(dir, "calls.log");
	for (const [name, body] of Object.entries(stubs)) {
		const path = join(dir, name);
		writeFileSync(path, `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\n${body}\n`);
		chmodSync(path, 0o755);
	}
	const res = spawnSync("bash", [SCRIPT, ...args(dir)], {
		encoding: "utf8",
		env: {
			...process.env,
			HOME: dir,
			TMPDIR: dir,
			PI_CODING_AGENT_DIR: join(dir, "agent"),
			PATH: `${dir}:${process.env.PATH}`,
			...env,
		},
	});
	const calls = (() => {
		try {
			return readFileSync(log, "utf8").trim().split("\n");
		} catch {
			return [];
		}
	})();
	return { ...res, calls };
}

test("herdr ask does not resend a prompt whose wait failed", (t) => {
	const res = piLive(
		t,
		{ herdr: `[ "$1 $2" = "agent prompt" ] && { echo "timed out waiting" >&2; exit 1; }; echo screen` },
		() => ["ask", "herdr:p1", "check"],
	);
	assert.notEqual(res.status, 0);
	assert.match(res.stderr, /timed out waiting/);
	assert.equal(res.calls.filter((c) => c.startsWith("herdr agent prompt")).length, 1, res.calls.join("\n"));
});

test("herdr ask retries a stalled prompt once", (t) => {
	const res = piLive(
		t,
		{
			herdr: `if [ "$1 $2" = "agent prompt" ]; then
  n=$(grep -c "agent prompt" "$(dirname "$0")/calls.log")
  [ "$n" -eq 1 ] && { echo '{"error":"agent_prompt_stalled"}'; exit 1; }
fi
echo screen`,
		},
		() => ["ask", "herdr:p1", "check"],
	);
	assert.equal(res.status, 0, res.stderr);
	assert.equal(res.calls.filter((c) => c.startsWith("herdr agent prompt")).length, 2, res.calls.join("\n"));
	assert.match(res.stdout, /screen/);
});

test("a start that never settles kills its tmux session", (t) => {
	const res = piLive(
		t,
		{ tmux: `[ "$1" = capture-pane ] && echo "ctrl+c/ctrl+d $RANDOM$RANDOM"; exit 0` },
		(dir) => ["start", dir],
		{ PI_LIVE_TIMEOUT: "2" },
	);
	assert.notEqual(res.status, 0);
	assert.equal(res.stdout, "");
	assert.ok(
		res.calls.some((c) => /^tmux kill-session -t pi-live-\d+$/.test(c)),
		res.calls.join("\n"),
	);
});

test("a start that settles prints its target and keeps the session", (t) => {
	const res = piLive(
		t,
		{ tmux: `[ "$1" = capture-pane ] && echo "ctrl+c/ctrl+d ready"; exit 0` },
		(dir) => ["start", dir],
		{
			PI_LIVE_SETTLE: "2",
		},
	);
	assert.equal(res.status, 0, res.stderr);
	assert.match(res.stdout, /^tmux:pi-live-\d+\n$/);
	assert.ok(!res.calls.some((c) => c.startsWith("tmux kill-session")), res.calls.join("\n"));
});

test("PI_LIVE_TMUX_SOCKET routes every tmux call to that server, and start runs the given command", (t) => {
	const res = piLive(
		t,
		{ tmux: `[ "$3" = capture-pane ] && echo "ctrl+c/ctrl+d ready"; exit 0` },
		(dir) => ["start", dir, "--", "env", "-i", "HOME=/tmp/a b", "pi", "--session-dir", "/tmp/s"],
		{ PI_LIVE_SETTLE: "2", PI_LIVE_TMUX_SOCKET: "/tmp/eval.sock" },
	);
	assert.equal(res.status, 0, res.stderr);
	assert.ok(res.calls.length > 1);
	assert.ok(
		res.calls.every((c) => c.startsWith("tmux -S /tmp/eval.sock ")),
		res.calls.join("\n"),
	);
	const start = res.calls.find((c) => c.includes(" new-session "));
	assert.match(start ?? "", /env -i HOME=\/tmp\/a\\ b pi --session-dir \/tmp\/s $/);
});

test("start refuses -- without a command", (t) => {
	const res = piLive(t, { tmux: "exit 0" }, (dir) => ["start", dir, "--"]);
	assert.equal(res.status, 2);
	assert.deepEqual(res.calls, []);
});

function editorStub(entersToSubmit: number, read = '[ "$1" = capture-pane ]', enter = "send-keys -t s1 Enter") {
	return `if ${read}; then
  enters=$(grep -c "${enter}" "$(dirname "$0")/calls.log")
  echo "────────"; echo " /reload"; echo "────────"
  if [ "$enters" -lt ${entersToSubmit} ]; then echo "────────"; echo " /reload  "; else echo "────────"; echo " "; fi
  echo "────────"
  [ "$enters" -lt ${entersToSubmit} ] && echo "  /reload   Reload extensions"
fi
exit 0`;
}

function enters(calls: string[], enter = "tmux send-keys -t s1 Enter") {
	return calls.filter((c) => c === enter).length;
}

test("cmd sends one Enter when the first submits the command", (t) => {
	const res = piLive(t, { tmux: editorStub(1) }, () => ["cmd", "tmux:s1", "/reload"], { PI_LIVE_SETTLE: "2" });
	assert.equal(res.status, 0, res.stderr);
	assert.equal(enters(res.calls), 1, res.calls.join("\n"));
});

test("cmd sends a second Enter when autocomplete took the first", (t) => {
	const res = piLive(t, { tmux: editorStub(2) }, () => ["cmd", "tmux:s1", "/reload"], { PI_LIVE_SETTLE: "2" });
	assert.equal(res.status, 0, res.stderr);
	assert.equal(enters(res.calls), 2, res.calls.join("\n"));
});

test("cmd fails when the command is still in the editor after a second Enter", (t) => {
	const res = piLive(t, { tmux: editorStub(3) }, () => ["cmd", "tmux:s1", "/reload"], { PI_LIVE_SETTLE: "2" });
	assert.equal(res.status, 1);
	assert.match(res.stderr, /\/reload is still in the editor/);
	assert.equal(enters(res.calls), 2, res.calls.join("\n"));
});

test("herdr cmd sends a second Enter when autocomplete took the first", (t) => {
	const res = piLive(
		t,
		{ herdr: editorStub(2, '[ "$1 $2" = "agent read" ]', "pane send-keys p1 Enter") },
		() => ["cmd", "herdr:p1", "/reload"],
		{ PI_LIVE_SETTLE: "2" },
	);
	assert.equal(res.status, 0, res.stderr);
	assert.equal(enters(res.calls, "herdr pane send-keys p1 Enter"), 2, res.calls.join("\n"));
});

test("cmd fails when it cannot read the screen", (t) => {
	const res = piLive(t, { tmux: '[ "$1" = capture-pane ] && exit 1; exit 0' }, () => ["cmd", "tmux:s1", "/reload"]);
	assert.equal(res.status, 1);
	assert.equal(res.calls.filter((c) => c.startsWith("tmux capture-pane")).length, 1, res.calls.join("\n"));
});
