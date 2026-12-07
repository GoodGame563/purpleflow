# Site owner create path

**Goal:** Connect the existing owner brief form to the actual assigned coding engine and checked-code candidate through current Core authority.

**Architecture:** Reuse `SiteAutomationWizard`, `SiteTaskClaims`, passed `SiteAutomationTasks` and the existing job/site assigned engine path. Core resolves the registered project, captures its current authority and returns closed owner views. The form keeps editable input separate from task progress and candidate proof. Existing 05 import/rights and manual/repair flows remain separate operations.

**Spec:** `docs/specs/website-automation-builder.md`, D-24, passed shared17 `a3850c2`, passed host `d405b78`, Prep's closed owner contract (current coordinator messages).

**Constraints:** No new executor, database, schema, global grant or agent owner API. Source refs and project IDs never choose an execution root. `bundleHash` is not an installed package digest; `SiteBrief.package` stays null. No actual model, Native, browser, remote account, install or full build in author controls. Preserve SOURCE-passed common09 `70971b5` and H11 `0acf0fc` separately. Stage15 is deferred.

## 1. Freeze the public owner contract and existing host

- [x] Add `model/site-automation-owner.ts` and browser-safe type exports, with linked `{ref,task,candidate:{gitSha,evidenceHash,directory,bundleHash}|null}` and fixed unknown/unavailable alternatives.
- [x] Carry exact passed `SiteAutomationTasks` from `d405b78` by ordinary cherry-pick.

## 2. Compose current Core authority and the single existing engine

Files: `core/src/orchestrator.ts`, `core/src/model/api.ts`, `app/src/shared/ipc.ts`, scoped actual Core tests.

- [x] Initialize the existing brief database before the claim owner, close both after request drain, and refuse admission during shutdown.
- [x] Route only strict v1 job / v2 site assigned identities through their respective current guards. `SiteAutomationTasks` invokes existing `engine.start`; public input cannot choose the assigned ID, root, command or authority hash.
- [x] Expose the two existing brief APIs and explicit `prepareSiteAutomation(project,id,revision)` / `lookupSiteAutomationTask(project,ref)` to the owner bridge. Agent MCP remains restricted to its existing selected reads.
- [x] Capture one current project lease per action and reassert it after awaits and at final publication. For Save, pass its private synchronous guard into the existing SQLite transaction; renderer supplies only three ordinary JSON arguments.
- [x] List projects' latest briefs with exact-revision claim references and cheap authoritative profile status. Missing/corrupt RunFile retains unknown/held ID. Full Git/checker lookup is explicit for the selected task. Return a closed code candidate and no installed package claim.
- [x] Verify actual Core API reserve/reopen, stale revision, late authority refusal, missing profile and wrong ref with local Git/SQLite and injected runners; no paid or external action.

## 3. Complete the existing form and same-handle Save hold

Author17 exclusively owns the existing `SiteAutomationWizard.tsx` + test and `automation-wizard.ts` + test. The typed DTO is frozen at `0278a32`.

- [x] In optional production mode, check the exact automation's open claim inside the existing `BEGIN IMMEDIATE`, after CAS and before INSERT. Missing claim schema refuses. Default standalone behavior and existing claim tests remain unchanged; another automation is not blocked.
- [x] Accept private optional fourth Save guard, strict undefined/throw, before BEGIN/CAS/INSERT/COMMIT/publication. No callback crosses the renderer API.
- [x] Add explicit selected-task Refresh and reference-only Open, keeping public task/candidate separate from editable brief input. After awaits verify exact project/id/input revision/request key, preserving dirty input and refusing late A→B→A responses. Interpret fixed IPC conflict codes without raw backend paths.
- [x] Preserve the held task after lost replies/restart; ready is checked code only. Missing callback explains unavailability and does not start another task.

## 4. Owner navigation and review

Files: new `SiteAutomationWorkspace.tsx` and reference resolver/test, existing `App.tsx`, `Sidebar.tsx`, `lib/reducer.ts`.

- [x] Add an owner Automation Sites destination with explicit registered-project selection. Keep opened project forms mounted to preserve drafts; remount only the active task resolver on every Open.
- [x] Before mounting `RunScreen`, resolve the exact retained ref through owner lookup, inspect the v2 site RunFile identity, then repeat lookup. No arbitrary run ID or hidden worker path from the form.
- [x] Run changed-area Core/renderer/main types and local composition controls. Freeze the exact candidate for independent SOURCE, then a later reviewed build/GUI/actual coding control. Do not count this create path as complete manual execution, repair or whole ACCEPT-17.

Implementation controls passed; combined owner SOURCE is the next gate. Build, live GUI, real coding request, installed adapter, terminal-release, manual execution and repair acceptance remain separate.
