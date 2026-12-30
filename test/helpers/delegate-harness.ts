import { TEST_HOME } from "./test-home.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const {
	default: registerExtension,
	LIMITS,
	PROMPT_GUIDELINES,
	PROMPT_SNIPPET,
	resetDelegateState,
} = await import("../../packages/pi-workers/extensions/delegate.ts");

const { killLiveGroups } = await import("../../packages/pi-workers/extensions/delegate-process.ts");

const { classifyProviderError } = await import("../../packages/pi-workers/extensions/delegate-attempt.ts");

const {
	ROLES,
	workerContract,
	LOCAL_TOOLS,
	WEB_TOOLS,
} = await import("../../packages/pi-workers/extensions/delegate-worker.ts");

const {
	secretPathIn,
	writeBlockedIn,
} = await import("../../packages/pi-workers/extensions/delegate-fence.ts");

const {
	loadModelSet,
	resolveRun,
} = await import("../../packages/pi-workers/extensions/delegate-config.ts");

const { default: registerGuard } = await import("../../extensions/guard.ts");

const { TOOL_PROVENANCE_DETAIL_KEY } = await import("../../packages/pi-workers/extensions/delegate-provenance.ts");

const { progressLines } = await import("../../packages/pi-workers/extensions/delegate-render.ts");

const { registerDelegateCommand } = await import("../../packages/pi-workers/extensions/delegate-command.ts");

const DEFAULT_LIMITS = { ...LIMITS };

after(() => {
	const failures = killLiveGroups();
	if (failures.length) throw new Error(failures.join("\n"));
});
const HAIKU = "anthropic/claude-haiku-5-5";

const SONNET = "anthropic/claude-sonnet-5-5";

const OPUS = "anthropic/claude-opus-5-5";

const LUNA = "openai-codex/gpt-6-luna";

const COPILOT = "github-copilot/claude-sonnet-5-5";

const pool = (models: string[], thinking: string) => ({
	models: models.map((model) => ({ model, thinking })),
	thinking,
});
const modelSet = (models: string[], workerFirst = models.at(-1)) => ({
	version: 3,
	scout: pool(models, "low"),
	worker: pool([workerFirst, ...models.filter((m) => m !== workerFirst)], "max"),
});

const POOL_SET = {
	version: 3,
	scout: {
		models: [
			{ model: LUNA, thinking: "off" },
			{ model: HAIKU, thinking: "off" },
		],
		thinking: "low",
	},
	worker: {
		models: [
			{ model: LUNA, thinking: "max" },
			{ model: OPUS, thinking: "max" },
		],
		thinking: "max",
	},
};

const ONE_OFF = "google/gemini-test";

const UNAUTHENTICATED = "unauthed/model";

const REGISTRY_MODELS = [HAIKU, SONNET, OPUS, LUNA, ONE_OFF, COPILOT];

function registryFixture({
	catalog = REGISTRY_MODELS,
	available = catalog,
	authenticated,
	oauthProviders = [],
	registeredProviders = [],
} = {}) {
	const model = (id) => {
		const slash = id.indexOf("/");
		return slash > 0
			? {
					provider: id.slice(0, slash),
					id: id.slice(slash + 1),
					name: id.slice(slash + 1),
					api: ["anthropic", "github-copilot"].includes(id.slice(0, slash))
						? "anthropic-messages"
						: "openai-responses",
					baseUrl: `https://${id.slice(0, slash)}.example/v1`,
				}
			: undefined;
	};
	const models = catalog.map(model).filter(Boolean);
	const availableModels = available.map(model).filter(Boolean);
	const authProviders = new Set(authenticated ?? availableModels.map((m) => m.provider));
	return {
		getAll: () => models,
		getAvailable: () => availableModels,
		hasConfiguredAuth: (candidate) => authProviders.has(candidate.provider),
		isUsingOAuth: (candidate) => oauthProviders.includes(candidate.provider),
		getRegisteredProviderIds: () => registeredProviders,
	};
}

const FAKE_BIN = join(TEST_HOME, "fake-pi.mjs");
const FAKE_PI = new URL("../fixtures/fake-pi.ts", import.meta.url).href;
writeFileSync(FAKE_BIN, `#!/usr/bin/env node\nimport ${JSON.stringify(FAKE_PI)};\n`, { mode: 0o755 });
process.env.PI_BIN = FAKE_BIN;

const CTX = {
	cwd: REPO_ROOT,
	model: { provider: "anthropic", id: "claude-session" },
	thinkingLevel: "high",
	modelRegistry: registryFixture(),
};

const text = (res) => res.content.map((c) => c.text).join("\n");

function applyEnv(vars) {
	for (const [k, v] of Object.entries(vars)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
}

const setupEnvironments = new WeakMap();

function setup(t, { env = {}, config, limits = {}, keepHistory = false, withGuard = false } = {}) {
	const vars = {
		PI_BIN: FAKE_BIN,
		ME_PI_RUN: undefined,
		ME_PI_OUTPUT_DIR: undefined,
		ME_PI_BUDGET: undefined,
		ME_PI_SKILLS: undefined,
		ME_PI_DELEGATE_JOB_ID: undefined,
		ME_PI_DELEGATE_ATTEMPT: undefined,
		ME_PI_STATUS_LOG: undefined,
		ME_PI_SPEND_BUDGET_USD: undefined,
		TMPDIR: TEST_HOME,
		...env,
	};
	if (config !== undefined) {
		const path = join(mkdtempSync(join(TEST_HOME, "cfg-")), "delegate.json");
		writeFileSync(path, typeof config === "string" ? config : JSON.stringify(config));
		vars.ME_PI_DELEGATE_CONFIG = path;
	} else vars.ME_PI_DELEGATE_CONFIG = join(TEST_HOME, "missing.json");
	let environment = setupEnvironments.get(t);
	if (!environment) {
		environment = { saved: {}, sessions: [] };
		setupEnvironments.set(t, environment);
		const { saved, sessions } = environment;
		t.after(async () => {
			try {
				await Promise.all(sessions.map((session) => session.session_shutdown?.()));
			} finally {
				applyEnv(saved);
				Object.assign(LIMITS, DEFAULT_LIMITS);
				setupEnvironments.delete(t);
			}
		});
	}
	const { saved, sessions } = environment;
	for (const k of Object.keys(vars)) {
		if (!Object.hasOwn(saved, k)) saved[k] = process.env[k];
	}
	applyEnv(vars);
	Object.assign(LIMITS, { infraRetryDelaysMs: [] }, limits);
	const tools = {};
	const handlers = {};
	sessions.push(handlers);
	const registeredHandlers = new Map();
	const eventHandlers = new Map();
	const events = {
		on: (name, handler) => {
			const listeners = eventHandlers.get(name) ?? [];
			listeners.push(handler);
			eventHandlers.set(name, listeners);
		},
		emit: (name, value) => {
			for (const handler of eventHandlers.get(name) ?? []) handler(value);
		},
	};
	const commands = {};
	const messages = [];
	const messageRenderers = {};
	const pi = {
		registerMessageRenderer: (type, renderer) => {
			messageRenderers[type] = renderer;
		},
		events,
		sendMessage: (message, options) => messages.push({ message, options }),
		registerTool: (d) => {
			tools[d.name] = d;
		},
		registerCommand: (name, options) => {
			commands[name] = options;
		},
		getAllTools: () => Object.values(tools).map((d) => ({ name: d.name })),
		on: (event, h) => {
			const listeners = registeredHandlers.get(event) ?? [];
			listeners.push(h);
			registeredHandlers.set(event, listeners);
			handlers[event] = async (...args) => {
				let result: any;
				for (const listener of listeners) {
					const next = await listener(...args);
					if (next !== undefined) result = next;
					if (event === "tool_call" && next?.block) break;
				}
				return result;
			};
		},
	};
	if (!keepHistory) resetDelegateState();
	registerExtension(pi);
	if (withGuard) registerGuard(pi);
	return { tool: tools.delegate, handlers, commands, pi, events, messages, messageRenderers };
}

const run = (tool, params, signal, onUpdate, ctx = CTX) => tool.execute("call", params, signal, onUpdate, ctx);

const isAlive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function waitFor(check, what, ms = 10000) {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 50));
	}
}

const waitDead = (pid) => waitFor(() => !isAlive(pid), `pid ${pid} to die`, 5000).then(() => true);

const scratch = (name) => join(mkdtempSync(join(TEST_HOME, `${name}-`)), name);

function commandCtx({ available = [HAIKU, SONNET, OPUS], catalog = available } = {}) {
	const notes = [];
	const ctx = {
		hasUI: true,
		modelRegistry: registryFixture({ catalog, available }),
		ui: { notify: (message, type) => notes.push([message, type]) },
	};
	return { ctx, notes };
}

function statusFor(active) {
	const commands = {};
	registerDelegateCommand(
		{
			registerCommand: (name, options) => {
				commands[name] = options;
			},
			getAllTools: () => [],
		},
		{
			configPath: () => "/delegate.json",
			loadModelSet: () => POOL_SET,
			history: [],
			active,
			cancel: (id) => `cancel ${id}`,
		},
	);
	return async () => {
		const { ctx, notes } = commandCtx();
		await commands.delegate.handler("status", ctx);
		return notes[0][0];
	};
}

const POLICY = [
	"## Output",
	"- lead with the result",
	"## Recovery (not workers)",
	"- coordinator ledger",
	"",
	"## Approval (coordinator only)",
	"- protected actions",
	"## Secrets",
	"- never read keys",
].join("\n");

const bgCtx = () => {
	const statuses = [];
	return { ctx: { ...CTX, ui: { setStatus: (key, value) => statuses.push([key, value]) } }, statuses };
};

function tuiCtx() {
	const updates = [];
	const requests = [];
	const snapshots = [];
	let component: any;
	const tui = {
		requestRender: () => {
			requests.push(Date.now());
			snapshots.push(component?.render(240) ?? []);
		},
	};
	const ui = {
		setStatus: () => {},
		setWidget: (key, content) => {
			updates.push([key, content]);
			component =
				content === undefined
					? undefined
					: typeof content === "function"
						? content(tui, { fg: (_color, value) => value })
						: { render: () => content };
		},
	};
	return {
		ctx: { ...CTX, mode: "tui", ui },
		updates,
		requests,
		snapshots,
		widget: (width = 240) => component?.render(width) ?? [],
	};
}

const RETRY_DELAY_MS = 61_000;

function retryWait(t) {
	const original = globalThis.setTimeout;
	const waiting = Promise.withResolvers<void>();
	let end: (() => void) | undefined;
	t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
		const timer = original(callback, ms, ...args);
		if (ms === RETRY_DELAY_MS) {
			end = () => {
				clearTimeout(timer);
				callback(...args);
			};
			waiting.resolve();
		}
		return timer;
	});
	return { started: waiting.promise, end: () => end!() };
}

function trackIntervals(t) {
	const originalSetInterval = globalThis.setInterval;
	const originalClearInterval = globalThis.clearInterval;
	const active = new Map();
	active.started = [];
	active.cleared = [];
	let nextId = 0;
	globalThis.setInterval = (callback, delay) => {
		const handle = { id: ++nextId, callback, delay, unref() {} };
		active.set(handle, delay);
		active.started.push(handle);
		return handle;
	};
	globalThis.clearInterval = (handle) => {
		if (active.delete(handle)) active.cleared.push(handle);
	};
	t.after(() => {
		globalThis.setInterval = originalSetInterval;
		globalThis.clearInterval = originalClearInterval;
	});
	return active;
}

export { TEST_HOME, REPO_ROOT, registerExtension, classifyProviderError, LIMITS, LOCAL_TOOLS, WEB_TOOLS, PROMPT_GUIDELINES, PROMPT_SNIPPET, ROLES, workerContract, loadModelSet, resolveRun, secretPathIn, writeBlockedIn, registerGuard, TOOL_PROVENANCE_DETAIL_KEY, progressLines, registerDelegateCommand, DEFAULT_LIMITS, HAIKU, SONNET, OPUS, LUNA, COPILOT, POOL_SET, pool, modelSet, ONE_OFF, UNAUTHENTICATED, REGISTRY_MODELS, registryFixture, FAKE_BIN, CTX, text, applyEnv, setupEnvironments, setup, run, isAlive, waitFor, waitDead, scratch, commandCtx, statusFor, POLICY, bgCtx, tuiCtx, RETRY_DELAY_MS, retryWait, trackIntervals };
