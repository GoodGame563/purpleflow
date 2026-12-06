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
