# Job sources in an explicit chat turn

**Goal:** Give one actual Codex chat answer the owner's selected, currently qualified read scopes through `purpleflow-jobs/jobs_read`.

**Architecture:** Keep the existing chat runner and main MCP listener. Core owns a short-lived in-memory bearer, exact source/receipt/context pins, opaque references and per-turn intents. Read retained records through the existing same-profile SQLite owner; cut event/proof/manual scopes before queue matching. Registered reads use an agent context in the existing adapter service. No import, publication, qualification, owner permission or write is implied by a tool call.

**Spec:** `docs/specs/job-search-v1-crosswalk.md`, D-24, and reviewed contracts `D:/codex-evidence/accept09-agent-read-contract.md` (4281D140…) and `accept09-agent-read-leaf-contract.md` (C0BC155E…).

**Constraints:** Preserve accepted 01–05, Root 06 recovery CAS, 02 scheduling and 11 private IPC. Work on D:, no installation/full build/model/Native/live call in this implementation. SOURCE and later GUI/whole-stage audit remain required. Stage15 is deferred. This plan is executed inline in the already assigned integration worktree.

## 1. Preserve the qualified common base

- [x] Merge Root `a41f166` with `36c1c77`, preserving both product seams and Root documentation.
- [x] Carry passed filter4118, prompt6be, JSON read b5 and Native diagnostics b617 by ordinary commits.
- [x] Check Core production/test and app main/web/test types. Run changed-area local controls; preserve existing merge controls.

## 2. Bind authority to an actual answer

Files: `core/src/model/job-agent-chat.ts`, `services/job-agent-turns.ts`, `services/chat.ts`, `kernel.ts`, `agents/common.ts`, `agents/codex.ts`, and focused tests.

- [x] Add reference-only source selection and collection/text choices for one send. Empty selection leaves ordinary chat unchanged. A selected turn must use Codex; do not silently transfer it to a fallback agent.
- [x] Create a random Core-memory grant only after the actual answer ID exists. Assert its current turn/expiry and host lease before dispatch and disclosure. Revoke on Stop, completion, replacement and profile close.
- [x] Merge existing design/mockup MCP entries with one jobs entry. Only the child environment contains the bearer; CLI configuration contains its environment-variable name. Never persist the bearer or put it in a URL/log/prompt.
- [x] Verify ordinary argv compatibility, exact turn replacement/Stop/expiry, late callback refusal and rejected synchronous lease containment with injected runner boundaries, without launching a model.

## 3. Use current source and retained authority

Files: `services/job-agent-host.ts`, `services/job-source-host.ts`, `services/program-adapters.ts`, `background/store.ts`, `sites/queue.ts`, `orchestrator.ts`, scoped Core tests.

- [x] Capture actual registered project/member/access, source/selection/receipt and connection/config/digest/policy/trust/secret pins. Recheck physical authority at dispatch/disclosure; never accept renderer rights or account verification.
- [x] Integrate the retained-reader fix only after its independent SOURCE PASS. Mint turn-bound opaque refs/cursors over exact allowed identity/version sets; enforce page bytes and honest partiality.
- [x] Load only selected events, then remove foreign proofs/manual targets before `projectJobQueue`. No hidden account may affect visible queue status or reasons. Rules require explicit collection and matching permitted kinds.
- [x] Use existing `dispatchJobAgentJson` with true `source:'agent'`, host input and per-turn intent mapping. Final adapter admission after secret awaits rechecks the grant. Getter never starts a read. No owner-submit shortcut.
- [x] Check receipt swaps, account isolation, stale source/rights, revoked-before-spawn and late invoke unknown. Local/injected controls only.

## 4. Connect the existing listener and owner GUI

Files: `app/src/main/design.ts`, `core-host.ts`, `index.ts`, `app/src/shared/ipc.ts`, `core/src/model/api.ts`, `orchestrator.ts`, `app/src/renderer/src/screens/Chat.tsx`, one bounded source-selection component and tests.

- [x] Route only exact `/mcp/jobs` through the existing loopback listener. Bound single JSON-RPC requests, allow initialize/ping/list/call only, and use private captured-host IPC. No renderer agent transport method.
- [x] Show qualified read choices and declared public filters using existing SchemaForm; default empty. Bind the choice to the next send and explain that already disclosed history remains.
- [x] Exercise HTTP/IPC/chat composition locally without a model: missing/replaced grant, foreign ref/cursor/intent, valid retained get/list, agent-context registered read through an injected process boundary, plus ordinary design compatibility.
- [x] Commit exact integrated freeze and evidence for independent SOURCE. Full build and actual Codex/Native controls require Root's later explicit reviewed operator GO.
