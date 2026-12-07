# ACCEPT-02 owned graph execution implementation plan

> **For agentic workers:** Execute inline in the assigned Graph Sol worktree. Root coordinates independent Astra review; Terra and separate audit belong to the final whole ACCEPT-02 candidate.

**Goal:** Connect privileged scheduled claims to existing Harness graph execution, exact owned commands and durable page checkpoints.

**Architecture:** Reuse graphStep/queuedGraph/graphLocked, storage fences and runProc with the existing Windows owner. Persist the exact claim/snapshot and each command/ref before admission. Reconcile evidence before adopting a prior-generation claim or continuing a page boundary. Public history returns scrubbed copies.

**Tech Stack:** Node 22.23.5, TypeScript, SQLite, existing Windows ProcessOwner, Python 3.

**Spec:** [ACCEPT-02](2026-12-05-accept02-scripts-scheduling.md), [frozen GraphPort](2026-12-05-accept02-graph-port-contract.md), [BG3.4](../../specs/background-runtime.md).

## Global constraints

- Change only HarnessService, model/harness metadata, focused tests and a narrow private helper if needed.
- Ordinary begin/start must keep OWNER_UNAVAILABLE for page imports; no public claim authority.
- No changes to native/proc/runtime/Orchestrator/SQLite/UI ownership; no new runner, supervisor or WSL.
- Shared binaries remain immutable. First actual Python/native probe requires Root operational coordination.
- Journal schema7 dependencies b2c037d/c5d80d2 are provisional fixtures until their independent review and Root acceptance.

## Tasks

- [x] Add regression cases for privileged idempotent claim identity, ordinary admission refusal, private/public metadata separation and unknown outcomes.
- [x] Add background binding/command validation and flush, preserving existing lock/fence rules.
- [x] Execute owned commands under existing graph gate; retain lock through READY/admission, immediately block admission on stop, save exact output proof before page commit.
- [x] Persist each page boundary and resume the same execution/pass; never launch a second command from repeated beginClaim.
- [x] Implement read-only inspectClaim, controlled stopClaim and recovery before lost-owner inspection; prove all issued stops before safe finish/abandonment. Synthetic coverage passes; actual qualification remains separate.
- [x] Run targeted synthetic unit tests, types/lint/format and diff. Coordinate actual owned Python evidence with Root separately. Exact 28dd0b9 actual happy-path evidence is recorded separately; subsequent source packet passes 54 existing Harness and 12 focused Graph tests.
- [ ] Commit source/tests as a logical reviewed candidate, documenting provisional dependencies and remaining real execution gates.
