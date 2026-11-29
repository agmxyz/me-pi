export const ENV_RUN = "ME_PI_RUN";
export const ENV_OUTPUT_DIR = "ME_PI_OUTPUT_DIR";
export const ENV_SKILLS = "ME_PI_SKILLS";
export const ENV_JOB_ID = "ME_PI_DELEGATE_JOB_ID";
export const ENV_ATTEMPT = "ME_PI_DELEGATE_ATTEMPT";
export const ENV_BUDGET = "ME_PI_BUDGET";
export const ENV_UNATTENDED = "ME_PI_UNATTENDED";
export const ENV_GUARD = "ME_PI_GUARD";
export const GUARD_OFF = "off";

export const isWorkerProcess = (env: NodeJS.ProcessEnv = process.env) => env[ENV_RUN] === "1";

export const isUnattended = (env: NodeJS.ProcessEnv = process.env) => env[ENV_UNATTENDED] === "1";

export const guardStartsOff = (env: NodeJS.ProcessEnv = process.env) =>
	env[ENV_GUARD] === GUARD_OFF && !isWorkerProcess(env);

export function workerIdentity(env: NodeJS.ProcessEnv = process.env): { jobId: string; attempt: number } | undefined {
	const jobId = env[ENV_JOB_ID];
	const attempt = Number(env[ENV_ATTEMPT]);
	return jobId && Number.isSafeInteger(attempt) && attempt > 0 ? { jobId, attempt } : undefined;
}
