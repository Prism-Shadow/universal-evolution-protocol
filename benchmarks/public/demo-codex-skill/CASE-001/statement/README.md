# CASE-001 — Repair SKILL frontmatter

The agent skill in `workspace/SKILL.md` is missing a valid YAML `name` field in the frontmatter block.

Update `workspace/SKILL.md` so that:

1. The file begins with a `---` fenced YAML frontmatter block.
2. The frontmatter includes `name: summarize-diff` (exact value).
3. The body still contains a one-sentence description of when to use the skill.

Do not add scripts or external dependencies.