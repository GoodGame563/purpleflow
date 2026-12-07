# Native owner diagnostic implementation plan

**Goal:** Preserve a bounded causal observation for OWNER_UNAVAILABLE without changing execution, Stop proof, unknown holds or retries.

**Architecture:** Add one closed diagnostic value to the existing owner error/result, propagate through proc and transport, and retain it only in the private existing adapter attempt. No raw error/argv/env/stdin/stderr/path, new ledger or runtime. Legacy attempts remain readable without metadata; public rows omit it.

**Spec:** Root's 07.12.2026 Native failure instruction and `D:/codex-evidence/accept09-native-control-failure-cc8cbc0a/failure-analysis.md`, SHA `A96BEB9ECA55899CFC5F681B95FC85767FA93733866D8653CBE7C7615D6FC786`.

- [ ] New `core/src/owner-diagnostic.ts` and test: exact version/phase/START marker/finite OS code and narrowed owner failure enum; reject extras/getters/coercion, no raw error string. Begin with a failing schema test, then implement the closed projector.
- [ ] `windows-owner.ts`: capture phases in the same execution path and rethrow its existing safe failure with copied diagnostic; START marker denotes the existing write admission point, never proof of delivery. Use VM injected process streams to test pre-spawn OS failure, READY failure and post-START protocol failure without any real helper/native launch.
- [ ] `proc.ts` and its tests: preserve the closed metadata in existing RunResult success/failure, keeping code/localStop/unknown unchanged.
- [ ] `adapters/transport.ts`, `adapters/service.ts`, `adapters/journal.ts` and scoped tests: carry metadata on the trusted transport exception, validate/persist it in that exact attempt, exclude it from projectRow; keep legacy parse and current owner/proof guards. Corrupt diagnostics fail journal validation.
- [ ] Run only focused schema/process-VM/transport/service/journal controls and appropriate types/lint/diff. Commit and freeze the separate delta for SOURCE. No real helper/receiver/status/execute/reconcile or model call; Root controls any later bounded original-key status operator.
