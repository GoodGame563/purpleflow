# ACCEPT-04 GUI source fixes

06.12.2026. Renderer-only follow-up on `3f1074d235bc5cda546dd5bc101b8563b0366f87`.

- Instruction document revision conflicts keep the user's draft, refresh the current document list, and block saving until the user either reloads the latest document or explicitly approves saving their draft over it.
- Saved document IDs missing from the current projection can be removed from that stage's selection; no permission settings are changed.
- The document editor remains mounted while switching stages in the same project, preserving its draft. Its React key remains project-scoped to prevent carrying the editor state across projects.
- A new run-history snapshot request clears an earlier error, and successful loads clear stale errors.

Scoped checks: renderer TypeScript (`tsc -p app/tsconfig.web.json --noEmit`), ESLint on the two changed renderer files, Prettier check on those files, and `git diff --check` passed. No UI, browser, Electron, model, full check, or build was run. This is source-level validation only; GUI acceptance and independent review remain outstanding.

## Follow-up after source re-review

The saved-ID removal action is also available when preview has failed and no projection exists; it removes only the explicit ID from the stage choice. Document-list revision and draft base revision are tracked separately. A list refresh that finds a newer revision marks a dirty draft conflicted without advancing its base revision. Switching documents is blocked while a dirty draft is unresolved. Reloading the latest document discards the draft explicitly; approving overwrite advances the draft base revision only after the current document list has been loaded and displayed. A later revision change triggers a new conflict, including after a prior approval. The existing React-handler state probe, adapted to this worktree, passed the failed-preview removal case, refresh-before-first-save guard, refresh-after-approval guard, stage-switch persistence, and history-error retry.

A later async race probe found that a refresh response could overwrite edits entered while its request was pending. Refresh now locks the editor and blocks overlapping refresh/save/selection/overwrite actions. Before applying the response, it reads the latest draft/baseline/selection from a synchronous ref and rechecks dirty state; in-flight edits are preserved and become conflicted when the registry revision changed. A request token prevents stale/unmounted refresh responses from updating state. The adapted race probe passed, including a simulated late edit while the form is locked; the latest draft was retained instead of replaced by the fetched document.

## Root follow-up: cancel an ordinary dirty draft

06.12.2026. A dirty new/invalid draft could not switch documents because explicit discard was shown only for revision conflicts. The same existing discard/load action is now available for ordinary dirty drafts, with the refreshPending/busy/revision guards preserved. It restores the loaded document or a fresh blank draft and its baseline revision before selection can continue. No API or editor architecture changed.

Source-handler probe `D:/CodexTemp/accept04-gui-gate-state.cjs` / `.log`: PASS cancel invalid new draft → select existing document; the previously qualified refresh/overwrite/stage-switch/history/race cases also passed in that probe. This is mocked React-handler evidence, not a GUI/visual pass. Renderer types, scoped lint/format and diff-check PASS. Native/GUI/models/build were not run.
