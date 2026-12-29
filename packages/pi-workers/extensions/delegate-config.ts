import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const HOME = homedir();

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface ModelEntry {
	model: string;
	thinking: string;
}

export interface ModelPool {
	models: ModelEntry[];
	thinking?: string;
}

export interface WorkerProfile {
	thinking?: string;
	timeoutSecs?: number;
	costCapUsd?: number | false;
	toolCalls?: number | false;
	web?: boolean;
	output?: boolean;
	mcp?: boolean | string[];
	prompt?: string;
	answer?: string;
	skills?: string[];
}

export interface ModelSet {
	version: 3;
	scout: ModelPool;
	worker: ModelPool;
	readOnlySkills?: string[];
	costCapUsd?: number | false;
	profiles?: Record<string, WorkerProfile>;
}

const MAX_TIMEOUT_SECS = Math.floor((2 ** 31 - 1) / 1000);

const defaultModelSet = (): ModelSet => ({
	version: 3,
	scout: { models: [] },
	worker: { models: [] },
});

export function configPath(): string {
	return process.env.ME_PI_DELEGATE_CONFIG || join(HOME, ".pi", "agent", "delegate.json");
}

export function loadModelSet(path = configPath()): ModelSet {
	if (!existsSync(path)) return defaultModelSet();
	const where = `delegate config ${path}`;
	let raw: any;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (err: any) {
		throw new Error(`${where}: ${err?.message ?? err}`);
	}
	return validModelSet(raw, where);
}

function modelEntries(value: unknown, where: string): ModelEntry[] {
	if (!Array.isArray(value)) throw new Error(`${where} must be an array of { model, thinking } entries`);
	const seen = new Set<string>();
	return value.map((entry, i) => {
		const itemWhere = `${where}[${i}]`;
		if (!entry || typeof entry !== "object" || Array.isArray(entry))
			throw new Error(`${itemWhere}: expected an object`);
		const unknown = Object.keys(entry).filter((k) => k !== "model" && k !== "thinking");
		if (unknown.length)
			throw new Error(`${itemWhere}: unknown key(s) ${unknown.join(", ")} (allowed: model, thinking)`);
		if (typeof entry.model !== "string" || !entry.model.trim())
			throw new Error(`${itemWhere}.model must be a non-empty model id`);
		if (seen.has(entry.model)) throw new Error(`${where} lists model ${JSON.stringify(entry.model)} twice`);
		seen.add(entry.model);
		if (!THINKING_LEVELS.includes(entry.thinking))
			throw new Error(`${itemWhere}.thinking must be one of ${THINKING_LEVELS.join(", ")}`);
		return { model: entry.model, thinking: entry.thinking };
	});
}

function poolThinking(value: unknown, where: string): string {
	if (typeof value !== "string" || !THINKING_LEVELS.includes(value))
		throw new Error(`${where} must be one of ${THINKING_LEVELS.join(", ")}`);
	return value as string;
}

function validV3Pool(raw: any, where: string): ModelPool {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${where}: expected an object`);
	const unknown = Object.keys(raw).filter((k) => k !== "models" && k !== "thinking");
	if (unknown.length) throw new Error(`${where}: unknown key(s) ${unknown.join(", ")} (allowed: models, thinking)`);
	const models = modelEntries(raw.models, `${where}.models`);
	if (raw.thinking === undefined) return { models };
	return { models, thinking: poolThinking(raw.thinking, `${where}.thinking`) };
}

function validModelSet(raw: any, where: string): ModelSet {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${where}: expected a JSON object`);
	if (raw.version !== 3)
		throw new Error(
			`${where}: unsupported format (version ${JSON.stringify(raw.version ?? null)}); expected "version": 3 with { model, thinking } pool entries. Rewrite it as shown in docs/delegate.md ("Configure model pools").`,
		);
	if (raw.review !== undefined)
		throw new Error(
			`${where}: review pool was removed: move its entries not already listed into worker.models (later entries keep their thinking when a run names that model) and pass runs[].model for a second-opinion review; see docs/delegate.md`,
		);
	if (raw.implementSkills !== undefined)
		throw new Error(
			`${where}: implementSkills was removed with the implement role in 0.3.0: delete the key; coordinators write their own changes; see docs/delegate.md#migrating-from-implement`,
		);
	const allowed = ["version", "scout", "worker", "readOnlySkills", "costCapUsd", "profiles"];
	const unknown = Object.keys(raw).filter((k) => !allowed.includes(k));
	if (unknown.length)
		throw new Error(`${where}: unknown key(s) ${unknown.join(", ")} (allowed: ${allowed.join(", ")})`);
	return {
		version: 3,
		scout: validV3Pool(raw.scout, `${where}.scout`),
		worker: validV3Pool(raw.worker, `${where}.worker`),
		...(raw.readOnlySkills !== undefined
			? { readOnlySkills: skillNames(raw.readOnlySkills, `${where}.readOnlySkills`) }
			: {}),
		...(raw.costCapUsd !== undefined ? { costCapUsd: costCap(raw.costCapUsd, `${where}.costCapUsd`) } : {}),
		...(raw.profiles !== undefined ? { profiles: workerProfiles(raw.profiles, `${where}.profiles`) } : {}),
	};
}

const PROFILE_KEYS = [
	"thinking",
	"timeoutSecs",
	"costCapUsd",
	"toolCalls",
	"web",
	"output",
	"mcp",
	"prompt",
	"answer",
	"skills",
];

function workerProfiles(value: unknown, where: string): Record<string, WorkerProfile> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${where}: expected an object`);
	return Object.fromEntries(
		Object.entries(value).map(([name, profile]) => {
			const profileWhere = `${where}.${name}`;
			if (!/^[a-z][a-z0-9-]*$/.test(name) || name === "implement")
				throw new Error(`${profileWhere}: profile names must match /^[a-z][a-z0-9-]*$/ and cannot be "implement"`);
			return [name, workerProfile(profile, profileWhere)];
		}),
	);
}

function workerProfile(raw: unknown, where: string): WorkerProfile {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${where}: expected an object`);
	const profile = raw as Record<string, unknown>;
	const unknown = Object.keys(profile).filter((key) => !PROFILE_KEYS.includes(key));
	if (unknown.length)
		throw new Error(`${where}: unknown key(s) ${unknown.join(", ")} (allowed: ${PROFILE_KEYS.join(", ")})`);
	const result: WorkerProfile = {};
	if (profile.thinking !== undefined) {
		if (typeof profile.thinking !== "string" || !THINKING_LEVELS.includes(profile.thinking))
			throw new Error(`${where}.thinking must be one of ${THINKING_LEVELS.join(", ")}`);
		result.thinking = profile.thinking;
	}
	if (profile.timeoutSecs !== undefined) result.timeoutSecs = timeoutSecs(profile.timeoutSecs, `${where}.timeoutSecs`);
	if (profile.costCapUsd !== undefined) result.costCapUsd = costCap(profile.costCapUsd, `${where}.costCapUsd`);
	if (profile.toolCalls !== undefined) {
		if (
			profile.toolCalls !== false &&
			(typeof profile.toolCalls !== "number" || !Number.isInteger(profile.toolCalls) || profile.toolCalls <= 0)
		)
			throw new Error(`${where}.toolCalls must be a positive integer, or false for no tool-call cap`);
		result.toolCalls = profile.toolCalls;
	}
	for (const key of ["web", "output"] as const) {
		if (profile[key] === undefined) continue;
		if (typeof profile[key] !== "boolean") throw new Error(`${where}.${key} must be true or false`);
		result[key] = profile[key];
	}
	if (profile.mcp !== undefined) result.mcp = mcpTools(profile.mcp, `${where}.mcp`);
	for (const [key, max] of [
		["prompt", 2000],
		["answer", 400],
	] as const) {
		if (profile[key] === undefined) continue;
		const value = profile[key];
		if (typeof value !== "string" || !value.trim() || value.length > max)
			throw new Error(`${where}.${key} must be a non-empty string of at most ${max} characters`);
		result[key] = value.trim();
	}
	if (profile.skills !== undefined) result.skills = skillNames(profile.skills, `${where}.skills`);
	return result;
}

function timeoutSecs(value: unknown, where: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
		throw new Error(`${where} must be a positive finite number`);
	if (value > MAX_TIMEOUT_SECS) throw new Error(`${where} must be at most ${MAX_TIMEOUT_SECS}`);
	return value;
}

function mcpTools(value: unknown, where: string): boolean | string[] {
	if (typeof value === "boolean") return value;
	if (
		!Array.isArray(value) ||
		value.some((name) => typeof name !== "string" || !/^mcp__[A-Za-z0-9_]+__[A-Za-z0-9_-]+$/.test(name))
	)
		throw new Error(
			`${where} must be a boolean or an array of literal mcp__server__tool names using only letters, digits, underscores, or hyphens`,
		);
	return value;
}

function costCap(value: unknown, where: string): number | false {
	if (value === false || (typeof value === "number" && Number.isFinite(value) && value > 0)) return value;
	throw new Error(`${where} must be a positive number of USD, or false to turn the cost cap off`);
}

function skillNames(value: unknown, where: string): string[] {
	if (!Array.isArray(value) || value.some((s) => typeof s !== "string" || !s.trim()))
		throw new Error(`${where} must be an array of skill names`);
	if (new Set(value).size !== value.length) throw new Error(`${where} lists a skill twice`);
	return value;
}

export interface RunSpec {
	model?: string;
	thinking?: string;
}

export interface ResolvedRun {
	model?: string;
	thinking: string;
}

export function resolveRun(
	role: string,
	run: RunSpec,
	set: ModelSet,
	sessionModel?: string,
	sessionThinking?: string,
	registry?: unknown,
): ResolvedRun {
	const canonical = (model?: string) => (model && model !== sessionModel ? canonicalModel(model, registry) : model);
	const selectedModel = canonical(run.model);
	const poolName = role === "scout" ? "scout" : "worker";
	const pool = set[poolName];
	const unlisted = () => {
		const thinking = run.thinking ?? pool.thinking ?? sessionThinking;
		if (!thinking)
			throw new Error(
				`the main session's thinking level is unknown; set ${poolName}.thinking in ${configPath()} or pass runs[].thinking`,
			);
		return thinking;
	};
	const selected = run.model
		? {
				model: selectedModel,
				thinking:
					pool.models.find((entry) => entry.model === run.model)?.thinking ??
					pool.models.find((entry) => {
						const resolved = isModelRefRegistry(registry) ? resolveModelRef(entry.model, registry) : undefined;
						return (
							entry.model === selectedModel ||
							(resolved?.status === "resolved" && resolved.model === selectedModel)
						);
					})?.thinking ??
					unlisted(),
			}
		: (pool.models[0] ?? { model: sessionModel, thinking: unlisted() });
	const requested = run.thinking ?? selected.thinking;
	return { model: canonical(selected.model), thinking: requested };
}

export interface ResolveRunsOptions {
	sessionModel?: string;
	sessionThinking?: string;
	registry?: unknown;
}

export function resolveRuns(role: string, specs: RunSpec[], set: ModelSet, options: ResolveRunsOptions = {}) {
	const { sessionModel, sessionThinking, registry } = options;
	return specs.map((spec): ResolvedRun => resolveRun(role, spec, set, sessionModel, sessionThinking, registry));
}

export function configuredModels(set: ModelSet): string[] {
	return [...new Set([...set.scout.models, ...set.worker.models].map((entry) => entry.model))];
}

interface CatalogModel {
	provider: string;
	id: string;
}

export interface ModelRefRegistry {
	getAll(): readonly CatalogModel[];
	getAvailable(): readonly CatalogModel[];
	hasConfiguredAuth?(model: CatalogModel): boolean;
}

export type ModelRefResolution =
	| { status: "resolved"; model: string; provider: string; id: string; usable: boolean; authed: boolean }
	| { status: "ambiguous"; candidates: string[] }
	| { status: "unknown" };

export const isModelRefRegistry = (value: unknown): value is ModelRefRegistry =>
	!!value &&
	typeof (value as ModelRefRegistry).getAll === "function" &&
	typeof (value as ModelRefRegistry).getAvailable === "function";

export function resolveModelRef(ref: string, registry: ModelRefRegistry): ModelRefResolution {
	const text = ref.trim();
	const all = registry.getAll();
	const available = registry.getAvailable();
	if (!Array.isArray(all) || !Array.isArray(available))
		throw new Error("Pi's model registry returned an invalid model list");
	const authed = (m: CatalogModel) =>
		typeof registry.hasConfiguredAuth === "function"
			? registry.hasConfiguredAuth(m) === true
			: available.some((a) => a.provider === m.provider);
	const lower = text.toLowerCase();
	const raw = all.filter((m) => m.id.toLowerCase() === lower);
	let split: { provider: string; rest: string } | undefined;
	for (const { provider } of all) {
		const prefix = provider.trim().toLowerCase();
		if (!prefix || (split && split.provider.length >= provider.length)) continue;
		const slash = lower.indexOf("/", prefix.length);
		if (slash === -1 || lower.slice(0, slash).trim() !== prefix) continue;
		const rest = lower.slice(slash + 1).trim();
		if (rest) split = { provider, rest };
	}
	const named = split
		? (all.find((m) => m.provider === split.provider && m.id.toLowerCase() === split.rest) ??
			raw.find((m) => m.provider === split.provider))
		: undefined;
	const others = raw.filter((m) => m !== named);
	const candidates = named ? [named, ...others] : others;
	const resolved = (m: CatalogModel): ModelRefResolution => ({
		status: "resolved",
		model: `${m.provider}/${m.id}`,
		provider: m.provider,
		id: m.id,
		usable: available.some((a) => a.provider === m.provider && a.id === m.id),
		authed: authed(m),
	});
	if (candidates.length === 0) return { status: "unknown" };
	if (new Set(candidates.map((m) => m.provider)).size === 1) return resolved(candidates[0]);
	if (named && authed(named)) return resolved(named);
	const authedOthers = others.filter(authed);
	if (authedOthers.length === 1) return resolved(authedOthers[0]);
	if (authedOthers.length === 0 && named) return resolved(named);
	return { status: "ambiguous", candidates: candidates.map((m) => `${m.provider}/${m.id}`) };
}

export class ModelRefError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ModelRefError";
	}
}

export function validateOneOffModel(ref: string, registry: unknown): void {
	if (!isModelRefRegistry(registry))
		throw new ModelRefError(
			`cannot validate model ${JSON.stringify(ref)}: Pi's model registry lacks catalog/auth lookup`,
		);
	const result = resolveModelRef(ref, registry);
	if (result.status !== "resolved") throw new ModelRefError(unresolvedMessage(ref, result));
	if (!result.usable && result.authed)
		throw new ModelRefError(`model ${JSON.stringify(ref)} is unavailable: Pi does not list it as available`);
	if (!result.usable)
		throw new ModelRefError(
			`model ${JSON.stringify(ref)} is unauthenticated: Pi lists no usable login for provider ${JSON.stringify(result.provider)}`,
		);
}

function unresolvedMessage(
	ref: string,
	result: Exclude<ModelRefResolution, { status: "resolved" }>,
	where = "",
): string {
	return result.status === "ambiguous"
		? `ambiguous model ${JSON.stringify(ref)}${where}: matches ${result.candidates.join(", ")}; write provider/id`
		: `unknown model ${JSON.stringify(ref)}${where}: no provider/id or model id match in Pi's catalog`;
}

export function canonicalModel(ref: string, registry: unknown): string {
	if (!isModelRefRegistry(registry)) return ref;
	const result = resolveModelRef(ref, registry);
	if (result.status === "unknown") return ref;
	if (result.status !== "resolved") throw new ModelRefError(unresolvedMessage(ref, result, ` in ${configPath()}`));
	return result.model;
}
