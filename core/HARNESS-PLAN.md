# Harness CORE implementation plan

Goal: persist and execute the first sequential workflow without requiring an LLM for programs.

Architecture: keep the existing PurpleFlow facade and process runner. A separate Harness service owns its validated workflow, durable run history, per-run locking and revision-bound evidence. External receipts are declared evidence, not proof that this runtime launched an agent.

Spec: `docs/specs/harness-v1.md`, parent-assigned first-release contract.

- [x] Add `src/model/harness.ts`, exports and CoreApi methods with the agreed contract.
- [x] Add `src/harness.ts`: validate untrusted input, persist atomically through existing store helper, run trusted-host programs through proc, reject unavailable strict agent capabilities, wait for external evidence, reject stale SHA/cycle and independent-actor violations, cap retry at six cycles.
- [x] Wire Orchestrator, add JSON stdin/stdout CLI importing this checkout directly and await completion.
- [x] Add `src/harness.test.ts` for real processes, validation, receipts, retries, reload and crash recovery; run typecheck, targeted tests, lint and formatting; inspect diff and commit only assigned files.

Constraints: edit only core/** and scripts/harness-run.ts; preserve legacy pipeline; no fake sandbox; no silent model replacement; no automatic replay after interruption.
