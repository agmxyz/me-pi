# A `Skill` tool serves Pi-discovered skills by name, escaped as Pi escapes them

Pi has no Skill tool: it lists skills in the system prompt and expects the model to `read` the SKILL.md file. `extensions/skill.ts` adds a tool named `Skill` (not `skill`) to match the wording skills use, so they work without modification.

## Rules

- `Skill` serves the skills Pi passes in `before_agent_start`; model-disabled skills are refused.
- `escapeXml` applies the same escaping Pi applies to skill metadata in the system prompt, so a crafted name or path cannot break out of the wrapper tag.

## Consequences

- Worker skill scoping applies to the tool too, since it reads the same skills array the prompt lists.
