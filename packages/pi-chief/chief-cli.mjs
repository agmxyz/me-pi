#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

const sources = new Set(
	[
		"approvals.ts",
		"chief.ts",
		"contract.ts",
		"delivery.ts",
		"forge.ts",
		"git.ts",
		"guard-protocol.ts",
		"process.ts",
		"runner.ts",
		"status.ts",
		"store.ts",
		"types.ts",
	].map((file) => new URL(file, import.meta.url).href),
);
const loader = registerHooks({
	load(url, context, nextLoad) {
		if (!sources.has(url)) return nextLoad(url, context);
		return {
			format: "module",
			shortCircuit: true,
			source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8")),
		};
	},
});
const { cli } = await import("./chief.ts");
loader.deregister();
await cli();
