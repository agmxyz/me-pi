#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

const root = new URL(".", import.meta.url).href;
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
const { cli } = await import("./chief.ts");
loader.deregister();
await cli();
