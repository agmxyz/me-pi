# @agmxyz/pi-chief

Chief coordinates work on a repository through headless Pi sessions. In an
interactive Pi session, type `/chief` to activate it. The judgment skill is
internal to Chief and does not appear in Pi's skill list.

This package is not published yet. To try it from a checkout, register it in Pi
with `pi install /absolute/path/to/me-pi/packages/pi-chief`. Chief needs Node
≥22.19.0 and `git`, `ps`, and `pi` on `PATH`; GitHub delivery also needs `gh`.
The root `extensions/chief.ts` re-export stays until existing Git install filters
that name it migrate to the package entrypoint.

`@agmxyz/pi-workers` is optional. With guard on the same Pi event bus, Chief
previews guard blocks on command approval requests. No warning does not mean
guard allows the command. Standalone Chief does not make guard predictions or
substitute for guard in the task session. Chief itself
blocks edit and write tools in the repo and its worktrees outside the notes
directory.

Use the `node …/chief-cli.mjs attach <task>` command printed by `/chief` to open an
idle task session in another terminal. No task round starts while you are
attached. See [Chief setup and workflow](https://github.com/agmxyz/me-pi/blob/main/docs/setup.md#using-chief)
for repository configuration.
