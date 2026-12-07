# Native admission budget implementation plan

**Goal:** Keep the existing five-second READY handshake and give owned admission a separate finite five-second budget.

**Architecture:** Change only the parent TS owner and its closed diagnostic projection. Keep the helper protocol, command timeout, package/authority checks and one synchronous callback. Old issued operations remain held.

**Spec:** `D:/codex-evidence/accept09-native-admission-prep-bd2d9f4/plan.md`, SHA256 `9581DB4204591345BD84EEBDEAAF23D3E3C91EE95E608AE4BA3F17E769C23816`; Root code GO after owned qa2 cleanup.

## Task: Separate handshake and admission deadlines

- [x] Extend `core/src/owner-diagnostic.test.ts` virtual owner fixture with event-driven time: full READY at 4800ms, callback/final hash at 6200ms; late version; exhausted callback/final hash; revoke/abort. Assert callback/START counts and order, not Date.now call counts. Run against baseline and preserve RED.
- [x] In `core/src/windows-owner.ts`, add `ADMISSION_TIMEOUT_MS = 5000`, include it only in the owned outer budget, reject a full READY at/after its absolute deadline, derive admission deadline at complete READY, and check admission before callback and after the final binary hash immediately before START. Recheck abort there. Keep all existing guards and original command timeout.
- [x] Add `admission-deadline` to `core/src/owner-diagnostic.ts`; retain historical `ready-deadline`. Verify journal settlement/reopen.
- [x] Run one local Core/AdapterService/Git/package callback control through existing injected process/clock seams, with no Electron, Native helper, model or external network. Record observed phases/counts without attributing qa2 aggregate latency.
- [x] Run scoped tests, Core production/test types and scoped lint/format/diff. Commit the product/test change, then freeze report for independent SOURCE. No actual setup or replay of qa1/qa2.
