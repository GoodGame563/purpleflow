# Stable source-read rule versions

**Goal:** A generated search, recruiter-message and mail draft can retain different normalization rules in the same project without colliding with an immutable rule version.

**Scope:** Root `f986faa9`, separate exclusive `e0503aa` worktree. Only the existing draft generator and its focused tests; no schema migration, immutable-guard relaxation or QA profile edits. Live qa1 STOP and the operator in `accept04-gui-fix-luna` remain frozen. No SDK/Native/model/actual profile invocation.

- [ ] Add a meaningful sequential real `SqliteBackgroundJournal` writer control: generate search → recruiter → mail drafts, open/commit their pages under one project, replay an existing page, reopen and confirm prior rules/records/receipts and all retained kinds. Preserve a legacy v1 rule row and explicitly verify the unchanged immutable guard rejects different rules under the same version. Observe the actual collision before the fix.
- [ ] Derive each generated rule version from its exact rules through existing `hashJobValue`, with a fixed namespace. Same rules reuse the same version independently of source/filter/operation metadata; changed rules get a different version. Keep qualification pins and previous snapshots/receipts unchanged.
- [ ] Run draft/source qualification/retained downstream checks, Core types and scoped lint/format/diff. Preserve latest-project-rule-head behavior rather than inventing a combined policy. Commit the small fix and request independent SOURCE before any actual setup or replay.
