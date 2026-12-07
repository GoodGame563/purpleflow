# Saved Vacancy Filter GUI Implementation Plan

> **For agentic workers:** Execute inline task-by-task under the owner's explicit instruction; preserve the independent SOURCE review before integration. No new delegated work is needed.

**Goal:** Let the owner apply the existing formal filter to retained vacancies using an explicitly selected saved profile version.

**Architecture:** Extract `filterJobVacancy` unchanged into a browser-safe pure module and retain its existing backend export. Mount a local `FilterPanel` beside the profile editor in `JobSearchScreen`; it consumes only saved workspace arrays and keeps exact profile/vacancy references in component state.

**Tech Stack:** TypeScript, React 19, existing CSS, node:test, esbuild browser bundle and actual ReactDOM controls with the installed XML DOM.

**Spec:** [Job-search workspace](../../specs/job-search-workspace.md), [JWS crosswalk](../../specs/job-search-v1-crosswalk.md), and the owner's 07.12.2026 formal-filter instruction conveyed by Root. Base: `383a106df57c980fa651b9b087e394bb9619580f`.

## Global Constraints

- Reuse only existing title/company/location/employment constraints and contains/equals/excludes operators. Notes and preferences never become mandatory conditions.
- Selection is explicit and versioned; refresh must never substitute another profile or vacancy version silently.
- Show pass/reject/unknown with reasons; unknown remains visible and rejected entries remain inspectable.
- No model call, analysis record, history mutation, usage claim, import, native execution or external request.
- No shared CoreApi/Orchestrator/IPC/model DTO changes. Existing D: checkout and dependencies only; preserve the accepted host freeze.

### Task 1: Browser-safe reuse of the formal filter

**Files:** Create `core/src/jobs/vacancy-filter.ts` and `core/src/jobs/vacancy-filter.test.ts`; modify only the function/export and unused type imports in `core/src/services/job-search-modelbridge.ts`.

**Interface:** Preserve `filterJobVacancy(vacancy: JobAnalysisVacancy, profile: JobProfile): { state: 'pass' | 'reject' | 'unknown'; reasons: string[] }`.

- [x] Move the existing function body unchanged; keep the old backend export as a re-export.
- [x] Verify export identity and pass/reject/unknown behavior, including missing fields and nonmandatory notes/preferences. Reuse existing modelbridge cases.
- [x] Bundle the pure module for the browser to prove no Node builtin reaches the GUI.

### Task 2: Saved-profile filtering in the real screen

**Files:** Create `app/src/renderer/src/screens/job-search/FilterPanel.tsx` and a focused React control; modify only composition in `JobSearchScreen.tsx`.

**Interface:** `FilterPanel({ profiles, vacancies, connections }: { profiles: JobProfile[]; vacancies: JobAnalysisVacancy[]; connections: JobWorkspaceView['connections'] })`. The existing availability field prevents a failed retained-data lookup from appearing as an empty successful filter. No API or mutation callback.

- [x] Render an initially empty saved-profile/version selector, state counts, reasons and explicit rejected-entry disclosure. Show exact selected vacancy source/account/ID/version and retained content.
- [x] Resolve selections by full references against current arrays. A removed selection shows an explicit stale/choose state; newer versions do not replace it. Keep unknown entries visible.
- [x] Mount the panel on the search tab beside the existing profile editor; pass only saved arrays and existing availability.
- [x] Exercise the real screen and panel through actual ReactDOM: explicit version selection, rejected disclosure, unknown visibility, unsaved editor independence, refresh to newer/removed versions, and zero model/mutation calls from filtering. Use installed dependencies, without Electron/sites/model.
- [x] Run scoped tests, core and renderer TypeScript checks, scoped ESLint/Prettier and diff-check; inspect diff and commit the implementation separately from this plan.
- [x] Save exact results/limitations in a separate report commit and send the code freeze to Root/Astra. This is not whole-09 acceptance or final GUI acceptance.
- [ ] Independent SOURCE verdict, coordinated by Root. Code freeze: `0ac86d04e370406f22e09ed513ab56b7f38734dd`.
