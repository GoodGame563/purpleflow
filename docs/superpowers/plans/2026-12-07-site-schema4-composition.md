# Site schema4 create composition plan

**Goal:** Integrate the independently reviewed private schema4 history without presenting or dispatching a repair claim as owner create work.

**Base and spec:** Root `a16e557d` (qualified terminal R2), private incident freeze `9853518933e58af3ff2b3f880ecbf15b1e05d1a8`, `docs/specs/website-automation-builder.md`, Root's bounded schema4 instruction. Only 09/06/11/17; stage15 is deferred.

**Architecture:** Author17 exclusively adapts its model/claim/schema/wizard and create host to schema4. The integrator changes the existing owner projection and narrows the shared RunFile type to create only. No repair execution, new API, engine/parser widening, activation, UI, runtime, store or ledger.

- [ ] In `core/src/orchestrator.ts` filter owner history by both `entry.claim.identity.purpose === 'create'` and the selected brief revision. Preserve missing-profile unknown handling. Verify the existing owner route before committing this small shared delta.
- [ ] Agree the private named type with author17: `SiteCreateTaskIdentity = Extract<SiteTaskIdentity, {purpose:'create'}>`. After its exact model export is frozen, change only `core/src/model/source-package-run.ts` to `JobSourceRunIdentity | SiteCreateTaskIdentity`. Keep current strict runtime parser, Engine, Kernel and IPC create-only. Fold only the author's exact private integration delta, retaining the existing same-handle edit guard and terminal/preview proof behavior.
- [ ] Add actual combined schema4 SQLite/Core controls: create plus repair of one input revision must project only the create reference; repair-only history must project no create task and private create lookup must refuse it before profile discovery. Add a compile-time repair-to-SourcePackageRunIdentity rejection. Reuse existing ordinary owner, successful terminal and v1 controls where affected, run actual integrated types and scoped lint/format/diff, then freeze one combined candidate for independent SOURCE. No model/Native/browser/receiver/network/full build or new ACCEPT status.
