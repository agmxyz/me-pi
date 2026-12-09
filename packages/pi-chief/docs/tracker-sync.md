# Chief: external tracker status sync

For a repo whose issues live on a tracker outside the forge, such as Linear or Jira. `SKILL.md` holds the default: the pull request's closing line is the only tracker write. This is the one exception, and it is opt-in. Pi-chief has no tracker adapter and no tracker key in `config.json`; the sync is yours, done through the user's own MCP tools.

## When it is on

Only when the user states the status mapping explicitly:

- in `contractNotes` in `config.json` (in `<repo>.worktrees/.chief/`, or the state directory `chief state` shows), for example `Tracker status sync (Linear), by the chief only; executors never write to the tracker: launch → In Progress, PR → In Review, merged → Done`. Read it from the config; never write the config;
- or in their own words in this session, which you keep in the notes area.

A tracker named without a mapping, a mapping you infer, or a status the user did not name turns nothing on.

## What you may do

On each event the mapping names, and only those, set the mapped status on the task's tracker issue through the user's configured MCP tools:

- launch: after `launch` starts the task's run;
- PR: once a report shows the task's pull request open;
- merged: once `merge` or `status` shows the pull request merged.

The task's tracker issue is the one the user named for it, kept in the notes area. When the issue, the status or the MCP tool is missing or unclear, change nothing and tell the user. A failed tracker call does not fail the task: tell the user, and do not retry it another way.

## What stays forbidden

- Comments, labels, assignees, edits to an issue's title or description, closing or archiving an issue, and any status change the mapping does not name, for you as for executors.
- Any tracker write by an executor. `contractNotes` reach every executor's contract, so a mapping note must itself say that executors never write to the tracker; ask the user to add that if theirs does not. When sync is on, also add to each brief: `Do not write to the external tracker; the chief syncs its status.`
- Dropping a task moves no status: tell the user its issue stays as it is.
