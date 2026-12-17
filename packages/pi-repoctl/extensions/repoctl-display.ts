import { statSync } from "node:fs";
import { join } from "node:path";
import { runDirOf, type StateView } from "../cli.ts";
import { readLastTool, sanitize } from "./pi-stream.ts";
import type { RepoctlSession } from "./repoctl-lease.ts";
import {
	type Activity,
	createBadgedEditorFactory,
	type EditorFactory,
	REDRAW_MS,
	renderPipeline,
} from "./repoctl-ui.ts";

const ACTIVITY = "repoctl-activity";

interface Widget {
	tui?: { requestRender(): void };
	redraw: ReturnType<typeof setInterval>;
}

interface Badged {
	factory: EditorFactory;
	previous?: EditorFactory;
}

function follow(runDir: string, seen: Activity, roots: readonly string[] = []) {
	const path = join(runDir, "stream.jsonl");
	try {
		const dir = statSync(runDir, { throwIfNoEntry: false });
		seen.since ??= dir?.birthtimeMs || undefined;
		const { tool, next, skipped, rewritten } = readLastTool(path, seen.read, undefined, roots);
		if (rewritten) seen.tool = undefined;
		if (tool) seen.tool = tool;
		else if (skipped && seen.tool) seen.tool = { ...seen.tool, stale: true };
		if (rewritten || seen.tool) seen.unknown = undefined;
		if (skipped && !seen.tool) seen.unknown = true;
		seen.read = next;
		seen.written = (statSync(path, { throwIfNoEntry: false }) ?? dir)?.mtimeMs;
		seen.error = undefined;
	} catch (error) {
		seen.error = sanitize((error as Error).message.split("\n")[0], 60);
	}
}

export interface Display {
	showBadge(): void;
	hideBadge(): void;
	showActivity(view: StateView): void;
	hideActivity(): void;
}

export function createDisplay(session: RepoctlSession): Display {
	const activity = new Map<string, Activity>();
	let tasks: StateView["tasks"] = [];
	let widget: Widget | undefined;
	let badge: Badged | undefined;

	const hideBadge = () => {
		if (!badge) return;
		const { factory, previous } = badge;
		badge = undefined;
		if (session.ui?.getEditorComponent() === factory) session.ui.setEditorComponent(previous);
	};

	const showBadge = () => {
		const { ui } = session;
		if (!ui || badge) return;
		const previous = ui.getEditorComponent();
		const drawn: Badged = {
			previous,
			factory: createBadgedEditorFactory(() => badge === drawn, previous),
		};
		badge = drawn;
		ui.setEditorComponent(drawn.factory);
	};

	const hideActivity = () => {
		activity.clear();
		tasks = [];
		if (!widget) return;
		clearInterval(widget.redraw);
		widget = undefined;
		session.ui?.setWidget(ACTIVITY, undefined);
	};

	const showActivity = (view: StateView) => {
		if (view.tasks.every((task) => task.finished) && (session.held?.proposals.length ?? 0) === 0)
			return hideActivity();
		const live = view.tasks.filter((task) => task.live);
		for (const id of activity.keys()) if (!live.some((task) => task.id === id)) activity.delete(id);
		for (const task of live) {
			let seen = activity.get(task.id);
			if (seen?.run !== task.run) {
				seen = { run: task.run };
				activity.set(task.id, seen);
			}
			const runDir = runDirOf(view.stateDir, task.id, task.run);
			const taskDir = join(view.stateDir, "tasks", task.id);
			follow(runDir, seen, [runDir, taskDir, view.stateDir, view.worktrees, view.repo]);
		}
		tasks = view.tasks;
		if (widget) return widget.tui?.requestRender();
		const redraw = setInterval(() => widget?.tui?.requestRender(), REDRAW_MS);
		redraw.unref();
		const drawn: Widget = { redraw };
		widget = drawn;
		session.ui?.setWidget(
			ACTIVITY,
			(tui, theme) => {
				drawn.tui = tui;
				return {
					invalidate() {},
					render(width: number) {
						return renderPipeline(tasks, activity, Date.now(), width, theme, session.held?.proposals ?? []);
					},
				};
			},
			{ placement: "aboveEditor" },
		);
	};

	return { showBadge, hideBadge, showActivity, hideActivity };
}
