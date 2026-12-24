#!/usr/bin/env bash
set -euo pipefail

REPO="$(cd "$(dirname "$0")" && pwd -P)"
PI_AGENT="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

if ! command -v pi >/dev/null 2>&1; then
  echo "✗ pi is required to register this rig and its packages, but it is not on PATH." >&2
  echo "  Install it with: curl -fsSL https://pi.dev/install.sh | sh" >&2
  echo "  It installs to ~/.local/bin; open a new shell (or add that directory to PATH) and re-run ./install.sh." >&2
  exit 1
fi

POLICY_SOURCE="$REPO/GLOBAL_AGENTS.md"
POLICY_DESTINATION="$PI_AGENT/AGENTS.md"
if [ -e "$POLICY_DESTINATION" ] || [ -L "$POLICY_DESTINATION" ]; then
  if [ ! -L "$POLICY_DESTINATION" ] || [ "$(readlink "$POLICY_DESTINATION")" != "$POLICY_SOURCE" ]; then
    echo "✗ $POLICY_DESTINATION already exists and is not a link to $POLICY_SOURCE; left unchanged. Move it aside (or merge it into GLOBAL_AGENTS.md) and re-run ./install.sh." >&2
    exit 1
  fi
fi

SKILLS_SOURCE="$REPO/skills"
SKILLS_DESTINATION="$PI_AGENT/skills"
GLOBAL_SKILLS_DESTINATION="$HOME/.agents/skills"
if [ -L "$SKILLS_DESTINATION" ]; then
  echo "✗ $SKILLS_DESTINATION is a link; refusing to add skill pointers through it." >&2
  exit 1
elif [ -e "$SKILLS_DESTINATION" ] && [ ! -d "$SKILLS_DESTINATION" ]; then
  echo "✗ $SKILLS_DESTINATION exists and is not a directory; left unchanged." >&2
  exit 1
fi

for skill in implement-me-pi ticket-readiness test-audit docs-audit; do
  source="$SKILLS_SOURCE/$skill"
  destination="$SKILLS_DESTINATION/$skill"
  global_name="$GLOBAL_SKILLS_DESTINATION/$skill"
  if [ ! -d "$source" ] || [ ! -f "$source/SKILL.md" ]; then
    echo "✗ repo skill source is missing: $source/SKILL.md" >&2
    exit 1
  fi
  if [ -e "$destination" ] || [ -L "$destination" ]; then
    if [ ! -L "$destination" ] || [ "$(readlink "$destination")" != "$source" ]; then
      echo "✗ $destination already exists and is not a link to $source; left unchanged. Resolve the collision explicitly and re-run ./install.sh." >&2
      exit 1
    fi
  fi
  if [ -e "$global_name" ] || [ -L "$global_name" ]; then
    echo "✗ user skill name collision at $global_name; left unchanged. Preserve and resolve the existing skill separately before re-running ./install.sh." >&2
    exit 1
  fi
done

configured_packages="$(pi list)"
package_conflicts_output="$(node - "$configured_packages" <<'NODE'
const raw = process.argv[2] ?? "";
const stripAnsi = value => value.replace(/\x1b\[[0-9;]*m/g, "");
const isConflictingPackage = source =>
  /^npm:@agmxyz\/pi-(?:workers|chief|repoctl)(?:@.*)?$/.test(source) ||
  /^(?:(?:git:)?(?:https?:\/\/|ssh:\/\/(?:git@)?|git@)|git:)github\.com[:\/](?:agmxyz|0bmario)\/me-pi(?:\.git)?\/?(?:@.*)?$/i.test(source);

const conflicts = new Set();
for (const line of raw.split(/\r?\n/)) {
  const match = stripAnsi(line).match(/^  (\S.*)$/);
  if (!match) continue;
  const source = match[1].replace(/ \(filtered\)$/, "");
  if (isConflictingPackage(source)) conflicts.add(source);
}
for (const source of conflicts) console.log(source);
NODE
)"

package_conflicts=()
while IFS= read -r source; do
  [ -n "$source" ] && package_conflicts+=("$source")
done <<< "$package_conflicts_output"

rig_extensions="$(node - "$REPO/package.json" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const pkg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
for (const entry of pkg.pi?.extensions ?? []) {
  console.log(path.basename(entry));
}
NODE
)"

extension_conflicts=()
while IFS= read -r extension_name; do
  [ -n "$extension_name" ] || continue
  candidate="$PI_AGENT/extensions/$extension_name"
  if [ -e "$candidate" ] || [ -L "$candidate" ]; then
    extension_conflicts+=("$candidate")
  fi
done <<< "$rig_extensions"

preflight_failed=0
if [ "${#package_conflicts[@]}" -gt 0 ]; then
  echo "✗ conflicting Pi packages are already registered; installing this checkout would load extensions twice." >&2
  echo "  Remove them first, then re-run ./install.sh:" >&2
  for source in "${package_conflicts[@]}"; do
    printf '  pi remove %q\n' "$source" >&2
  done
  preflight_failed=1
fi

if [ "${#extension_conflicts[@]}" -gt 0 ]; then
  echo "✗ duplicate rig extensions already exist in $PI_AGENT/extensions; installing this checkout would load them twice." >&2
  echo "  Remove them first, then re-run ./install.sh:" >&2
  for conflict in "${extension_conflicts[@]}"; do
    printf '  rm %q\n' "$conflict" >&2
  done
  preflight_failed=1
fi

if [ "$preflight_failed" -ne 0 ]; then
  exit 1
fi

link_policy() {
  if [ -L "$POLICY_DESTINATION" ] && [ "$(readlink "$POLICY_DESTINATION")" = "$POLICY_SOURCE" ]; then
    echo "✓ global AGENTS.md"
  else
    ln -s "$POLICY_SOURCE" "$POLICY_DESTINATION"
    echo "✓ global AGENTS.md"
  fi
}

install_skill_pointer() {
  local skill="$1" source="$SKILLS_SOURCE/$1" destination="$SKILLS_DESTINATION/$1"
  if [ -L "$destination" ] && [ "$(readlink "$destination")" = "$source" ]; then
    echo "✓ skill $skill"
  else
    ln -s "$source" "$destination"
    echo "✓ skill $skill"
  fi
}

remove_stale_skill_link() {
  local destination="$SKILLS_DESTINATION/$1"
  if [ -L "$destination" ] && [ ! -e "$destination" ]; then
    rm "$destination"
    echo "✓ removed stale skill link $destination"
  elif [ -e "$destination" ]; then
    echo "⚠ $destination is not a stale link; left unchanged. Remove it yourself if it is the retired $1 skill."
  fi
}

find_pi_example() {
  local name="$1" pi_real candidate version
  local relative="examples/extensions/$name"
  pi_real="$(realpath "$(command -v pi)")"
  candidate="$(dirname "$(dirname "$pi_real")")/$relative"
  if [ ! -f "$candidate" ] && version="$(head -n1 "$PI_AGENT/install/current-version" 2>/dev/null)"; then
    candidate="$PI_AGENT/install/releases/$version/node_modules/@earendil-works/pi-coding-agent/$relative"
  fi
  [ -f "$candidate" ] || return 1
  printf '%s\n' "$candidate"
}

install_pi_example() {
  local name="$1" destination="$PI_AGENT/extensions/$1" source
  source="$(find_pi_example "$name" || true)"
  if [ -z "$source" ]; then
    echo "⚠ Pi's $name example not found; skipped (copy it manually)"
  elif [ ! -e "$destination" ] && [ ! -L "$destination" ]; then
    cp "$source" "$destination"
    echo "✓ $name copied from the installed Pi example"
  elif cmp -s "$source" "$destination"; then
    echo "✓ $name matches the installed Pi example"
  else
    echo "⚠ $name differs from the installed Pi example (Pi upgrade or local edits); left unchanged. To update: cp $(printf '%q %q' "$source" "$destination")"
  fi
}

mkdir -p "$PI_AGENT/extensions" "$SKILLS_DESTINATION"
link_policy
install_skill_pointer implement-me-pi
install_skill_pointer ticket-readiness
install_skill_pointer test-audit
install_skill_pointer docs-audit
remove_stale_skill_link batch-chief

pi install "$REPO"
if printf '%s\n' "$configured_packages" | grep -Fq -- "$REPO/extensions"; then
  pi remove "$REPO/extensions"
fi
pi install npm:pi-web-access

install_pi_example interactive-shell.ts
install_pi_example handoff.ts
if command -v rtk >/dev/null 2>&1; then
  if rtk init --global --agent pi; then
    echo "✓ RTK Pi extension installed/updated"
  else
    echo "⚠ RTK initialization failed or refused an overwrite; inspect manually" >&2
  fi
else
  echo "· rtk not found; skipped RTK extension setup (install rtk separately)"
fi

echo
echo "Done. Next steps (docs/setup.md#after-install):"
echo "  1. Restart pi sessions or run /reload to load the updated rig."
echo "  2. /login to your providers; for the claude-code provider: pi install https://github.com/earendil-works/pi-claude-code"
echo "  3. Verify: /delegate status, /guard, and the me-pi skills in the skills list."
if [ ! -e "$PI_AGENT/delegate.json" ]; then
  echo "⚠ no $PI_AGENT/delegate.json; workers will use your session's model (see packages/pi-workers/docs/delegate.md#configure-model-pools)"
fi
