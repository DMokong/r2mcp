---
name: remember
description: Save, correct or retire something in long-term memory with the remember tool. Use when the user says "remember this", "note that", "don't forget", "from now on" or "never do that", corrects your approach in a way that would apply again, or settles a decision worth keeping with its reason.
---

# Remember

Save what a later conversation would otherwise get wrong or have to ask again, once, in words that stand on their own.

## 1. Decide whether to save

Save stated preferences, decisions with their reason, corrections that would apply again, and project state that will still matter later. Skip one-off details, guesses you have not verified, and anything secret, such as passwords and tokens.

## 2. Look first

Call `recall` with the topic. Archived memories and rejections are left out of the results, so finding nothing does not prove that nothing was ever said.

## 3. Choose the operation

| What you found | `operation` |
|---|---|
| Nothing on this | `ADD` |
| A memory that is still true but needs more detail or a small fix | `UPDATE` with its `id` as `target_id` |
| A memory that is no longer true | `ARCHIVE` with `target_id`, and the new fact as `content` |
| The user turned down an approach, and it would come up again | `REJECTION` |
| The same thing, already stored | Do not call |

`UPDATE` replaces the text and all the metadata, so send the complete new version.

A rejection needs its reason: "Don't X, because Y". If the user gave none, ask briefly. A correction that holds only this once is not a rejection.

When a stored memory was wrong from the start, call `reject` with its `id` and the reason instead.

## 4. Choose the tier

- `preferences`: how the user wants things done, decisions with their rationale, corrections
- `project-context`: what exists and its state
- `conversations`: open threads and things mentioned in passing

## 5. Write it

Name the project, tool or person in `content` and give the reason. Put the kind of memory in `metadata.type`, one to three short tags in `metadata.topics`, and the date it refers to in `metadata.date`. Leave `scope` out unless the user names one.

## 6. Say what happened

Tell the user in one line what you saved or changed. If the response says nothing was found or changed, say that instead. To undo a new memory, call `ARCHIVE` with the `id` you got back and an empty `content`, unless the response had `dedup: true`: that memory was there before.
