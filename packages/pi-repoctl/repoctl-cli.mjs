#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

const root = new URL(".", import.meta.url).href;
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...args) => {
	const options = args.find((arg) => typeof arg === "object" && arg !== null);
	const name = warning instanceof Error ? warning.name : typeof args[0] === "string" ? args[0] : options?.name;
	const message = warning instanceof Error ? warning.message : String(warning);
	if (
		name === "ExperimentalWarning" &&
		(message.includes("stripTypeScriptTypes") || message.includes("SQLite is an experimental feature"))
	)
		return;
	emitWarning.call(process, warning, ...args);
};
const loader = registerHooks({
	load(url, context, nextLoad) {
		if (!url.startsWith(root) || !url.endsWith(".ts") || url.slice(root.length).includes("node_modules/"))
			return nextLoad(url, context);
		return {
			format: "module",
			shortCircuit: true,
			source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8")),
		};
	},
});
const { cli } = await import("./cli.ts");
loader.deregister();
await cli();
