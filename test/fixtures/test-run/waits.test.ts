import { writeFileSync } from "node:fs";
import { test } from "node:test";

test("waits a minute after recording its pid", async () => {
	writeFileSync(process.env.TEST_RUN_PID_FILE as string, String(process.pid));
	await new Promise((resolve) => setTimeout(resolve, 60_000));
});
