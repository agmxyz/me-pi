import { test } from "node:test";

test("awaits a promise that never settles", async () => {
	await new Promise(() => setInterval(() => {}, 1000));
});
