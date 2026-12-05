# ACCEPT-02 ProcessOwner LIMIT diagnostic plan

> **For agentic workers:** Execute inline in the assigned isolated worktree. Root coordinates the independent Astra source review; GUI and separate audit are final gates of the whole ACCEPT-02.

**Goal:** Classify and minimally fix the previously recorded native LIMIT regression before using the existing owner for scheduled Python and page import.

**Architecture:** Keep the existing Windows job owner and receipt protocol. Inspect the retained root/conhost HANDLE observations around job accounting and output backpressure. Change only the proven defect and its focused regression.

**Tech Stack:** Node 22.23.5, TypeScript node:test, Windows x64, existing .NET Framework helper, Python 3.12 fixture.

**Spec:** [ACCEPT-02 plan](2026-12-05-accept02-scripts-scheduling.md), [D-18](../../specs/decisions.md), [BG3.4](../../specs/background-runtime.md).

## Global Constraints

- No GUI, login, VM, provisioning, auth, environment-policy or supervisor changes.
- Preserve the shared A87 ProcessOwner and C064 ProfileAuthority binaries and manifests.
- Use one root-coordinated focused native diagnostic invocation, only fixture-owned processes.
- Preserve prior negative results. Never infer PASS from a timeout extension or repeated reruns.
- If a production fix is needed, build evidence separately without replacing shared artifacts.

## Task 1: Identify the barrier defect

**Files:** Read `core/native/windows/ProcessOwner.cs`, `core/src/windows-owner.test.ts`; create diagnostic evidence outside Git under `C:/Users/radio/.codex/evidence/accept02-owner-limit-sol`.

- [x] Read saved raw failure, exact qualified artifact manifest and matching sources.
- [x] Save the extracted Python matrix, diagnostic-only HANDLE observations and input hashes. Give Root the exact invocation and manifest before running it.
- [x] Run that focused diagnostic once. Record initial conhost wait, bounded terminal wait, root/helper identities, job membership, output, receipt and terminal LIMIT behavior.
- [x] Classify the difference between job accounting and retained HANDLE termination from the evidence; do not claim a production defect without proof. The old failure did not reproduce: all 16 immediate assertions succeeded. No causal production defect was established.

## Task 2: Minimal correction and review candidate

**Files:** Modify only the proven affected native/helper test source; create `docs/reports/accept02-owner-limit.md`.

- [x] Decide whether a correction is justified while retaining output bounds, receipt bindings, terminal reason assertions and fail-closed behavior. No source correction: the diagnostic provides no distinguishing failure evidence, so production and the original test remain unchanged.
- [x] Check Prettier, personal boundary guard and diff for this docs-only disposition. TypeScript/ESLint changes are absent. Any additional native execution requires Root coordination after the first diagnostic.
- [x] Record exact evidence paths, hashes, source scope and remaining product gates. Inspect diff and commit the logical disposition.
- [ ] Return the exact commit and evidence to Root for independent Astra review; do not mark ACCEPT-02 accepted.
