import { test } from "node:test";

test("its process is killed by a signal", () => {
	process.kill(process.pid, "SIGKILL");
});
