# Composer captions and Shorts titles

[Issue #738](https://github.com/lolotam/POSTORA/issues/738) follows #737. A creator needs the draft, credit checks and preview to agree with what each selected account will publish.

## Scenarios and acceptance criteria

### US1 — Restore TikTok copy (P2)

Edit TikTok text, then load a saved draft with different copy. The editor, preview and outgoing TikTok fields must all use the saved text. A saved empty or whitespace title clears the prior override so the draft's master copy wins. Restore a saved empty master as empty. Keep other platforms' overrides and the existing draft lifecycle intact. A malformed title must never be treated as valid copy.

### US2 — Credit the photographer on every selected caption (P2)

1. Select Instagram and Facebook, give one a custom caption, then add an Unsplash photo. Append the required credit once to each distinct caption in use. Preserve the creator's words and keep inherited captions linked to Master Copy.
2. Remove credit from a selected override while Master Copy is valid. The affected tab shows the missing credit and submission is blocked. A valid sibling tab still reports valid. Reverse the case with an uncredited inherited caption and a valid override. Submission must still be blocked.
3. When every selected platform has credited custom text, an unused uncredited master cannot block publishing. Unselected overrides neither block submission nor receive edits. Resetting an override must immediately follow the master again.
4. Changing the selection, editing, restoring or removing a photo while credit is pending must never replace newer text or resurrect discarded copy. Repeated renders or an existing credit must not duplicate credit. Later manual edits are validated without forcing credit back on each keystroke.
5. Preserve existing behavior for media without Unsplash credit requirements, the first required photographer rule, existing character limits and saved metadata. For fresh submissions, the readiness display, submit control and final validation must agree.
6. If a creator removes the credit from a caption already credited for this photographer, keep the edit when that caption comes back into use. For example, after removing the unused master credit and selecting TikTok, the creator must restore the required credit manually. Show the missing credit and block new publication until then.
7. If a previous version saved a post and the response was lost, let the creator recover the original receipt after reload. Keep the submitted text intact during recovery. Confirm the signed-in owner, submission identity and unchanged intent before recognizing an accepted row. A missing row still requires current validation before a new submission.

### US3 — Preview the actual Shorts title (P3)

With a video marked as a Short, show the same title used by native publishing for explicit titles, long master text, blank titles, empty text and mixed-case existing #Shorts. Trim the master text as the save path does before applying the title fallback and truncation. A custom YouTube description must never become the title fallback. Keep standard video behavior unchanged.

## Boundaries and quality checklist

- [x] Each scenario has an observable result and can be tested with synthetic accounts and files.
- [x] The existing composer and publisher determine fallbacks. No new credit format, metadata schema, permissions or rollout decision is needed.
- [x] No changes to quotas, backend publishing, authentication, provider settings or production data.

[Implementation and verification](../superpowers/plans/2026-12-21-composer-captions-738.md)
