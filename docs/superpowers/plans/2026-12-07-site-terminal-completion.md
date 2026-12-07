# Site terminal completion implementation plan

> **For agentic workers:** execute the tasks below in the assigned integrator session. Root has explicitly authorized inline execution and independent SOURCE; no additional execution-choice approval is needed.

**Goal:** Release an existing create/v2 assignment after its genuine successful drive and already-issued work finish, with current authority and profile evidence at the existing terminal CAS.

**Architecture:** Add a small in-memory accounting object to the existing Kernel, armed only at the first trusted new site assignment. It records the actual outer Promises from existing calls without launching or repeating them. The successful `await stageFinish` branch invokes a private host callback while it still owns the same drive; the host reuses checked Git-code lookup and `SiteTaskClaims.refreshTerminal`. There is no new runtime, queue, ledger, schema or RunFile terminal flag.

**Tech stack:** Existing TypeScript, Node 22, Kernel/engine, Git proof and SQLite claim owner.

**Spec:** `docs/specs/website-automation-builder.md`; `D:/codex-evidence/accept17-production-terminal-verifier.md` SHA256 `4DD424546BE8A01CBC60C146D2DCE89B86075DC07B123163D6063D504EEBE17E`; Root's bounded terminal instruction. Base `9c901f53bbcbb080095576240df498b7a56cb39f`.

## Constraints

- Only 09/06/11/17; stage15 remains deferred. Do not launch any model, Native owner, live site/account, receiver, install or full build.
- Observe only already-issued work. Do not issue learn/summary/map/manager work to manufacture a receipt.
- A direct finish stage, status metadata, empty in-memory sets or restart cannot establish continuous ownership. Stop/cancel and uncertain execution preserve the hold.
- Ordinary/v1 execution retains its existing call count, behavior and absence of site terminal dependency.
- A terminal callback failure does not turn successfully committed code into a failed coding run. The old claim stays held unless its terminal COMMIT already succeeded.

## Task 1: Account for the existing work of a new create assignment

Files: create `core/src/services/site-task-work.ts` and `core/src/site-task-work.test.ts`; modify `kernel.ts`, `engine.ts`, `gates.ts`, `stages/finish.ts`, `stages/checks.ts`, `services/manager.ts`.

Interfaces:

```ts
begin(run: RunFile): void; // new trusted v2/create only, never rearm an existing ID
track<T>(id: string, kind: 'summary'|'map'|'learn'|'baseline'|'manager'|'control', invoke: () => Promise<T>): Promise<T>;
invalidate(id: string): void;
settle(run: RunFile): Promise<{ assertCurrent(): void } | null>;
observeAgent(group: string | undefined, promise: Promise<AgentResult>): Promise<AgentResult>;
observeProcess(id: string, promise: Promise<RunResult>): Promise<RunResult>;
```

- [x] RED: a newly assigned site waits for a delayed outer Promise through its final write, records one invocation, rejects changed issue generation and pending control, and refuses after unknown execution/stop or missing begin. Ordinary/v1 does not arm.
- [x] Implement a per-ID identity-bound issue counter and pending Promise set; register before invoking, remove only after the outer function settles. `settle` takes one generation snapshot, refuses pending control (which can wait on halt), awaits only the already registered safe work, and rechecks the same generation at CAS. Observe false/stopped/timed-out agent outcomes and abnormal process results before their callers swallow errors.
- [x] Bind `begin` after initial source authority and before the first profile save. Track existing gate2 summary/map, finish learn, baseline outer Promise and manager entry functions. The manager entry checks current site assignment before issuing work. Invalidate at actual Stop/cancel/failed-drive paths. Keep unrelated work unchanged.
- [x] GREEN: run `node --import ./node_modules/tsx/dist/loader.mjs --test core/src/site-task-work.test.ts` with Node 22 and strict unhandled rejection mode; commit the accounting and bindings after scoped types/lint.

## Task 2: Complete the successful drive through the existing claim CAS

Files: modify `kernel.ts`, `engine.ts`, `services/site-automation-tasks.ts`, `sites/automation-task-claims.ts`, `orchestrator.ts`; extend `core/src/site-owner-api.test.ts`.

Interfaces:

```ts
// Kernel, private host binding only
onSiteCreateFinished?: (run: RunFile, assertSameDrive: () => void) => Promise<void>;
// SiteAutomationTasks; called only by that binding
completeFinished(run: RunFile, assertSameDrive: () => void): Promise<void>;
// Existing private store, optional per-call port, no renderer method
refreshTerminal(project: string, ref: SiteTaskRef, terminal?: SiteTaskTerminalPorts): Promise<SiteTaskTerminalRefresh>;
```

- [x] RED: real assigned Core fixture with local package/checks/Git reaches natural drive finish but cannot release the claim; direct stageFinish remains held. Include delayed already-issued work before receipt publication.
- [x] In the successful finish switch branch only, capture the same drive object/lifetime, settle its known work, and invoke the callback with synchronous guards for live object, drive ownership, stop/delete/preparation, finished route and settled generation. Retire that capability in finally. Catch callback failure locally.
- [x] Host checks exact create claim, current source authority and checked code through existing lookup; capture the exact profile record hash. Supply closed `verified-package` observation and synchronous guard to existing `refreshTerminal` CAS. Recheck drive/work generation, claim identity, current authority/root and exact profile before UPDATE. No status-only ended-without-package observation in this slice.
- [x] GREEN: real drive/checks/Git release once; late background write delays release; current manager control refuses instead of deadlocking; stale authority/profile during proof leaves hold; lost reply after COMMIT retains original receipt after reopen; restart/stop/abnormal result and direct stageFinish remain held; old effect guard refuses after terminal. Verify ordinary/v1 callback compatibility without a paid runner.
- [x] Commit this completed behavior after scoped Core controls and types.

## Task 3: Freeze and independent SOURCE

- [x] Run affected Core production/test types and app main/web/test types once for the actual candidate, changed-area lint/format/diff, and exact controls. Reuse unchanged passed dependencies; no full build.
- [x] Record precise local fixture boundaries, zero paid model/Native/network calls, code-candidate versus terminal distinction and held unsupported paths in a report.
- [x] Commit the report and freeze the branch. Ask the original independent Astra reviewer to review this bounded source, preserving RED controls and prior snapshots. Fix findings on a separate checkpoint if needed. No whole-stage acceptance claim.

- [x] Independent SOURCE R2 PASS at `1ed43064`; both initial findings closed. No final audit or acceptance is claimed by this freeze.
