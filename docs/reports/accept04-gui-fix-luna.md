# ACCEPT-04 GUI source fixes

06.12.2026. Renderer-only follow-up on `3f1074d235bc5cda546dd5bc101b8563b0366f87`.

- Instruction document revision conflicts keep the user's draft, refresh the current document list, and block saving until the user either reloads the latest document or explicitly approves saving their draft over it.
- Saved document IDs missing from the current projection can be removed from that stage's selection; no permission settings are changed.
- The document editor remains mounted while switching stages in the same project, preserving its draft. Its React key remains project-scoped to prevent carrying the editor state across projects.
- A new run-history snapshot request clears an earlier error, and successful loads clear stale errors.

Scoped checks: renderer TypeScript (`tsc -p app/tsconfig.web.json --noEmit`), ESLint on the two changed renderer files, Prettier check on those files, and `git diff --check` passed. No UI, browser, Electron, model, full check, or build was run. This is source-level validation only; GUI acceptance and independent review remain outstanding.
