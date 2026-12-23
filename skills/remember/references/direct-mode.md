# Direct mode: memories in Markdown files

Use this only when no r2mcp server is connected. What to keep, the tiers, the operations and the rejection rule are the same as in `SKILL.md`; only the storage differs.

## Where the files are

Use the memory directory your host or the project's instructions name. Claude Code's auto memory is `~/.claude/projects/<project>/memory/`, where `<project>` is the working directory's path with separators replaced by dashes. Codex has no directory for these files, so the project must name one.

If you cannot find a directory, do not make one up: tell the user that nothing was saved and ask where memories should go.

```
memory/
├── MEMORY.md           # active work threads only, under 200 lines
├── preferences.md      # tier: preferences
├── project-context.md  # tier: project-context
├── conversations.md    # tier: conversations
└── archive/            # retired entries, one file per quarter: 2026-Q1.md
```

Change `MEMORY.md` only when a work thread starts, ends or changes status. Do not repeat tier entries there or add metadata to it.

## Entry format

One bullet per memory, with its metadata in a comment at the end:

```markdown
- Always use bun instead of npm <!-- type:preference topics:tooling -->
- Mentioned wanting a staging environment <!-- type:observation topics:infrastructure people:alex -->
- Don't add error handling to internal functions because the framework guarantees their input <!-- type:rejection topics:code-style -->
```

- `type` (required): `preference`, `decision`, `context`, `relationship`, `observation` or `rejection`
- `topics` (required): 1-3 lowercase, hyphenated tags
- `people` (optional): lowercase names, comma-separated

Older entries without a comment are valid. Leave them as they are.

## Operations

Read the tier file first and look for an entry on the same topic.

- **ADD / REJECTION:** append a bullet to the tier file.
- **UPDATE:** edit the entry in place, metadata included.
- **ARCHIVE:** move the entry to `archive/YYYY-QN.md` (create it if needed) and mark it, then add the replacement, if there is one, to the tier file:

  ```markdown
  - Use npm <!-- type:preference topics:tooling --> [superseded: 2026-03-04, see preferences.md#tooling]
  ```

- **Undo:** archive the entry, marked `[withdrawn: YYYY-MM-DD]`, rather than deleting it.

If an entry in another tier file covers the same topic, person or system, link to it once: `[see also: project-context.md#code-conventions]`.

If the project has a script that builds an index from these files, run it after writing.
