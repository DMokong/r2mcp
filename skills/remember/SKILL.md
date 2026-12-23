---
name: remember
description: >-
  Saves durable facts, preferences, decisions and corrections to long-term
  memory. Use when the user says "/remember", "/remember <statement>",
  "remember this", "save this to memory", "don't forget", "note this down",
  "keep in mind", "always do X", "never do Y", "that's wrong", "don't do it
  that way", "I told you not to", "stop doing X", or any variation of asking to
  persist information across sessions. Handles classification into the 3-tier
  memory system with explicit operations (ADD/UPDATE/ARCHIVE/REJECTION/NOOP).
---

# Remember

Decide what is worth keeping, check it against what is already stored, and write it once.

Memories are written with the r2mcp server's `remember` tool. Hosts prefix the name with the server's name in their config, for example `mcp__memory__remember`. If the tool is deferred, load it first. If no r2mcp server is connected, follow [references/direct-mode.md](references/direct-mode.md) instead, which keeps memories in Markdown files.

## Steps

1. **Collect candidates.** With a statement (`/remember always use bun`), that statement is the candidate. Without one, go through the conversation for things worth keeping, corrections included.
2. **Skip** what fails the test below.
3. **Check what is stored.** `recall` the topic. Rejections and archived memories are left out of recall.
4. **Choose one operation** and call `remember`.
5. **Report** in one line: `Saved 2 memories: 1 ADD (preference), 1 UPDATE (project context).` If nothing qualified: `Nothing new to save.` If a call failed or answered that it found or changed nothing, say so.

```
remember({
  operation: "ADD",
  tier: "preferences",
  content: "Always use bun instead of npm: installs are faster and the lockfile is shared.",
  metadata: { type: "preference", topics: ["tooling"], people: [], date: "2026-03-04" }
})
```

Write `content` so that it makes sense without this conversation: name the project or tool, and include the reason. Metadata goes in its own fields, not in the text.

## What to keep

Keep what a later session would otherwise get wrong or have to ask again. Skip:

- debugging steps, stack traces and other one-off state
- anything already in the repository, its docs or its agent instructions
- guesses and conclusions that were not verified
- secrets, tokens and passwords

## Tier and type

| Tier | Holds | Usual types |
|------|-------|-------------|
| `preferences` | How the user wants things done, decisions with their rationale, corrections | `preference`, `decision`, `rejection` |
| `project-context` | What exists and its state: architecture, deployments, work in progress | `context`, `decision` |
| `conversations` | Continuity between sessions: open threads, things mentioned in passing | `relationship`, `observation` |

## Operation

| Situation | Operation |
|-----------|-----------|
| Nothing stored on this | `ADD` |
| Stored, still true, now more detailed or slightly corrected | `UPDATE` with `target_id` |
| Stored, no longer true | `ARCHIVE` with `target_id`; put the new fact in `content` |
| The user turned down an approach, and it would come up again | `REJECTION` |
| Already stored | `NOOP`: no call needed |
| May conflict, or may be a different context | `ADD`, ending with `(may conflict with: "<the other memory>")` |

- `target_id` is the `id` in a `recall` or `search` result.
- `UPDATE` replaces the text and all metadata. Send the complete new version, not only the change.

## Rejections

When the user corrects your approach ("no, don't…", "that's overkill", "do X instead"), ask whether the correction would apply again in a similar situation.

- **It would:** store it as `REJECTION`, always with both the rejected approach and the reason: `Don't X because Y`. If the user gave no reason, ask briefly. Confirm in one line: `Captured rejection: "Don't X because Y"`.
- **Only this once** ("use port 3001 here"): skip it without comment.
- **Unclear:** store it.

## Undo

If the user says "undo that" or "that was situational", call `ARCHIVE` with the `target_id` that `remember` returned and `content: ""`; any other content would be stored as a replacement. There is no delete.

- If the response had `dedup: true`, the memory was there before you: leave it.
- To undo an `UPDATE` or an `ARCHIVE`, call `UPDATE` with the same `target_id` and the previous text, tier and metadata. If the `ARCHIVE` stored a replacement, archive that one too.
