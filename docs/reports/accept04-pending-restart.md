# ACCEPT-04: pending instruction wait after host restart

## Observed failure and scope

Root's GUI witness on candidate 1032/bd3 reached an owner instruction question before any effect. Its pre-restart checkpoint had no graph lock. Killing the exact Electron host/process tree during polling stranded a canonical HARNESS_GRAPH_V2 lock from a read inspection. The next host quarantined the waiting graph and disabled the owner answer. The failure and immutable checkpoints/screenshots remain evidence; this change does not relabel that GUI result.

Read-only diagnosis used only the JSON of `D:/CodexAcceptance/h4-0933ace8/profile/data/harness/runs/b274293f-45d5-492c-8ed5-6ad602dc3ad9.json`. No API was called against that profile, and no fixture/run/lock was altered. The old `D:/CodexWorktrees/accept04-sol` qualification tree was not edited.

Source cause: get() takes the same write lock as mutation when inspecting a waiting graph. All dead graph locks then quarantine, including a lock left by a read of a durable pre-issue instruction wait.

## Correction

Stable pre-issue waits now have a read-only get/list path. It requires a first-cycle ordinary program-only graph, root-stage waiting question(s), all other rows still pending, exact existing attempt snapshot/action/effect/order/plan bindings and a pending formal question with no consumed authorization. It rejects issued/reserved launches, agent/background/joint/external execution, outputs/evidence, unknown state, storage faults, dirty fences and local unresolved settlements. Current physical project binding, saved program trust and clean base SHA are checked. Snapshot capture and model analysis are never used by the proof.

The optional typed `pendingWait` capability and optional pure `peekFormal` preserve existing port compatibility. The latter wraps only the existing readonly evaluator; it cannot transact/create a question/receipt or consume. It also rejects a forged question ID even where historical registry validation accepts that ID's syntax. Missing capability means no recovery.

An already stranded lock is recoverable only for that same proven state, with an exact canonical dead PID + HARNESS_GRAPH_V2 header. Recovery uses the existing exclusive .recovery election. It checks pending proof twice, exact run bytes, current dead owner/header and storage fence before deleting that one dead lock. A changed owner or run is left untouched. Live, malformed, incomplete, issued/unknown and external locks keep their previous quarantine. No supervisor, generic force-clear operation, sandbox or new scheduler/schema was added.

## Evidence

`D:/CodexTemp/accept04-pending-restart-r2.log`: 15/15 node:test PASS. A real child Orchestrator creates the snapshot/question, holds the actual graph lock and is force-killed. A new Orchestrator reopens the exact wait with zero marker effects and unchanged run/registry JSON; repeated get/list cannot invoke writeLockHeader. Owner allow then produces route and join markers exactly once; a repeated answer rejects. Negative cases cover issued, unknown, agent record, stale owner/action/question, malformed headers, fence, allow/follow decisions, altered question ID and consumed authorization. Both registry bytes and revision are unchanged. Race probes change owner or run after .recovery election and preserve the changed state with zero effects. The initial r1 FAIL was a test fixture omission of attachProject before saveDocument; it was corrected without a product bypass.

`D:/CodexTemp/accept04-pending-restart-negative-final.log`: 14/14 PASS after adding the explicit external-state negative and explicit revision assertion. It includes the expanded pending negative group plus the two existing meaningful compatibility tests: dead V2 external graph locks remain quarantined, and validated V1 PID-only recovery still works. The unchanged positive and race cases above were reused.

Core test TypeScript, scoped ESLint/Prettier and diff-check PASS. Native helper, real Codex/model, live GUI, full check and build were not run. Independent source review and a fresh build/retest of the actual GUI wait are still required; ACCEPT-04 is not closed by this source correction.

## R2 correction: valid PID and ordinary-program boundary

Independent R1 REQUEST_CHANGES remains recorded: `D:/codex-evidence/accept04-pending-restart-review-0ff8b81/source-review.md`, SHA256 `889EAEE928A00138B55D716F1432B64FD407AC9902D24B8AC433A87380ACA002`. Its 2 P1 and 1 P2 findings are not superseded by the earlier positive test count.

The shared mutation lock recovery now requires a positive safe-integer PID before its canonical-header and dead-owner checks. A negative PID cannot recover through an owner answer even if signal-0 reports ESRCH. The narrow program proof also explicitly excludes `adapterCall` stages and `adapterOperationKey` rows, preserving the agreed boundary when the independently developed 05 broker is merged.

Targeted actual-child tests in `D:/CodexTemp/accept04-pending-restart-r2-full.log` confirm get + owner mutation reject the negative-PID lock with unchanged run/registry/header and zero effects. Both adapter-field negatives pass. GUI/native/model/full build/check were not run.

## R2 correction: recomputed formal evidence

The pure formal peek now recomputes conflicts from the frozen stage and actual action facts instead of returning a prior pending question. Consumption still rejects the action. Pending proof compares the complete newly derived question, including source/version/hash, exact quotes/reasons and affected actions, against the saved record. The original gate/answer/consume methods retain their prior decision semantics and do not use this recomputation mode.

The expanded negative group passes for an empty conflict list, an otherwise valid document substring substituted as a quote, a changed reason, a forged question ID and consumed authorization. Exact registry bytes and revision remain unchanged. Affected existing same-level/formal-authority/unresolved-prose/mode-bound tests plus the owner instruction API pass 5/5: `D:/CodexTemp/accept04-pending-restart-r2-regression.log`.

## R2 correction: read-only GUI polling and missing-data gate

Both regular questions() and the pending-wait proof now use the same read-only physical-member lookup. It reads existing listProjectMembers, verifies the physical Git identity, computes the frozen result, then rereads the registry fingerprint and physical identity before publishing. It never uses withProjectAuthority or creates project-members.json.lock. Capture, check, answer and actual dispatch retain their existing authority paths.

The optional fifth HarnessInstructions constructor callback is connected by exactly one argument in Orchestrator. Kernel's readonly presence check requires the existing initialized registry and the requested attempt snapshot before the lazy writer factory is called. Missing directory, marker or snapshot therefore cannot initialize a replacement instructions/v1.json. This is a presence gate for existing data, not a restore/migration service.

Expanded real-child suite: `D:/CodexTemp/accept04-pending-restart-r2-full.log` initially recorded 28 PASS/2 FAIL out of 30 node:test results. The only failing group was the new member-race probe: its injection happened during the facade's preliminary get, and the separate questions read correctly saw a later stable state. That test now injects inside questions' own verification. Its final focused run is 4/4 PASS, `D:/CodexTemp/accept04-pending-restart-r2-member-final.log`; product source was not relaxed. All other unchanged cases from the first run are reused.

The actual get/list + questions polling pair runs under fs mkdir/open/write guards forbidding project/run locks and run/registry writes, with unchanged JSON and zero effects. The original killed-child/reopen/owner-allow markers remain one each. Other passing new cases cover missing directory/marker/snapshot with lazy factoryCalls=0, concurrent member changes during get and during questions, ambiguity and identity rewrite. Existing owner/run-election races remain PASS with no lock deletion or effects. The negative-PID mutation and full formal-conflict tamper controls above also pass. No real model, native helper, GUI, build or full product check ran.

Additional source paths required by R1 are exactly core/src/kernel.ts (readonly presence method) and core/src/orchestrator.ts (one constructor callback argument). Remaining paths are the previously authorized Harness, two instruction services, restart test and this report. Source review, Root's fresh build and Terra's continuation of the preserved live question remain pending.

## R2 final delta: Git index remains read-only during polling

The existing revision status command now uses Git's existing `--no-optional-locks` pattern. Its porcelain output and clean/base checks remain the same; polling no longer refreshes the Git index or creates an optional index.lock.

The actual killed-child/reopen/get/list/questions control now changes only a tracked file's mtime before polling and compares both exact index bytes and index mtime after recovery and after the full polling pair. It passes 1/1, `D:/CodexTemp/accept04-pending-restart-r2-index.log`, then confirms the normal owner answer still yields one marker per stage. Scoped core test types/lint/format/diff-check PASS. This is a separate delta after frozen 13e0936, with no GUI/native/model/full build/check or live fixture changes.

## Integration with reviewed adapter stages

The independently reviewed `ef90da4` source was merged into the ACCEPT-05 branch as `4c368ec` without conflicts. The combined restart suite retained 28 passing results but exposed one fixture mismatch (two reported failures including its parent): its intentionally malformed `adapterCall: {}` is rejected by the existing ACCEPT-05 workflow validator before the recovery quarantine view can be read. The fixture now asserts that earlier rejection and still verifies unchanged run, registry and dead-owner lock bytes plus zero marker effects. Product validation and recovery were not relaxed. The corrected focused negative group passes 17/17 in `D:/CodexTemp/accept05-merge04-negative.log`; the other unchanged results, including the real killed-child/reopen path, remain in `D:/CodexTemp/accept05-merge04-restart.log`. This does not claim combined GUI or final acceptance.
