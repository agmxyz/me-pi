# install.sh refuses collisions before any mutation, does not roll back later failures, and never overwrites user copies

The installer checks for policy, skill, registered-package, and duplicate-extension collisions before creating directories or touching Pi/RTK state, so a refused install changes nothing. Once it starts mutating, a failure is not rolled back: completed steps remain, later steps do not run, and pre-existing user state is untouched. Copied Pi examples are never overwritten, and RTK setup is optional.

## Rules

- `install.sh` refuses a policy collision before creating directories or changing Pi/RTK state; skill file, link and name collisions likewise refuse the entire install before mutation; a missing `pi` fails before any link is created.
- Collision preflight checks literal destination paths only; Pi's loader remains authoritative for frontmatter-name collisions elsewhere, so a renamed copy under `.agents/skills` passes preflight but must remain a visible real-loader collision.
- After policy and skill checks and before any disk or Pi mutation, `install.sh` inspects `pi list` and refuses with exit status 1 and exact `pi remove <source>` commands if `npm:@agmxyz/pi-workers` (any version), `npm:@agmxyz/pi-chief` (any version), or a `me-pi` Git source (`github.com/agmxyz/me-pi` or legacy `github.com/0bmario/me-pi`) is already registered. The local checkout path itself is permitted so re-running `./install.sh` stays idempotent.
- Before any mutation, `install.sh` derives the rig's extension basenames from root `package.json`'s `pi.extensions` via `node` and refuses with exit status 1 and exact `rm` commands if any duplicate file or symlink exists in `$PI_AGENT/extensions/` (respecting `PI_CODING_AGENT_DIR` when set).
- Any preflight refusal or `pi list` failure leaves policy links, skill links, settings, and extensions untouched.
- `find_pi_example` looks for Pi's example directory next to the resolved `pi` binary (npm-global layout), or inside the managed install's current release.
- `install_pi_example` copies a Pi example once; later runs never overwrite it (it may hold local edits) but report when it differs from the installed Pi's example, with the copy command to update.
- The root Pi package is registered first; the old extensions-directory source has a separate identity, so it is removed only after the root registration succeeds.
- A failing root registration is not rolled back: policy and skill pointers created before `pi install` remain and later steps do not run; a failure after registration mutated settings is not rolled back either.
- Absent or failing RTK setup is non-fatal: the install completes, reports it, and does not roll back registration.

## Consequences

- A partially failed install can leave links and a registration in place; re-running `./install.sh` is the recovery path.
