import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResolvedRun } from "./delegate-config.ts";
import type { Job, WorkerSession } from "./delegate-worker.ts";

export type WorkerSessionRecord = WorkerSession & {
	handle: string;
	role: string;
	job: Job;
	run: ResolvedRun;
};

export interface SessionManifest {
	version: 1;
	piSessionId: string;
	sessionRoot: string;
	nextWorker: number;
	sessions: WorkerSessionRecord[];
}

export function copySessionForFork({ dir, id }: WorkerSession, callId: string): string {
	const name = readdirSync(dir).find((file) => file.endsWith(`_${id}.jsonl`));
	if (!name) throw new Error(`no session file for ${id} in ${dir}`);
	const copy = join(dir, `fork-source-${callId}`);
	copyFileSync(join(dir, name), copy);
	return copy;
}

function manifestDir(): string {
	const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
	return join(tmpdir(), `me-pi-delegate-manifests-${uid}`);
}

export function sessionManifestPath(piSessionId: string): string {
	const hash = createHash("sha256").update(piSessionId).digest("hex");
	return join(manifestDir(), `${hash}.json`);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJob(value: unknown): value is Job {
	if (!isObject(value)) return false;
	return (
		typeof value.role === "string" &&
		typeof value.web === "boolean" &&
		typeof value.output === "boolean" &&
		typeof value.jobId === "string"
	);
}

function isResolvedRun(value: unknown): value is ResolvedRun {
	if (!isObject(value)) return false;
	return (value.model === undefined || typeof value.model === "string") && typeof value.thinking === "string";
}

function isSessionRecord(value: unknown, sessionRoot: string): value is WorkerSessionRecord {
	if (!isObject(value)) return false;
	return (
		value.dir === sessionRoot &&
		typeof value.id === "string" &&
		value.id.length > 0 &&
		typeof value.handle === "string" &&
		value.handle.length > 0 &&
		typeof value.role === "string" &&
		value.role.length > 0 &&
		isJob(value.job) &&
		isResolvedRun(value.run)
	);
}

export function saveSessionManifest(manifest: Omit<SessionManifest, "version">): boolean {
	const dir = manifestDir();
	const path = sessionManifestPath(manifest.piSessionId);
	const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
		const payload: SessionManifest = { version: 1, ...manifest };
		writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
		chmodSync(tmp, 0o600);
		renameSync(tmp, path);
		return true;
	} catch {
		try {
			rmSync(tmp, { force: true });
		} catch {}
		return false;
	}
}

export function removeSessionManifest(piSessionId: string): void {
	try {
		rmSync(sessionManifestPath(piSessionId), { force: true });
	} catch {}
}

export function loadSessionManifest(piSessionId: string): SessionManifest | undefined {
	const path = sessionManifestPath(piSessionId);
	if (!existsSync(path)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (isObject(parsed)) {
			const { version, piSessionId: storedId, sessionRoot, nextWorker, sessions } = parsed;
			if (
				version === 1 &&
				storedId === piSessionId &&
				typeof sessionRoot === "string" &&
				sessionRoot.length > 0 &&
				existsSync(sessionRoot) &&
				statSync(sessionRoot).isDirectory() &&
				typeof nextWorker === "number" &&
				Number.isSafeInteger(nextWorker) &&
				nextWorker >= 1 &&
				Array.isArray(sessions) &&
				sessions.every((entry) => isSessionRecord(entry, sessionRoot))
			) {
				return { version: 1, piSessionId: storedId, sessionRoot, nextWorker, sessions };
			}
		}
	} catch {}
	removeSessionManifest(piSessionId);
	return undefined;
}
