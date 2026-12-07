# Site package assignment in the existing engine

**Goal:** Let the private site host call the same assigned `engine.start(k,input,assigned?)` and use the same physical pre/post test proof as job sources.

**Spec:** reviewed `D:/codex-evidence/accept17-site-package-continuation-contract.md` (2E8C3AD2…), Root terminal4949 and original job foundation445. No new runtime, public assignment fields, ledger or model launch.

**Architecture:** Add one strict tagged identity alternative to existing RunFile.sourcePackage. Preserve v1 job parsers; use union parsing only at generic engine/store/guard boundaries. The same test-file handle/hash capture chooses the declared descriptor and deterministic directory by identity kind. The later private site host supplies actual claim/current authority; absent host remains denied.

- [x] Add `model/source-package-run.ts`: `SourcePackageRunIdentity = JobSourceRunIdentity | SiteTaskIdentity`; `SourcePackageRunStart = {id,identity}`. Keep `JobSourceRunStart` unchanged for job-specific callers.
- [x] Add strict `parseSourcePackageRunIdentity/Start` and `sameSourcePackageRun` in the current run guard module. Reject cross-tag/job/site extras, malformed hashes, revisions and IDs; no migration of an unknown identity.
- [x] Use union types/parsing in existing engine.start, profile RunStore and generic effect guard. Preserve initial-save/missing-index/no-worker-fallback and mode/worktree checks.
- [x] Export `assignedPackageDirectory(identity)` and adapt `captureSourcePackageCheck(run,command)` to choose site-automation.json for v2. Preserve fd/physical-parent/dev/ino/nlink/file/blob checks and unchanged v1 descriptor/paths.
- [x] Extract `sourcePackageProjectAuthority(projects,projectId)` with the unchanged job hash format, and `readCommittedSourcePackage(kernel,run,assertCurrent)` in `services/source-package-commit.ts`. It returns exact raw Git bytes plus closed existing check metadata; semantic job/site checkers and publication remain with their actual host. Reuse it from existing job readiness. Every Git read keeps no-replace/optional-lock flags and bounded time/output, with current-authority assertions before/after waits.
- [x] Run existing source-run controls and focused v2 queued start/reopen/identity-swap/revoke controls with actual local Git and zero model calls. Compare site directory with the passed compiler and capture exact binary/text files without launching checks/models.
- [x] Commit this bounded shared delta and send exact signatures/base to17 and Root for independent SOURCE. Real site host/readiness/GUI remains a separate integration; this change does not certify a generated package or a terminal run.
