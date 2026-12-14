export const GUARD_QUERY_EVENT = "me-pi:guard-query";
export const GUARD_STATE_EVENT = "me-pi:guard-state";
export const GUARD_CLASSIFY_EVENT = "me-pi:guard-classify";
export const ME_PI_GUARD = "ME_PI_GUARD";
export const ME_PI_UNATTENDED = "ME_PI_UNATTENDED";
export const ME_PI_RUN = "ME_PI_RUN";
export const ME_PI_REPOCTL_GUARD_CHECK = "ME_PI_REPOCTL_GUARD_CHECK";
export const GUARD_ON = "on";
export const GUARD_OFF = "off";

export interface GuardState {
	enabled: boolean;
}

export type GuardQuery = (state: GuardState) => void;

export interface GuardClassifyQuery {
	command: string;
	branch: string;
	reply: (reason: string | undefined) => void;
}

export interface GuardCheck {
	branch: string;
	risk: string;
}
